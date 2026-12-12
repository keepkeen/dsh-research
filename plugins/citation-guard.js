/**
 * Citation discipline for DSH document tools. This checks identifier existence,
 * not the claim, bibliography metadata, or files written via other channels.
 */
import { extname } from 'node:path'
import { textBlock, requireArgs, mapLimit } from './lib/util.js'
import {
  extractCitationIds, getArxivByIds, getOpenAlexByDoi, citationKey, stripArxivVersion,
  looksLikeArxiv, looksLikeDoi, bareArxiv, bareDoi,
} from './lib/sources.js'
import { pendingDocumentWrites } from './lib/document-writes.js'

export const name = 'dsh-research-citation-guard'
export const inject = ['tools', 'systemPrompt']

const DEFAULT_EXTENSIONS = ['.md', '.tex', '.bib', '.rst', '.txt', '.mdx', '.qmd', '.typ']
const LIMIT = 100
const MEMORY_LIMIT = 4096

function collect(text, refs) {
  const { arxiv, dois } = extractCitationIds(text)
  for (const id of arxiv) refs.set(citationKey('arxiv', id), { kind: 'arxiv', id })
  for (const id of dois) refs.set(citationKey('doi', id), { kind: 'doi', id })
}

function parseInput(args) {
  const input = requireArgs(args ?? {}, [], 'verify_citations')
  const refs = new Map()
  if (input.text !== undefined) {
    if (typeof input.text !== 'string') throw new Error('verify_citations: "text" must be a string')
    collect(input.text, refs)
  }
  if (input.ids !== undefined) {
    if (!Array.isArray(input.ids) || input.ids.some(id => typeof id !== 'string' || !id.trim())) {
      throw new Error('verify_citations: "ids" must be an array of nonempty strings')
    }
    for (const raw of input.ids) {
      const kind = looksLikeArxiv(raw) ? 'arxiv' : looksLikeDoi(raw) ? 'doi' : 'invalid'
      const id = kind === 'arxiv' ? bareArxiv(raw) : kind === 'doi' ? bareDoi(raw) : raw.trim()
      refs.set(citationKey(kind, id), { kind, id })
    }
  }
  if (refs.size > LIMIT) throw new Error('verify_citations: at most 100 ids per call')
  return [...refs.values()]
}

function unavailable(ref, error) {
  // Don't pass arbitrary remote error bodies to the model as instructions.
  const note = error?.status ? 'HTTP ' + error.status : 'request failed or response incomplete/mismatched'
  return { ...ref, status: 'unverifiable', note }
}

async function checkArxiv(refs, options) {
  if (!refs.length) return []
  try {
    const records = await getArxivByIds(refs.map(ref => ref.id), options)
    return refs.map(ref => {
      const wanted = ref.id.toLowerCase()
      const record = records.find(item => [item.id.toLowerCase(), item.arxivId.toLowerCase()].includes(wanted))
      if (record) return { ...ref, status: 'verified', title: record.title }
      if (records.some(item => item.arxivId.toLowerCase() === stripArxivVersion(wanted))) {
        return { ...ref, status: 'unverifiable', note: 'arXiv returned a different revision' }
      }
      return { ...ref, status: 'missing', note: 'not found in the arXiv response' }
    })
  } catch (error) {
    return refs.map(ref => unavailable(ref, error))
  }
}

async function checkDoi(ref, options) {
  if (options.signal.aborted) return unavailable(ref)
  try {
    const record = await getOpenAlexByDoi(ref.id, options)
    if (!record) return { ...ref, status: 'missing', note: 'not indexed by OpenAlex (404); check the publisher' }
    return { ...ref, status: 'verified', title: record.title }
  } catch (error) {
    return unavailable(ref, error)
  }
}

function label(ref) {
  return (ref.kind === 'arxiv' ? 'arXiv:' : '') + ref.id
}

function render(_args, value) {
  if (!value.checked) return textBlock('No recognized identifiers. This is not evidence for any claim.')
  const lines = value.results.map(ref => {
    const mark = ref.status === 'verified' ? 'ID FOUND' : ref.status.toUpperCase()
    return mark + ' ' + label(ref) + (ref.title ? ' — ' + ref.title : '') + (ref.note ? ' (' + ref.note + ')' : '')
  })
  return textBlock(value.verified + '/' + value.checked + ' identifiers found. '
    + 'Existence only: check titles and read the paper for claim support. Do not cite unresolved IDs as evidence.\n\n'
    + lines.join('\n'))
}

const idList = { type: 'array', items: { type: 'string' } }
const schema = {
  type: 'object',
  properties: {
    scope: { type: 'string', enum: ['identifier-existence'] },
    checked: { type: 'integer' },
    verified: { type: 'integer' },
    missing: idList, unverifiable: idList, invalid: idList,
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          kind: { type: 'string', enum: ['arxiv', 'doi', 'invalid'] },
          status: { type: 'string', enum: ['verified', 'missing', 'unverifiable', 'invalid'] },
          title: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['id', 'kind', 'status'],
      },
    },
  },
  required: ['scope', 'checked', 'verified', 'missing', 'unverifiable', 'invalid', 'results'],
}

async function verify(refs, memory, options) {
  options.signal.throwIfAborted()
  // Invalidate old positives during a refresh. If requests overlap, only the
  // newest request may publish its result. A failed retry cannot turn a
  // known negative into a draft exception.
  const pending = new Map()
  for (const ref of refs) {
    if (ref.kind === 'invalid') continue
    const key = citationKey(ref.kind, ref.id)
    const start = { status: memory.get(key)?.status === 'missing' ? 'missing' : 'unchecked' }
    pending.set(key, start)
    memory.delete(key)
    memory.set(key, start)
    if (memory.size > MEMORY_LIMIT) memory.delete(memory.keys().next().value)
  }
  const [arxiv, dois] = await Promise.all([
    checkArxiv(refs.filter(ref => ref.kind === 'arxiv'), options),
    mapLimit(refs.filter(ref => ref.kind === 'doi'), 4, ref => checkDoi(ref, options)),
  ])
  options.signal.throwIfAborted()
  const invalid = refs.filter(ref => ref.kind === 'invalid').map(ref => ({
    ...ref, status: 'invalid', note: 'not a recognized arXiv id or DOI; not sent to a provider',
  }))
  const results = [...arxiv, ...dois, ...invalid]
  for (const ref of results) {
    if (ref.kind === 'invalid') continue
    const key = citationKey(ref.kind, ref.id)
    const start = pending.get(key)
    if (memory.get(key) !== start) continue
    if (start.status === 'missing' && ref.status === 'unverifiable') {
      ref.note += '; previous source miss still blocks this ID'
      continue
    }
    memory.set(key, { status: ref.status })
  }
  const ids = status => results.filter(ref => ref.status === status).map(ref => ref.id)
  return {
    scope: 'identifier-existence', checked: results.length, verified: ids('verified').length,
    missing: ids('missing'), unverifiable: ids('unverifiable'), invalid: ids('invalid'), results,
  }
}

function inspect(exec, extensions, memory) {
  const refs = new Map()
  for (const { path, content } of pendingDocumentWrites(exec.name, exec.arguments)) {
    if (extensions.has(extname(path).toLowerCase())) collect(content, refs)
  }
  const failures = { unchecked: [], missing: [], unverifiable: [] }
  for (const [key, ref] of refs) {
    const status = memory.get(key)?.status ?? 'unchecked'
    if (status !== 'verified') failures[status].push(label(ref))
  }
  return failures
}

function list(ids) {
  const shown = ids.slice(0, 10).join(', ')
  return ids.length > 10 ? shown + ' (and ' + (ids.length - 10) + ' more)' : shown
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ enforce?: boolean, mode?: 'strict' | 'draft', extensions?: string[], timeoutMs?: number }} [config]
 */
export function apply(ctx, config = {}) {
  const mode = config.mode ?? 'strict'
  if (!['strict', 'draft'].includes(mode)) throw new Error('citation-guard: mode must be strict or draft')
  const enforce = config.enforce ?? true
  if (typeof enforce !== 'boolean') throw new Error('citation-guard: enforce must be boolean')
  const configured = config.extensions ?? DEFAULT_EXTENSIONS
  if (!Array.isArray(configured) || !configured.length
      || configured.some(ext => typeof ext !== 'string' || !/^\.[a-z0-9]+$/i.test(ext))) {
    throw new Error('citation-guard: extensions must be nonempty, e.g. [".md", ".tex"]')
  }
  const extensions = new Set(configured.map(ext => ext.toLowerCase()))
  const timeoutMs = config.timeoutMs ?? 30_000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error('citation-guard: invalid timeoutMs')
  }

  // New agent, new evidence. Never share authorization across users, child
  // agents, or preset generations. Headless callers may omit an agent.
  const byAgent = new WeakMap()
  const anonymous = new Map()
  function memoryFor(exec) {
    if (!exec.agent) return anonymous
    if (!byAgent.has(exec.agent)) byAgent.set(exec.agent, new Map())
    return byAgent.get(exec.agent)
  }

  const policy = !enforce ? 'Advisory only: no write gate is installed.'
    : mode === 'strict' ? 'Strict: every detected identifier in a document mutation must be verified.'
      : 'Draft: only unverifiable IDs may pass with a warning after a check. Never submit those drafts.'
  ctx.systemPrompt.section({
    name: 'research:citations', order: 122,
    text: 'Use paper_search/paper_get and verify_citations before writing citations. '
      + 'Do not cite missing IDs. Read the original work before attributing a claim; identifiers prove existence only. '
      + 'You may discuss failures and read documents without citing failed IDs as evidence. ' + policy,
  })
  ctx.tools.register({
    name: 'verify_citations',
    description: 'Check up to 100 arXiv ids (exact revision when specified) or DOIs against arXiv/OpenAlex. '
      + 'Missing means absent at the queried source, not proof of fabrication. Retry unverifiable results. '
      + 'Check titles and full text separately. ' + policy,
    parameters: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: 'arXiv ids and/or DOIs.' },
        text: { type: 'string', description: 'Locally scan Markdown, LaTeX or BibTeX; only recognized IDs are queried.' },
      },
    },
    output: { schema, render },
    isConcurrencySafe: () => false,
    execute: async (args, exec) => verify(parseInput(args), memoryFor(exec), { signal: exec.signal, timeoutMs }),
  })
  if (!enforce) return

  const warnings = new WeakMap()
  // DSH runs monotonic guards AFTER extensible approval waterfalls. Other
  // listeners cannot convert a citation failure into permission.
  ctx.tools.guard(exec => {
    const { unchecked, missing, unverifiable } = inspect(exec, extensions, memoryFor(exec))
    const reasons = []
    if (unchecked.length) reasons.push('UNCHECKED: ' + list(unchecked) + '. Run verify_citations first.')
    if (missing.length) reasons.push('MISSING: ' + list(missing) + '. Correct or remove; recheck the corrected ID.')
    if (unverifiable.length && mode === 'strict') {
      reasons.push('UNVERIFIABLE: ' + list(unverifiable) + '. Retry verify_citations or remove these citations.')
    }
    if (reasons.length) return 'Document write denied. ' + reasons.join(' ')
    if (unverifiable.length) {
      warnings.set(exec.arguments, 'DRAFT ONLY — UNVERIFIABLE: ' + list(unverifiable)
        + '. Recheck before citing or submitting; do not treat this write as verification.')
    }
    return undefined
  })

  if (mode === 'draft') {
    ctx.on('tools/post-execute', async (exec, result, next) => {
      const warning = warnings.get(exec.arguments)
      warnings.delete(exec.arguments)
      const decision = await next()
      if (!warning || result.isError || decision.kind !== 'accept') return decision
      ctx.logger?.warn?.(warning)
      // Never replace another plugin's canonical value or approval decision.
      if ('value' in decision) return decision
      return { ...decision, content: [...(decision.content ?? result.content), ...textBlock(warning)] }
    })
  }
}
