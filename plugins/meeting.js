/**
 * dsh-research meeting plugin: `meeting_material` aggregates everything a
 * group-meeting report draws on — experiment-ledger entries, git commits,
 * research notes, freshly read papers, and previous meeting reports — for
 * one time window, in a single deterministic call. The group-meeting skill
 * turns this material into slides; the tool itself never invents content.
 *
 * Sources (all workspace-relative, all optional):
 *   .research/experiments.jsonl   ledger entries in the window
 *   git log                       commits in the window (+ repo state)
 *   .research/notes/*.md          notes modified in the window
 *   .research/pdf/*.{md,txt}      papers extracted in the window
 *   .research/meetings/<date>/report.md  previous reports (newest first; the
 *                                        last one's plan is the follow-up list)
 *
 * Config:
 *   defaultDays  window size when the call names none (default 7)
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, readdirSync, statSync, readFileSync } from 'node:fs'
import { join, extname } from 'node:path'
import { readJsonl, workspaceOf, textBlock, truncate, requireArgs } from './lib/util.js'

export const name = 'dsh-research-meeting'
export const inject = ['tools']

const execFileAsync = promisify(execFile)

/** First markdown heading or first non-empty line of a note file. */
function noteTitle(text) {
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    return truncate(trimmed.replace(/^#+\s*/, ''), 120)
  }
  return '(empty)'
}

/** Files under `dir` (non-recursive) matching `extensions`, with mtimes. */
function listFiles(dir, extensions) {
  if (!existsSync(dir)) return []
  const entries = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    if (!extensions.includes(extname(entry.name).toLowerCase())) continue
    const path = join(dir, entry.name)
    entries.push({ path, mtimeMs: statSync(path).mtimeMs })
  }
  return entries
}

/** Best-effort git facts for the window; null when not a repo / git absent. */
async function gitWindow(cwd, sinceIso) {
  const run = async (args) => {
    try {
      const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8', timeout: 10_000, maxBuffer: 8 * 1024 * 1024 })
      return stdout
    } catch {
      return null
    }
  }
  const head = await run(['rev-parse', 'HEAD'])
  if (head === null) return null
  const branch = (await run(['rev-parse', '--abbrev-ref', 'HEAD']))?.trim()
  const status = await run(['status', '--porcelain'])
  const log = await run(['log', `--since=${sinceIso}`, '--date=short', '--pretty=%h|%ad|%s', '-n', '100'])
  const commits = (log ?? '').split('\n')
    .filter(line => line.trim() !== '')
    .map((line) => {
      const [sha, date, ...subject] = line.split('|')
      return { sha, date, subject: subject.join('|') }
    })
  return {
    sha: head.trim(),
    ...branch === undefined ? {} : { branch },
    ...status === null ? {} : { dirty: status.trim() !== '' },
    commits,
  }
}

/** Extract the plan section (下周计划 / next steps) from a report's markdown, if present. */
export function extractPlanSection(markdown) {
  const lines = markdown.split('\n')
  const startIndex = lines.findIndex(line =>
    /^#{1,4}\s*.*(下周|下一步|计划|next\s+(week|steps)|plan)/i.test(line.trim()))
  if (startIndex === -1) return null
  const heading = lines[startIndex].match(/^#+/)?.[0].length ?? 1
  const body = []
  for (const line of lines.slice(startIndex + 1)) {
    const level = line.match(/^#+(?=\s)/)?.[0].length
    if (level !== undefined && level <= heading) break
    body.push(line)
  }
  const text = body.join('\n').trim()
  return text === '' ? null : text
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ defaultDays?: number }} [config]
 */
export function apply(ctx, config = {}) {
  const defaultDays = config.defaultDays ?? 7

  ctx.tools.register({
    name: 'meeting_material',
    description: 'Collect everything a group-meeting / progress report draws on for one time window, in one call: '
      + 'experiment-ledger runs, git commits, research notes and extracted papers touched in the window, and previous '
      + 'meeting reports under .research/meetings/ (the newest report\'s plan section is returned as follow-ups to '
      + 'check against). Use this FIRST when preparing 组会/weekly report material; never state progress from memory.',
    parameters: {
      type: 'object',
      properties: {
        since: { type: 'string', description: 'Window start, ISO date (e.g. "2026-08-07"). Overrides days.' },
        days: { type: 'integer', description: 'Window size in days ending now (default 7).' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          workspace: { type: 'string' },
          since: { type: 'string' },
          until: { type: 'string' },
          experiments: { type: 'array', items: { type: 'object' }, description: 'Ledger entries in the window, oldest first.' },
          git: { type: 'object', description: 'sha/branch/dirty plus commits[] in the window; absent when not a git repo.' },
          notes: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                title: { type: 'string' },
                modified: { type: 'string' },
              },
              required: ['path', 'title', 'modified'],
            },
          },
          papers_read: { type: 'array', items: { type: 'string' }, description: 'Extraction files touched in the window.' },
          previous_reports: { type: 'array', items: { type: 'string' }, description: 'Existing report.md paths, newest first.' },
          last_plan: { type: 'string', description: 'Plan section of the newest previous report — the follow-up list.' },
          cold_start: { type: 'boolean', description: 'True when every source is empty: no ledger entries, notes, extractions, or prior reports in this workspace.' },
          counts: { type: 'object' },
        },
        required: ['workspace', 'since', 'until', 'experiments', 'notes', 'papers_read', 'previous_reports', 'cold_start', 'counts'],
      },
      render: (_args, value) => {
        const lines = [`Meeting material for ${value.since.slice(0, 10)} → ${value.until.slice(0, 10)} (${value.workspace})`]
        if (value.cold_start) {
          lines.push('', 'COLD START: this workspace has no ledger, notes, extractions, or prior reports.',
            'Build the report from primary sources instead: scan recent run/output directories and decision',
            'documents (glob by mtime), read the newest handoff/AGENTS notes, confirm a baseline with the user,',
            'and backfill key runs into the ledger with exp_record so next week aggregates automatically.')
        }
        if (value.last_plan !== undefined) {
          lines.push('', 'Follow-ups from the previous report:', value.last_plan)
        }
        lines.push('', `Experiments (${value.experiments.length}):`)
        for (const record of value.experiments) {
          lines.push(`  ${record.id} ${record.name}${record.metrics === undefined ? '' : ` ${JSON.stringify(record.metrics)}`}${record.tags === undefined ? '' : ` [${record.tags.join(',')}]`}`)
        }
        if (value.git !== undefined) {
          lines.push('', `Commits (${value.git.commits.length}) on ${value.git.branch ?? '?'}${value.git.dirty === true ? ' (dirty)' : ''}:`)
          for (const commit of value.git.commits.slice(0, 30)) lines.push(`  ${commit.sha} ${commit.date} ${commit.subject}`)
        }
        lines.push('', `Notes touched (${value.notes.length}):`)
        for (const note of value.notes) lines.push(`  ${note.path} — ${note.title}`)
        lines.push('', `Papers extracted (${value.papers_read.length}):`)
        for (const paper of value.papers_read) lines.push(`  ${paper}`)
        if (value.previous_reports.length > 0) {
          lines.push('', `Previous reports: ${value.previous_reports.join(', ')}`)
        }
        return textBlock(lines.join('\n'))
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const input = requireArgs(args ?? {}, [], 'meeting_material')
      const workspace = workspaceOf(exec)
      const until = new Date()
      let since
      if (input.since !== undefined) {
        const parsed = Date.parse(String(input.since))
        if (Number.isNaN(parsed)) throw new Error(`meeting_material: unparsable "since" date: ${String(input.since)}`)
        since = new Date(parsed)
      } else {
        const rawDays = input.days === undefined ? defaultDays : Number(input.days)
        const days = Math.min(Math.max(Number.isFinite(rawDays) ? rawDays : defaultDays, 1), 365)
        since = new Date(until.getTime() - days * 86_400_000)
      }
      const sinceIso = since.toISOString()

      const research = join(workspace, '.research')
      const experiments = readJsonl(join(research, 'experiments.jsonl'))
        .filter(record => typeof record?.id === 'string' && typeof record?.time === 'string')
        .filter(record => record.time >= sinceIso)

      const git = await gitWindow(workspace, sinceIso)

      const notes = listFiles(join(research, 'notes'), ['.md'])
        .filter(entry => entry.mtimeMs >= since.getTime())
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .map(entry => ({
          path: entry.path,
          title: noteTitle(readFileSync(entry.path, 'utf8')),
          modified: new Date(entry.mtimeMs).toISOString(),
        }))

      const papersRead = listFiles(join(research, 'pdf'), ['.md', '.txt'])
        .filter(entry => entry.mtimeMs >= since.getTime())
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .map(entry => entry.path)

      const meetingsDir = join(research, 'meetings')
      const previousReports = []
      if (existsSync(meetingsDir)) {
        for (const entry of readdirSync(meetingsDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          const report = join(meetingsDir, entry.name, 'report.md')
          if (existsSync(report)) previousReports.push({ path: report, mtimeMs: statSync(report).mtimeMs })
        }
        previousReports.sort((a, b) => b.mtimeMs - a.mtimeMs)
      }
      let lastPlan
      if (previousReports.length > 0) {
        const plan = extractPlanSection(readFileSync(previousReports[0].path, 'utf8'))
        if (plan !== null) lastPlan = plan
      }

      const coldStart = experiments.length === 0 && notes.length === 0
        && papersRead.length === 0 && previousReports.length === 0
      return {
        workspace,
        since: sinceIso,
        until: until.toISOString(),
        experiments,
        ...git === null ? {} : { git },
        notes,
        papers_read: papersRead,
        previous_reports: previousReports.map(entry => entry.path),
        ...lastPlan === undefined ? {} : { last_plan: lastPlan },
        cold_start: coldStart,
        counts: {
          experiments: experiments.length,
          commits: git === null ? 0 : git.commits.length,
          notes: notes.length,
          papers_read: papersRead.length,
        },
      }
    },
  })
}
