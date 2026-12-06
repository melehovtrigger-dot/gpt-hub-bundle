import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'dsh-hub-subagents'
export const inject = ['tools', 'subagents', 'agents']

const output = { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] }

export function apply(ctx) {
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
          agentOptions: { model: 'gpt-5.6-luna' }
        })
        return { ok: true, agentId: args.agent_id, provider, runId: run.id }
      }
    }), defineTool({
      name: 'hub_subagent_run',
      description: 'Run one dedicated GPT-hub subagent with gpt-5.6-luna and wait for its final result.',
      parameters: { agent_id: { type: 'string', required: true }, prompt: { type: 'string', required: true }, provider: { type: 'string' } },
      output,
      execute: async (args, exec) => {
        const parent = ctx.agents.requireInitiator()
        const provider = args.provider || ctx.subagents.list()[0]
        if (!provider) throw new Error('no subagent provider is registered')
        const run = await ctx.subagents.start(provider, { label: `gpt-hub ${args.agent_id}`, parent, signal: exec.signal, prompt: [{ type: 'text', text: `Use only GPT-hub agent ${args.agent_id}. Call gpt_hub_send, then gpt_hub_wait, and return a concise final summary.\n\nTask:\n${args.prompt}` }], agentOptions: { model: 'gpt-5.6-luna' } })
        const result = await run.result
        await run.dispose()
        return { ok: result.stopReason === 'completed', agentId: args.agent_id, provider, runId: run.id, stopReason: result.stopReason, output: result.output }
      }
    })]
    const disposers = definitions.map(definition => ctx.tools.register(definition))
    return () => disposers.reverse().forEach(dispose => dispose())
  }, 'hub-subagents.tools')
}
