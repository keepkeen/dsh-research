import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, appendFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fakeCtx, callTool, fakeAgent } from './fake-ctx.mjs'
import * as meeting from '../plugins/meeting.js'
import { extractPlanSection } from '../plugins/meeting.js'

function boot() {
  const world = fakeCtx()
  meeting.apply(world.ctx)
  return world
}

test('extractPlanSection finds Chinese and English plan headings and stops at siblings', () => {
  const markdown = [
    '# 组会汇报',
    '## 本周进展', 'did things',
    '## 下周计划', '- run sweep', '- write related work',
    '## 附录', 'extra',
  ].join('\n')
  assert.equal(extractPlanSection(markdown), '- run sweep\n- write related work')
  const english = ['# report', '### Next steps', '- item one', '# other'].join('\n')
  assert.equal(extractPlanSection(english), '- item one')
  assert.equal(extractPlanSection('# nothing here\ncontent'), null)
})

test('meeting_material aggregates windowed evidence from every source', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-research-meeting-'))
  try {
    const research = join(dir, '.research')
    mkdirSync(join(research, 'notes'), { recursive: true })
    mkdirSync(join(research, 'pdf'), { recursive: true })
    mkdirSync(join(research, 'meetings', '2026-08-07'), { recursive: true })

    const now = new Date()
    const recent = new Date(now.getTime() - 2 * 86_400_000).toISOString()
    const ancient = new Date(now.getTime() - 40 * 86_400_000).toISOString()
    const ledger = join(research, 'experiments.jsonl')
    appendFileSync(ledger, `${JSON.stringify({ id: 'exp-old', time: ancient, name: 'old-run' })}\n`)
    appendFileSync(ledger, `${JSON.stringify({ id: 'exp-new', time: recent, name: 'new-run', metrics: { acc: 0.9 }, tags: ['weekly'] })}\n`)

    writeFileSync(join(research, 'notes', 'idea.md'), '# Scaling idea\ndetails')
    const oldNote = join(research, 'notes', 'stale.md')
    writeFileSync(oldNote, '# Stale note')
    const past = new Date(now.getTime() - 40 * 86_400_000)
    utimesSync(oldNote, past, past)

    writeFileSync(join(research, 'pdf', '1706.03762.txt'), 'attention paper text')
    writeFileSync(join(research, 'meetings', '2026-08-07', 'report.md'), [
      '# 组会汇报 — 2026-08-07',
      '## 本周进展', 'stuff',
      '## 下周计划', '- finish ablation', '- read two papers',
    ].join('\n'))

    execFileSync('git', ['init', '-q'], { cwd: dir })
    writeFileSync(join(dir, 'train.py'), 'print(1)')
    execFileSync('git', ['add', '.'], { cwd: dir })
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'add training script'], { cwd: dir })

    const { tools } = boot()
    const { value, text } = await callTool(tools, 'meeting_material', { days: 7 }, { agent: fakeAgent(dir) })

    assert.deepEqual(value.experiments.map(record => record.id), ['exp-new'], 'old ledger entries are outside the window')
    assert.equal(value.git.commits.length, 1)
    assert.match(value.git.commits[0].subject, /add training script/)
    assert.deepEqual(value.notes.map(note => note.title), ['Scaling idea'])
    assert.equal(value.papers_read.length, 1)
    assert.equal(value.previous_reports.length, 1)
    assert.equal(value.last_plan, '- finish ablation\n- read two papers')
    assert.equal(value.counts.experiments, 1)
    assert.equal(value.cold_start, false)
    assert.match(text, /Follow-ups from the previous report/)
    assert.match(text, /exp-new new-run/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('meeting_material flags cold start in an empty workspace and validates since', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-research-meeting-'))
  try {
    const { tools } = boot()
    const { value, text } = await callTool(tools, 'meeting_material', { since: '2026-08-01' }, { agent: fakeAgent(dir) })
    assert.equal(value.since, new Date('2026-08-01').toISOString())
    assert.deepEqual(value.experiments, [])
    assert.equal(value.last_plan, undefined)
    assert.equal(value.cold_start, true)
    assert.match(text, /COLD START/)
    assert.match(text, /backfill key runs.*exp_record/)
    await assert.rejects(
      callTool(tools, 'meeting_material', { since: 'not-a-date' }, { agent: fakeAgent(dir) }),
      /unparsable "since"/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
