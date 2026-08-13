/**
 * Paper-source API clients shared by the papers and citation-guard plugins:
 * arXiv (Atom API), OpenAlex, Semantic Scholar, plus BibTeX resolution and
 * citation-id extraction. All requests use the global fetch; no npm deps.
 */

import { httpText, httpJson, decodeXmlEntities, collapseWhitespace, truncate } from './util.js'

/** @typedef {{ source: string, id: string, arxivId: string | null, doi: string | null,
 *   title: string, authors: string[], year: number | null, venue: string | null,
 *   citations: number | null, abstract: string | null, url: string, pdfUrl: string | null }} PaperRecord */

const ARXIV_API = 'https://export.arxiv.org/api/query'
const OPENALEX_API = 'https://api.openalex.org'
const S2_API = 'https://api.semanticscholar.org/graph/v1'
const S2_FIELDS = 'title,abstract,year,venue,citationCount,externalIds,authors,url,openAccessPdf'

/** Strip an arXiv version suffix: `2401.12345v3` → `2401.12345`. */
export function stripArxivVersion(id) {
  return id.replace(/v\d+$/i, '')
}

/** Lowercased, version-stripped key for citation caches. */
export function citationKey(kind, id) {
  return `${kind}:${kind === 'arxiv' ? stripArxivVersion(id).toLowerCase() : id.toLowerCase()}`
}

/**
 * Extract citation identifiers from free text (prose, Markdown, LaTeX, or
 * BibTeX). arXiv ids are recognized only with explicit arXiv context —
 * `arXiv:2401.12345`, an arxiv.org URL, or a BibTeX `eprint` field — so bare
 * number pairs in ordinary text never count as citations.
 * @param {string} text
 * @returns {{ arxiv: string[], dois: string[] }} deduplicated ids in appearance order.
 */
export function extractCitationIds(text) {
  const arxiv = new Map()
  const dois = new Map()
  const arxivPatterns = [
    /arxiv[:\s]*(\d{4}\.\d{4,5})(v\d+)?/gi,
    /arxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5})(v\d+)?/gi,
    /eprint\s*=\s*[{"']\s*(\d{4}\.\d{4,5})(v\d+)?/gi,
    /arxiv[:\s]*([a-z-]+(?:\.[A-Z]{2})?\/\d{7})/gi,
    /arxiv\.org\/(?:abs|pdf)\/([a-z-]+(?:\.[A-Z]{2})?\/\d{7})/gi,
  ]
  for (const pattern of arxivPatterns) {
    for (const match of text.matchAll(pattern)) {
      const id = match[1] + (match[2] ?? '')
      const key = stripArxivVersion(id).toLowerCase()
      if (!arxiv.has(key)) arxiv.set(key, id)
    }
  }
  for (const match of text.matchAll(/\b10\.\d{4,9}\/[^\s"'<>{}\\,;()\[\]]+/g)) {
    const doi = match[0].replace(/[.,;:!?]+$/, '')
    const key = doi.toLowerCase()
    if (!dois.has(key)) dois.set(key, doi)
  }
  return { arxiv: [...arxiv.values()], dois: [...dois.values()] }
}

/**
 * Build the legacy arXiv `search_query` value. A bare query passes through:
 * the API searches all fields with sensible term handling (per-word AND
 * wrapping breaks on stopwords — verified empirically), and expert syntax
 * (ti:/au:/abs:/cat:, AND/OR) is bare text to us anyway.
 */
function arxivSearchQuery(query) {
  return query
}

/** Parse one arXiv Atom `<entry>` block into a PaperRecord, or null for the API's error entry. */
function parseArxivEntry(block) {
  const field = (tag) => {
    const match = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`))
    return match === null ? null : collapseWhitespace(decodeXmlEntities(match[1]))
  }
  const title = field('title')
  const idUrl = field('id') ?? ''
  const idMatch = idUrl.match(/(?:abs|pdf)\/([^\s<]+?)(?:\.pdf)?$/)
  if (title === null || idMatch === undefined || idMatch === null) return null
  if (title === 'Error') return null
  const versioned = idMatch[1]
  const arxivId = stripArxivVersion(versioned)
  const authors = [...block.matchAll(/<name>([\s\S]*?)<\/name>/g)]
    .map(match => collapseWhitespace(decodeXmlEntities(match[1])))
  const published = field('published')
  const doiMatch = block.match(/<arxiv:doi[^>]*>([^<]+)</)
  const pdfMatch = block.match(/<link[^>]*title="pdf"[^>]*href="([^"]+)"/)
  const categoryMatch = block.match(/<arxiv:primary_category[^>]*term="([^"]+)"/)
  const journalRef = field('arxiv:journal_ref')
  return {
    source: 'arxiv',
    id: versioned,
    arxivId,
    doi: doiMatch === null ? null : doiMatch[1].trim(),
    title,
    authors,
    year: published === null ? null : Number.parseInt(published.slice(0, 4), 10),
    venue: journalRef ?? (categoryMatch === null ? null : `arXiv ${categoryMatch[1]}`),
    citations: null,
    abstract: field('summary'),
    url: `https://arxiv.org/abs/${versioned}`,
    pdfUrl: pdfMatch === null ? `https://arxiv.org/pdf/${versioned}` : pdfMatch[1].replace(/^http:/, 'https:'),
  }
}

/** Parse every entry of one arXiv Atom feed. */
function parseArxivFeed(xml) {
  const records = []
  for (const match of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const record = parseArxivEntry(match[1])
    if (record !== null) records.push(record)
  }
  return records
}

/**
 * Search arXiv.
 * @param {string} query plain terms or arXiv expert syntax.
 * @param {{ maxResults?: number, signal?: AbortSignal, timeoutMs?: number, sortBy?: string }} [options]
 * @returns {Promise<PaperRecord[]>}
 */
export async function searchArxiv(query, options = {}) {
  const { maxResults = 10, signal, timeoutMs, sortBy = 'relevance' } = options
  const params = new URLSearchParams({
    search_query: arxivSearchQuery(query),
    start: '0',
    max_results: String(maxResults),
    sortBy,
    sortOrder: 'descending',
  })
  const { text } = await httpText(`${ARXIV_API}?${params}`, { signal, timeoutMs })
  return parseArxivFeed(text)
}

/**
 * Fetch arXiv records by exact ids (versioned or not). Unknown ids are
 * simply absent from the result.
 * @param {string[]} ids
 * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
 * @returns {Promise<PaperRecord[]>}
 */
export async function getArxivByIds(ids, options = {}) {
  if (ids.length === 0) return []
  const params = new URLSearchParams({ id_list: ids.join(','), max_results: String(ids.length) })
  const { text } = await httpText(`${ARXIV_API}?${params}`, options)
  return parseArxivFeed(text)
}

/** Rebuild an abstract from OpenAlex's inverted index, or null. */
function openAlexAbstract(inverted) {
  if (inverted === null || typeof inverted !== 'object') return null
  const words = []
  for (const [word, positions] of Object.entries(inverted)) {
    for (const position of positions) words[position] = word
  }
  const abstract = words.filter(word => word !== undefined).join(' ')
  return abstract === '' ? null : abstract
}

/** Map one OpenAlex work onto a PaperRecord. */
function fromOpenAlexWork(work) {
  const doi = typeof work.doi === 'string' ? work.doi.replace(/^https:\/\/doi\.org\//, '') : null
  const locations = Array.isArray(work.locations) ? work.locations : []
  let arxivId = null
  let pdfUrl = typeof work.best_oa_location?.pdf_url === 'string' ? work.best_oa_location.pdf_url : null
  for (const location of locations) {
    const landing = typeof location?.landing_page_url === 'string' ? location.landing_page_url : ''
    const arxivMatch = landing.match(/arxiv\.org\/abs\/([^\s/?#]+)/)
    if (arxivMatch !== null) arxivId = stripArxivVersion(arxivMatch[1])
    if (pdfUrl === null && typeof location?.pdf_url === 'string') pdfUrl = location.pdf_url
  }
  return {
    source: 'openalex',
    id: typeof work.id === 'string' ? work.id.replace('https://openalex.org/', '') : '',
    arxivId,
    doi,
    title: typeof work.display_name === 'string' ? work.display_name : '(untitled)',
    authors: (Array.isArray(work.authorships) ? work.authorships : [])
      .map(authorship => authorship?.author?.display_name)
      .filter(name => typeof name === 'string'),
    year: typeof work.publication_year === 'number' ? work.publication_year : null,
    venue: work.primary_location?.source?.display_name ?? null,
    citations: typeof work.cited_by_count === 'number' ? work.cited_by_count : null,
    abstract: openAlexAbstract(work.abstract_inverted_index ?? null),
    url: doi === null
      ? (typeof work.id === 'string' ? work.id : '')
      : `https://doi.org/${doi}`,
    pdfUrl,
  }
}

/**
 * Search OpenAlex works.
 * @param {string} query
 * @param {{ maxResults?: number, mailto?: string, signal?: AbortSignal, timeoutMs?: number }} [options]
 * @returns {Promise<PaperRecord[]>}
 */
export async function searchOpenAlex(query, options = {}) {
  const { maxResults = 10, mailto, signal, timeoutMs } = options
  const params = new URLSearchParams({ search: query, 'per-page': String(maxResults) })
  if (mailto !== undefined) params.set('mailto', mailto)
  const body = await httpJson(`${OPENALEX_API}/works?${params}`, { signal, timeoutMs })
  return (Array.isArray(body.results) ? body.results : []).map(fromOpenAlexWork)
}

/**
 * Resolve one DOI through OpenAlex.
 * @param {string} doi bare DOI (`10.x/...`).
 * @param {{ mailto?: string, signal?: AbortSignal, timeoutMs?: number }} [options]
 * @returns {Promise<PaperRecord | null>} null when the DOI is unknown.
 */
export async function getOpenAlexByDoi(doi, options = {}) {
  const { mailto, signal, timeoutMs } = options
  const suffix = mailto === undefined ? '' : `?mailto=${encodeURIComponent(mailto)}`
  try {
    const body = await httpJson(
      `${OPENALEX_API}/works/https://doi.org/${encodeURI(doi)}${suffix}`,
      { signal, timeoutMs },
    )
    return fromOpenAlexWork(body)
  } catch (error) {
    if (error instanceof Error && /HTTP 404/.test(error.message)) return null
    throw error
  }
}

/**
 * Resolve one paper to its raw OpenAlex work by arXiv id or DOI. arXiv
 * papers are addressed through their DataCite DOI (10.48550/arXiv.<id>),
 * which OpenAlex indexes for the vast majority of arXiv works.
 * @param {{ arxivId?: string, doi?: string }} ref exactly one of the two.
 * @param {{ mailto?: string, signal?: AbortSignal, timeoutMs?: number }} [options]
 * @returns {Promise<any | null>} the raw work JSON, or null when unknown.
 */
export async function getOpenAlexWorkRaw(ref, options = {}) {
  const { mailto, signal, timeoutMs } = options
  const doi = ref.doi ?? (ref.arxivId === undefined ? undefined : `10.48550/arXiv.${stripArxivVersion(ref.arxivId)}`)
  if (doi === undefined) throw new Error('getOpenAlexWorkRaw: an arXiv id or DOI is required')
  const suffix = mailto === undefined ? '' : `?mailto=${encodeURIComponent(mailto)}`
  try {
    return await httpJson(`${OPENALEX_API}/works/https://doi.org/${encodeURI(doi)}${suffix}`, { signal, timeoutMs })
  } catch (error) {
    if (error instanceof Error && /HTTP 404/.test(error.message)) return null
    throw error
  }
}

/** Lowercased alphanumeric form for loose title equality. */
function normalizedTitle(title) {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

/**
 * Resolve one paper to its raw OpenAlex work with fallbacks. arXiv ids try
 * the DataCite DOI first, then the arXiv record's publisher DOI, then an
 * exact-title search (an arXiv paper OpenAlex indexed only as its published
 * venue version — e.g. NeurIPS proceedings — is found this way).
 * @param {{ arxivId?: string, doi?: string }} ref exactly one of the two.
 * @param {{ mailto?: string, signal?: AbortSignal, timeoutMs?: number }} [options]
 * @returns {Promise<any | null>} the raw work JSON, or null when unknown.
 */
export async function resolveOpenAlexWork(ref, options = {}) {
  const direct = await getOpenAlexWorkRaw(ref, options)
  if (direct !== null || ref.arxivId === undefined) return direct
  const arxivRecords = await getArxivByIds([ref.arxivId], options)
  const arxivRecord = arxivRecords[0]
  if (arxivRecord === undefined) return null
  if (arxivRecord.doi !== null) {
    const byPublisherDoi = await getOpenAlexWorkRaw({ doi: arxivRecord.doi }, options)
    if (byPublisherDoi !== null) return byPublisherDoi
  }
  const { mailto, signal, timeoutMs } = options
  const params = new URLSearchParams({
    filter: `title.search:${arxivRecord.title}`,
    'per-page': '5',
    sort: 'cited_by_count:desc',
  })
  if (mailto !== undefined) params.set('mailto', mailto)
  const body = await httpJson(`${OPENALEX_API}/works?${params}`, { signal, timeoutMs })
  const candidates = Array.isArray(body.results) ? body.results : []
  const wanted = normalizedTitle(arxivRecord.title)
  return candidates.find(work => typeof work.display_name === 'string'
    && normalizedTitle(work.display_name) === wanted) ?? null
}

/**
 * Works that cite one OpenAlex work, most-cited first.
 * @param {string} workId bare `W...` id.
 * @param {{ maxResults?: number, mailto?: string, signal?: AbortSignal, timeoutMs?: number }} [options]
 * @returns {Promise<PaperRecord[]>}
 */
export async function getOpenAlexCiting(workId, options = {}) {
  const { maxResults = 20, mailto, signal, timeoutMs } = options
  const params = new URLSearchParams({
    filter: `cites:${workId}`,
    'per-page': String(maxResults),
    sort: 'cited_by_count:desc',
  })
  if (mailto !== undefined) params.set('mailto', mailto)
  const body = await httpJson(`${OPENALEX_API}/works?${params}`, { signal, timeoutMs })
  return (Array.isArray(body.results) ? body.results : []).map(fromOpenAlexWork)
}

/**
 * Fetch a batch of OpenAlex works by bare `W...` ids (one request per 50).
 * @param {string[]} workIds
 * @param {{ mailto?: string, signal?: AbortSignal, timeoutMs?: number }} [options]
 * @returns {Promise<PaperRecord[]>}
 */
export async function getOpenAlexBatch(workIds, options = {}) {
  const { mailto, signal, timeoutMs } = options
  const records = []
  for (let start = 0; start < workIds.length; start += 50) {
    const chunk = workIds.slice(start, start + 50)
    const params = new URLSearchParams({
      filter: `openalex:${chunk.join('|')}`,
      'per-page': String(chunk.length),
    })
    if (mailto !== undefined) params.set('mailto', mailto)
    const body = await httpJson(`${OPENALEX_API}/works?${params}`, { signal, timeoutMs })
    records.push(...(Array.isArray(body.results) ? body.results : []).map(fromOpenAlexWork))
  }
  return records
}

/** Map one Semantic Scholar paper onto a PaperRecord. */
function fromS2Paper(paper) {
  const external = paper.externalIds ?? {}
  const arxivId = typeof external.ArXiv === 'string' ? stripArxivVersion(external.ArXiv) : null
  const doi = typeof external.DOI === 'string' ? external.DOI : null
  return {
    source: 'semantic-scholar',
    id: typeof paper.paperId === 'string' ? paper.paperId : '',
    arxivId,
    doi,
    title: typeof paper.title === 'string' ? paper.title : '(untitled)',
    authors: (Array.isArray(paper.authors) ? paper.authors : [])
      .map(author => author?.name)
      .filter(name => typeof name === 'string'),
    year: typeof paper.year === 'number' ? paper.year : null,
    venue: typeof paper.venue === 'string' && paper.venue !== '' ? paper.venue : null,
    citations: typeof paper.citationCount === 'number' ? paper.citationCount : null,
    abstract: typeof paper.abstract === 'string' ? paper.abstract : null,
    url: typeof paper.url === 'string' ? paper.url : (arxivId === null ? '' : `https://arxiv.org/abs/${arxivId}`),
    pdfUrl: typeof paper.openAccessPdf?.url === 'string' ? paper.openAccessPdf.url : null,
  }
}

/**
 * Search Semantic Scholar. The keyless shared pool rate-limits aggressively;
 * a 429 surfaces as an Error naming the fallback sources.
 * @param {string} query
 * @param {{ maxResults?: number, signal?: AbortSignal, timeoutMs?: number }} [options]
 * @returns {Promise<PaperRecord[]>}
 */
export async function searchSemanticScholar(query, options = {}) {
  const { maxResults = 10, signal, timeoutMs } = options
  const params = new URLSearchParams({ query, limit: String(maxResults), fields: S2_FIELDS })
  try {
    const body = await httpJson(`${S2_API}/paper/search?${params}`, { signal, timeoutMs })
    return (Array.isArray(body.data) ? body.data : []).map(fromS2Paper)
  } catch (error) {
    if (error instanceof Error && /HTTP 429/.test(error.message)) {
      throw new Error('Semantic Scholar rate limit hit (keyless shared pool); retry later or use source "arxiv" / "openalex"')
    }
    throw error
  }
}

/** BibTeX-safe citation key from a record. */
function bibtexKey(record) {
  const first = record.authors[0] ?? 'unknown'
  const lastName = first.split(/\s+/).at(-1)?.replace(/[^A-Za-z]/g, '') ?? 'unknown'
  const year = record.year ?? 'n.d.'
  const suffix = record.arxivId === null ? '' : record.arxivId.replaceAll('.', '_')
  return `${lastName.toLowerCase()}${year}${suffix === '' ? '' : `_${suffix}`}`
}

/** Construct a BibTeX entry from an arXiv PaperRecord (no network). */
export function bibtexFromArxivRecord(record) {
  const lines = [
    `@misc{${bibtexKey(record)},`,
    `  title = {${record.title}},`,
    `  author = {${record.authors.join(' and ')}},`,
  ]
  if (record.year !== null) lines.push(`  year = {${record.year}},`)
  if (record.arxivId !== null) {
    lines.push(`  eprint = {${record.arxivId}},`)
    lines.push('  archivePrefix = {arXiv},')
  }
  if (record.doi !== null) lines.push(`  doi = {${record.doi}},`)
  lines.push(`  url = {${record.url}},`)
  lines.push('}')
  return lines.join('\n')
}

/**
 * Resolve a DOI to BibTeX: doi.org content negotiation first, then the
 * Crossref transform endpoint.
 * @param {string} doi bare DOI.
 * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
 * @returns {Promise<string>}
 */
export async function bibtexFromDoi(doi, options = {}) {
  const attempts = [
    () => httpText(`https://doi.org/${encodeURI(doi)}`, {
      ...options,
      headers: { accept: 'application/x-bibtex; charset=utf-8' },
    }),
    () => httpText(`https://api.crossref.org/works/${encodeURIComponent(doi)}/transform/application/x-bibtex`, options),
  ]
  let lastError = new Error('unreachable')
  for (const attempt of attempts) {
    try {
      const { text } = await attempt()
      const trimmed = text.trim()
      if (trimmed.startsWith('@')) return trimmed
      lastError = new Error(`DOI ${doi} resolved but returned no BibTeX (got: ${truncate(trimmed, 120)})`)
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
    }
  }
  throw new Error(`could not resolve BibTeX for DOI ${doi}: ${lastError.message}`)
}
