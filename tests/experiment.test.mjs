import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fakeCtx, callTool, fakeAgent } from './fake-ctx.mjs'
import * as experiment from '../plugins/experiment.js'

function boot() {
  const world = fakeCtx()
  experiment.apply(world.ctx)
  return world
}

function tempWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-research-exp-'))
  return { dir, agent: fakeAgent(dir), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('registers three experiment tools and one section', () => {
  const { tools, sections } = boot()
  assert.deepEqual([...tools.keys()].sort(), ['exp_compare', 'exp_list', 'exp_record'])
  assert.equal(sections[0].name, 'research:experiments')
})

test('exp_record appends to the workspace ledger with provenance', async () => {
  const { tools } = boot()
  const { dir, agent, cleanup } = tempWorkspace()
  try {
    const { value, text } = await callTool(tools, 'exp_record', {
      name: 'baseline-lr3e-4',
      command: 'python train.py --lr 3e-4',
      params: { lr: 0.0003, epochs: 10 },
      metrics: { accuracy: 0.91 },
      tags: ['baseline'],
      notes: 'first run',
    }, { agent })
    assert.match(value.record.id, /^exp-\d{8}-[0-9a-f]{6}$/)
    assert.equal(value.record.env.node, process.version)
    assert.equal(value.record.git, undefined, 'temp dir is not a git repo')
    const ledger = join(dir, '.research', 'experiments.jsonl')
    assert.equal(value.ledger, ledger)
    assert.ok(existsSync(ledger))
    const lines = readFileSync(ledger, 'utf8').trim().split('\n')
    assert.equal(lines.length, 1)
    assert.equal(JSON.parse(lines[0]).name, 'baseline-lr3e-4')
    assert.match(text, /Recorded exp-/)
  } finally {
    cleanup()
  }
})

test('exp_record captures git provenance inside a repo', async () => {
  const { tools } = boot()
  const { dir, agent, cleanup } = tempWorkspace()
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir })
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-q', '-m', 'init'], { cwd: dir })
    const { value } = await callTool(tools, 'exp_record', { name: 'with-git' }, { agent })
    assert.match(value.record.git.sha, /^[0-9a-f]{40}$/)
    assert.equal(value.record.git.dirty, false)
  } finally {
    cleanup()
  }
})

test('exp_list filters by query and tag, newest first', async () => {
  const { tools } = boot()
  const { agent, cleanup } = tempWorkspace()
  try {
    await callTool(tools, 'exp_record', { name: 'run-a', tags: ['ablation'], metrics: { f1: 0.8 } }, { agent })
    await callTool(tools, 'exp_record', { name: 'run-b', tags: ['baseline'] }, { agent })
    await callTool(tools, 'exp_record', { name: 'run-c ablation sweep', notes: 'wider net' }, { agent })
    const all = await callTool(tools, 'exp_list', {}, { agent })
    assert.equal(all.value.total, 3)
    assert.deepEqual(all.value.experiments.map(record => record.name), ['run-c ablation sweep', 'run-b', 'run-a'])
    const byTag = await callTool(tools, 'exp_list', { tag: 'ablation' }, { agent })
    assert.deepEqual(byTag.value.experiments.map(record => record.name), ['run-a'])
    const byQuery = await callTool(tools, 'exp_list', { query: 'ablation' }, { agent })
    assert.deepEqual(byQuery.value.experiments.map(record => record.name), ['run-c ablation sweep'])
    assert.match(all.text, /id {2,}time/)
  } finally {
    cleanup()
  }
})

test('exp_compare tabulates params and metrics across runs', async () => {
  const { tools } = boot()
  const { agent, cleanup } = tempWorkspace()
  try {
    const first = await callTool(tools, 'exp_record', { name: 'lr-low', params: { lr: 0.0001 }, metrics: { acc: 0.88 } }, { agent })
    const second = await callTool(tools, 'exp_record', { name: 'lr-high', params: { lr: 0.001, warmup: 100 }, metrics: { acc: 0.91 } }, { agent })
    const ids = [first.value.record.id, second.value.record.id]
    const { value, text } = await callTool(tools, 'exp_compare', { ids }, { agent })
    assert.deepEqual(value.params.map(row => row.key).sort(), ['lr', 'warmup'])
    const warmup = value.params.find(row => row.key === 'warmup')
    assert.deepEqual(warmup.values, ['—', '100'])
    assert.deepEqual(value.metrics[0].values, ['0.88', '0.91'])
    assert.match(text, /params:/)
    await assert.rejects(callTool(tools, 'exp_compare', { ids: [ids[0], 'exp-nope'] }, { agent }), /not found/)
    await assert.rejects(callTool(tools, 'exp_compare', { ids: [ids[0]] }, { agent }), /at least two/)
  } finally {
    cleanup()
  }
})
