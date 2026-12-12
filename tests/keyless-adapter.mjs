/** Only loaded by tests/dsh-smoke.mjs in its disposable DSH home. */
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const require = createRequire(process.env.DSH_RESEARCH_SMOKE_CLI)
const { LlmAdapter } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href)
const good = '10.1234/fixture'
const missing = '10.1234/not-indexed'
const scenario = [
  ['write', { file_path: 'unverified.md', content: good }],
  ['verify_citations', { ids: [good, missing] }, /UNCHECKED/],
  ['write', { file_path: 'mixed.md', content: good + ' and ' + missing }, /1\/2 identifiers found/],
  ['apply_patch', { input: '*** Begin Patch\n*** Add File: blocked.bib\n+' + missing + '\n*** End Patch' }, /MISSING/],
  ['write', { file_path: 'checked.md', content: good }, /MISSING/],
]

class ScriptedAdapter extends LlmAdapter {
  step = 0
  async * stream({ messages, tools }) {
    const result = messages.findLast(message => message.role === 'tool')
    // DSH can request a session title concurrently, without an agent tool catalog.
    const call = tools?.some(tool => tool.name === 'verify_citations') ? scenario[this.step++] : undefined
    if (!call) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'research-smoke-complete' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'research-smoke-complete' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const [name, args, expected] = call
    if (expected) assert.match(JSON.stringify(result?.content), expected)
    const id = 'fixture-' + this.step
    const encoded = JSON.stringify(args)
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: encoded }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: encoded } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

export const name = 'research-smoke-adapter'
export const inject = ['llm']
export function apply(ctx) {
  // No provider calls or requests to public academic services.
  globalThis.fetch = async url => {
    const base = 'https://api.openalex.org/works/https://doi.org/'
    if (url === base + good) return Response.json({ doi: good, display_name: 'Fixture' })
    if (url === base + missing) return new Response('', { status: 404 })
    throw new Error('Unexpected network request in the offline DSH fixture')
  }
  ctx.llm.registerAdapter(['deepseek-official'], new ScriptedAdapter())
}
