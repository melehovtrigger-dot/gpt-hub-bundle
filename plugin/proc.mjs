// Zero-dependency process helpers for the gpt-hub plugin: detect/spawn the
// Chrome CDP instance and the nudger watcher. Pure node builtins.
import { spawn } from 'node:child_process'
import { get } from 'node:http'

function getJson(port, path, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const req = get({ host: '127.0.0.1', port, path, timeout: timeoutMs }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { body += chunk })
      res.on('end', () => {
        try { resolve(res.statusCode === 200 ? JSON.parse(body) : null) } catch { resolve(null) }
      })
    })
    req.on('error', () => resolve(null))
    req.on('timeout', () => { req.destroy(); resolve(null) })
  })
}
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

export async function cdpTargets(port, timeoutMs = 3000) {
  const pages = await getJson(port, '/json/list', timeoutMs)
  return Array.isArray(pages) ? pages : []
}

export async function cdpHealth(port, timeoutMs = 3000) {
  const version = await getJson(port, '/json/version', timeoutMs)
  if (!version) return { ok: false, port, reason: 'cdp-unavailable' }
  const pages = await getJson(port, '/json/list', timeoutMs)
  return {
    ok: true,
    port,
    browser: typeof version.Browser === 'string' ? version.Browser : null,
    pageCount: Array.isArray(pages) ? pages.filter(p => p && p.type === 'page').length : null,
  }
}

export async function isCdpUp(port, timeoutMs = 2000) {
  return Boolean((await cdpHealth(port, timeoutMs)).ok)
}

export function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

export async function readPidFile(path) {
  try { return parseInt(await readFile(path, 'utf8'), 10) } catch { return null }
}

export async function writePidFile(path, pid) {
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, String(pid), 'utf8')
}

export function spawnDetached(command, args, cwd) {
  const child = spawn(command, args, { detached: true, stdio: 'ignore', cwd })
  child.unref()
  return child
}
