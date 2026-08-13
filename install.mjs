#!/usr/bin/env node
/**
 * dsh-research installer — one command, cross-platform (macOS / Linux / Windows).
 *
 *   node install.mjs            install or update everything
 *   node install.mjs --check    show what would change, touch nothing
 *   node install.mjs --no-ppt   skip the optional PPT engine (open-kimi-ppt-skill)
 *   node install.mjs --profile <name>   target another dsh profile (default: web)
 *
 * What it does:
 *   1. verifies the dsh CLI and git are available
 *   2. clones the optional PPT engine into vendor/ and links/copies its skill
 *   3. renders the research preset template (absolute paths for THIS checkout)
 *      into $DSH_HOME/.agent-presets/research/
 *   4. installs two opt-in dsh tool packages into the profile via `dsh plugin`
 *   5. installs the profile patch layer (schedule, time context, session search)
 *
 * Idempotent: reruns overwrite only what this project owns.
 */

import { spawnSync } from 'node:child_process'
import {
  existsSync, mkdirSync, readFileSync, writeFileSync, cpSync, symlinkSync,
  rmSync, lstatSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(fileURLToPath(import.meta.url))
const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const IS_WINDOWS = process.platform === 'win32'

const args = process.argv.slice(2)
const CHECK = args.includes('--check')
const NO_PPT = args.includes('--no-ppt')
const profileFlag = args.indexOf('--profile')
const PROFILE = profileFlag !== -1 && args[profileFlag + 1] !== undefined ? args[profileFlag + 1] : 'web'

const PPT_REPO = 'https://github.com/WangEn/open-kimi-ppt-skill.git'
const VENDOR_PPT = join(ROOT, 'vendor', 'open-kimi-ppt-skill')
// The PPT skill must live at ~/.agents/skills/open-kimi-ppt: its SKILL.md
// hardcodes that path in the export/QA commands the model runs, and dsh scans
// ~/.agents/skills by default. Any other location makes the model chase a
// directory that does not exist.
const AGENTS_SKILLS = process.env.DSH_AGENTS_HOME !== undefined
  ? join(process.env.DSH_AGENTS_HOME, 'skills')
  : join(homedir(), '.agents', 'skills')
const SKILL_LINK = join(AGENTS_SKILLS, 'open-kimi-ppt')
const TOOL_PACKAGES = [
  '@deepseek-ai/dsh-tool-terminal@0.0.1-rc.5',
  '@deepseek-ai/dsh-tool-session-query@0.0.1-rc.1',
]

const ok = (message) => console.log(`  \u2713 ${message}`)
const todo = (message) => console.log(`  \u2192 ${message}`)
const warn = (message) => console.log(`  ! ${message}`)
const fail = (message) => {
  console.error(`\nERROR: ${message}`)
  process.exit(1)
}

/** Run a command, returning { status, stdout }; shell on Windows for .cmd shims. */
function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    encoding: 'utf8',
    shell: IS_WINDOWS,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  })
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

/** Absolute checkout path in the form the preset YAML embeds (forward slashes everywhere). */
function yamlPath(path) {
  return resolve(path).split(sep).join('/')
}

console.log(`\ndsh-research installer${CHECK ? ' (check mode — nothing will change)' : ''}`)
console.log(`  checkout: ${ROOT}`)
console.log(`  dsh home: ${DSH_HOME}`)
console.log(`  profile:  ${PROFILE}\n`)

// ── 1. prerequisites ─────────────────────────────────────────────────────────

if (run('dsh', ['--version']).status !== 0) {
  fail('the `dsh` CLI is not on PATH. Install DeepSeek Harness first: npm install -g @deepseek-ai/dsh')
}
ok('dsh CLI found')
const hasGit = run('git', ['--version']).status === 0
if (!hasGit && !NO_PPT) warn('git not found — the optional PPT engine will be skipped (install git to enable it)')

// ── 2. optional PPT engine (open-kimi-ppt-skill) ─────────────────────────────

if (NO_PPT) {
  todo('PPT engine skipped (--no-ppt); the group-meeting skill will deliver markdown reports only')
} else if (!hasGit) {
  // warned above
} else if (existsSync(join(VENDOR_PPT, 'skills', 'open-kimi-ppt', 'SKILL.md'))) {
  ok('PPT engine already vendored')
} else if (CHECK) {
  todo(`would clone ${PPT_REPO} -> vendor/open-kimi-ppt-skill`)
} else {
  console.log('  cloning the PPT engine (one-time, ~150 MB)…')
  const clone = run('git', ['clone', '--depth', '1', PPT_REPO, VENDOR_PPT], { stdio: ['ignore', 'inherit', 'inherit'] })
  if (clone.status !== 0) warn('clone failed — continuing without the PPT engine (re-run install.mjs to retry)')
  else ok('PPT engine vendored')
}

const vendoredSkill = join(VENDOR_PPT, 'skills', 'open-kimi-ppt')
if (!NO_PPT && existsSync(vendoredSkill)) {
  const linkState = (() => {
    try {
      return lstatSync(SKILL_LINK)
    } catch {
      return null
    }
  })()
  if (linkState !== null && (linkState.isSymbolicLink() || linkState.isDirectory())) {
    ok(`PPT skill already wired at ${SKILL_LINK}`)
  } else if (CHECK) {
    todo(`would link ${SKILL_LINK} -> vendor/open-kimi-ppt-skill/skills/open-kimi-ppt`)
  } else {
    mkdirSync(AGENTS_SKILLS, { recursive: true })
    try {
      // Junctions work on Windows without admin rights; POSIX gets a symlink.
      symlinkSync(vendoredSkill, SKILL_LINK, IS_WINDOWS ? 'junction' : 'dir')
      ok(`PPT skill linked at ${SKILL_LINK}`)
    } catch {
      cpSync(vendoredSkill, SKILL_LINK, { recursive: true })
      ok(`PPT skill copied to ${SKILL_LINK} (symlink unavailable)`)
    }
  }
}

// ── 3. the research agent preset ─────────────────────────────────────────────

const presetSource = join(ROOT, 'preset', 'research')
const presetTarget = join(DSH_HOME, '.agent-presets', 'research')
const composition = readFileSync(join(presetSource, 'agent.cordis.yml'), 'utf8')
  .replaceAll('{{DSH_RESEARCH_ROOT}}', yamlPath(ROOT))
// {{model}}/{{cwd}} are dsh prompt variables and must survive; only OUR placeholder may not.
if (composition.includes('{{DSH_RESEARCH_ROOT}}')) fail('template rendering left unresolved placeholders — file a bug')
if (CHECK) {
  todo(`would install preset -> ${presetTarget}`)
} else {
  mkdirSync(presetTarget, { recursive: true })
  writeFileSync(join(presetTarget, 'agent.cordis.yml'), composition)
  cpSync(join(presetSource, 'preset.yml'), join(presetTarget, 'preset.yml'))
  ok(`preset installed -> ${presetTarget}`)
}

// ── 4. opt-in dsh tool packages ──────────────────────────────────────────────

const profileModules = join(DSH_HOME, 'profiles', PROFILE, 'node_modules', '@deepseek-ai')
const missingPackages = TOOL_PACKAGES.filter((spec) => {
  const name = spec.slice(spec.indexOf('/') + 1, spec.lastIndexOf('@'))
  return !existsSync(join(profileModules, name))
})
if (missingPackages.length === 0) {
  ok('profile tool packages already installed')
} else if (CHECK) {
  todo(`would run: dsh plugin --profile ${PROFILE} add ${missingPackages.join(' ')}`)
} else {
  console.log('  installing profile tool packages (needs network)…')
  const add = run('dsh', ['plugin', '--profile', PROFILE, 'add', ...missingPackages], { stdio: ['ignore', 'inherit', 'inherit'] })
  if (add.status !== 0) fail(`dsh plugin add failed — run manually: dsh plugin --profile ${PROFILE} add ${missingPackages.join(' ')}`)
  ok('profile tool packages installed')
}

// ── 5. profile patch layer ───────────────────────────────────────────────────

const patchSource = join(ROOT, 'patches', 'web.cordis.patch.yml')
const patchTarget = join(DSH_HOME, 'profiles', PROFILE, 'cordis.patch.yml')
const patchOwned = (() => {
  if (!existsSync(patchTarget)) return true
  const current = readFileSync(patchTarget, 'utf8')
  if (current.includes('dsh-research')) return true
  const meaningful = current.split('\n').map(line => line.trim()).filter(line => line !== '' && !line.startsWith('#'))
  return meaningful.length === 1 && meaningful[0] === '[]'
})()
if (!patchOwned) {
  warn(`SKIPPED ${patchTarget}: it carries your own edits. Merge ${patchSource} into it manually.`)
} else if (CHECK) {
  todo(`would install profile patch -> ${patchTarget}`)
} else {
  mkdirSync(dirname(patchTarget), { recursive: true })
  cpSync(patchSource, patchTarget)
  ok(`profile patch installed -> ${patchTarget}`)
}

// ── 6. the `research` CLI profile (one-shot terminal runs) ──────────────────

const cliProfileDir = join(DSH_HOME, 'profiles', 'research')
const cliPatchTarget = join(cliProfileDir, 'cordis.patch.yml')
const cliPatch = readFileSync(join(ROOT, 'patches', 'research-cli.cordis.patch.yml'), 'utf8')
  .replaceAll('{{DSH_RESEARCH_ROOT}}', yamlPath(ROOT))
const cliOwned = !existsSync(cliPatchTarget) || readFileSync(cliPatchTarget, 'utf8').includes('dsh-research')
if (!cliOwned) {
  warn(`SKIPPED ${cliProfileDir}: a foreign 'research' profile already exists there.`)
} else if (CHECK) {
  todo(`would install CLI profile -> ${cliProfileDir} (usage: dsh --profile research "<task>")`)
} else {
  mkdirSync(cliProfileDir, { recursive: true })
  writeFileSync(join(cliProfileDir, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-research',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'] } },
  }, null, 2)}\n`)
  writeFileSync(join(cliProfileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  writeFileSync(join(cliProfileDir, 'cordis.yml'), '# dsh profile root — composed from bundle patches; edit cordis.patch.yml.\n[]\n')
  writeFileSync(cliPatchTarget, cliPatch)
  ok(`CLI profile installed -> ${cliProfileDir}`)
}

console.log(`\nDone. Three ways to use it:
  \u2022 Web UI:   restart \`dsh web\`, pick \u300c\u79d1\u7814\u6a21\u5f0f\u300d for new sessions
  \u2022 Terminal: dsh --profile research "\u5e2e\u6211\u67e5\u4e00\u4e0b XX \u65b9\u5411\u7684\u6700\u65b0\u8bba\u6587"
  \u2022 TUI/App:  node ${join(ROOT, 'client', 'research-tui.mjs')}  (or research-app.mjs)\n`)
