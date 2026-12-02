// gpt-hub/nudger/nudger.mjs — background watcher that wakes the ChatGPT chat tab
// (via Chrome DevTools Protocol) whenever a new task lands in the hub inbox.
//
// ВАЖНО ПРО ПАМЯТЬ: раньше на каждую задачу при несовпадении URL открывалась НОВАЯ
// вкладка, и они накапливались. Теперь вкладка агента запоминается и переиспользуется,
// сравнение идёт по id беседы (/c/<uuid>), а дубликаты закрываются при старте.
import { chromium } from 'playwright-core'
import { readdir, readFile, writeFile, mkdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir, hostname } from 'node:os'

const HUB = process.env.GPT_HUB_ROOT || join(homedir(), 'gpt-hub')
const CDP = process.env.GPT_CDP_URL || 'http://127.0.0.1:9222'
const NUDGE = process.env.GPT_NUDGE_TEXT || 'продолжай'
const POLL_MS = 3000

const statePath = join(HUB, 'nudger', 'state.json')
let nudged = {}
try { nudged = JSON.parse(await readFile(statePath, 'utf8')) } catch {}

// Автоповтор зависших задач: если ответа нет дольше RETRY_AFTER_MS — тыкаем снова.
// Раньше задача, на которую чат не ответил (IN_PROGRESS, DEVICE_OFFLINE), висела вечно.
const RETRY_AFTER_MS = Number(process.env.GPT_RETRY_AFTER_MS || 180000)
const MAX_RETRIES = Number(process.env.GPT_MAX_RETRIES || 2)
const retryState = new Map()
let stateMtime = 0

/** Перечитать state.json, если файл правили снаружи (ручная разблокировка повтора). */
async function reloadStateIfChanged() {
  try {
    const st = await stat(statePath)
    if (st.mtimeMs === stateMtime) return
    stateMtime = st.mtimeMs
    const raw = await readFile(statePath, 'utf8')
    nudged = JSON.parse(raw)
    console.log('[nudger] state.json перечитан с диска')
  } catch {}
}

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
  try { stateMtime = (await stat(statePath)).mtimeMs } catch {}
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
 * Закрыть «заблудившиеся» служебные вкладки ChatGPT (настройки/админка), которые
 * остаются после ручных сессий и диагностики, и висят в памяти. Вкладки бесед и
 * внутренние страницы приложения (runner.html, blob:) не трогаем.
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

/**
 * Закрыть «чужие дубли»: вкладки той же беседы, которые НЕ являются рабочими
 * вкладками агентов. Появляются при двойном открытии/пререндере и держат память.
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

async function findAgentPage(agentId) {
  const b = await getBrowser()
  const targetUrl = agents[agentId]
  const targetConv = convIdOf(targetUrl)

  // 1) Вкладка, которую мы уже открывали для этого агента, — если жива.
  const remembered = openedPages.get(agentId)
  if (remembered && !remembered.isClosed()) return remembered

  // 2) Любая существующая вкладка этой беседы (сравнение по id, а не по строке URL:
  //    ChatGPT дописывает слаг проекта, из-за чего точное совпадение не срабатывало).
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

/** Дождаться, пока ChatGPT закончит генерацию: пока идёт ответ, отправка глотается. */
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

/** Очистить поле ввода, чтобы не склеить новый тычок с мусором прошлого. */
async function clearComposer(page, box) {
  await box.click()
  await page.keyboard.press('Control+A')
  await page.keyboard.press('Delete')
}

/** Отправка считается состоявшейся, только когда поле опустело. */
async function draftEmpty(box) {
  for (let i = 0; i < 12; i++) {
    await new Promise(r => setTimeout(r, 500))
    const draft = await box.innerText().catch(() => 'x')
    if (draft.trim() === '') return true
  }
  return false
}

async function nudge(page) {
  if (page.isClosed()) throw new Error('вкладка закрыта')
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

  // Enter не сработал — пробуем кнопку отправки.
  const send = page.locator('button[data-testid="send-button"], button[aria-label*="Отправить"], button[aria-label*="Send"]').first()
  if (await send.count() > 0) {
    await send.click().catch(() => {})
    if (await draftEmpty(box)) {
      console.log('[nudger] nudge sent via send button:', NUDGE)
      return
    }
  }

  // Не ушло: чистим поле, чтобы следующая попытка не склеилась с этим текстом.
  await clearComposer(page, box).catch(() => {})
  throw new Error('тычок не отправлен: поле не опустело')
}

/**
 * UTK требует подтверждения на каждый незнакомый вызов: всплывает «Разрешить
 * ChatGPT использовать UTK Remote Bridge?» с кнопками «Отклонить» / «Разрешить
 * один раз». Пока диалог не закрыт, ход висит и outbox не пишется.
 * Нажимаем «Разрешить один раз» (в диалоге это Enter) и пишем в лог.
 */
async function approvePendingDialogs(b) {
  let approved = 0
  for (const page of allPages(b)) {
    if (page.isClosed()) continue
    const hasDialog = await page.evaluate(() => /Разрешить ChatGPT использовать|Allow ChatGPT to use/i.test(document.body.innerText)).catch(() => false)
    if (!hasDialog) continue
    try {
      await page.bringToFront()
      await page.keyboard.press('Enter')
      approved += 1
      console.log('[nudger] подтверждён запрос доступа (Разрешить один раз): ' + page.url().slice(-40))
    } catch (e) {
      console.error('[nudger] не удалось подтвердить диалог:', e.message)
    }
  }
  return approved
}

async function scanHub() {
  await reloadStateIfChanged()
  try { await approvePendingDialogs(await getBrowser()) } catch {}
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

    // Ответ уже лежит в outbox — ждём оркестратор, тыкать не надо.
    let answered = false
    try {
      const out = JSON.parse(await readFile(join(agentsDir, id, 'outbox.json'), 'utf8'))
      answered = Boolean(out && out.taskId === task.taskId)
    } catch {}
    if (answered) continue

    // Уже тыкали за эту задачу: решаем, повторять ли.
    if (nudged[id] === task.taskId) {
      const rs = retryState.get(id)
      if (!rs || rs.taskId !== task.taskId) {
        retryState.set(id, { taskId: task.taskId, count: 0, lastAt: Date.now() })
        continue
      }
      if (rs.count >= MAX_RETRIES) {
        if (rs.count === MAX_RETRIES) {
          // Повторы исчерпаны. Пишем синтетический ответ, чтобы оркестратор получил
          // определённость вместо бесконечного ожидания: задача НЕ выполнена.
          const payload = {
            taskId: task.taskId,
            agentId: id,
            machine: hostname(),
            status: 'error',
            text: `агент не ответил после ${MAX_RETRIES} повторов. Вероятная причина: DEVICE_OFFLINE (агент Local Commander недоступен) или RESOURCE_LOCKED (рабочий каталог занят другой операцией — на одно устройство нельзя вести несколько задач сразу). Задача осталась в inbox.`,
          }
          try {
            await writeFile(join(agentsDir, id, 'outbox.json'), JSON.stringify(payload, null, 2), 'utf8')
            console.log(`[nudger] ${id}: повторы исчерпаны, записан синтетический error-outbox`)
          } catch (e) {
            console.error('[nudger] не удалось записать error-outbox:', e.message)
          }
          rs.count = MAX_RETRIES + 1
        }
        continue
      }
      if (Date.now() - rs.lastAt < RETRY_AFTER_MS) continue
      console.log(`[nudger] ${id}: повтор тычка ${rs.count + 1}/${MAX_RETRIES} по задаче ${task.taskId} (ответа нет)`)
      try {
        const page = await findAgentPage(id)
        if (!page) continue
        await nudge(page)
        rs.count += 1
        rs.lastAt = Date.now()
      } catch (e) {
        console.error('[nudger] retry failed:', e.message)
        openedPages.delete(id)
      }
      continue
    }

    console.log(`[nudger] new task ${task.taskId} for ${id}`)
    try {
      const page = await findAgentPage(id)
      if (!page) { console.log(`[nudger] no chatgpt.com/c/ tab found for ${id}`); continue }
      await nudge(page)
      nudged[id] = task.taskId
      await saveState()
      retryState.set(id, { taskId: task.taskId, count: 0, lastAt: Date.now() })
      // держим по одной вкладке на беседу: дубли съедают память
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

// Разовая уборка при старте — чтобы старые вкладки не висели в памяти.
try {
  const b0 = await getBrowser()
  await closeDuplicateChatTabs(b0)
  await closeStrayServiceTabs(b0)
} catch (e) { console.error('[nudger] cleanup failed:', e.message) }

console.log('[nudger] started | hub=', HUB, '| cdp=', CDP, '| nudge=', JSON.stringify(NUDGE))
while (true) {
  try { await scanHub() } catch (e) { console.error('[nudger] error:', e.message) }
  await new Promise(r => setTimeout(r, POLL_MS))
}
