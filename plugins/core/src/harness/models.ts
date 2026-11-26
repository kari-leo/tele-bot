/** Connect Telebot-owned Agents to the host's scoped model selection hooks. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection, ModelSelectionRef } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'

export class HarnessModels {
  private readonly defaults = new WeakMap<Agent, ModelSelection>()

  async mount(ctx: Context, agent: Agent, initial: ModelSelection) {
    const { installModelSelection } = await import('@deepseek-ai/dsh-agent')
    this.defaults.set(agent, initial)
    const models = this
    const selection: ModelSelectionRef = {
      get current() { return models.current(agent) },
      assembled: undefined,
    }
    const dispose = installModelSelection(ctx, selection)
    ctx.effect(() => dispose)
  }

  current(agent: Agent): ModelSelection | undefined {
    // rc.2 keeps explicit choices in the session log until a matching request uses them.
    let pending: ModelSelection | undefined
    for (const event of agent.session.snapshotEvents()) {
      if (event.type === 'model/selection') {
        const { provider, model, reasoningEffort } = event.data
        pending = { provider, model, reasoningEffort: reasoningEffort as ModelSelection['reasoningEffort'] }
      } else if (event.type === 'request/header' && pending) {
        const config = event.data.header.config
        if (config.provider === pending.provider && config.model === pending.model &&
            config.reasoningEffort === pending.reasoningEffort) pending = undefined
      }
    }
    if (pending) return pending
    const header = agent.session.requestHeader()
    if (!header) return this.defaults.get(agent)
    const { provider, model, reasoningEffort } = header.config
    return { provider, model, reasoningEffort: header.adapterDefaults?.reasoningEffort ? undefined : reasoningEffort }
  }

  select(agent: Agent, value: ModelSelection) {
    if (!this.defaults.has(agent)) throw new Error('conversation_model_owned_elsewhere')
    agent.session.append('model/selection', value)
  }
}
