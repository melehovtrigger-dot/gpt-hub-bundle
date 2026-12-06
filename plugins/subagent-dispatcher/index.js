import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'dsh-hub-subagents'
export const inject = ['tools', 'subagents', 'agents']

const output = { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] }

export function apply(ctx) {
  ctx.effect(() => {
    const dispose = ctx.tools.register(defineTool({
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
          agentOptions: { model: 'gpt-5.6-luna' }
        })
        return { ok: true, agentId: args.agent_id, provider, runId: run.id }
      }
    }))
    return dispose
  }, 'hub-subagents.tools')
}
