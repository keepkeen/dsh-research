/**
 * dsh-research citation guard: an anti-fabrication gate for citations.
 *
 * Two coupled pieces:
 *  - `verify_citations` tool — checks arXiv ids against the arXiv API and
 *    DOIs against OpenAlex, reports verified / missing / unverifiable, and
 *    remembers every ATTEMPTED id in a process-wide cache (identifier
 *    existence is a global fact, not session state).
 *  - a `tools/pre-execute` waterfall listener — when the model writes or
 *    edits a document file (.md/.tex/.bib/...), any citation id in the new
 *    content that was never run through `verify_citations` denies the call
 *    with instructions to verify first. Attempted-but-unresolvable ids pass:
 *    the rule is "you must have checked", not "the network must agree".
 *
 * Registered from the research preset's scope, the listener only sees that
 * preset's sessions (scope-filtered dispatch).
 *
 * Config:
 *   enforce       gate document writes (default true; the tool and prompt
 *                 section register regardless)
 *   extensions    file extensions treated as documents
 *                 (default .md .tex .bib .rst .txt)
 *   timeoutMs     per-request network budget for verification (default 30000)
 */

import { extname } from 'node:path'
import { textBlock, requireArgs, mapLimit } from './lib/util.js'
import { extractCitationIds, getArxivByIds, getOpenAlexByDoi, stripArxivVersion, citationKey } from './lib/sources.js'

export const name = 'dsh-research-citation-guard'
export const inject = ['tools', 'systemPrompt']

/** Process-wide verification memory: citationKey → { status, title? }. */
const attempted = new Map()

/** Exposed for tests: reset the process-wide verification memory. */
export function resetVerificationCache() {
  attempted.clear()
}

const DEFAULT_EXTENSIONS = ['.md', '.tex', '.bib', '.rst', '.txt']

/** The document content one guarded tool call is about to write, or null. */
function pendingDocumentWrite(toolName, args, extensions) {
  if (typeof args !== 'object' || args === null) return null
  const record = /** @type {Record<string, unknown>} */ (args)
  let path
  let content
  if (toolName === 'write' && typeof record.file_path === 'string') {
    path = record.file_path
    content = typeof record.content === 'string' ? record.content : ''
  } else if (toolName === 'edit' && typeof record.file_path === 'string') {
    path = record.file_path
    content = typeof record.new_string === 'string' ? record.new_string : ''
  } else if (toolName === 'str_replace_editor' && typeof record.path === 'string') {
    path = record.path
    content = [record.file_text, record.new_str].filter(part => typeof part === 'string').join('\n')
  } else {
    return null
  }
  if (!extensions.includes(extname(path).toLowerCase())) return null
  return { path, content }
}

/** Citation ids in `text` that were never run through verify_citations. */
export function unattemptedIds(text) {
  const ids = extractCitationIds(text)
  const missing = []
  for (const id of ids.arxiv) {
    if (!attempted.has(citationKey('arxiv', id))) missing.push(`arXiv:${stripArxivVersion(id)}`)
  }
  for (const doi of ids.dois) {
    if (!attempted.has(citationKey('doi', doi))) missing.push(doi)
  }
  return missing
}

const SECTION_TEXT = [
  'Citation discipline: never invent references. Every paper you cite must carry its arXiv id or DOI, obtained',
  'from paper_search/paper_get — not from memory. Before writing citations into a document, run',
  '`verify_citations` on the ids; writes containing unchecked ids are rejected. Do not cite an id the check',
  'reported missing — find the correct one or drop the claim. When a statement has no source, say so explicitly',
  'instead of citing something plausible.',
].join(' ')

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ enforce?: boolean, extensions?: string[], timeoutMs?: number }} [config]
 */
export function apply(ctx, config = {}) {
  const enforce = config.enforce ?? true
  const extensions = (config.extensions ?? DEFAULT_EXTENSIONS).map(ext => ext.toLowerCase())
  const timeoutMs = config.timeoutMs ?? 30_000

  ctx.systemPrompt.section({ name: 'research:citations', order: 122, text: SECTION_TEXT })

  ctx.tools.register({
    name: 'verify_citations',
    description: 'Verify that citation identifiers really exist: arXiv ids are checked against the arXiv API, DOIs '
      + 'against OpenAlex. Pass ids directly and/or free text (Markdown/LaTeX/BibTeX) to scan. Returns '
      + 'verified/missing/unverifiable per id with the resolved title. Run this before writing citations into a '
      + 'document — document writes containing unchecked ids are rejected.',
    parameters: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: 'arXiv ids and/or DOIs.' },
        text: { type: 'string', description: 'Text to scan for arXiv ids and DOIs (all found ids are verified).' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          checked: { type: 'integer' },
          verified: { type: 'integer' },
          missing: { type: 'array', items: { type: 'string' } },
          unverifiable: { type: 'array', items: { type: 'string' } },
          results: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                kind: { type: 'string', enum: ['arxiv', 'doi'] },
                status: { type: 'string', enum: ['verified', 'missing', 'unverifiable'] },
                title: { type: 'string' },
                note: { type: 'string' },
              },
              required: ['id', 'kind', 'status'],
            },
          },
        },
        required: ['checked', 'verified', 'missing', 'unverifiable', 'results'],
      },
      render: (_args, value) => {
        if (value.checked === 0) return textBlock('No citation identifiers found to verify.')
        const lines = value.results.map((result) => {
          const mark = result.status === 'verified' ? 'OK ' : (result.status === 'missing' ? 'MISSING ' : 'UNVERIFIABLE ')
          return `${mark}${result.kind === 'arxiv' ? 'arXiv:' : ''}${result.id}${result.title === undefined ? '' : ` — ${result.title}`}${result.note === undefined ? '' : ` (${result.note})`}`
        })
        const summary = `${value.verified}/${value.checked} verified`
          + (value.missing.length > 0 ? `; MISSING (do not cite): ${value.missing.join(', ')}` : '')
          + (value.unverifiable.length > 0 ? `; unverifiable now (network): ${value.unverifiable.join(', ')}` : '')
        return textBlock(`${summary}\n\n${lines.join('\n')}`)
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const input = requireArgs(args ?? {}, [], 'verify_citations')
      const arxivIds = new Map()
      const dois = new Map()
      const fromText = typeof input.text === 'string' ? extractCitationIds(input.text) : { arxiv: [], dois: [] }
      for (const id of fromText.arxiv) arxivIds.set(citationKey('arxiv', id), stripArxivVersion(id))
      for (const doi of fromText.dois) dois.set(citationKey('doi', doi), doi)
      if (input.ids !== undefined) {
        if (!Array.isArray(input.ids)) throw new Error('verify_citations: "ids" must be an array of strings')
        for (const rawId of input.ids) {
          const id = String(rawId).trim().replace(/^arxiv:/i, '').replace(/^https?:\/\/arxiv\.org\/(?:abs|pdf)\//i, '')
          const bareDoi = id.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
          if (/^\d{4}\.\d{4,5}(v\d+)?$/.test(id) || /^[a-z-]+(\.[A-Z]{2})?\/\d{7}(v\d+)?$/.test(id)) {
            arxivIds.set(citationKey('arxiv', id), stripArxivVersion(id))
          } else if (/^10\.\d{4,9}\//.test(bareDoi)) {
            dois.set(citationKey('doi', bareDoi), bareDoi)
          } else {
            dois.set(citationKey('doi', id), id) // let verification report it missing
          }
        }
      }
      if (arxivIds.size + dois.size > 100) throw new Error('verify_citations: at most 100 ids per call')

      const results = []
      const options = { signal: exec.signal, timeoutMs }

      if (arxivIds.size > 0) {
        try {
          const found = await getArxivByIds([...arxivIds.values()], options)
          const byId = new Map(found.map(record => [record.arxivId.toLowerCase(), record]))
          for (const [key, id] of arxivIds) {
            const record = byId.get(id.toLowerCase())
            const status = record === undefined ? 'missing' : 'verified'
            attempted.set(key, { status, ...record === undefined ? {} : { title: record.title } })
            results.push({ id, kind: 'arxiv', status, ...record === undefined ? {} : { title: record.title } })
          }
        } catch (error) {
          const note = error instanceof Error ? error.message : String(error)
          for (const [key, id] of arxivIds) {
            attempted.set(key, { status: 'unverifiable' })
            results.push({ id, kind: 'arxiv', status: 'unverifiable', note })
          }
        }
      }

      const doiResults = await mapLimit([...dois], 4, async ([key, doi]) => {
        if (!/^10\.\d{4,9}\//.test(doi)) {
          attempted.set(key, { status: 'missing' })
          return { id: doi, kind: 'doi', status: 'missing', note: 'not a valid arXiv id or DOI' }
        }
        try {
          const record = await getOpenAlexByDoi(doi, options)
          const status = record === null ? 'missing' : 'verified'
          attempted.set(key, { status, ...record === null ? {} : { title: record.title } })
          return { id: doi, kind: 'doi', status, ...record === null ? {} : { title: record.title } }
        } catch (error) {
          attempted.set(key, { status: 'unverifiable' })
          return { id: doi, kind: 'doi', status: 'unverifiable', note: error instanceof Error ? error.message : String(error) }
        }
      })
      results.push(...doiResults)

      return {
        checked: results.length,
        verified: results.filter(result => result.status === 'verified').length,
        missing: results.filter(result => result.status === 'missing').map(result => result.id),
        unverifiable: results.filter(result => result.status === 'unverifiable').map(result => result.id),
        results,
      }
    },
  })

  if (enforce) {
    ctx.on('tools/pre-execute', async (exec, next) => {
      const pending = pendingDocumentWrite(exec.name, exec.arguments, extensions)
      if (pending === null) return next()
      const unchecked = unattemptedIds(pending.content)
      if (unchecked.length === 0) return next()
      return {
        kind: 'deny',
        reason: `this write adds citation ids that were never verified: ${unchecked.join(', ')}. `
          + `Call verify_citations({"ids": [${unchecked.map(id => JSON.stringify(id.replace(/^arXiv:/, ''))).join(', ')}]}) first, `
          + 'fix or drop any MISSING id, then retry the write.',
      }
    })
  }
}
