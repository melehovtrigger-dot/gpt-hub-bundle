import { defineTool } from '@deepseek-ai/dsh-tools'
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { sendTask, waitResult, newTaskId, validateAgents } from './mailbox.mjs'

export const name = 'dsh-hub-plan-supervisor'
export const inject = ['tools', 'subagents', 'agents']
const output = { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] }

async function load(path) { try { return JSON.parse(await readFile(path, 'utf8')) } catch { return null } }
function normalizeStatus(status) { return ['pending', 'in_progress', 'blocked', 'completed'].includes(status) ? status : null }
function recompute(plan) {
  plan.status = plan.items.every(x => x.status === 'completed') ? 'completed' : plan.items.some(x => x.status === 'blocked') ? 'blocked' : 'active'
  plan.updatedAt = new Date().toISOString()
  return plan
}
async function save(path, value) { await mkdir(join(path, '..'), { recursive: true }); const tmp = `${path}.tmp`; await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8'); await rename(tmp, path) }

export function apply(ctx, config = {}) {
  const root = config.root || join(process.env.USERPROFILE || '.', 'gpt-hub')
  const planPath = join(root, 'plan.json')
  ctx.effect(() => {
    const defs = [
      defineTool({
        name: 'hub_plan_create',
        description: 'Create a durable numbered GPT-hub execution plan. The supervisor tracks each item until complete.',
        parameters: { title: { type: 'string', required: true }, items: { type: 'array', required: true, description: 'Ordered strings or objects with title and optional agent_id.' } },
        output,
        execute: async (args) => { const now = new Date().toISOString(); const items = args.items.map((x, i) => typeof x === 'string' ? { id: i + 1, title: x, status: 'pending', dependsOn: [] } : { id: i + 1, ...x, status: x.status || 'pending', dependsOn: Array.isArray(x.dependsOn) ? x.dependsOn : [] }); const plan = { version: 1, title: args.title, createdAt: now, updatedAt: now, status: 'active', items }; await save(planPath, plan); return { ok: true, path: planPath, plan } }
      }),
      defineTool({
        name: 'hub_plan_update',
        description: 'Update one plan item. Completion is only reported when every item is completed.',
        parameters: { item_id: { type: 'number', required: true }, status: { type: 'string', required: true, description: 'pending, in_progress, blocked, or completed' }, note: { type: 'string' }, task_id: { type: 'string' } },
        output,
        execute: async (args) => { const plan = await load(planPath); if (!plan) throw new Error('no active plan'); const status = normalizeStatus(args.status); if (!status) throw new Error('status must be pending, in_progress, blocked, or completed'); const item = plan.items.find(x => x.id === args.item_id); if (!item) throw new Error(`unknown plan item ${args.item_id}`); if (status === 'in_progress' && (item.dependsOn || []).some(id => !plan.items.some(x => x.id === id && x.status === 'completed'))) throw new Error(`plan item ${args.item_id} dependencies are not completed`); item.status = status; if (args.note !== undefined) item.note = args.note; if (args.task_id !== undefined) item.taskId = args.task_id; recompute(plan); await save(planPath, plan); return { ok: true, complete: plan.status === 'completed', plan } }
      }),
      defineTool({
         name: 'hub_plan_retry',
         description: 'Reset one blocked plan item to pending while preserving attempt history.',
         parameters: { item_id: { type: 'number', required: true }, note: { type: 'string' } },
         output,
         execute: async (args) => { const plan = await load(planPath); if (!plan) throw new Error('no active plan'); const item = plan.items.find(x => x.id === args.item_id); if (!item) throw new Error(`unknown plan item ${args.item_id}`); if (item.status !== 'blocked') throw new Error(`plan item ${args.item_id} is not blocked`); item.attempts = Array.isArray(item.attempts) ? item.attempts : []; item.attempts.push({ status: item.status, note: item.note || null, retriedAt: new Date().toISOString() }); item.status = 'pending'; delete item.taskId; delete item.runId; if (args.note !== undefined) item.note = args.note; recompute(plan); await save(planPath, plan); return { ok: true, itemId: item.id, plan } }
       }),
       defineTool({
         name: 'hub_plan_execute',
         description: 'Execute dependency-ready GPT-hub mailbox tasks in bounded parallel waves and trust only matching done outbox results.',
         parameters: { max_parallel: { type: 'number', description: 'Maximum concurrent items, default 3, maximum 10.' }, timeout_sec: { type: 'number', description: 'Per-item timeout hint, default 900.' }, retry_blocked: { type: 'boolean', description: 'Reset blocked items once before execution.' } },
         output,
         execute: async (args, exec) => {
           const plan = await load(planPath)
           if (!plan) return { ok: false, status: 'missing', path: planPath }
           const validation = await validateAgents(root)
            if (!validation.ok) throw new Error(`GPT-hub bindings invalid: ${validation.errors.join('; ')}`)
            const max = Math.max(1, Math.min(10, Number(args.max_parallel) || 3))
            const timeoutSec = Math.max(1, Math.min(3600, Number(args.timeout_sec) || 900))
           const invalid = plan.items.filter(item => (item.dependsOn || []).some(id => !plan.items.some(x => x.id === id)))
           if (invalid.length) throw new Error(`unknown dependencies in items: ${invalid.map(x => x.id).join(', ')}`)
            const pendingIds = new Set(plan.items.filter(x => x.status !== 'completed').map(x => x.id))
            const visit = (id, visiting, visited) => { if (visiting.has(id)) return true; if (visited.has(id)) return false; visiting.add(id); const item = plan.items.find(x => x.id === id); for (const dep of item.dependsOn || []) if (pendingIds.has(dep) && visit(dep, visiting, visited)) return true; visiting.delete(id); visited.add(id); return false }
            const visited = new Set()
            if (Array.from(pendingIds).some(id => visit(id, new Set(), visited))) throw new Error('plan dependency cycle detected')
            const invalidAgents = plan.items.filter(x => x.status !== 'completed' && (!x.agent_id || !Object.prototype.hasOwnProperty.call(validation.agents, x.agent_id)))
            if (invalidAgents.length) throw new Error(`missing/unknown agent_id in plan items: ${invalidAgents.map(x => x.id).join(', ')}`)
           if (args.retry_blocked) for (const item of plan.items) if (item.status === 'blocked') { item.status = 'pending'; item.attempts = Array.isArray(item.attempts) ? item.attempts : []; item.attempts.push({ status: 'blocked', retriedAt: new Date().toISOString() }) }
           const waves = []
            const allResults = []
           let guard = 0
           while (guard++ < plan.items.length + 1) {
             const ready = plan.items.filter(item => item.status === 'pending' && (item.dependsOn || []).every(id => plan.items.some(dep => dep.id === id && dep.status === 'completed')))
             if (!ready.length) break
             const wave = ready.slice(0, max)
             for (const item of wave) item.status = 'in_progress'
             recompute(plan); await save(planPath, plan)
             waves.push(wave.map(x => x.id))
             // Dispatches actual task to a registered GPT-hub mailbox agent.

              const results = await Promise.all(wave.map(async item => {
                try {
                  if (!item.agent_id) throw new Error('plan item has no agent_id')
                  const taskId = newTaskId()
                  const task = `${item.prompt || item.title}\n\nPlan item: ${item.id}. When finished, report your result through the normal GPT-hub agent flow.`
                  await sendTask(root, item.agent_id, task, taskId)
                  item.taskId = taskId
                  await save(planPath, plan)
                  const result = await waitResult(root, item.agent_id, taskId, timeoutSec, exec.signal)
                  const status = result.status === 'done' ? 'completed' : 'blocked'
                  item.status = status
                  item.note = result.status === 'done' ? result.text : `GPT-hub result status: ${result.status}`
                  return { itemId: item.id, agentId: item.agent_id, taskId, status, result: result.text }
                } catch (error) {
                  item.status = 'blocked'
                  item.note = error.message
                  return { itemId: item.id, agentId: item.agent_id || null, status: 'blocked', error: error.message }
                }
              }))
              allResults.push(...results)
              recompute(plan); await save(planPath, plan)
              // Loop again to unlock any dependencies completed in this wave.
           }
           recompute(plan); await save(planPath, plan)
           return { ok: plan.status === 'completed', status: plan.status, waves, results: allResults, completed: plan.items.filter(x => x.status === 'completed').length, total: plan.items.length, remaining: plan.items.filter(x => x.status !== 'completed') }
         }
       }),
       defineTool({
         name: 'hub_plan_ready',
         description: 'List plan items that are pending and whose dependencies are completed, ready for subagent execution.',
         parameters: {},
         output,
         execute: async () => { const plan = await load(planPath); if (!plan) return { ok: false, status: 'missing', ready: [] }; const ready = plan.items.filter(item => item.status === 'pending' && (item.dependsOn || []).every(id => plan.items.some(dep => dep.id === id && dep.status === 'completed'))); return { ok: true, status: plan.status, ready } }
       }),
       defineTool({ name: 'hub_plan_status', description: 'Read the durable plan and report progress until all items are complete.', parameters: {}, output, execute: async () => { const plan = await load(planPath); if (!plan) return { ok: false, status: 'missing', path: planPath }; recompute(plan); const done = plan.items.filter(x => x.status === 'completed').length; return { ok: true, path: planPath, status: plan.status, completed: done, total: plan.items.length, remaining: plan.items.filter(x => x.status !== 'completed'), plan } } })
    ]
    const ds = defs.map(x => ctx.tools.register(x)); return () => ds.reverse().forEach(x => x())
  }, 'hub-plan-supervisor.tools')
}
