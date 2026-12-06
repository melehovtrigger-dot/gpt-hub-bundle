import { defineTool } from '@deepseek-ai/dsh-tools'
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

export const name = 'dsh-hub-subagents'
export const inject = ['tools', 'subagents', 'agents']

const output = { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] }

async function updatePlan(root, itemId, status, note) {
  const path = join(root, 'plan.json')
  try {
    const plan = JSON.parse(await readFile(path, 'utf8'))
    const item = plan.items.find(x => x.id === itemId)
    if (!item) return { ok: false, error: `unknown plan item ${itemId}` }
    item.status = status
    if (note) item.note = note
    plan.status = plan.items.every(x => x.status === 'completed') ? 'completed' : plan.items.some(x => x.status === 'blocked') ? 'blocked' : 'active'
    plan.updatedAt = new Date().toISOString()
    const tmp = `${path}.tmp`
    await writeFile(tmp, JSON.stringify(plan, null, 2) + '\n', 'utf8')
    await rename(tmp, path)
    return { ok: true, status: plan.status }
  } catch (error) { return { ok: false, error: error.message } }
}

export function apply(ctx, config = {}) {
  const root = config.root || join(process.env.USERPROFILE || '.', 'gpt-hub')
  ctx.effect(() => {
    const definitions = [defineTool({
      name: 'hub_subagent_start',
      description: 'Start one independent Harness subagent for one GPT-hub ChatGPT agent. Requests model gpt-5.6-luna and returns immediately with the child run id.',
      parameters: {
        agent_id: { type: 'string', required: true, description: 'GPT-hub agent id, e.g. HOME-A001.' },
        prompt: { type: 'string', required: true, description: 'Complete self-contained task for the subagent.' },
        provider: { type: 'string', description: 'Optional registered subagent provider; default is the first available provider.' }
      },
      output,
      execute: async (args, exec) => {
        const parent = ctx.agents.requireInitiator()
        const providers = ctx.subagents.list()
        const provider = args.provider || providers[0]
        if (!provider) throw new Error('no subagent provider is registered')
        const run = await ctx.subagents.start(provider, {
          label: `gpt-hub ${args.agent_id}`,
          parent,
          signal: exec.signal,
          prompt: [{ type: 'text', text: `You are the dedicated dispatcher for GPT-hub agent ${args.agent_id}. Use only that agent. Send the task through gpt_hub_send, wait with gpt_hub_wait, and return a concise status/result summary. Do not use another agent.\n\nTask:\n${args.prompt}` }],
          agentOptions: { provider: 'codex', model: 'gpt-5.6-luna' }
        })
        return { ok: true, agentId: args.agent_id, provider, runId: run.id }
      }
    }), defineTool({
      name: 'hub_subagent_run',
      description: 'Run one dedicated GPT-hub subagent with gpt-5.6-luna and wait for its final result.',
      parameters: { agent_id: { type: 'string', required: true }, prompt: { type: 'string', required: true }, plan_item_id: { type: 'number', description: 'Optional plan item id to mark in_progress/completed.' }, provider: { type: 'string' } },
      output,
      execute: async (args, exec) => {
        const parent = ctx.agents.requireInitiator()
        if (args.plan_item_id !== undefined) await updatePlan(root, args.plan_item_id, 'in_progress')
        const provider = args.provider || ctx.subagents.list()[0]
        if (!provider) throw new Error('no subagent provider is registered')
        const run = await ctx.subagents.start(provider, { label: `gpt-hub ${args.agent_id}`, parent, signal: exec.signal, prompt: [{ type: 'text', text: `Use only GPT-hub agent ${args.agent_id}. Call gpt_hub_send, then gpt_hub_wait, and return a concise final summary.\n\nTask:\n${args.prompt}` }], agentOptions: { provider: 'codex', model: 'gpt-5.6-luna' } })
        const result = await run.result
        await run.dispose()
        const finalStatus = result.stopReason === 'completed' ? 'completed' : 'blocked'
        if (args.plan_item_id !== undefined) await updatePlan(root, args.plan_item_id, finalStatus, result.diagnostic || result.stopReason)
        return { ok: result.stopReason === 'completed', agentId: args.agent_id, provider, runId: run.id, stopReason: result.stopReason, output: result.output }
      }
    })]
    const disposers = definitions.map(definition => ctx.tools.register(definition))
    return () => disposers.reverse().forEach(dispose => dispose())
  }, 'hub-subagents.tools')
}
