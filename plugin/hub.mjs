// Zero-dependency core for the gpt-hub file mailbox. Pure node:fs, so it can be
// unit-tested directly with node without loading the dsh tool runtime.
import { mkdir, readdir, readFile, writeFile, rm } from 'node:fs/promises'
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
  await writeFile(path, JSON.stringify(value, null, 2) + '\n', 'utf8')
}

export function newTaskId() {
  return `t-${Date.now()}-${randomBytes(3).toString('hex')}`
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
