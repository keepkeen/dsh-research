/**
 * dsh-research papers plugin: literature search and citation metadata as
 * first-class model tools — `paper_search`, `paper_get`, `paper_bibtex` —
 * over arXiv, OpenAlex, and Semantic Scholar, plus a prompt section stating
 * literature discipline. Registered per agent preset (agent plane).
 *
 * Config:
 *   mailto        contact email for the OpenAlex polite pool (optional)
 *   maxResultsCap hard cap on one search's results (default 25)
 *   abstractChars abstract truncation in canonical values (default 800)
 *   timeoutMs     per-request network budget (default 30000)
 */

import { textBlock, truncate, requireArgs, mapLimit } from './lib/util.js'
import {
  searchArxiv, getArxivByIds, searchOpenAlex, getOpenAlexByDoi,
  searchSemanticScholar, bibtexFromArxivRecord, bibtexFromDoi,
  resolveOpenAlexWork, getOpenAlexCiting, getOpenAlexBatch, stripArxivVersion,
} from './lib/sources.js'

export const name = 'dsh-research-papers'
export const inject = ['tools', 'systemPrompt']

const SOURCES = ['arxiv', 'openalex', 'semantic-scholar']

/** Drop null fields and truncate the abstract for the canonical value. */
function compactRecord(record, abstractChars) {
  const value = {
    source: record.source,
    id: record.id,
    title: record.title,
    authors: record.authors,
    url: record.url,
  }
  if (record.arxivId !== null) value.arxiv_id = record.arxivId
  if (record.doi !== null) value.doi = record.doi
  if (record.year !== null) value.year = record.year
  if (record.venue !== null) value.venue = record.venue
  if (record.citations !== null) value.citations = record.citations
  if (record.abstract !== null) value.abstract = truncate(record.abstract, abstractChars)
  if (record.pdfUrl !== null) value.pdf_url = record.pdfUrl
  return value
}

/** Human-readable one-paper block for rendered results. */
function renderRecord(value, index, abstractChars) {
  const authors = value.authors.length > 4
    ? `${value.authors.slice(0, 4).join(', ')} et al.`
    : value.authors.join(', ')
  const ids = [
    value.arxiv_id === undefined ? null : `arXiv:${value.arxiv_id}`,
    value.doi === undefined ? null : `doi:${value.doi}`,
    value.citations === undefined ? null : `${value.citations} citations`,
    value.venue,
  ].filter(part => part !== null && part !== undefined).join(' · ')
  const lines = [
    `[${index}] ${value.title}${value.year === undefined ? '' : ` (${value.year})`}${authors === '' ? '' : ` — ${authors}`}`,
  ]
  if (ids !== '') lines.push(`    ${ids}`)
  if (value.url !== '') lines.push(`    ${value.url}`)
  if (value.abstract !== undefined) lines.push(`    ${truncate(value.abstract, abstractChars)}`)
  return lines.join('\n')
}

/** Whether an id string looks like a DOI. */
function looksLikeDoi(id) {
  return /^10\.\d{4,9}\//.test(id.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, ''))
}

/** Bare DOI from a possibly-URL-form id. */
function bareDoi(id) {
  return id.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
}

/** Whether an id string looks like an arXiv id (new or old style). */
function looksLikeArxiv(id) {
  const bare = id.replace(/^arxiv:/i, '').replace(/^https?:\/\/arxiv\.org\/(?:abs|pdf)\//i, '')
  return /^\d{4}\.\d{4,5}(v\d+)?$/.test(bare) || /^[a-z-]+(\.[A-Z]{2})?\/\d{7}(v\d+)?$/.test(bare)
}

/** Bare arXiv id from arXiv:/URL forms. */
function bareArxiv(id) {
  return id.replace(/^arxiv:/i, '').replace(/^https?:\/\/arxiv\.org\/(?:abs|pdf)\//i, '').replace(/\.pdf$/i, '')
}

const RESULT_ITEM_SCHEMA = {
  type: 'object',
  description: 'One paper.',
  properties: {
    source: { type: 'string' },
    id: { type: 'string', description: 'Source-native id (versioned arXiv id, OpenAlex W-id, or S2 paper id).' },
    arxiv_id: { type: 'string', description: 'Bare arXiv id without version, when known.' },
    doi: { type: 'string', description: 'Bare DOI, when known.' },
    title: { type: 'string' },
    authors: { type: 'array', items: { type: 'string' } },
    year: { type: 'integer' },
    venue: { type: 'string' },
    citations: { type: 'integer' },
    abstract: { type: 'string' },
    url: { type: 'string' },
    pdf_url: { type: 'string' },
  },
  required: ['source', 'id', 'title', 'authors', 'url'],
}

const SECTION_TEXT = [
  'Literature tools: use `paper_search` to ground any claim about prior work, `paper_get` to pull one paper\'s',
  'full metadata by arXiv id or DOI, `paper_citations` to walk the citation graph from a seed paper (citing =',
  'follow-ups, referenced = its related work), and `paper_bibtex` to produce reference entries. Source guide:',
  '`arxiv` for CS/ML/physics preprints (relevance or date sort), `openalex` for cross-disciplinary coverage,',
  'venues, and citation counts, `semantic-scholar` as an alternative (keyless pool; may rate-limit). Record the',
  'arXiv id or DOI of every paper you rely on — downstream citation checks require them.',
].join(' ')

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ mailto?: string, maxResultsCap?: number, abstractChars?: number, timeoutMs?: number }} [config]
 */
export function apply(ctx, config = {}) {
  const maxResultsCap = config.maxResultsCap ?? 25
  const abstractChars = config.abstractChars ?? 800
  const timeoutMs = config.timeoutMs ?? 30_000
  const mailto = config.mailto

  ctx.systemPrompt.section({ name: 'research:papers', order: 120, text: SECTION_TEXT })

  ctx.tools.register({
    name: 'paper_search',
    description: 'Search the scholarly literature (arXiv, OpenAlex, or Semantic Scholar) and return papers with ids, '
      + 'authors, year, venue, citation counts, abstract, and PDF links. Use this before making claims about prior work. '
      + 'Plain terms are combined with AND; arXiv expert syntax (ti:, au:, abs:, cat:, AND/OR) passes through.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search terms, or arXiv expert query syntax.' },
        source: { type: 'string', enum: SOURCES, description: 'Which index to search. Default arxiv.' },
        max_results: { type: 'integer', description: 'How many results to return (1-25, default 10).' },
        sort: { type: 'string', enum: ['relevance', 'date'], description: 'arXiv only: relevance (default) or newest first.' },
      },
      required: ['query'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          source: { type: 'string' },
          query: { type: 'string' },
          count: { type: 'integer' },
          results: { type: 'array', items: RESULT_ITEM_SCHEMA },
        },
        required: ['source', 'query', 'count', 'results'],
      },
      render: (_args, value) => {
        if (value.count === 0) return textBlock(`No results from ${value.source} for "${value.query}".`)
        const body = value.results
          .map((record, index) => renderRecord(record, index + 1, 400))
          .join('\n\n')
        return textBlock(`${value.count} result${value.count === 1 ? '' : 's'} from ${value.source} for "${value.query}"\n\n${body}`)
      },
    },
    isConcurrencySafe: () => true,
    presentCall(args) {
      if (typeof args !== 'object' || args === null || typeof args.query !== 'string') return undefined
      return { card: 'generic', kind: 'search', title: `paper_search: ${args.query}` }
    },
    async execute(args, exec) {
      const record = requireArgs(args, ['query'], 'paper_search')
      const query = String(record.query)
      const source = record.source === undefined ? 'arxiv' : String(record.source)
      if (!SOURCES.includes(source)) {
        throw new Error(`paper_search: unknown source "${source}" (expected ${SOURCES.join(', ')})`)
      }
      const rawMax = record.max_results === undefined ? 10 : Number(record.max_results)
      const maxResults = Math.min(Math.max(Number.isFinite(rawMax) ? Math.trunc(rawMax) : 10, 1), maxResultsCap)
      const options = { maxResults, signal: exec.signal, timeoutMs, mailto }
      let records
      if (source === 'arxiv') {
        records = await searchArxiv(query, {
          ...options,
          sortBy: record.sort === 'date' ? 'submittedDate' : 'relevance',
        })
      } else if (source === 'openalex') {
        records = await searchOpenAlex(query, options)
      } else {
        records = await searchSemanticScholar(query, options)
      }
      return {
        source,
        query,
        count: records.length,
        results: records.map(item => compactRecord(item, abstractChars)),
      }
    },
  })

  ctx.tools.register({
    name: 'paper_get',
    description: 'Fetch one paper\'s full metadata by arXiv id (e.g. "2401.12345" or "arXiv:2401.12345") or DOI '
      + '(e.g. "10.1038/s41586-024-xxxxx"). Returns title, authors, year, venue, citation count, abstract, and PDF link.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'arXiv id or DOI, bare or as a URL.' },
      },
      required: ['id'],
    },
    output: {
      schema: { ...RESULT_ITEM_SCHEMA, description: 'The resolved paper.' },
      render: (_args, value) => textBlock(renderRecord(value, 1, 4000)),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const record = requireArgs(args, ['id'], 'paper_get')
      const id = String(record.id).trim()
      const options = { signal: exec.signal, timeoutMs, mailto }
      if (looksLikeArxiv(id)) {
        const results = await getArxivByIds([bareArxiv(id)], options)
        if (results.length === 0) throw new Error(`paper_get: arXiv id "${id}" not found`)
        return compactRecord(results[0], 4000)
      }
      if (looksLikeDoi(id)) {
        const result = await getOpenAlexByDoi(bareDoi(id), options)
        if (result === null) throw new Error(`paper_get: DOI "${id}" not found in OpenAlex`)
        return compactRecord(result, 4000)
      }
      throw new Error(`paper_get: "${id}" is neither an arXiv id nor a DOI`)
    },
  })

  ctx.tools.register({
    name: 'paper_bibtex',
    description: 'Resolve BibTeX entries for a list of arXiv ids and/or DOIs. arXiv entries are built from arXiv '
      + 'metadata; DOIs resolve through doi.org/Crossref content negotiation. Returns per-id success plus the '
      + 'concatenated BibTeX ready to paste into a .bib file.',
    parameters: {
      type: 'object',
      properties: {
        ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'arXiv ids and/or DOIs, bare or as URLs.',
        },
      },
      required: ['ids'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          entries: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                ok: { type: 'boolean' },
                bibtex: { type: 'string' },
                error: { type: 'string' },
              },
              required: ['id', 'ok'],
            },
          },
          bibtex: { type: 'string', description: 'All successful entries, concatenated.' },
        },
        required: ['entries', 'bibtex'],
      },
      render: (_args, value) => {
        const failed = value.entries.filter(entry => !entry.ok)
        const header = failed.length === 0
          ? `${value.entries.length} BibTeX entr${value.entries.length === 1 ? 'y' : 'ies'} resolved.`
          : `${value.entries.length - failed.length}/${value.entries.length} resolved; failed: ${failed.map(entry => `${entry.id} (${entry.error})`).join('; ')}.`
        return textBlock(value.bibtex === '' ? header : `${header}\n\n${value.bibtex}`)
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const record = requireArgs(args, ['ids'], 'paper_bibtex')
      if (!Array.isArray(record.ids) || record.ids.length === 0) {
        throw new Error('paper_bibtex: "ids" must be a non-empty array of arXiv ids or DOIs')
      }
      if (record.ids.length > 50) throw new Error('paper_bibtex: at most 50 ids per call')
      const options = { signal: exec.signal, timeoutMs }
      const entries = await mapLimit(record.ids, 4, async (rawId) => {
        const id = String(rawId).trim()
        try {
          if (looksLikeArxiv(id)) {
            const results = await getArxivByIds([bareArxiv(id)], options)
            if (results.length === 0) throw new Error('arXiv id not found')
            return { id, ok: true, bibtex: bibtexFromArxivRecord(results[0]) }
          }
          if (looksLikeDoi(id)) {
            return { id, ok: true, bibtex: await bibtexFromDoi(bareDoi(id), options) }
          }
          throw new Error('neither an arXiv id nor a DOI')
        } catch (error) {
          return { id, ok: false, error: error instanceof Error ? error.message : String(error) }
        }
      })
      return {
        entries,
        bibtex: entries.filter(entry => entry.ok).map(entry => entry.bibtex).join('\n\n'),
      }
    },
  })

  ctx.tools.register({
    name: 'paper_citations',
    description: 'Walk the citation graph of one paper (by arXiv id or DOI) through OpenAlex: '
      + 'direction "citing" returns papers that cite it (most-cited first — find follow-ups and SOTA); '
      + '"referenced" returns the papers it cites (reconstruct its related work). '
      + 'Use this to expand a literature review from a seed paper.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Seed paper: arXiv id or DOI, bare or as a URL.' },
        direction: { type: 'string', enum: ['citing', 'referenced'], description: 'citing (default): who cites it; referenced: what it cites.' },
        max_results: { type: 'integer', description: 'How many papers to return (1-50, default 20).' },
      },
      required: ['id'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          seed: { type: 'string', description: 'The resolved seed paper title.' },
          direction: { type: 'string', enum: ['citing', 'referenced'] },
          total: { type: 'integer', description: 'Total edges known to OpenAlex (may exceed count).' },
          count: { type: 'integer' },
          results: { type: 'array', items: RESULT_ITEM_SCHEMA },
        },
        required: ['seed', 'direction', 'total', 'count', 'results'],
      },
      render: (_args, value) => {
        const kind = value.direction === 'citing' ? 'papers citing' : 'papers referenced by'
        if (value.count === 0) return textBlock(`No ${kind} "${value.seed}" found in OpenAlex.`)
        const body = value.results.map((record, index) => renderRecord(record, index + 1, 240)).join('\n\n')
        return textBlock(`${value.count} of ${value.total} ${kind} "${value.seed}"\n\n${body}`)
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const record = requireArgs(args, ['id'], 'paper_citations')
      const id = String(record.id).trim()
      const direction = record.direction === undefined ? 'citing' : String(record.direction)
      if (direction !== 'citing' && direction !== 'referenced') {
        throw new Error(`paper_citations: unknown direction "${direction}" (expected citing or referenced)`)
      }
      const rawMax = record.max_results === undefined ? 20 : Number(record.max_results)
      const maxResults = Math.min(Math.max(Number.isFinite(rawMax) ? Math.trunc(rawMax) : 20, 1), 50)
      const options = { signal: exec.signal, timeoutMs, mailto }

      let ref
      if (looksLikeArxiv(id)) ref = { arxivId: stripArxivVersion(bareArxiv(id)) }
      else if (looksLikeDoi(id)) ref = { doi: bareDoi(id) }
      else throw new Error(`paper_citations: "${id}" is neither an arXiv id nor a DOI`)

      const work = await resolveOpenAlexWork(ref, options)
      if (work === null) {
        throw new Error(`paper_citations: OpenAlex does not know "${id}"`
          + (ref.arxivId === undefined ? '' : ' (very recent arXiv papers may not be indexed yet)'))
      }
      const seed = typeof work.display_name === 'string' ? work.display_name : id
      const workId = typeof work.id === 'string' ? work.id.replace('https://openalex.org/', '') : ''

      if (direction === 'citing') {
        const results = await getOpenAlexCiting(workId, { ...options, maxResults })
        return {
          seed,
          direction,
          total: typeof work.cited_by_count === 'number' ? work.cited_by_count : results.length,
          count: results.length,
          results: results.map(item => compactRecord(item, 240)),
        }
      }
      const referenced = Array.isArray(work.referenced_works)
        ? work.referenced_works.map(String).map(url => url.replace('https://openalex.org/', ''))
        : []
      const results = await getOpenAlexBatch(referenced.slice(0, maxResults), options)
      results.sort((a, b) => (b.citations ?? 0) - (a.citations ?? 0))
      return {
        seed,
        direction,
        total: referenced.length,
        count: results.length,
        results: results.map(item => compactRecord(item, 240)),
      }
    },
  })
}
