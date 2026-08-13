/**
 * dsh-research deadlines plugin: `conf_deadlines` reads one conference's
 * submission deadlines from the community-maintained ccfddl dataset
 * (github.com/ccfddl/ccf-deadlines; the data behind ccfddl.com) and reports
 * upcoming deadlines with days-left plus rank metadata (CCF/CORE/THCPL).
 *
 * The dataset is one YAML file per conference under
 * `conference/<CATEGORY>/<id>.yml`. Files are machine-checked against a
 * schema upstream, so a small purpose-built YAML reader (maps, lists,
 * scalars, comments) is sufficient and keeps this plugin dependency-free.
 *
 * Config:
 *   timeoutMs  per-request budget (default 30000)
 */

import { textBlock, requireArgs, httpText } from './lib/util.js'

export const name = 'dsh-research-deadlines'
export const inject = ['tools']

const RAW_BASE = 'https://raw.githubusercontent.com/ccfddl/ccf-deadlines/main/conference'
const CATEGORIES = ['AI', 'CG', 'CT', 'DB', 'DS', 'HI', 'MX', 'NW', 'SC', 'SE']

/** Common aliases → ccfddl file ids (which are dblp-style). */
const ALIASES = new Map([
  ['neurips', 'nips'],
  ['sp', 'sp'], ['oakland', 'sp'],
  ['usenixsecurity', 'uss'], ['usenix-security', 'uss'],
  ['ccs', 'ccs'],
  ['emnlp', 'emnlp'],
])

/**
 * Parse the subset of YAML the ccfddl conference files use: nested maps and
 * lists by two-space indentation, `- ` list items (inline map start or
 * scalar), `key: value` scalars with optional quotes, comments, and blank
 * lines. Exported for tests.
 * @param {string} text
 * @returns {any}
 */
export function parseSimpleYaml(text) {
  const lines = text.split('\n')
    .map(line => line.replace(/\t/g, '  '))
    .filter(line => line.trim() !== '' && !line.trim().startsWith('#'))

  let position = 0

  const scalar = (raw) => {
    let value = raw.trim()
    const comment = value.match(/^(['"].*['"]|[^#]*?)\s+#.*$/)
    if (comment !== null) value = comment[1].trim()
    if (value === '') return null
    if (/^'.*'$/.test(value)) return value.slice(1, -1).replaceAll("''", "'")
    if (/^".*"$/.test(value)) return value.slice(1, -1)
    if (value === 'null' || value === '~') return null
    if (value === 'true') return true
    if (value === 'false') return false
    if (/^-?\d+$/.test(value)) return Number.parseInt(value, 10)
    if (/^-?\d+\.\d+$/.test(value)) return Number.parseFloat(value)
    return value
  }

  const indentOf = (line) => line.length - line.trimStart().length

  /** Parse a block whose items sit at exactly `indent`. */
  const parseBlock = (indent) => {
    const first = lines[position]
    if (first === undefined || indentOf(first) < indent) return null
    const isList = first.trimStart().startsWith('- ') || first.trim() === '-'
    return isList ? parseList(indent) : parseMap(indent)
  }

  const parseList = (indent) => {
    const items = []
    while (position < lines.length) {
      const line = lines[position]
      const lineIndent = indentOf(line)
      if (lineIndent < indent || !(line.trimStart().startsWith('- ') || line.trim() === '-')) break
      if (lineIndent > indent) throw new Error(`yaml: unexpected indent at "${line.trim()}"`)
      const rest = line.trimStart().slice(1).trim()
      position += 1
      if (rest === '') {
        items.push(parseBlock(indent + 2) ?? null)
      } else if (/^[^:'"]+:( |$)/.test(rest) || /^['"][^'"]*['"]:( |$)/.test(rest)) {
        // Inline map start: re-parse the rest as the first key at indent+2.
        lines.splice(position, 0, `${' '.repeat(indent + 2)}${rest}`)
        items.push(parseMap(indent + 2))
      } else {
        items.push(scalar(rest))
      }
    }
    return items
  }

  const parseMap = (indent) => {
    const map = {}
    while (position < lines.length) {
      const line = lines[position]
      if (indentOf(line) !== indent || line.trimStart().startsWith('- ')) break
      const match = line.trim().match(/^(['"]?)([^:'"]+)\1:\s*(.*)$/)
      if (match === null) break
      const key = match[2].trim()
      const rest = match[3]
      position += 1
      if (rest.trim() === '' || rest.trim().startsWith('#')) {
        map[key] = parseBlock(indent + 2)
      } else {
        map[key] = scalar(rest)
      }
    }
    return map
  }

  return parseBlock(0)
}

/** Epoch millis for a ccfddl deadline string in a `UTC±H` / AoE timezone, or null for TBD. */
export function deadlineEpoch(deadline, timezone) {
  if (typeof deadline !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(deadline)) return null
  const zone = typeof timezone === 'string' ? timezone.trim() : 'UTC+0'
  const aoe = /^aoe$/i.test(zone)
  const match = aoe ? [null, '-12'] : zone.match(/^UTC([+-]\d{1,2})(?::?(\d{2}))?$/i)
  const hours = match === null ? 0 : Number.parseInt(match[1], 10)
  const minutes = match === null || match[2] === undefined ? 0 : Number.parseInt(match[2], 10)
  const sign = hours < 0 ? '-' : '+'
  const offset = `${sign}${String(Math.abs(hours)).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`
  const normalized = deadline.trim().replace(' ', 'T')
  const withTime = /T\d{2}:\d{2}/.test(normalized) ? normalized : `${normalized}T23:59:59`
  const epoch = Date.parse(`${withTime}${offset}`)
  return Number.isNaN(epoch) ? null : epoch
}

/** Normalize a user-supplied conference name to candidate ccfddl file ids. */
function candidateIds(conference) {
  const cleaned = conference.toLowerCase().replace(/[^a-z0-9-]/g, '')
  const ids = [cleaned]
  const alias = ALIASES.get(cleaned)
  if (alias !== undefined && alias !== cleaned) ids.push(alias)
  return ids
}

/** Cache of resolved conference file locations: id → {category, text}. */
const fileCache = new Map()

/** Fetch one conference YAML, trying every category; null when absent everywhere. */
async function fetchConferenceYaml(id, options) {
  const cached = fileCache.get(id)
  if (cached !== undefined) return cached
  for (const category of CATEGORIES) {
    try {
      const { text } = await httpText(`${RAW_BASE}/${category}/${id}.yml`, options)
      const hit = { category, text }
      fileCache.set(id, hit)
      return hit
    } catch (error) {
      if (error instanceof Error && /HTTP 404/.test(error.message)) continue
      throw error
    }
  }
  fileCache.set(id, null)
  return null
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ timeoutMs?: number }} [config]
 */
export function apply(ctx, config = {}) {
  const timeoutMs = config.timeoutMs ?? 30_000

  ctx.tools.register({
    name: 'conf_deadlines',
    description: 'Look up one conference\'s submission deadlines from the ccfddl dataset (ccfddl.com): upcoming '
      + 'deadlines with days left (abstract and full-paper, timezone-aware incl. AoE), venue rank (CCF/CORE/THCPL), '
      + 'and recent past editions. Name it like "NeurIPS", "ICML", "OSDI", "ACL" (dblp-style ids work too).',
    parameters: {
      type: 'object',
      properties: {
        conference: { type: 'string', description: 'Conference name or dblp-style id, e.g. NeurIPS / iclr / osdi.' },
        max_upcoming: { type: 'integer', description: 'Max upcoming deadline entries to return (default 5).' },
      },
      required: ['conference'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          conference: { type: 'string', description: 'Resolved ccfddl id.' },
          title: { type: 'string' },
          description: { type: 'string' },
          category: { type: 'string' },
          rank: { type: 'object', description: 'ccf / core / thcpl ranks when listed.' },
          upcoming: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                year: { type: 'integer' },
                kind: { type: 'string', enum: ['abstract', 'paper'] },
                deadline_local: { type: 'string', description: 'As listed, in the entry timezone.' },
                timezone: { type: 'string' },
                deadline_utc: { type: 'string' },
                days_left: { type: 'number' },
                comment: { type: 'string' },
                link: { type: 'string' },
                date: { type: 'string' },
                place: { type: 'string' },
              },
              required: ['year', 'kind', 'deadline_local', 'timezone', 'deadline_utc', 'days_left'],
            },
          },
          recent_past: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                year: { type: 'integer' },
                deadline_local: { type: 'string' },
                date: { type: 'string' },
                place: { type: 'string' },
              },
              required: ['year'],
            },
          },
        },
        required: ['conference', 'title', 'category', 'rank', 'upcoming', 'recent_past'],
      },
      render: (_args, value) => {
        const rank = Object.entries(value.rank).map(([system, grade]) => `${system.toUpperCase()} ${grade}`).join(' / ')
        const lines = [`${value.title}${rank === '' ? '' : ` (${rank})`} — ${value.description ?? ''}`.trim()]
        if (value.upcoming.length === 0) {
          lines.push('No upcoming deadlines listed. Recent editions:')
          for (const past of value.recent_past) {
            lines.push(`  ${past.year}: deadline ${past.deadline_local ?? 'TBD'} · ${past.date ?? ''} ${past.place ?? ''}`.trimEnd())
          }
        } else {
          for (const item of value.upcoming) {
            const days = item.days_left >= 1 ? `${Math.floor(item.days_left)}d left` : `${Math.round(item.days_left * 24)}h left`
            lines.push(`  ${item.year} ${item.kind} deadline: ${item.deadline_local} ${item.timezone} (${days})`
              + `${item.comment === undefined ? '' : ` — ${item.comment}`}`)
          }
          const next = value.upcoming[0]
          if (next.place !== undefined || next.date !== undefined) {
            lines.push(`  venue: ${next.date ?? ''} ${next.place ?? ''}`.trimEnd())
          }
        }
        return textBlock(lines.join('\n'))
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const input = requireArgs(args, ['conference'], 'conf_deadlines')
      const rawMax = input.max_upcoming === undefined ? 5 : Number(input.max_upcoming)
      const maxUpcoming = Math.min(Math.max(Number.isFinite(rawMax) ? Math.trunc(rawMax) : 5, 1), 20)
      const options = { signal: exec.signal, timeoutMs }

      let hit = null
      let resolvedId = ''
      for (const id of candidateIds(String(input.conference))) {
        hit = await fetchConferenceYaml(id, options)
        if (hit !== null) {
          resolvedId = id
          break
        }
      }
      if (hit === null) {
        throw new Error(`conf_deadlines: conference "${String(input.conference)}" not found in ccfddl `
          + '(try its dblp id, e.g. nips / icml / iclr / cvpr / acl / osdi / sosp)')
      }

      const parsed = parseSimpleYaml(hit.text)
      const entry = Array.isArray(parsed) ? parsed[0] : parsed
      if (entry === null || typeof entry !== 'object') {
        throw new Error(`conf_deadlines: unexpected data format for "${resolvedId}"`)
      }

      const now = Date.now()
      const upcoming = []
      const past = []
      for (const conf of Array.isArray(entry.confs) ? entry.confs : []) {
        const timezone = typeof conf.timezone === 'string' ? conf.timezone : 'UTC+0'
        const timeline = Array.isArray(conf.timeline) ? conf.timeline : []
        let newestPastDeadline
        for (const item of timeline) {
          if (item === null || typeof item !== 'object') continue
          for (const [key, kind] of [['abstract_deadline', 'abstract'], ['deadline', 'paper']]) {
            const raw = item[key]
            if (raw === undefined || raw === null) continue
            const epoch = deadlineEpoch(String(raw), timezone)
            if (epoch === null) continue
            if (epoch > now) {
              upcoming.push({
                year: Number(conf.year ?? 0),
                kind,
                deadline_local: String(raw),
                timezone,
                deadline_utc: new Date(epoch).toISOString(),
                days_left: Math.round(((epoch - now) / 86_400_000) * 10) / 10,
                ...typeof item.comment === 'string' ? { comment: item.comment } : {},
                ...typeof conf.link === 'string' ? { link: conf.link } : {},
                ...typeof conf.date === 'string' ? { date: conf.date } : {},
                ...typeof conf.place === 'string' ? { place: conf.place } : {},
              })
            } else if (kind === 'paper') {
              newestPastDeadline = String(raw)
            }
          }
        }
        if (newestPastDeadline !== undefined) {
          past.push({
            year: Number(conf.year ?? 0),
            deadline_local: newestPastDeadline,
            ...typeof conf.date === 'string' ? { date: conf.date } : {},
            ...typeof conf.place === 'string' ? { place: conf.place } : {},
          })
        }
      }
      upcoming.sort((a, b) => a.days_left - b.days_left)
      past.sort((a, b) => b.year - a.year)

      const rank = entry.rank !== null && typeof entry.rank === 'object' ? entry.rank : {}
      return {
        conference: resolvedId,
        title: String(entry.title ?? resolvedId),
        ...typeof entry.description === 'string' ? { description: entry.description } : {},
        category: hit.category,
        rank,
        upcoming: upcoming.slice(0, maxUpcoming),
        recent_past: past.slice(0, 3),
      }
    },
  })
}
