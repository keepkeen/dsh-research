import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { installProfiles, renderPatches } from '../profiles.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = file => readFileSync(file, 'utf8')

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'research-profiles-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const web = join(home, 'profiles', 'web')
  const cli = join(home, 'profiles', 'research')
  const install = options => installProfiles({ home, root, profile: 'web', ...options })
  return { home, web, cli, install }
}

test('DSH-native preset: web plugin scope, no duplicate schedule, role prefix, and matching CLI guard', () => {
  const { web, cli } = renderPatches(root)
  assert.match(web, /name: '@deepseek-ai\/dsh-agent-preset'\n +config:\n +id: research/)
  assert.match(web, /plugins:\n[\s\S]*prefix: \|-/)
  assert.match(web, /{{model}}/)
  assert.match(web, /dsh-workflow-ptc/)
  assert.doesNotMatch(web, /dsh-workflow-worker-thread|dsh-tool-subagent-control\/list-agents|name: '@deepseek-ai\/dsh-schedule'/)
  for (const patch of [web, cli]) {
    assert.equal(patch.match(/\/plugins\/[a-z-]+\.js"/g)?.length, 8)
    assert.match(patch, /mode: strict/)
    assert.match(patch, /id: research-memory\n +disabled: true/)
    assert.doesNotMatch(patch, /DSH_RESEARCH_ROOT|CITATION_MODE|MEMORY_DISABLED/)
  }
})

test('check is read-only; reruns are stable, optional modes explicit, existing metadata preserved', t => {
  const { home, web, cli, install } = fixture(t)
  assert.deepEqual(install({ check: true }).map(p => p.status), ['planned', 'planned'])
  assert.equal(existsSync(join(home, 'profiles')), false)
  install()
  const before = read(join(web, 'cordis.patch.yml'))
  const packagePath = join(cli, 'package.json')
  const editedManifest = JSON.stringify({ ...JSON.parse(read(packagePath)), custom: true })
  writeFileSync(packagePath, editedManifest)
  install()
  assert.equal(read(packagePath), editedManifest)
  assert.equal(read(join(web, 'cordis.patch.yml')), before)
  install({ mode: 'draft', memory: true })
  for (const dir of [web, cli]) {
    const patch = read(join(dir, 'cordis.patch.yml'))
    assert.match(patch, /mode: draft/)
    assert.match(patch, /id: research-memory\n +disabled: false/)
  }
})

test('custom patch, generated file edited by user, and old preset never overwritten', t => {
  const { home, web, cli, install } = fixture(t)
  const legacy = join(home, '.agent-presets', 'research')
  mkdirSync(legacy, { recursive: true })
  writeFileSync(join(legacy, 'agent.cordis.yml'), 'my old preset')
  install()
  const custom = '# dsh-research: keep this custom profile\n- id: my-service\n  disabled: true\n'
  writeFileSync(join(web, 'cordis.patch.yml'), custom)
  const cliEdit = read(join(cli, 'cordis.patch.yml')) + '\n# local override'
  writeFileSync(join(cli, 'cordis.patch.yml'), cliEdit)
  const result = install({ mode: 'draft' })
  assert.deepEqual(result.map(entry => entry.status), ['skipped', 'skipped'])
  for (const { proposal } of result) assert.match(read(proposal), /mode: draft/)
  assert.equal(read(join(web, 'cordis.patch.yml')), custom)
  assert.equal(read(join(cli, 'cordis.patch.yml')), cliEdit)
  assert.equal(read(join(legacy, 'agent.cordis.yml')), 'my old preset')
  writeFileSync(result[0].proposal, 'my proposed patch')
  assert.equal(install()[0].proposal, undefined)
  assert.equal(read(result[0].proposal), 'my proposed patch')
})

test('a foreign CLI profile without an active patch is not adopted', t => {
  const { cli, install } = fixture(t)
  mkdirSync(cli, { recursive: true })
  writeFileSync(join(cli, 'package.json'), '{"name":"foreign"}')
  assert.equal(install()[1].status, 'skipped')
  assert.equal(existsSync(join(cli, 'cordis.patch.yml')), false)
  assert.equal(read(join(cli, 'package.json')), '{"name":"foreign"}')
})

test('checkout paths with YAML syntax and replacement tokens are quoted literally', t => {
  const { home } = fixture(t)
  const special = join(home, 'work #1 $&')
  for (const part of ['patches', 'preset']) cpSync(join(root, part), join(special, part), { recursive: true })
  const { web, cli } = renderPatches(special)
  for (const patch of [web, cli]) {
    assert.ok(patch.includes(JSON.stringify(special.replaceAll('\\', '/') + '/plugins/citation-guard.js')))
  }
})
