/**
 * dsh-research experiment plugin: lightweight experiment tracking as model
 * tools — `exp_record`, `exp_list`, `exp_compare` — over one append-only
 * JSONL ledger at `<workspace>/.research/experiments.jsonl`. Each record
 * captures the command, parameters, metrics, and best-effort git/environment
 * provenance, so runs stay comparable and reconstructable across sessions.
 *
 * Config:
 *   ledgerPath  workspace-relative ledger location (default `.research/experiments.jsonl`)
 *   listLimit   default page size for exp_list (default 20)
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isAbsolute, join } from 'node:path'
import { appendJsonl, readJsonl, workspaceOf, textBlock, truncate, randId, requireArgs } from './lib/util.js'

export const name = 'dsh-research-experiment'
export const inject = ['tools', 'systemPrompt']

const execFileAsync = promisify(execFile)

/** Best-effort git provenance for one workspace; absent fields mean "not a repo / git failed". */
async function gitProvenance(cwd) {
  const run = async (args) => {
    try {
      const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8', timeout: 5_000 })
      return stdout.trim()
    } catch {
      return null
    }
  }
  const sha = await run(['rev-parse', 'HEAD'])
  if (sha === null) return null
  const [branch, status] = await Promise.all([
    run(['rev-parse', '--abbrev-ref', 'HEAD']),
    run(['status', '--porcelain']),
  ])
  return {
    sha,
    ...branch === null ? {} : { branch },
    ...status === null ? {} : { dirty: status !== '' },
  }
}

/** Whether one ledger line is a usable experiment record. */
function isLedgerRecord(record) {
  return typeof record === 'object' && record !== null
    && typeof record.id === 'string' && typeof record.time === 'string'
    && typeof record.name === 'string'
}

/** Stringify a scalar-ish JSON value for table cells. */
function cell(value) {
  if (value === undefined) return '—'
  if (typeof value === 'string') return value
  return JSON.stringify(value)
}

/** Render an aligned two-dimensional text table. */
function renderTable(header, rows) {
  const table = [header, ...rows]
  const widths = header.map((_, column) => Math.max(...table.map(row => String(row[column]).length)))
  const line = (row) => row.map((text, column) => String(text).padEnd(widths[column])).join('  ').trimEnd()
  return [line(header), line(widths.map(width => '-'.repeat(width))), ...rows.map(line)].join('\n')
}

/** Compact list summary of one ledger record. */
function summarize(record) {
  return {
    id: record.id,
    time: record.time,
    name: record.name,
    ...record.tags === undefined ? {} : { tags: record.tags },
    ...record.metrics === undefined ? {} : { metrics: record.metrics },
    ...record.notes === undefined ? {} : { notes: truncate(String(record.notes), 200) },
  }
}

const EXPERIMENT_SCHEMA = {
  type: 'object',
  description: 'One recorded experiment run.',
  properties: {
    id: { type: 'string' },
    time: { type: 'string' },
    name: { type: 'string' },
    command: { type: 'string' },
    params: { type: 'object' },
    metrics: { type: 'object' },
    notes: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
    artifacts: { type: 'array', items: { type: 'string' } },
    git: { type: 'object' },
    env: { type: 'object' },
  },
  required: ['id', 'time', 'name'],
}

const SECTION_TEXT = [
  'Experiment ledger: record every meaningful run with `exp_record` as soon as it finishes — name, the exact',
  'command, parameters, headline metrics, and artifact paths. Before re-running or claiming a number, check',
  '`exp_list`; compare candidate runs with `exp_compare`. The ledger lives at .research/experiments.jsonl in the',
  'workspace and records git SHA and dirty state automatically, so keep the working tree committed when a run',
  'matters. Never state an experimental result from memory when the ledger can answer it.',
].join(' ')

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ ledgerPath?: string, listLimit?: number }} [config]
 */
export function apply(ctx, config = {}) {
  const ledgerRelative = config.ledgerPath ?? join('.research', 'experiments.jsonl')
  const listLimit = config.listLimit ?? 20
  const ledgerFor = (exec) => {
    const workspace = workspaceOf(exec)
    return {
      workspace,
      path: isAbsolute(ledgerRelative) ? ledgerRelative : join(workspace, ledgerRelative),
    }
  }

  ctx.systemPrompt.section({ name: 'research:experiments', order: 121, text: SECTION_TEXT })

  ctx.tools.register({
    name: 'exp_record',
    description: 'Record one finished experiment run in the workspace ledger (.research/experiments.jsonl). '
      + 'Provide the run name plus whatever is known: the exact command, hyperparameters/params, result metrics, '
      + 'free-form notes, tags, and artifact paths. Git SHA/branch/dirty-state and runtime environment are captured '
      + 'automatically. Returns the durable record with its id.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Short run name, e.g. "baseline-lr3e-4".' },
        command: { type: 'string', description: 'The exact command that produced the run.' },
        params: { type: 'object', description: 'Hyperparameters / configuration key-values.' },
        metrics: { type: 'object', description: 'Result metrics key-values, e.g. {"accuracy": 0.93}.' },
        notes: { type: 'string', description: 'Observations, caveats, conclusions.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Labels for later filtering.' },
        artifacts: { type: 'array', items: { type: 'string' }, description: 'Paths to checkpoints, plots, logs (workspace-relative preferred).' },
      },
      required: ['name'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          record: EXPERIMENT_SCHEMA,
          ledger: { type: 'string', description: 'Absolute ledger path.' },
        },
        required: ['record', 'ledger'],
      },
      render: (_args, value) => {
        const { record } = value
        const parts = [`Recorded ${record.id} ("${record.name}") in ${value.ledger}`]
        if (record.git !== undefined) {
          parts.push(`git: ${record.git.sha.slice(0, 12)}${record.git.branch === undefined ? '' : ` (${record.git.branch})`}${record.git.dirty === true ? ' DIRTY' : ''}`)
        }
        if (record.metrics !== undefined) parts.push(`metrics: ${JSON.stringify(record.metrics)}`)
        return textBlock(parts.join('\n'))
      },
    },
    async execute(args, exec) {
      const input = requireArgs(args, ['name'], 'exp_record')
      for (const key of ['params', 'metrics']) {
        const objectValue = input[key]
        if (objectValue !== undefined && (typeof objectValue !== 'object' || objectValue === null || Array.isArray(objectValue))) {
          throw new Error(`exp_record: "${key}" must be an object`)
        }
      }
      const { workspace, path } = ledgerFor(exec)
      const git = await gitProvenance(workspace)
      const record = {
        id: randId('exp'),
        time: new Date().toISOString(),
        name: String(input.name),
        ...input.command === undefined ? {} : { command: String(input.command) },
        ...input.params === undefined ? {} : { params: input.params },
        ...input.metrics === undefined ? {} : { metrics: input.metrics },
        ...input.notes === undefined ? {} : { notes: String(input.notes) },
        ...Array.isArray(input.tags) ? { tags: input.tags.map(String) } : {},
        ...Array.isArray(input.artifacts) ? { artifacts: input.artifacts.map(String) } : {},
        ...git === null ? {} : { git },
        env: { node: process.version, platform: `${process.platform}-${process.arch}` },
      }
      appendJsonl(path, record)
      return { record, ledger: path }
    },
  })

  ctx.tools.register({
    name: 'exp_list',
    description: 'List recorded experiment runs from the workspace ledger, newest first. Filter with a substring '
      + 'query (matched against name, notes, and command) and/or a tag.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Substring filter over name, notes, and command.' },
        tag: { type: 'string', description: 'Keep only runs carrying this tag.' },
        limit: { type: 'integer', description: 'Max runs to return (default 20).' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          total: { type: 'integer', description: 'Ledger size before filtering.' },
          count: { type: 'integer' },
          experiments: { type: 'array', items: EXPERIMENT_SCHEMA },
        },
        required: ['total', 'count', 'experiments'],
      },
      render: (_args, value) => {
        if (value.total === 0) return textBlock('The experiment ledger is empty.')
        if (value.count === 0) return textBlock(`No runs match (ledger holds ${value.total}).`)
        const rows = value.experiments.map(record => [
          record.id,
          record.time.slice(0, 16).replace('T', ' '),
          truncate(record.name, 40),
          record.tags === undefined ? '' : record.tags.join(','),
          record.metrics === undefined ? '' : truncate(JSON.stringify(record.metrics), 60),
        ])
        return textBlock(`${value.count} of ${value.total} runs\n\n${renderTable(['id', 'time', 'name', 'tags', 'metrics'], rows)}`)
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const input = requireArgs(args ?? {}, [], 'exp_list')
      const { path } = ledgerFor(exec)
      const all = readJsonl(path).filter(isLedgerRecord)
      const query = input.query === undefined ? null : String(input.query).toLowerCase()
      const tag = input.tag === undefined ? null : String(input.tag)
      const filtered = all.filter((record) => {
        if (tag !== null && !(Array.isArray(record.tags) && record.tags.includes(tag))) return false
        if (query === null) return true
        const haystack = `${record.name ?? ''}\n${record.notes ?? ''}\n${record.command ?? ''}`.toLowerCase()
        return haystack.includes(query)
      })
      const rawLimit = input.limit === undefined ? listLimit : Number(input.limit)
      const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : listLimit, 1), 200)
      const page = filtered.slice(-limit).reverse()
      return { total: all.length, count: page.length, experiments: page.map(summarize) }
    },
  })

  ctx.tools.register({
    name: 'exp_compare',
    description: 'Compare recorded experiment runs side by side: params and metrics are tabulated key by key '
      + 'across the given run ids (from exp_list / exp_record).',
    parameters: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: 'Two or more run ids to compare.' },
      },
      required: ['ids'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          experiments: { type: 'array', items: EXPERIMENT_SCHEMA },
          params: {
            type: 'array',
            description: 'Union of param keys; values align with the experiments order.',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                values: { type: 'array', items: { type: 'string' } },
              },
              required: ['key', 'values'],
            },
          },
          metrics: {
            type: 'array',
            description: 'Union of metric keys; values align with the experiments order.',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                values: { type: 'array', items: { type: 'string' } },
              },
              required: ['key', 'values'],
            },
          },
        },
        required: ['experiments', 'params', 'metrics'],
      },
      render: (_args, value) => {
        const names = value.experiments.map(record => `${record.id} (${truncate(record.name, 24)})`)
        const section = (title, rows) => rows.length === 0
          ? `${title}: none recorded`
          : `${title}:\n${renderTable(['key', ...names], rows.map(row => [row.key, ...row.values]))}`
        return textBlock([
          `Comparing ${value.experiments.length} runs`,
          section('params', value.params),
          section('metrics', value.metrics),
        ].join('\n\n'))
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const input = requireArgs(args, ['ids'], 'exp_compare')
      if (!Array.isArray(input.ids) || input.ids.length < 2) {
        throw new Error('exp_compare: provide at least two run ids')
      }
      const { path } = ledgerFor(exec)
      const byId = new Map(readJsonl(path).filter(isLedgerRecord).map(record => [record.id, record]))
      const records = input.ids.map((id) => {
        const record = byId.get(String(id))
        if (record === undefined) throw new Error(`exp_compare: run "${id}" not found in the ledger`)
        return record
      })
      const tabulate = (field) => {
        const keys = [...new Set(records.flatMap(record => Object.keys(record[field] ?? {})))]
        return keys.map(key => ({
          key,
          values: records.map(record => cell(record[field]?.[key])),
        }))
      }
      return {
        experiments: records.map(summarize),
        params: tabulate('params'),
        metrics: tabulate('metrics'),
      }
    },
  })
}
