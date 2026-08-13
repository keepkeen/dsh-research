/**
 * Minimal fake of the Cordis context surface the dsh-research plugins touch:
 * tool registration, prompt sections, event listeners, and guards. Lets
 * plugin logic run under `node --test` without booting the harness.
 */

export function fakeCtx() {
  const tools = new Map()
  const sections = []
  const listeners = new Map()
  const guards = []
  const ctx = {
    tools: {
      register(definition) {
        if (tools.has(definition.name)) throw new Error(`duplicate tool ${definition.name}`)
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
      guard(fn) {
        guards.push(fn)
        return () => {}
      },
    },
    systemPrompt: {
      section(section) {
        sections.push(section)
        return () => {}
      },
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
      return () => {}
    },
    get() {
      return undefined
    },
    logger: { warn() {}, info() {}, error() {} },
  }
  return { ctx, tools, sections, listeners, guards }
}

/** Execute a registered tool the way the registry would: execute → render. */
export async function callTool(tools, name, args, { signal, agent } = {}) {
  const definition = tools.get(name)
  if (definition === undefined) throw new Error(`tool ${name} is not registered`)
  const exec = {
    callId: `test-${name}`,
    rootCallId: `test-${name}`,
    name,
    arguments: args,
    signal: signal ?? new AbortController().signal,
    ...agent === undefined ? {} : { agent },
    deferContext() {},
    concludeTurn() {},
  }
  const value = await definition.execute(args, exec)
  const content = definition.output.render(args, value)
  return { value, content, text: content.map(block => block.text ?? '').join('\n') }
}

/** Run the registered 'tools/pre-execute' listeners as a waterfall. */
export async function runPreExecute(listeners, exec) {
  const chain = listeners.get('tools/pre-execute') ?? []
  let index = 0
  const next = async () => {
    const listener = chain[index]
    index += 1
    if (listener === undefined) return { kind: 'allow' }
    return listener(exec, next)
  }
  return next()
}

/** A fake agent whose session header carries a workspace cwd. */
export function fakeAgent(cwd) {
  return { session: { header: { cwd } } }
}
