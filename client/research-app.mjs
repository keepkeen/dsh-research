#!/usr/bin/env node
/**
 * dsh-research desktop launcher — opens the harness Web UI as an app-style
 * window (no tabs, no address bar) using the Chrome/Edge/Chromium/Brave you
 * already have. Finds or starts the dsh web server first; when this launcher
 * started the server, closing the window also stops it.
 *
 *   node client/research-app.mjs                 launch
 *   node client/research-app.mjs --url URL       attach to a running server
 *   node client/research-app.mjs --port 3080     port when self-starting
 *   node client/research-app.mjs --browser PATH  explicit browser binary
 *   node client/research-app.mjs --check         resolve everything, launch nothing
 *
 * macOS / Windows / Linux. Without any Chromium-family browser it falls back
 * to the system default browser (a plain tab).
 */

import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ensureServer } from './lib/harness.mjs'

const args = process.argv.slice(2)
const flag = (name) => {
  const index = args.indexOf(`--${name}`)
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : undefined
}
const CHECK = args.includes('--check')

/** Chromium-family binaries by platform, most preferred first. */
function browserCandidates() {
  const { env } = process
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      `${homedir()}/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`,
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ]
  }
  if (process.platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean)
    return roots.flatMap(root => [
      join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(root, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      join(root, 'Chromium', 'Application', 'chrome.exe'),
    ])
  }
  return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge', '/usr/bin/brave-browser']
}

function findBrowser() {
  const explicit = flag('browser')
  if (explicit !== undefined) {
    if (!existsSync(explicit)) throw new Error(`--browser path does not exist: ${explicit}`)
    return explicit
  }
  return browserCandidates().find(candidate => existsSync(candidate)) ?? null
}

/** Open `url` in the system default browser (plain tab fallback). */
function openDefault(url) {
  if (process.platform === 'darwin') execFileSync('open', [url])
  else if (process.platform === 'win32') execFileSync('cmd', ['/c', 'start', '', url])
  else execFileSync('xdg-open', [url])
}

const browser = findBrowser()
if (CHECK) {
  console.log(`browser: ${browser ?? '(none found — would open the system default browser)'}`)
  console.log(`server:  ${flag('url') ?? `http://127.0.0.1:${flag('port') ?? '3080'}${' (attach or start)'}`}`)
  process.exit(0)
}

const portFlag = flag('port')
const { url, child, stop } = await ensureServer({
  url: flag('url'),
  ...portFlag === undefined ? {} : { port: Number.parseInt(portFlag, 10) },
})

if (browser === null) {
  console.log('no Chromium-family browser found; opening the default browser instead')
  openDefault(url)
  if (child !== null) {
    console.log('server keeps running in this terminal — press Ctrl+C to stop it')
    process.on('SIGINT', () => { void stop().then(() => process.exit(0)) })
    await new Promise(() => {})
  }
  process.exit(0)
}

// A dedicated profile keeps the app window independent from the user's
// browsing profile (and lets an already-running browser spawn a new process).
const profileDir = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'storages', 'research-app-profile')
mkdirSync(profileDir, { recursive: true })
console.log(`opening ${url} as an app window (${browser})`)
const window_ = spawn(browser, [
  `--app=${url}`,
  `--user-data-dir=${profileDir}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-features=Translate',
  '--window-size=1280,860',
], { stdio: 'ignore' })

window_.once('exit', () => {
  void (async () => {
    if (child !== null) {
      console.log('window closed — stopping the dsh web server this launcher started')
      await stop()
    }
    process.exit(0)
  })()
})
process.on('SIGINT', () => {
  window_.kill()
})
