#!/usr/bin/env node
/**
 * dsh-research installer — one command, cross-platform (macOS / Linux / Windows).
 *
 *   node install.mjs            install or update everything
 *   node install.mjs --check    show what would change, touch nothing
 *   node install.mjs --no-ppt   skip the optional PPT engine (open-kimi-ppt-skill)
 *   node install.mjs --profile <name>   target another dsh profile (default: web)
 *
 *   node install.mjs --draft            allow warned, unverifiable draft citations
 *   node install.mjs --with-memory      opt into the npx memory MCP service
 *
 * Renders native DSH profile patches. Never deletes legacy directory presets.
 */

import { spawnSync } from 'node:child_process'
import {
  existsSync, mkdirSync, cpSync, symlinkSync, lstatSync, readFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { installProfiles } from './profiles.mjs'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(fileURLToPath(import.meta.url))
const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const IS_WINDOWS = process.platform === 'win32'

const args = process.argv.slice(2)
const CHECK = args.includes('--check')
const NO_PPT = args.includes('--no-ppt')
const profileFlag = args.indexOf('--profile')
const PROFILE = profileFlag === -1 ? 'web' : args[profileFlag + 1]
const MODE = args.includes('--draft') ? 'draft' : 'strict'
const MEMORY = args.includes('--with-memory')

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

if (!PROFILE || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(PROFILE) || PROFILE.toLowerCase() === 'research') {
  fail('--profile expects a web profile name distinct from the research CLI profile')
}

console.log(`\ndsh-research installer${CHECK ? ' (check mode — nothing will change)' : ''}`)
console.log(`  checkout: ${ROOT}`)
console.log(`  dsh home: ${DSH_HOME}`)
console.log(`  profile:  ${PROFILE}\n`)

// ── 1. prerequisites ─────────────────────────────────────────────────────────

const cli = run('dsh', ['--version'])
if (cli.status !== 0) {
  fail('the `dsh` CLI is not on PATH. Install DeepSeek Harness first: npm install -g @deepseek-ai/dsh')
}
const version = cli.stdout.trim().replace(/^dsh\s+v?/, '')
if (!['0.2.2-rc.5', '0.3.0-alpha.1'].includes(version)) {
  warn('untested DSH version ' + version + '; tested: 0.2.2-rc.5, 0.3.0-alpha.1')
}
ok('dsh ' + version + '; citation mode: ' + MODE + '; memory MCP: ' + (MEMORY ? 'enabled' : 'disabled'))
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

// DSH ships the optional terminal/session packages transitively. Do not
// install 0.0.1-era profile overrides on top of a newer CLI.
const overrides = ['dsh-tool-terminal', 'dsh-tool-session-query'].filter(tool => {
  const manifest = join(DSH_HOME, 'profiles', PROFILE, 'node_modules', '@deepseek-ai', tool, 'package.json')
  return existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).version !== version
})
if (overrides.length) {
  warn('Version-mismatched old profile overrides. Update before starting: dsh plugin --profile '
    + PROFILE + ' add ' + overrides.map(tool => '@deepseek-ai/' + tool + '@' + version).join(' '))
  process.exitCode = 2
}
if (existsSync(join(DSH_HOME, '.agent-presets', 'research'))) {
  warn('Legacy .agent-presets/research was preserved but is no longer loaded; merge any customizations manually.')
}
const profiles = installProfiles({
  root: ROOT, home: DSH_HOME, profile: PROFILE, check: CHECK, mode: MODE, memory: MEMORY,
})
for (const item of profiles) {
  if (item.status === 'skipped') {
    warn('SKIPPED ' + item.target + ': existing profile or manual edits. '
      + (CHECK ? 'Re-run without --check for a proposed patch.'
        : item.proposal ? 'Review and merge manually: ' + item.proposal : 'Existing proposal also edited; left both unchanged.'))
  } else if (CHECK) {
    todo('would install ' + item.target)
  } else {
    ok('installed ' + item.target)
  }
}
if (profiles.some(item => item.status === 'skipped')) {
  warn('Manual merge required. No skipped profile was activated by this installer.')
  process.exitCode = 2
} else if (!CHECK && !overrides.length) {
  console.log('\nRestart dsh --profile ' + PROFILE + ' and select 科研模式, or run dsh --profile research "<task>".')
}
