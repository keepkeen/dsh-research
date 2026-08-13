import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { fakeCtx, callTool, runPreExecute } from './fake-ctx.mjs'
import * as guard from '../plugins/citation-guard.js'

function boot(config) {
  const world = fakeCtx()
  guard.apply(world.ctx, config)
  return world
}

function writeExec(filePath, content) {
  return {
    name: 'write',
    arguments: { file_path: filePath, content },
    signal: new AbortController().signal,
  }
}

beforeEach(() => guard.resetVerificationCache())

test('registers the verify tool, section, and gate listener', () => {
  const { tools, sections, listeners } = boot()
  assert.ok(tools.has('verify_citations'))
  assert.equal(sections[0].name, 'research:citations')
  assert.equal(listeners.get('tools/pre-execute').length, 1)
})

test('enforce: false registers no gate', () => {
  const { listeners } = boot({ enforce: false })
  assert.equal(listeners.get('tools/pre-execute'), undefined)
})

test('non-document writes and clean documents pass the gate', async () => {
  const { listeners } = boot()
  const code = await runPreExecute(listeners, writeExec('/w/train.py', 'lr = 3e-4 # arXiv:2401.99999'))
  assert.equal(code.kind, 'allow', 'code files are not gated')
  const clean = await runPreExecute(listeners, writeExec('/w/notes.md', 'No citations here.'))
  assert.equal(clean.kind, 'allow')
})

test('a document write with unchecked ids is denied with recovery instructions', async () => {
  const { listeners } = boot()
  const decision = await runPreExecute(listeners, writeExec(
    '/w/related-work.md',
    'Transformers (arXiv:1706.03762) and AlphaFold (doi:10.1038/s41586-021-03819-2).',
  ))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /arXiv:1706\.03762/)
  assert.match(decision.reason, /10\.1038\/s41586-021-03819-2/)
  assert.match(decision.reason, /verify_citations/)
})

test('verify_citations verifies real ids, flags fabricated ones, then the gate opens', async () => {
  const { tools, listeners } = boot()
  const { value, text } = await callTool(tools, 'verify_citations', {
    ids: ['1706.03762', '10.1038/s41586-021-03819-2', '2477.00001'],
  })
  assert.equal(value.checked, 3)
  assert.ok(value.verified >= 2, `expected the two real ids verified, got ${JSON.stringify(value)}`)
  assert.ok(value.missing.includes('2477.00001'), 'the fabricated arXiv id must be missing')
  assert.match(text, /MISSING/)

  // Attempted ids (even the missing one) now pass the write gate.
  const decision = await runPreExecute(listeners, writeExec(
    '/w/related-work.md',
    'Transformers (arXiv:1706.03762), AlphaFold (10.1038/s41586-021-03819-2), and a bad id arXiv:2477.00001.',
  ))
  assert.equal(decision.kind, 'allow')
})

test('verify_citations scans free text and handles nonsense ids', async () => {
  const { tools } = boot()
  const { value } = await callTool(tools, 'verify_citations', {
    text: 'See arXiv:1706.03762v5.',
    ids: ['definitely-not-an-id'],
  })
  assert.equal(value.checked, 2)
  const nonsense = value.results.find(result => result.id === 'definitely-not-an-id')
  assert.equal(nonsense.status, 'missing')
  const real = value.results.find(result => result.id === '1706.03762')
  assert.equal(real.status, 'verified')
  assert.match(real.title, /attention/i)
})

test('str_replace_editor edits are gated too', async () => {
  const { listeners } = boot()
  const decision = await runPreExecute(listeners, {
    name: 'str_replace_editor',
    arguments: { command: 'str_replace', path: '/w/paper.tex', old_str: 'x', new_str: '\\cite{foo} arXiv:2411.87654' },
    signal: new AbortController().signal,
  })
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /2411\.87654/)
})
