// gpt-hub/nudger/nudger.mjs — background watcher that wakes the ChatGPT chat tab
// (via Chrome DevTools Protocol) whenever a new task lands in the hub inbox.
//
// Утечка вкладок: раньше при несовпадении URL на каждую задачу открывалась НОВАЯ
// вкладка и они накапливались (память росла). Теперь вкладка агента запоминается и
// переиспользуется, поиск идёт по id беседы (/c/<uuid>), дубликаты закрываются на старте.
//
// Привязка к машине живёт в «Инструкциях проекта» ChatGPT (deviceName), поэтому текст
// тычка по умолчанию нейтральный. При необходимости задайте свой через GPT_NUDGE_TEXT.
import { chromium } from 'playwright-core'
import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'

const HUB = process.env.GPT_HUB_ROOT || join(homedir(), 'gpt-hub')
const CDP = process.env.GPT_CDP_URL || 'http://127.0.0.1:9222'
const NUDGE = process.env.GPT_NUDGE_TEXT || 'продолжай'
const POLL_MS = 3000

const statePath = join(HUB, 'nudger', 'state.json')
let nudged = {}
try { nudged = JSON.parse(await readFile(statePath, 'utf8')) } catch {}

// Record our pid so the dsh plugin can detect and restart us.
await mkdir(join(HUB, 'nudger'), { recursive: true })
await writeFile(join(HUB, 'nudger', 'nudger.pid'), String(process.pid), 'utf8')

// agent -> conversation URL map (optional; enables auto-opening the chat tab).
const agentsFile = join(HUB, 'nudger', 'agents.json')
let agents = {}
try { agents = JSON.parse(await readFile(agentsFile, 'utf8')) } catch {}

// Открытые нами вкладки: agentId -> page. Переиспользуются, не плодятся.
const openedPages = new Map()

async function saveState() {
  await mkdir(join(HUB, 'nudger'), { recursive: true })
  await writeFile(statePath, JSON.stringify(nudged, null, 2), 'utf8')
}

let browser
async function getBrowser() {
  if (browser && browser.isConnected()) return browser
  browser = await chromium.connectOverCDP(CDP)
  console.log('[nudger] connected to browser')
  return browser
}

/** id беседы из URL вида /c/<uuid> или /g/g-p-…/c/<uuid>; иначе null. */
function convIdOf(url) {
  const m = /\/c\/([0-9a-fA-F-]{8,})/.exec(url || '')
  return m ? m[1].toLowerCase() : null
}

function allPages(b) {
  return b.contexts().flatMap(ctx => ctx.pages())
}

/** Закрыть дубликаты вкладок одной и той же беседы, оставив по одной. */
async function closeDuplicateChatTabs(b) {
  const seen = new Map()
  let closed = 0
  for (const page of allPages(b)) {
    const id = convIdOf(page.url())
    if (!id) continue
    if (!seen.has(id)) { seen.set(id, page); continue }
    try { await page.close(); closed++ } catch {}
  }
  if (closed > 0) console.log(`[nudger] closed ${closed} duplicate chat tab(s)`)
  return closed
}

/**
 * Close "foreign duplicates": tabs of the same conversation that are NOT the working
 * tab of an agent. They appear on double-open/prerender and each one holds memory.
 */
async function closeForeignDuplicates(b, keepSet) {
  const keepIds = new Set()
  for (const page of keepSet) {
    const id = convIdOf(page.url())
    if (id) keepIds.add(id)
  }
  let closed = 0
  for (const page of allPages(b)) {
    if (page.isClosed() || keepSet.has(page)) continue
    const id = convIdOf(page.url())
    if (id && keepIds.has(id)) {
      try { await page.close(); closed++ } catch {}
    }
  }
  if (closed > 0) console.log(`[nudger] closed ${closed} foreign duplicate tab(s)`)
  return closed
}

/**
 * Close stray ChatGPT service tabs (settings/admin) left over from manual sessions.
 * Chat tabs and app-internal pages (runner.html, blob:) are left alone.
 */
async function closeStrayServiceTabs(b) {
  let closed = 0
  for (const page of allPages(b)) {
    if (page.isClosed()) continue
    if (/^https:\/\/chatgpt\.com\/(settings|admin)(\/|\?|$)/.test(page.url())) {
      try { await page.close(); closed++ } catch {}
    }
  }
  if (closed > 0) console.log(`[nudger] closed ${closed} stray service tab(s)`)
  return closed
}

async function findAgentPage(agentId) {
  const b = await getBrowser()
  const targetUrl = agents[agentId]
  const targetConv = convIdOf(targetUrl)

  // 1) Вкладка, которую мы уже открывали для этого агента, — если жива.
  const remembered = openedPages.get(agentId)
  if (remembered && !remembered.isClosed()) return remembered

  // 2) Любая существующая вкладка этой беседы. Сравнение по id, а не по строке URL:
  //    ChatGPT дописывает слаг проекта, из-за чего точное совпадение не срабатывало
  //    и открывалась ещё одна вкладка.
  for (const page of allPages(b)) {
    if (page.isClosed()) continue
    const url = page.url()
    const matched = targetUrl
      ? (url === targetUrl || (targetConv !== null && convIdOf(url) === targetConv))
      : /chatgpt\.com\/(?:c\/|g\/[^/]+\/c\/)/.test(url)
    if (matched) {
      openedPages.set(agentId, page)
      return page
    }
  }

  // 3) Ничего нет — открываем ОДНУ вкладку и запоминаем её.
  if (!targetUrl) return null
  const ctx = b.contexts()[0]
  if (!ctx) return null
  const page = await ctx.newPage()
  openedPages.set(agentId, page)
  await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
  console.log('[nudger] opened agent tab', agentId, targetUrl)
  return page
}

/** Wait until ChatGPT stops generating: typing+Enter during a response is swallowed. */
async function waitIdle(page, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const busy = await page.evaluate(() => {
      const stop = document.querySelector('[data-testid="stop-button"], button[aria-label*="Остановить"], button[aria-label*="Stop"]')
      const tail = document.body.innerText.slice(-300)
      return Boolean(stop) || /Stop generating|Остановить ответ|Прервать/i.test(tail)
    }).catch(() => false)
    if (!busy) return true
    await new Promise(r => setTimeout(r, 1000))
  }
  return false
}

async function composerBox(page) {
  const box = page.locator('div[contenteditable="true"][role="textbox"]').first()
  await box.waitFor({ state: 'visible', timeout: 30000 })
  return box
}

/** Clear the composer so a new nudge never concatenates with leftovers. */
async function clearComposer(page, box) {
  await box.click()
  await page.keyboard.press('Control+A')
  await page.keyboard.press('Delete')
}

/** The send counts only when the composer became empty. */
async function draftEmpty(box) {
  for (let i = 0; i < 12; i++) {
    await new Promise(r => setTimeout(r, 500))
    const draft = await box.innerText().catch(() => 'x')
    if (draft.trim() === '') return true
  }
  return false
}

async function nudge(page) {
  if (page.isClosed()) throw new Error('tab closed')
  await page.bringToFront()
  await waitIdle(page)
  const box = await composerBox(page)
  await clearComposer(page, box)
  await box.click()
  await page.keyboard.type(NUDGE)
  await page.keyboard.press('Enter')

  if (await draftEmpty(box)) {
    console.log('[nudger] nudge sent:', NUDGE)
    return
  }

  const send = page.locator('button[data-testid="send-button"], button[aria-label*="Отправить"], button[aria-label*="Send"]').first()
  if (await send.count() > 0) {
    await send.click().catch(() => {})
    if (await draftEmpty(box)) {
      console.log('[nudger] nudge sent via send button:', NUDGE)
      return
    }
  }

  // Not sent: wipe the draft so the retry cannot concatenate with it.
  await clearComposer(page, box).catch(() => {})
  throw new Error('nudge not sent: composer stayed non-empty')
}

async function scanHub() {
  const agentsDir = join(HUB, 'agents')
  let entries = []
  try { entries = await readdir(agentsDir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const id = entry.name
    const inbox = join(agentsDir, id, 'inbox.json')
    let task
    try { task = JSON.parse(await readFile(inbox, 'utf8')) } catch { continue }
    if (!task || !task.taskId) continue
    if (nudged[id] === task.taskId) continue
    console.log(`[nudger] new task ${task.taskId} for ${id}`)
    try {
      const page = await findAgentPage(id)
      if (!page) { console.log(`[nudger] no chatgpt.com/c/ tab found for ${id}`); continue }
      await nudge(page)
      nudged[id] = task.taskId
      await saveState()
      // one tab per conversation: duplicates and stray service tabs waste memory
      try {
        const bx = await getBrowser()
        await closeForeignDuplicates(bx, new Set(openedPages.values()))
        await closeStrayServiceTabs(bx)
      } catch {}
    } catch (e) {
      console.error('[nudger] nudge failed:', e.message)
      openedPages.delete(id) // пересоздадим вкладку в следующий раз
    }
  }
}

// Разовая уборка дубликатов при старте — чтобы старые вкладки не висели в памяти.
try { await closeDuplicateChatTabs(await getBrowser()) } catch (e) { console.error('[nudger] cleanup failed:', e.message) }

console.log('[nudger] started | hub=', HUB, '| cdp=', CDP, '| nudge=', JSON.stringify(NUDGE))
while (true) {
  try { await scanHub() } catch (e) { console.error('[nudger] error:', e.message) }
  await new Promise(r => setTimeout(r, POLL_MS))
}
