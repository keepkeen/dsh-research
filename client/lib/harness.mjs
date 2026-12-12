/**
 * DSH Web launch for the desktop and terminal clients. A launch URL is a
 * credential, not a public address. Only the child that printed it is ours
 * to stop. Browser logins and terminal API peers never share a cookie.
 */
import { spawn } from 'node:child_process'
import { stripVTControlCharacters } from 'node:util'

/** Keep the mount path (reverse proxies) but never print the launch token. */
export function parseLaunchUrl(value) {
  let parsed
  try { parsed = new URL(value) } catch { throw new Error('Invalid dsh launch URL') }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
  if (parsed.username || parsed.password || parsed.hash ||
      !(parsed.protocol === 'https:' || (local && parsed.protocol === 'http:'))) {
    throw new Error('Use HTTPS or a loopback HTTP dsh launch URL without embedded credentials or fragments')
  }
  if (parsed.searchParams.size !== 1 || !/^[A-Za-z0-9_-]+$/.test(parsed.searchParams.get('token') ?? '')) {
    throw new Error('Pass the complete launch URL printed by dsh web --no-open, including ?token=…')
  }
  if (!parsed.pathname.endsWith('/')) parsed.pathname += '/'
  const launchUrl = parsed.href
  parsed.search = ''
  return { url: parsed.href, launchUrl }
}

export async function ensureServer({ url = process.env.DSH_RESEARCH_URL, port = 3080, quiet = false } = {}) {
  if (url !== undefined) return { ...parseLaunchUrl(url), child: null, stop: async () => {} }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Expected --port 1-65535')
  if (!quiet) process.stderr.write('starting dsh web --no-open on port ' + port + ' …\n')
  const child = spawn('dsh', ['web', '--no-open', '--port', String(port)], {
    shell: process.platform === 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DSH_TELEMETRY_DISABLED: process.env.DSH_TELEMETRY_DISABLED ?? '1' },
  })
  const exited = new Promise(resolve => child.once('close', resolve))
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    child.kill()
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000)
    try { await exited } finally { clearTimeout(timer) }
  }
  try {
    const launch = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('No dsh launch URL within 60s')), 60_000)
      child.once('close', () => {
        clearTimeout(timer)
        reject(new Error('dsh web exited before launch. Check the web profile or use --url for a running server.'))
      })
      child.once('error', () => reject(new Error('Could not run dsh. Install @deepseek-ai/dsh and check PATH.')))
      for (const pipe of [child.stdout, child.stderr]) {
        let pending = ''
        pipe.setEncoding('utf8')
        pipe.on('data', chunk => {
          if (pending === null) return // keep draining the child pipes
          pending = (pending + chunk).slice(-16_384)
          // Wait for the delimiter: a token may span several stdout chunks.
          const match = stripVTControlCharacters(pending).match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+(?=\s)/)
          if (!match) return
          clearTimeout(timer)
          pending = null
          try { resolve(parseLaunchUrl(match[0])) } catch (error) { reject(error) }
        })
      }
    })
    return { ...launch, child, stop }
  } catch (error) {
    await stop()
    throw error
  }
}
