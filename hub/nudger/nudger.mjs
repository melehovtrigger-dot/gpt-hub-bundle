// gpt-hub/nudger/nudger.mjs — background watcher that wakes the ChatGPT chat tab
// (via Chrome DevTools Protocol) whenever a new task lands in the hub inbox.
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
let lastNavigateAt = 0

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

async function findAgentPage(browser, agentId) {
  const targetUrl = agents[agentId]
  for (const ctx of browser.contexts()) {
    for (const page of ctx.pages()) {
      const url = page.url()
      if (targetUrl && url === targetUrl) return page
      if (!targetUrl && /chatgpt\.com\/(?:c\/|g\/[^/]+\/c\/)/.test(url)) return page
    }
  }
  // No matching tab: auto-open the agent's chat in a new tab (throttled).
  if (!targetUrl) return null
  if (Date.now() - lastNavigateAt < 60000) return null
  lastNavigateAt = Date.now()
  const ctx = browser.contexts()[0]
  if (!ctx) return null
  const page = await ctx.newPage()
  await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
  console.log('[nudger] opened agent tab', agentId, targetUrl)
  return page
}

async function nudge(page) {
  await page.bringToFront()
  const box = page.locator('div[contenteditable="true"][role="textbox"]').first()
  await box.waitFor({ state: 'visible', timeout: 30000 }).catch(() => {})
  await box.click()
  await page.keyboard.type(NUDGE)
  await page.keyboard.press('Enter')
  console.log('[nudger] nudge sent:', NUDGE)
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
      const b = await getBrowser()
      const page = await findAgentPage(b, id)
      if (!page) { console.log(`[nudger] no chatgpt.com/c/ tab found`); continue }
      await nudge(page)
      nudged[id] = task.taskId
      await saveState()
    } catch (e) {
      console.error('[nudger] nudge failed:', e.message)
    }
  }
}

console.log('[nudger] started | hub=', HUB, '| cdp=', CDP, '| nudge=', JSON.stringify(NUDGE))
while (true) {
  try { await scanHub() } catch (e) { console.error('[nudger] error:', e.message) }
  await new Promise(r => setTimeout(r, POLL_MS))
}
