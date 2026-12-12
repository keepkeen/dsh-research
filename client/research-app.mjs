#!/usr/bin/env node
/**
 * dsh-research desktop launcher — opens the harness Web UI as an app-style
 * window (no tabs, no address bar) using the Chrome/Edge/Chromium/Brave you
 * already have. Starts dsh web unless given its full launch URL; when this launcher
 * started the server, closing the window also stops it.
 *
 *   node client/research-app.mjs                 launch
 *   node client/research-app.mjs --url URL       full dsh launch URL (or DSH_RESEARCH_URL)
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
import { ensureServer, parseLaunchUrl } from './lib/harness.mjs'

const args = process.argv.slice(2)
const flag = (name) => {
  const index = args.indexOf(`--${name}`)
  if (index < 0) return undefined
  const value = args[index + 1]
  if (!value || value.startsWith('--')) throw new Error('Missing value for --' + name)
  return value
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
  else if (process.platform === 'win32') execFileSync('rundll32.exe', ['url.dll,FileProtocolHandler', url])
  else execFileSync('xdg-open', [url])
}

const browser = findBrowser()
const supplied = flag('url') ?? process.env.DSH_RESEARCH_URL
if (CHECK) {
  console.log(`browser: ${browser ?? '(none found — would open the system default browser)'}`)
  console.log(`server:  ${supplied ? parseLaunchUrl(supplied).url : `http://127.0.0.1:${flag('port') ?? '3080'} (start)`}`)
  process.exit(0)
}

const portFlag = flag('port')
const { url, launchUrl, child, stop } = await ensureServer({
  url: supplied,
  ...portFlag === undefined ? {} : { port: Number(portFlag) },
})

if (browser === null) {
  console.log('no Chromium-family browser found; opening the default browser instead')
  try { openDefault(launchUrl) } catch {
    await stop()
    throw new Error('Could not open the default browser')
  }
  if (child !== null) {
    console.log('server keeps running in this terminal — press Ctrl+C to stop it')
    const finish = () => { void stop().then(() => process.exit(0)) }
    process.once('SIGINT', finish)
    process.once('SIGTERM', finish)
    await new Promise(() => {})
  }
  process.exit(0)
}

// A dedicated profile keeps the app window independent from the user's
// browsing profile (and lets an already-running browser spawn a new process).
const profileDir = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'storages', 'research-app-profile')
try { mkdirSync(profileDir, { recursive: true }) } catch (error) {
  await stop()
  throw error
}
console.log(`opening ${url} as an app window (${browser})`)
const window_ = spawn(browser, [
  `--app=${launchUrl}`,
  `--user-data-dir=${profileDir}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-features=Translate',
  '--window-size=1280,860',
], { stdio: 'ignore' })

window_.once('error', async () => {
  console.error('Could not open the selected browser')
  await stop()
  process.exit(1)
})
window_.once('exit', () => {
  void (async () => {
    if (child !== null) {
      console.log('window closed — stopping the dsh web server this launcher started')
      await stop()
    }
    process.exit(0)
  })()
})
process.once('SIGINT', () => window_.kill())
process.once('SIGTERM', () => window_.kill())
