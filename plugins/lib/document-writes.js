/**
 * Collect only text supplied for mutation. No reads from the host filesystem:
 * a tool may target a different workspace or a remote execution host.
 */
function* patchAdditions(input) {
  // DSH's apply_patch uses the Add/Update/Delete/Move grammar, not git
  // diff. Headers inside an update hunk with a leading space are context.
  let operation
  let path
  let additions = []
  for (const line of input.split(/\r?\n/)) {
    if (line.startsWith('+')) {
      if (operation === 'Add' || operation === 'Update') additions.push(line.slice(1))
      continue
    }
    if (!line.includes('***')) continue
    const header = (operation === 'Update' ? line : line.replace(/^\p{White_Space}+/u, ''))
      .replace(/\p{White_Space}+$/u, '')
    const file = header.match(/^\*\*\* (Add|Update|Delete) File: (.+)$/)
    if (file) {
      if (additions.length) yield { path, content: additions.join('\n') }
      operation = file[1]
      path = file[2]
      additions = []
    } else if (operation === 'Update' && header.startsWith('*** Move to: ')) {
      path = header.slice('*** Move to: '.length)
    }
  }
  if (additions.length) yield { path, content: additions.join('\n') }
}

/** Mutations from dsh-tool-fs and dsh-tool-str-replace-editor. */
export function* pendingDocumentWrites(name, args) {
  if (args === null || typeof args !== 'object') return
  if (name === 'apply_patch' && typeof args.input === 'string') {
    yield* patchAdditions(args.input)
    return
  }
  let path = args.file_path
  let content
  if (name === 'write') content = args.content
  else if (name === 'edit') content = args.new_string
  else if (name === 'str_replace_editor') {
    path = args.path
    if (args.command === 'create') content = args.file_text
    else if (args.command === 'insert' || args.command === 'str_replace') content = args.new_str
  }
  if (typeof path === 'string' && typeof content === 'string') yield { path, content }
}
