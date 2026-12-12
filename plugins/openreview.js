/**
 * dsh-research openreview plugin: `openreview_search` queries OpenReview's
 * public search API across both API generations. Two scopes:
 *   - papers: find submissions; the venue label carries the outcome
 *     ("ICLR 2021 Oral", "NeurIPS 2023 Poster", "Submitted to ..."), so this
 *     answers "did it get in, and at what tier".
 *   - discussions: full-text search over official reviews, rebuttals, and
 *     comments (with ratings when present) — useful for rebuttal preparation
 *     and for how reviewers discuss a topic.
 *
 * Deliberately absent: fetching one paper's complete review thread. The
 * anonymous `notes?forum=` endpoints sit behind an anti-bot challenge
 * (HTTP 403 ChallengeRequiredError), so that needs authenticated access;
 * shipping a tool that always fails would be worse than not shipping it.
 *
 * Config:
 *   timeoutMs  per-request budget (default 30000)
 */

import { textBlock, truncate, requireArgs, httpJson } from './lib/util.js'

export const name = 'dsh-research-openreview'
export const inject = ['tools']

const V1 = 'https://api.openreview.net'
const V2 = 'https://api2.openreview.net'

/** Read one content field across API generations (v2 wraps values in {value}). */
function cv(content, key) {
  const raw = content?.[key]
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && 'value' in raw) return raw.value
  return raw
}

/** First invitation string of a note across API generations. */
function invitationOf(note) {
  if (typeof note.invitation === 'string') return note.invitation
  if (Array.isArray(note.invitations) && typeof note.invitations[0] === 'string') return note.invitations[0]
  return ''
}

/** Reply kind from its invitation. */
function replyKind(invitation) {
  if (/Official_Review|\/-\/Review$/i.test(invitation)) return 'review'
  if (/Meta_Review/i.test(invitation)) return 'meta-review'
  if (/Decision/i.test(invitation)) return 'decision'
  if (/Rebuttal/i.test(invitation)) return 'rebuttal'
  return 'comment'
}

/** Map one search hit to the paper row. */
function paperRow(note) {
  const content = note.content ?? {}
  const authors = cv(content, 'authors')
  const year = typeof note.cdate === 'number' ? new Date(note.cdate).getUTCFullYear() : undefined
  return {
    forum: String(note.forum ?? note.id ?? ''),
    title: String(cv(content, 'title') ?? '(untitled)'),
    ...cv(content, 'venue') === undefined ? {} : { venue: String(cv(content, 'venue')) },
    ...Array.isArray(authors) ? { authors: authors.map(String) } : {},
    ...year === undefined ? {} : { year },
    url: `https://openreview.net/forum?id=${String(note.forum ?? note.id ?? '')}`,
  }
}

/** Map one reply hit to the discussion row. */
function discussionRow(note) {
  const content = note.content ?? {}
  const invitation = invitationOf(note)
  const rating = cv(content, 'rating') ?? cv(content, 'recommendation')
  const excerptSource = ['comment', 'review', 'summary', 'metareview', 'decision', 'strengths', 'weaknesses']
    .map(key => cv(content, key))
    .find(value => typeof value === 'string' && value.trim() !== '')
  return {
    kind: replyKind(invitation),
    forum: String(note.forum ?? ''),
    ...cv(content, 'title') === undefined ? {} : { title: String(cv(content, 'title')) },
    venue: invitation.split('/')[0] ?? '',
    ...rating === undefined || rating === null ? {} : { rating: String(rating) },
    ...excerptSource === undefined ? {} : { excerpt: truncate(String(excerptSource).replace(/\s+/g, ' ').trim(), 400) },
    url: `https://openreview.net/forum?id=${String(note.forum ?? '')}${note.id === undefined ? '' : `&noteId=${String(note.id)}`}`,
  }
}

// An unavailable index is not evidence of an empty search.
async function searchOne(base, params, options) {
  const body = await httpJson(`${base}/notes/search?${params}`, options)
  if (!Array.isArray(body?.notes)) throw new Error('Unexpected OpenReview response')
  return body.notes
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ timeoutMs?: number }} [config]
 */
export function apply(ctx, config = {}) {
  const timeoutMs = config.timeoutMs ?? 30_000

  ctx.tools.register({
    name: 'openreview_search',
    description: 'Search OpenReview (ICLR/NeurIPS/ICML and other venues). scope "papers" (default) finds '
      + 'submissions — the venue label carries the outcome, e.g. "ICLR 2021 Oral" or "Submitted to ICLR 2024". '
      + 'scope "discussions" full-text-searches official reviews, rebuttals, and comments (ratings included when '
      + 'present) — use it to see how reviewers discuss a topic or to prepare a rebuttal. Fetching one paper\'s '
      + 'complete review thread anonymously is blocked upstream; work from these search results instead.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Full-text search terms (paper title works well for papers scope).' },
        scope: { type: 'string', enum: ['papers', 'discussions'], description: 'papers (default) or discussions.' },
        limit: { type: 'integer', description: 'Max results (1-25, default 10).' },
      },
      required: ['query'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['papers', 'discussions'] },
          query: { type: 'string' },
          unavailable: { type: 'array', items: { type: 'string' } },
          count: { type: 'integer' },
          results: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                kind: { type: 'string', description: 'discussions scope: review | meta-review | decision | rebuttal | comment.' },
                forum: { type: 'string' },
                title: { type: 'string' },
                venue: { type: 'string' },
                authors: { type: 'array', items: { type: 'string' } },
                year: { type: 'integer' },
                rating: { type: 'string' },
                excerpt: { type: 'string' },
                url: { type: 'string' },
              },
              required: ['forum', 'url'],
            },
          },
        },
        required: ['scope', 'query', 'count', 'results', 'unavailable'],
      },
      render: (_args, value) => {
        const warning = value.unavailable?.length
          ? 'Partial results: OpenReview ' + value.unavailable.join(', ') + ' unavailable. Retry before concluding no match.\n' : ''
        if (value.count === 0) return textBlock(warning + `No OpenReview ${value.scope} match "${value.query}".`)
        const rows = value.results.map((row, index) => {
          if (value.scope === 'papers') {
            const authors = row.authors === undefined ? '' : ` — ${row.authors.slice(0, 4).join(', ')}${row.authors.length > 4 ? ' et al.' : ''}`
            return `[${index + 1}] ${row.title ?? '(untitled)'}${authors}\n    ${row.venue ?? 'venue unknown'} · ${row.url}`
          }
          return `[${index + 1}] ${row.kind}${row.rating === undefined ? '' : ` · rating: ${row.rating}`} · ${row.venue}\n    ${row.url}`
            + `${row.excerpt === undefined ? '' : `\n    ${row.excerpt}`}`
        })
        return textBlock(warning + `${value.count} OpenReview ${value.scope} for "${value.query}"\n\n${rows.join('\n\n')}`)
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const input = requireArgs(args, ['query'], 'openreview_search')
      const query = String(input.query)
      const scope = input.scope === undefined ? 'papers' : String(input.scope)
      if (scope !== 'papers' && scope !== 'discussions') {
        throw new Error(`openreview_search: unknown scope "${scope}" (expected papers or discussions)`)
      }
      const rawLimit = input.limit === undefined ? 10 : Number(input.limit)
      const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 10, 1), 25)
      const options = { signal: exec.signal, timeoutMs }

      const source = scope === 'papers' ? 'forum' : 'reply'
      const paramsV1 = new URLSearchParams({ term: query, limit: String(limit), content: 'all', group: 'all', source })
      const paramsV2 = new URLSearchParams({ term: query, limit: String(limit), source })
      const requests = await Promise.allSettled([
        searchOne(V2, paramsV2, options),
        searchOne(V1, paramsV1, options),
      ])

      exec.signal.throwIfAborted()
      const unavailable = ['v2', 'v1'].filter((_, i) => requests[i].status === 'rejected')
      if (unavailable.length === 2) throw new Error('OpenReview v2 and v1 are unavailable; retry later')
      const [v2Notes, v1Notes] = requests.map(request => request.status === 'fulfilled' ? request.value : [])

      // Interleave the two API generations instead of exhausting one first:
      // v1 carries pre-2024 venue submissions (with outcome-bearing labels)
      // while v2 search pads with dblp/CoRR mirror notes — v2-first
      // concatenation buries the actual conference hits.
      const interleaved = []
      for (let index = 0; index < Math.max(v1Notes.length, v2Notes.length); index += 1) {
        if (index < v1Notes.length) interleaved.push(v1Notes[index])
        if (index < v2Notes.length) interleaved.push(v2Notes[index])
      }
      const seen = new Set()
      const results = []
      for (const note of interleaved) {
        const row = scope === 'papers' ? paperRow(note) : discussionRow(note)
        const key = scope === 'papers' ? row.forum : `${row.forum}:${row.url}`
        if (key === '' || seen.has(key)) continue
        seen.add(key)
        results.push(row)
        if (results.length >= limit) break
      }
      return { scope, query, count: results.length, results, unavailable }
    },
  })
}
