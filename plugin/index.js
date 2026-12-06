import { defineTool } from '@deepseek-ai/dsh-tools'
import { resolveRoot, sendTask, waitResult, listAgents, agentStatus, validateAgents, inspectChatText, logEvent, recentEvents, eventStats } from './hub.mjs'
import { cdpHealth, cdpTargets, isCdpUp, isPidAlive, readPidFile, spawnDetached } from './proc.mjs'
import { join } from 'node:path'

export const name = 'dsh-gpt-hub'
export const inject = ['tools']

const JSON_OUTPUT = {
  schema: { type: 'json' },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
}

function resolveConfig(config = {}) {
  const root = resolveRoot(config)
  const nudgerDir = typeof config.nudgerDir === 'string' && config.nudgerDir
    ? config.nudgerDir
    : join(root, 'nudger')
  return {
    root,
    chromePath: typeof config.chromePath === 'string' && config.chromePath
      ? config.chromePath
      : 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    nodePath: typeof config.nodePath === 'string' && config.nodePath ? config.nodePath : process.execPath,
    cdpPort: Number.isInteger(config.cdpPort) && config.cdpPort > 0 ? config.cdpPort : 9222,
    chromeProfile: typeof config.chromeProfile === 'string' && config.chromeProfile
      ? config.chromeProfile
      : join(root, 'chrome-profile'),
    nudgerDir,
    nudgerScript: join(nudgerDir, 'nudger.mjs'),
    nudgerPidFile: join(nudgerDir, 'nudger.pid'),
  }
}

async function ensureChrome(cfg) {
  if (await isCdpUp(cfg.cdpPort)) return { running: true, port: cfg.cdpPort, action: 'already-up' }
  spawnDetached(cfg.chromePath, [
    `--remote-debugging-port=${cfg.cdpPort}`,
    `--user-data-dir=${cfg.chromeProfile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--no-session-restore',
    'https://chatgpt.com/',
  ])
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 500))
    if (await isCdpUp(cfg.cdpPort)) return { running: true, port: cfg.cdpPort, action: 'started' }
  }
  return { running: false, port: cfg.cdpPort, action: 'spawned-but-not-responding' }
}

async function ensureNudger(cfg) {
  const pid = await readPidFile(cfg.nudgerPidFile)
  if (isPidAlive(pid)) return { running: true, pid, action: 'already-up' }
  spawnDetached(cfg.nodePath, [cfg.nudgerScript], cfg.nudgerDir)
  return { running: true, pid: null, action: 'started' }
}

async function processStatus(cfg) {
  return {
    chrome: { running: await isCdpUp(cfg.cdpPort), port: cfg.cdpPort },
    nudger: { running: isPidAlive(await readPidFile(cfg.nudgerPidFile)) },
  }
}

/**
 * Host-only tool plugin. Registers the gpt_hub_* tools on ctx.tools, including
 * gpt_hub_start to bring up the Chrome CDP instance and the nudger watcher.
 */
export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config)
  ctx.effect(() => {
    const definitions = [
      defineTool({
        name: 'gpt_hub_send',
        description: 'Write one task into the GPT hub inbox for a ChatGPT chat agent (driven via Local Commander on this '
          + 'PC). The agent polls its inbox and writes its answer to its outbox. Returns a taskId; then call gpt_hub_wait '
          + 'with that taskId to collect the result. One pending task per agent: sending again fails until the current task '
          + 'is collected.',
        parameters: {
          agent_id: { type: 'string', required: true, description: 'Agent id, e.g. "A001".' },
          prompt: { type: 'string', required: true, description: 'The task text for the agent.' },
          task_id: { type: 'string', description: 'Optional explicit task id; defaults to an auto-generated one.' },
        },
        output: JSON_OUTPUT,
        execute: async (args) => {
          const result = await sendTask(cfg.root, args.agent_id, args.prompt, args.task_id)
          return { ok: true, ...result }
        },
      }),
      defineTool({
        name: 'gpt_hub_batch',
        description: 'Send independent tasks to multiple registered agents and wait for all results in parallel. Refuses invalid or duplicate agent bindings.',
        parameters: {
          tasks: { type: 'array', required: true, description: 'Array of objects: {agent_id, prompt, task_id?}.' },
          timeout_sec: { type: 'number', description: 'Maximum seconds per task; default 900.' },
        },
        output: JSON_OUTPUT,
        execute: async (args, exec) => {
          if (!Array.isArray(args.tasks) || args.tasks.length === 0) throw new Error('tasks must be a non-empty array')
          if (args.tasks.length > 10) throw new Error('batch is limited to 10 tasks')
          const batchId = `b-${Date.now()}`
          const ids = args.tasks.map(t => t && t.agent_id)
          if (new Set(ids).size !== ids.length) throw new Error('batch contains duplicate agent_id values')
          const bindings = await validateAgents(cfg.root)
          if (!bindings.ok) throw new Error(`agent bindings invalid: ${bindings.errors.join('; ')}`)
          const sent = await Promise.all(args.tasks.map(async (task) => {
            const result = await sendTask(cfg.root, task.agent_id, task.prompt, task.task_id)
            await logEvent(cfg.root, 'task_sent', { agentId: task.agent_id, taskId: result.taskId, batch: true, batchId })
            return result
          }))
          const results = await Promise.all(sent.map(async (task) => {
            const startedAt = Date.now()
            const result = await waitResult(cfg.root, task.agentId, task.taskId, args.timeout_sec ?? 900, exec.signal)
            await logEvent(cfg.root, result.status === 'timeout' ? 'timeout_observed' : 'result_received', { agentId: task.agentId, taskId: task.taskId, status: result.status, durationMs: Date.now() - startedAt, batch: true, batchId })
            return { ...task, ...result, ok: result.status !== 'timeout' }
          }))
          return { ok: results.every(r => r.status === 'done'), batchId, count: results.length, results }
        },
      }),
      defineTool({
        name: 'gpt_hub_wait',
        description: 'Block until a GPT hub agent finishes a task and returns its answer. Default wait is 900 seconds; a timeout is only observational and does not create an error. Provide the taskId returned by '
          + 'gpt_hub_send. Polls the agent outbox; on completion moves the result to done/ and returns status '
          + '(done|error|timeout) plus the answer text. Honors cancellation.',
        parameters: {
          agent_id: { type: 'string', required: true, description: 'Agent id, e.g. "A001".' },
          task_id: { type: 'string', required: true, description: 'The taskId returned by gpt_hub_send.' },
          timeout_sec: { type: 'number', description: 'Max seconds to wait; default 900.' },
        },
        output: JSON_OUTPUT,
        execute: async (args, exec) => {
          const startedAt = Date.now()
           const result = await waitResult(cfg.root, args.agent_id, args.task_id, args.timeout_sec ?? 900, exec.signal)
           await logEvent(cfg.root, result.status === 'timeout' ? 'timeout_observed' : 'result_received', { agentId: args.agent_id, taskId: args.task_id, status: result.status, durationMs: Date.now() - startedAt })
          return {
            ok: result.status !== 'timeout',
            taskId: args.task_id,
            agentId: args.agent_id,
            ...result,
          }
        },
      }),
      defineTool({
        name: 'gpt_hub_stats',
        description: 'Summarize recent GPT hub task events by agent and duration.',
        parameters: {},
        output: JSON_OUTPUT,
        execute: async () => eventStats(cfg.root),
      }),
      defineTool({
        name: 'gpt_hub_events',
        description: 'Read recent structured GPT hub events from events/events.jsonl.',
        parameters: {
          limit: { type: 'number', description: 'Number of most recent events, default 20, maximum 200.' },
        },
        output: JSON_OUTPUT,
        execute: async (args) => ({ events: await recentEvents(cfg.root, args.limit ?? 20) }),
      }),
      defineTool({
        name: 'gpt_hub_health',
        description: 'Check hub infrastructure: Chrome CDP, browser page count, nudger process, and agent bindings.',
        parameters: {},
        output: JSON_OUTPUT,
        execute: async () => ({
          cdp: await cdpHealth(cfg.cdpPort),
          nudger: { pid: await readPidFile(cfg.nudgerPidFile), running: isPidAlive(await readPidFile(cfg.nudgerPidFile)) },
          agents: await validateAgents(cfg.root),
        }),
      }),
      defineTool({
        name: 'gpt_hub_chat_health',
        description: 'Check whether every configured agent conversation has an open Chrome CDP page; does not click or approve anything.',
        parameters: {},
        output: JSON_OUTPUT,
        execute: async () => {
          const bindings = await validateAgents(cfg.root)
          const targets = await cdpTargets(cfg.cdpPort)
          const pages = targets.filter(t => t && t.type === 'page')
          const rows = Object.entries(bindings.agents || {}).map(([agentId, url]) => {
            const id = /\/c\/([0-9a-f-]{8,})/i.exec(url)?.[1]?.toLowerCase() || null
            const page = pages.find(t => id && typeof t.url === 'string' && /\/c\/([0-9a-f-]{8,})/i.exec(t.url)?.[1]?.toLowerCase() === id)
            return { agentId, conversation: id, open: Boolean(page), url: page?.url || null }
          })
          return { ok: bindings.ok && rows.every(r => r.open), cdpPages: pages.length, agents: rows, bindingErrors: bindings.errors }
        },
      }),
      defineTool({
        name: 'gpt_hub_validate_agents',
        description: 'Validate agents.json: URL format and duplicate conversation ids before sending work.',
        parameters: {},
        output: JSON_OUTPUT,
        execute: async () => validateAgents(cfg.root),
      }),
      defineTool({
        name: 'gpt_hub_list_agents',
        description: 'List the GPT hub agent ids (subdirectories under the hub agents/ folder).',
        parameters: {},
        output: JSON_OUTPUT,
        execute: async () => ({ agents: await listAgents(cfg.root) }),
      }),
      defineTool({
        name: 'gpt_hub_status',
        description: 'Report hub status: each agent (or one given agent_id) its pending task id, last result id, last '
          + 'status, plus the Chrome and nudger process states.',
        parameters: {
          agent_id: { type: 'string', description: 'Optional agent id; omit to list all agents.' },
        },
        output: JSON_OUTPUT,
        execute: async (args) => ({
          agents: await agentStatus(cfg.root, args.agent_id),
          processes: await processStatus(cfg),
        }),
      }),
      defineTool({
        name: 'gpt_hub_start',
        description: 'Bring up the GPT hub infrastructure: the Chrome instance (with CDP) that hosts the agent chat tab, '
          + 'and the nudger watcher that wakes it on new tasks. Idempotent — reuses whatever is already running. Call this '
          + 'after a reboot or when an agent stops answering.',
        parameters: {},
        output: JSON_OUTPUT,
        execute: async () => {
          const chrome = await ensureChrome(cfg)
          const nudger = await ensureNudger(cfg)
          return { ok: true, chrome, nudger }
        },
      }),
    ]
    const disposers = definitions.map(def => ctx.tools.register(def))
    return () => { disposers.reverse().forEach(dispose => dispose()) }
  }, 'gpt-hub.tools')
}

export default { name, inject, apply }
