/** Render the two DSH profile overlays without parsing/re-serializing users' YAML. */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

const hash = body => createHash('sha256').update(body).digest('hex')
const managed = body => '# dsh-research managed sha256:' + hash(body) + '\n' + body
const indent = (text, spaces) => text.trimEnd().split('\n')
  .map(line => line ? ' '.repeat(spaces) + line : '').join('\n')

// Exact unedited templates from the directory-preset installer (301f3f4).
// A comment mentioning this project is not proof that a file is ours.
const EMPTY_PROFILE_HASH = 'ef189a8c27db6d63930aa3046a3040482e952eafcb7487c644d508e8d461f027'
const LEGACY = {
  web: 'af7009d89447b3ea44af0938ebc2caad0f8d3066a60424247047dcd3b7c6a0e5',
  cli: 'b597dc020f44fe6a53797d08419d7a91b931832a6b0cf441c719522e3c9d998a',
}

export function renderPatches(root, { mode = 'strict', memory = false } = {}) {
  const source = path => readFileSync(join(root, path), 'utf8').replaceAll('\r\n', '\n')
  const path = resolve(root).split(sep).join('/')
  const render = text => managed(text
    .replace(/\{\{DSH_RESEARCH_ROOT\}\}(\/[^\r\n]*)/g, (_, suffix) => JSON.stringify(path + suffix))
    .replaceAll('{{DSH_RESEARCH_ROOT}}', () => path)
    .replaceAll('{{CITATION_MODE}}', mode)
    .replaceAll('{{MEMORY_DISABLED}}', String(!memory)))
  const web = source('patches/web.cordis.patch.yml')
    .replace('{{PRESET_META}}', () => indent(source('preset/research/preset.yml'), 8))
    .replace('{{PRESET_PLUGINS}}', () => indent(source('preset/research/agent.cordis.yml'), 10))
  return { web: render(web), cli: render(source('patches/research-cli.cordis.patch.yml')) }
}

function owned(file, kind, root) {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return true
  if (!stat.isFile()) return false
  const text = readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
  if (text === managed(text.slice(text.indexOf('\n') + 1))) return true
  if (kind === 'web' && (text.trim() === '[]' || hash(text) === EMPTY_PROFILE_HASH)) return true
  const template = kind === 'web' ? text : text.replaceAll(resolve(root).split(sep).join('/'), '{{DSH_RESEARCH_ROOT}}')
  return hash(template) === LEGACY[kind]
}

/** Only ever create missing scaffold files. DSH owns existing profile metadata. */
function scaffold(dir, name, bundle) {
  mkdirSync(dir, { recursive: true })
  const files = {
    'package.json': JSON.stringify({
      name: 'dsh-profile-' + name, private: true, dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/' + bundle] } },
    }, null, 2) + '\n',
    'pnpm-workspace.yaml': 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n',
    'cordis.yml': '# Profile root; edit cordis.patch.yml.\n[]\n',
  }
  for (const [file, content] of Object.entries(files)) {
    if (!existsSync(join(dir, file))) writeFileSync(join(dir, file), content, { flag: 'wx' })
  }
}

function writePatch(target, content) {
  const temp = target + '.' + process.pid + '.tmp'
  writeFileSync(temp, content, { flag: 'wx', mode: 0o600 })
  renameSync(temp, target)
}

export function installProfiles({ root, home, profile, check, mode, memory }) {
  const overlays = renderPatches(root, { mode, memory })
  return ['web', 'cli'].map(kind => {
    const web = kind === 'web'
    const name = web ? profile : 'research'
    const dir = join(home, 'profiles', name)
    const target = join(dir, 'cordis.patch.yml')
    const existingProfile = ['package.json', 'cordis.yml', 'pnpm-workspace.yaml'].some(file => existsSync(join(dir, file)))
    if ((existingProfile && !existsSync(target)) || !owned(target, kind, root)) {
      // Hand-edited profiles require manual merging. Provide a standalone
      // proposal outside the active patch layer, never overwrite a prior edit.
      const proposal = join(dir, 'dsh-research.proposed.yml')
      if (!check) {
        if (!owned(proposal, kind, root)) return { kind, target, status: 'skipped' }
        writePatch(proposal, overlays[kind])
      }
      return { kind, target, status: 'skipped', proposal }
    }
    if (!check) {
      scaffold(dir, name, web ? 'dsh-web-app' : 'dsh-headless')
      writePatch(target, overlays[kind])
    }
    return { kind, target, status: check ? 'planned' : 'installed' }
  })
}
