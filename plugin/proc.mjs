// Zero-dependency process helpers for the gpt-hub plugin: detect/spawn the
// Chrome CDP instance and the nudger watcher. Pure node builtins.
import { spawn } from 'node:child_process'
import { get } from 'node:http'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

export function isCdpUp(port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const req = get({ host: '127.0.0.1', port, path: '/json/version', timeout: timeoutMs }, (res) => {
      res.resume()
      resolve(res.statusCode === 200)
    })
    req.on('error', () => resolve(false))
    req.on('timeout', () => { req.destroy(); resolve(false) })
  })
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
