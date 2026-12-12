import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { fakeCtx, callTool } from './fake-ctx.mjs'
import * as deadlines from '../plugins/deadlines.js'
import { parseSimpleYaml, deadlineEpoch } from '../plugins/deadlines.js'

function boot() {
  const world = fakeCtx()
  deadlines.apply(world.ctx)
  return world
}

const FIXTURE_YAML = `# comment line
- title: NeurIPS
  description: Conference on Neural Information Processing Systems
  sub: AI
  rank:
    ccf: A
    core: A*
    thcpl: A
  dblp: nips
  confs:
    - year: 2031
      id: nips31
      link: https://neurips.cc/Conferences/2031
      timeline:
        - abstract_deadline: '2031-05-11 20:00:00'
          deadline: '2031-05-15 20:00:00'
          comment: 'mandatory abstract'
      timezone: UTC-12
      date: December 7-12, 2031
      place: Somewhere, Earth
    - year: 2020
      id: nips20
      timeline:
        - deadline: '2020-06-05 20:00:00'
      timezone: UTC+0
      date: December 2020
      place: Virtual
`

beforeEach(t => {
  if (process.env.DSH_RESEARCH_LIVE !== '1') {
    t.mock.method(globalThis, 'fetch', async url => url.endsWith('/AI/nips.yml')
      ? new Response(FIXTURE_YAML) : new Response('', { status: 404 }))
  }
})

test('parseSimpleYaml handles the ccfddl document shape', () => {
  const parsed = parseSimpleYaml(FIXTURE_YAML)
  assert.ok(Array.isArray(parsed))
  const entry = parsed[0]
  assert.equal(entry.title, 'NeurIPS')
  assert.equal(entry.rank.core, 'A*')
  assert.equal(entry.confs.length, 2)
  assert.equal(entry.confs[0].year, 2031)
  assert.equal(entry.confs[0].timeline[0].abstract_deadline, '2031-05-11 20:00:00')
  assert.equal(entry.confs[0].timeline[0].comment, 'mandatory abstract')
  assert.equal(entry.confs[0].timezone, 'UTC-12')
  assert.equal(entry.confs[1].place, 'Virtual')
})

test('deadlineEpoch respects offsets, AoE, defaults, and TBD', () => {
  assert.equal(deadlineEpoch('2031-05-15 20:00:00', 'UTC+0'), Date.parse('2031-05-15T20:00:00+00:00'))
  assert.equal(deadlineEpoch('2031-05-15 20:00:00', 'UTC-12'), Date.parse('2031-05-15T20:00:00-12:00'))
  assert.equal(deadlineEpoch('2031-05-15 20:00:00', 'AoE'), Date.parse('2031-05-15T20:00:00-12:00'))
  assert.equal(deadlineEpoch('2031-05-15 20:00:00', 'UTC+8'), Date.parse('2031-05-15T20:00:00+08:00'))
  assert.equal(deadlineEpoch('2031-05-15', 'UTC+0'), Date.parse('2031-05-15T23:59:59+00:00'))
  assert.equal(deadlineEpoch('TBD', 'UTC+0'), null)
})

test('conf_deadlines resolves NeurIPS via its alias and reports rank', async () => {
  const { tools } = boot()
  const { value, text } = await callTool(tools, 'conf_deadlines', { conference: 'NeurIPS' })
  assert.equal(value.conference, 'nips')
  assert.equal(value.title, 'NeurIPS')
  assert.equal(value.category, 'AI')
  assert.equal(value.rank.ccf, 'A')
  assert.ok(value.upcoming.length + value.recent_past.length > 0)
  for (const item of value.upcoming) {
    assert.ok(item.days_left > 0)
    assert.match(item.deadline_utc, /^\d{4}-\d{2}-\d{2}T/)
  }
  assert.match(text, /NeurIPS/)
})

test('conf_deadlines rejects an unknown conference with guidance', async () => {
  const { tools } = boot()
  await assert.rejects(
    callTool(tools, 'conf_deadlines', { conference: 'definitely-not-a-conf-xyz' }),
    /not found in ccfddl/,
  )
})
