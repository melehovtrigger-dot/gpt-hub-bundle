// Zero-dependency core for the gpt-hub file mailbox. Pure node:fs, so it can be
// unit-tested directly with node without loading the dsh tool runtime.
import { mkdir, readdir, readFile, writeFile, rm, rename, appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir, hostname } from 'node:os'
import { randomBytes } from 'node:crypto'

export const DEFAULT_ROOT = join(homedir(), 'gpt-hub')

export function resolveRoot(config) {
  return config && typeof config.root === 'string' && config.root.trim() !== ''
    ? config.root
    : DEFAULT_ROOT
}

export function agentDir(root, agentId) { return join(root, 'agents', agentId) }
export function inboxPath(root, agentId) { return join(agentDir(root, agentId), 'inbox.json') }
export function outboxPath(root, agentId) { return join(agentDir(root, agentId), 'outbox.json') }
export function donePath(root, taskId) { return join(root, 'done', `${taskId}.json`) }

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return null // missing file or a partial write — treat as "no result yet"
  }
}

async function writeJson(path, value) {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8')
  await rename(tmp, path)
}

export function newTaskId() {
  return `t-${Date.now()}-${randomBytes(3).toString('hex')}`
}

export async function logEvent(root, event, data = {}) {
  await mkdir(join(root, 'events'), { recursive: true })
  await appendFile(join(root, 'events', 'events.jsonl'), JSON.stringify({
    time: new Date().toISOString(), event, ...data,
  }) + '\n', 'utf8')
}

export async function eventStats(root) {
  const events = await recentEvents(root, 200)
  const stats = { total: 0, sent: 0, received: 0, timeouts: 0, byAgent: {}, averageDurationMs: null }
  let durationTotal = 0
  let durationCount = 0
  for (const e of events) {
    if (!e || typeof e !== 'object') continue
    stats.total += 1
    if (e.event === 'task_sent') stats.sent += 1
    if (e.event === 'result_received') stats.received += 1
    if (e.event === 'timeout_observed') stats.timeouts += 1
    if (typeof e.agentId === 'string') {
      const row = stats.byAgent[e.agentId] || { sent: 0, received: 0, timeouts: 0 }
      if (e.event === 'task_sent') row.sent += 1
      if (e.event === 'result_received') row.received += 1
      if (e.event === 'timeout_observed') row.timeouts += 1
      stats.byAgent[e.agentId] = row
    }
    if (Number.isFinite(e.durationMs)) { durationTotal += e.durationMs; durationCount += 1 }
  }
  stats.averageDurationMs = durationCount ? Math.round(durationTotal / durationCount) : null
  return stats
}

export async function recentEvents(root, limit = 20) {
  try {
    const text = await readFile(join(root, 'events', 'events.jsonl'), 'utf8')
    const rows = text.split(/\r?\n/).filter(Boolean).slice(-Math.max(1, Math.min(200, Number(limit) || 20)))
    return rows.map(line => { try { return JSON.parse(line) } catch { return { event: 'invalid_json', line } } })
  } catch { return [] }
}

function abortError() { return new Error('aborted') }

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) { reject(abortError()); return }
    const onAbort = () => { clearTimeout(timer); reject(abortError()) }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

export async function sendTask(root, agentId, prompt, taskId) {
  if (!agentId || typeof agentId !== 'string') throw new Error('agentId is required')
  if (!prompt || typeof prompt !== 'string') throw new Error('prompt is required')
  const bindings = await validateAgents(root)
  if (!bindings.ok) throw new Error(`agent bindings invalid: ${bindings.errors.join('; ')}`)
  if (!Object.prototype.hasOwnProperty.call(bindings.agents, agentId)) {
    throw new Error(`agent "${agentId}" is not registered in nudger/agents.json`)
  }
  await mkdir(agentDir(root, agentId), { recursive: true })
  const inbox = inboxPath(root, agentId)
  const existing = await readJson(inbox)
  if (existing && existing.taskId) {
    throw new Error(`agent "${agentId}" already has pending task "${existing.taskId}" — collect it with gpt_hub_wait first`)
  }
  const id = taskId || newTaskId()
  await writeJson(inbox, { taskId: id, agentId, machine: hostname(), prompt, sentAt: new Date().toISOString() })
  return { taskId: id, agentId, inbox }
}

export async function waitResult(root, agentId, taskId, timeoutSec, signal) {
  // ChatGPT/UTK permission prompts and long generations can exceed five minutes.
  // A timeout is only an observation; it must never manufacture an agent error.
  const deadline = Date.now() + (timeoutSec || 900) * 1000
  const outbox = outboxPath(root, agentId)
  const inbox = inboxPath(root, agentId)
  while (Date.now() < deadline) {
    if (signal && signal.aborted) throw abortError()
    const out = await readJson(outbox)
    if (out && out.taskId === taskId) {
      // Разграничение машин: ответ обязан прийти с той машины, куда отправляли
      // задачу. Иначе задание могло уехать на другой ПК из того же аккаунта.
      const expected = hostname().toLowerCase()
      const reported = typeof out.machine === 'string' ? out.machine.toLowerCase() : ''
      if (reported !== '' && reported !== expected) {
        return {
          status: 'wrong-machine',
          text: `ответ помечен машиной "${out.machine}", а задача отправлена на "${hostname()}". Задание НЕ принято (inbox сохранён): ${typeof out.text === 'string' ? out.text : ''}`,
        }
      }
      await mkdir(join(root, 'done'), { recursive: true })
      await writeJson(donePath(root, taskId), out)
      const cur = await readJson(inbox)
      if (cur && cur.taskId === taskId) await rm(inbox, { force: true })
      await rm(outbox, { force: true })
      return {
        status: out.status === 'error' ? 'error' : 'done',
        text: typeof out.text === 'string' ? out.text : '',
      }
    }
    await sleep(3000, signal)
  }
  return { status: 'timeout', text: '' }
}

export async function validateAgents(root) {
  const path = join(root, 'nudger', 'agents.json')
  const raw = await readJson(path)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, errors: ['agents.json missing or invalid'] }
  const errors = []
  const seen = new Map()
  for (const [agentId, url] of Object.entries(raw)) {
    if (!/^[-A-Z0-9]+$/.test(agentId)) errors.push(`${agentId}: invalid agent id`)
    if (typeof url !== 'string' || !/^https:\/\/chatgpt\.com\/.*\/c\/[0-9a-f-]{8,}/i.test(url)) errors.push(`${agentId}: invalid ChatGPT conversation URL`)
    const m = typeof url === 'string' ? /\/c\/([0-9a-f-]{8,})/i.exec(url) : null
    if (m) {
      const previous = seen.get(m[1].toLowerCase())
      if (previous) errors.push(`${agentId}: duplicate conversation with ${previous}`)
      else seen.set(m[1].toLowerCase(), agentId)
    }
  }
  return { ok: errors.length === 0, count: Object.keys(raw).length, errors, agents: raw }
}

export function inspectChatText(agentId, url, text) {
  const ids = [...new Set((String(text || '').match(/\b[A-Z][A-Z0-9-]*-A\d{3}\b/g) || []))]
  const expected = agentId.match(/\b[A-Z][A-Z0-9-]*-A\d{3}\b/)?.[0] || agentId
  const foundExpected = ids.includes(expected)
  const errors = []
  if (!foundExpected) errors.push(`expected identity ${expected} not found`)
  if (ids.length > 1) errors.push(`multiple identities found: ${ids.join(', ')}`)
  if (!/^https:\/\/chatgpt\.com\/.*\/c\/[0-9a-f-]{8,}/i.test(url || '')) errors.push('invalid conversation URL')
  return { ok: errors.length === 0, agentId, conversation: /\/c\/([0-9a-f-]{8,})/i.exec(url || '')?.[1] || null, identities: ids, errors }
}

export async function listAgents(root) {
  try {
    const entries = await readdir(join(root, 'agents'), { withFileTypes: true })
    return entries.filter(e => e.isDirectory()).map(e => e.name).sort()
  } catch {
    return []
  }
}

export async function agentStatus(root, agentId) {
  const ids = agentId ? [agentId] : await listAgents(root)
  const rows = []
  for (const id of ids) {
    const inbox = await readJson(inboxPath(root, id))
    const outbox = await readJson(outboxPath(root, id))
    rows.push({
      agentId: id,
      pendingTask: inbox && inbox.taskId ? inbox.taskId : null,
      lastResult: outbox && outbox.taskId ? outbox.taskId : null,
      lastStatus: outbox && outbox.status ? outbox.status : null,
    })
  }
  return rows
}
