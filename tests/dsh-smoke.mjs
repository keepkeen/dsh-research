/**
 * Optional offline conformance check. Pass the npm prefix where an actual
 * @deepseek-ai/dsh CLI is installed. No API key, model request or user profile.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

if (!process.argv[2]) throw new Error('Usage: node tests/dsh-smoke.mjs <DSH npm prefix>')
const prefix = resolve(process.argv[2])
const modules = join(prefix, 'node_modules')
const cli = join(modules, '@deepseek-ai/dsh/package.json')
const version = JSON.parse(readFileSync(cli, 'utf8')).version
const require = createRequire(cli)
const load = name => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)).href)
const { Context } = await load('cordis')
const root = fileURLToPath(new URL('..', import.meta.url))
const home = mkdtempSync(join(tmpdir(), 'dsh-research-smoke-'))
const env = {
  ...process.env, HOME: home, DSH_HOME: join(home, '.dsh'), DSH_TELEMETRY_DISABLED: '1',
  PATH: join(modules, '.bin') + (process.platform === 'win32' ? ';' : ':') + process.env.PATH,
}
const run = (command, args) => execFileSync(command, args, {
  cwd: root, env, encoding: 'utf8', shell: process.platform === 'win32',
})
try {
  run(process.execPath, ['install.mjs', '--no-ppt'])
  for (const profile of ['web', 'research']) {
    const config = run('dsh', ['--profile', profile, '--dump-config'])
    if (profile === 'web') assert.match(config, /id: preset-research/)
    assert.equal(config.match(/id: research-citation-guard/g)?.length, 1)
    assert.match(config, /mode: strict/)
    assert.doesNotMatch(config, /DSH_RESEARCH_ROOT|CITATION_MODE|MEMORY_DISABLED/)
    assert.match(run('dsh', ['--profile', profile, '--help']), /Usage:/)
  }

  // Verify actual filesystem mutations via the headless entry point too.
  const workspace = join(home, 'workspace')
  mkdirSync(workspace)
  const overlay = join(home, 'offline.patch.yml')
  writeFileSync(overlay, [
    '- id: llm-deepseek', '  disabled: true',
    '- insert:', '    - id: research-smoke-adapter',
    '      name: ' + JSON.stringify(join(root, 'tests', 'keyless-adapter.mjs')), '',
  ].join('\n'))
  const runResult = execFileSync('dsh', ['--profile', 'research', '--patch', overlay, 'exercise citations'], {
    cwd: workspace, encoding: 'utf8', timeout: 45_000, shell: process.platform === 'win32',
    env: { ...env, DEEPSEEK_API_KEY: '', DSH_RESEARCH_SMOKE_CLI: cli, DSH_AGENTS_HOME: join(home, '.agents') },
  })
  assert.match(runResult, /research-smoke-complete/)
  for (const path of ['unverified.md', 'mixed.md', 'blocked.bib']) assert.equal(existsSync(join(workspace, path)), false)
  assert.equal(readFileSync(join(workspace, 'checked.md'), 'utf8'), '10.1234/fixture')
  console.log('DSH ' + version + ': keyless CLI write/verify/retry and apply_patch passed')

  for (const mode of ['strict', 'draft']) {
    const ctx = new Context()
    const originalFetch = globalThis.fetch
    try {
      const alpha = version.startsWith('0.3.')
      if (alpha) {
        await ctx.plugin((await load('dsh-session-data-persisted')).default)
        await ctx.plugin((await load('dsh-session-projection')).default)
      }
      await ctx.plugin((await load('dsh-system-prompt')).default)
      await ctx.plugin((await load('dsh-tools')).default)
      await ctx.plugin(await load(alpha ? 'dsh-tool-registry-native' : 'dsh-tool-executor-native'))
      for (const plugin of ['papers', 'pdf', 'experiment', 'citation-guard', 'latex', 'openreview', 'deadlines', 'meeting']) {
        await ctx.plugin(await import('../plugins/' + plugin + '.js'), plugin === 'citation-guard' ? { mode } : {})
      }
      const tools = alpha ? ctx.tools.getAll() : ctx.tools.schemas()
      assert.ok(tools.some(tool => tool.name === 'verify_citations'))
      let writes = 0
      ctx.tools.register({
        name: 'write', description: 'in-memory test sink', parameters: { type: 'object' },
        output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'saved' }] },
        async execute() { writes++; return 'saved' },
      })
      let id = 0
      const invoke = async (name, args) => {
        const batch = await ctx.tools.execute({
          calls: [{ type: 'tool-call', id: 'call-' + (++id), name, arguments: JSON.stringify(args) }],
          signal: new AbortController().signal,
        })
        return batch.results[0].result
      }
      const write = () => invoke('write', { file_path: 'paper.tex', content: 'doi:10.1234/example' })
      const verify = () => invoke('verify_citations', { ids: ['10.1234/example'] })
      assert.equal((await write()).isError, true)
      globalThis.fetch = async () => new Response('', { status: 503 })
      assert.deepEqual((await verify()).value.unverifiable, ['10.1234/example'])
      const retry = await write()
      assert.equal(retry.isError, mode === 'strict')
      if (mode === 'draft') assert.match(JSON.stringify(retry.content), /DRAFT ONLY/)
      globalThis.fetch = async () => new Response('', { status: 404 })
      assert.deepEqual((await verify()).value.missing, ['10.1234/example'])
      assert.equal((await write()).isError, true)
      globalThis.fetch = async () => Response.json({ doi: 'https://doi.org/10.1234/example', display_name: 'Fixture' })
      assert.equal((await verify()).value.verified, 1)
      assert.equal((await write()).isError, false)
      assert.equal(writes, mode === 'strict' ? 1 : 2)
      console.log('DSH ' + version + ': ' + tools.length + ' tools, ' + mode + ' guard passed')
    } finally {
      globalThis.fetch = originalFetch
      await ctx.fiber.dispose()
    }
  }
} finally {
  rmSync(home, { force: true, recursive: true })
}
