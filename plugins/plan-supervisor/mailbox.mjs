import { mkdir, readFile, writeFile, rm, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { hostname } from 'node:os'
import { randomBytes } from 'node:crypto'

export function newTaskId() { return `t-${Date.now()}-${randomBytes(3).toString('hex')}` }
const agentDir = (root, id) => join(root, 'agents', id)
const readJson = async path => { try { return JSON.parse(await readFile(path, 'utf8')) } catch { return null } }
const writeJson = async (path, value) => { const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`; await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8'); await rename(tmp, path) }

export async function validateAgents(root) {
  const raw = await readJson(join(root, 'nudger', 'agents.json'))
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, errors: ['agents.json missing or invalid'] }
  const errors = [], seen = new Map()
  for (const [id, url] of Object.entries(raw)) {
    if (!/^[-A-Z0-9]+$/.test(id)) errors.push(`${id}: invalid agent id`)
    if (typeof url !== 'string' || !/^https:\/\/chatgpt\.com\/.*\/c\/[0-9a-f-]{8,}/i.test(url)) errors.push(`${id}: invalid ChatGPT conversation URL`)
    const match = typeof url === 'string' ? /\/c\/([0-9a-f-]{8,})/i.exec(url) : null
    if (match) { const prior = seen.get(match[1].toLowerCase()); if (prior) errors.push(`${id}: duplicate conversation with ${prior}`); else seen.set(match[1].toLowerCase(), id) }
  }
  return { ok: errors.length === 0, count: Object.keys(raw).length, errors, agents: raw }
}

export async function sendTask(root, agentId, prompt, taskId) {
  if (!agentId || typeof agentId !== 'string' || !prompt || typeof prompt !== 'string') throw new Error('agentId and prompt are required')
  const bindings = await validateAgents(root)
  if (!bindings.ok) throw new Error(`agent bindings invalid: ${bindings.errors.join('; ')}`)
  if (!Object.prototype.hasOwnProperty.call(bindings.agents, agentId)) throw new Error(`agent "${agentId}" is not registered`)
  await mkdir(agentDir(root, agentId), { recursive: true })
  const inbox = join(agentDir(root, agentId), 'inbox.json')
  const existing = await readJson(inbox)
  if (existing && existing.taskId) throw new Error(`agent "${agentId}" already has pending task "${existing.taskId}"`)
  const id = taskId || newTaskId()
  await writeJson(inbox, { taskId: id, agentId, machine: hostname(), prompt, sentAt: new Date().toISOString() })
  return { taskId: id, agentId, inbox }
}

export function sleep(ms, signal) { return new Promise((resolve, reject) => { if (signal?.aborted) return reject(new Error('aborted')); const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms); const onAbort = () => { clearTimeout(timer); reject(new Error('aborted')) }; signal?.addEventListener('abort', onAbort, { once: true }) }) }

export async function waitResult(root, agentId, taskId, timeoutSec = 900, signal) {
  const deadline = Date.now() + (timeoutSec || 900) * 1000
  const dir = agentDir(root, agentId), outbox = join(dir, 'outbox.json'), inbox = join(dir, 'inbox.json')
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('aborted')
    const out = await readJson(outbox)
    if (out && out.taskId === taskId) {
      const expected = hostname().toLowerCase(), reported = typeof out.machine === 'string' ? out.machine.toLowerCase() : ''
      if (reported && reported !== expected) return { status: 'wrong-machine', text: `Expected ${expected}, got ${reported}` }
      await mkdir(join(root, 'done'), { recursive: true })
      await writeJson(join(root, 'done', `${taskId}.json`), out)
      const cur = await readJson(inbox)
      if (cur && cur.taskId === taskId) await rm(inbox, { force: true })
      await rm(outbox, { force: true })
      return { status: out.status === 'error' ? 'error' : 'done', text: typeof out.text === 'string' ? out.text : '' }
    }
    await sleep(3000, signal)
  }
  return { status: 'timeout', text: '' }
}
