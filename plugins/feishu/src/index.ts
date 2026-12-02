/** One installable Feishu plugin: configuration UI, webhook and all business capabilities. */
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { desktopOwner, type TrustedActor } from '@telebot/core/contracts'
import { renderPluginResult } from '@telebot/core/presentation'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import path from 'node:path'
import { Config, validateCallbacks } from './config.js'
import { Configuration, type Credentials } from './adapters/configuration.js'
import { registerConfigurationPage } from '@telebot/core/configuration'
import { feishuFields } from './setup/fields.js'
import { apply as startBusiness } from './business/index.js'
import { startChannel } from './harness/runtime.js'
import { FeishuApi, apiOrigin } from './adapters/feishu-api.js'
import { discoverBase } from './business/adapters/discovery.js'
import { FeishuHttp } from './business/adapters/http.js'
import { linkedBases, type BaseLink } from './business/domain/base-links.js'
import { Resources, type Resource } from './business/domain/resources.js'
import { ResourceLibrary, resourceLibraryError, type LibraryPlan, type LibraryRequest } from './business/adapters/resource-library.js'

export { Config }
export const name = 'telebot-feishu'
export const inject = ['telebotCore', 'webServer', 'credentials', 'tools']
export async function apply(ctx: Context, bootstrap: Config) {
  const credentials: Credentials = {
    read: async ref => ref ? (await ctx.credentials.resolve(credentialRef(ref)))?.value ?? '' : '',
    write: async (ref, value) => ctx.credentials.set(credentialRef(ref), value),
    remove: async ref => ctx.credentials.unset(credentialRef(ref)),
  }
  const directory = bootstrap.configDirectory || path.join(resolveDshHome(), 'plugins', 'telebot-feishu', 'config')
  const store = await Configuration.open(directory, bootstrap, credentials)
  // Desktop owns an ephemeral root listener. Isolate only the official HTTP
  // service; Agent, models, tools, credentials and scheduling remain shared.
  if (store.current.dedicatedIngress) {
    const isolated = ctx.isolate('webServer')
    try {
      await isolated.plugin(WebServer, { host: '127.0.0.1', port: store.current.deploymentPort }).await()
      // A child injection resolves the isolated service; the parent fiber's
      // original injection correctly remains bound to Desktop's listener.
      await isolated.plugin({ name: 'telebot-feishu-ingress', inject,
        apply: (scope: Context) => configure(scope, store, directory, credentials, true) }).await()
    } catch (error) { await store.close(); throw error }
    return
  }
  await configure(ctx, store, directory, credentials, false)
}
async function configure(ctx: Context, store: Configuration, directory: string, credentials: Credentials, dedicatedIngress: boolean) {
  let runtime: Fiber | undefined, busy = () => false, hold = () => () => {}, start = () => {}, active = false, stopping = false, failure = ''
  let business: Awaited<ReturnType<typeof startBusiness>> | undefined
  let initializing = true, finishInitialization!: () => void
  let queue: Promise<unknown> = new Promise<void>(resolve => { finishInitialization = resolve })
  const serialize = <T>(work: () => Promise<T>) => {
    const task = queue.then(work)
    queue = task.catch(() => {})
    return task
  }
  const api = (config: Config) => {
    const app = new FeishuApi({ appId: config.appId, secret: () => credentials.read(config.appSecretRef), origin: apiOrigin(config.apiBaseUrl), timeoutMs: config.apiTimeoutMs })
    return new FeishuHttp(config.apiBaseUrl, async () => (await app.tenantGrant()).token, config.apiTimeoutMs)
  }
  const authorizeLibrary = (actor: TrustedActor, config: Config) => {
    if (!desktopOwner(actor) && (actor.origin !== 'feishu' || !actor.chatId || !config.adminUserIds.includes(actor.userId))) throw new Error('actor_not_authorized')
  }
  const library = {
    request: (actor: TrustedActor, input: LibraryRequest, signal: AbortSignal) => serialize(async () => {
      const config = store.current
      authorizeLibrary(actor, config)
      if (!business || !active || stopping || !config.businessEnabled) return { text: '飞书资源库未启用。' }
      try {
        signal.throwIfAborted()
        const rows = JSON.parse(config.business.resourcesJson) as Resource[]
        const { response, plan } = await new ResourceLibrary(rows, api(config)).prepare(input, signal)
        if (!plan) return { text: renderPluginResult(response) }
        signal.throwIfAborted()
        const { token } = business.libraryLedger.previewLibrary(actor, store.revision, plan)
        return { text: actor.origin === 'feishu' ? '已生成飞书资源库预览，请由发起人在卡片上确认或取消。' : plan.summary,
          confirmation: { token, detail: plan.summary } }
      } catch (error) {
        signal.throwIfAborted()
        return { text: resourceLibraryError(error) }
      }
    }),
    decide: (actor: TrustedActor, token: string, decision: 'confirm' | 'cancel', signal: AbortSignal) => serialize(async () => {
      const config = store.current
      authorizeLibrary(actor, config)
      const runtime = business
      const ledger = runtime?.libraryLedger, intent = ledger?.libraryPlan(actor, token)
      const expired = { status: 'failed' as const, text: '资源库预览已处理或已失效，请需要时重新发起。' }
      if (!runtime || !ledger || !intent || intent.expires <= Date.now() || !active || stopping) return expired
      if (actor.origin === 'web' && actor.nativeRequestId !== intent.source) return expired
      if (intent.state !== 'pending') return expired
      if (decision === 'cancel') {
        ledger.settleLibrary(actor, token, 'pending', 'cancelled')
        return { status: 'cancelled' as const, text: '已取消这次资源库变更。' }
      }
      if (intent.revision !== store.revision) {
        ledger.settleLibrary(actor, token, 'pending', 'cancelled')
        return { status: 'failed' as const, text: '资源配置已变化，预览已失效，请重新发起。' }
      }
      const expected = JSON.parse(intent.plan) as LibraryPlan
      const rows = JSON.parse(config.business.resourcesJson) as Resource[]
      try {
        signal.throwIfAborted()
        const { plan } = await new ResourceLibrary(rows, api(config)).prepare(expected.request, signal)
        if (!plan || JSON.stringify(plan) !== intent.plan) {
          ledger.settleLibrary(actor, token, 'pending', 'cancelled')
          return { status: 'failed' as const, text: '资源身份、范围或权限来源已变化，请重新预览。' }
        }
        let next = rows.filter(row => row.alias !== plan.previous)
        if (plan.next) next = plan.previous ? rows.map(row => row.alias === plan.previous ? plan.next! : row) : [...next, plan.next]
        new Resources(next, config.adminUserIds, () => { throw new Error('validation_only') })
        const links = (JSON.parse(config.business.baseLinksJson) as BaseLink[]).filter(link => plan.target.kind !== 'bitable' || plan.target.id !== link.baseId || next.some(row => row.kind === 'bitable' && row.id === link.baseId))
        signal.throwIfAborted()
        const release = runtime.holdResources()
        try {
          if (!ledger.settleLibrary(actor, token, 'pending', 'applying')) return expired
          await store.save({ ...config, business: { ...config.business, resourcesJson: JSON.stringify(next), baseLinksJson: JSON.stringify(links) } })
          runtime.replaceResources(next)
          runtime.invalidatePending()
          await store.verifyResourceSave(next, links)
          ledger.settleLibrary(actor, token, 'applying', 'completed')
          return { status: 'completed' as const, text: '已保存并读回核验 Telebot 的资源授权。\n\n' + plan.summary }
        } catch {
          ledger.settleLibrary(actor, token, 'applying', 'unknown')
          return { status: 'unknown' as const, text: '资源库保存结果待核实。请先查看资源现有权限。' }
        } finally { release() }
      } catch (error) {
        ledger.settleLibrary(actor, token, 'pending', 'cancelled')
        return { status: 'failed' as const, text: error instanceof Error && error.message === 'resource_configuration_busy'
          ? '另一个资源操作正在处理。请稍后重新生成预览。' : resourceLibraryError(error) }
      }
    }),
  }
  async function activate(config: Config) {
    validateCallbacks(config)
    if (runtime) { const old = runtime; runtime = undefined; active = false; await old.dispose() }
    if (stopping) throw new Error('configuration_stopping')
    const candidate = ctx.plugin({ name: 'telebot-feishu-runtime', inject: ['telebotCore','webServer','credentials','tools'], async apply(scope: Context) {
      const delivery = new FeishuApi({ appId: config.appId, secret: () => credentials.read(config.appSecretRef), origin: apiOrigin(config.apiBaseUrl), timeoutMs: config.apiTimeoutMs })
      business = undefined
      if (config.businessEnabled) business = await startBusiness(scope, { ...config.business, adminUserIds: config.adminUserIds, apiBaseUrl: config.apiBaseUrl,
        dataDirectory: config.business.dataDirectory || path.join(config.dataDirectory || path.join(resolveDshHome(), 'plugins', 'telebot-feishu', config.appId), 'business') }, delivery, library)
      const handle = await startChannel(scope, config, delivery, true, business?.wikiConfirmations); busy = handle.busy; hold = handle.hold; start = handle.start
    } })
    try { await candidate.await(); runtime = candidate; failure = '' }
    catch { await candidate.dispose().catch(() => {}); busy = () => false; throw new Error('runtime_configuration_rejected') }
  }
  async function commit(body: any) {
    if (stopping) throw new Error('configuration_stopping')
    if (body.revision !== store.revision) throw new Error('configuration_revision_conflict')
    if (body.operation === 'discover-bitable') {
      const config = store.current
      return discoverBase(body.baseUrl, api(config))
    }
    if (body.operation) throw new Error('unsupported_setup_operation')
    if (active && busy()) throw new Error('configuration_busy')
    const value = body.config, secrets = body.secrets ?? {}
    const { candidate, pending } = await store.prepare(value, secrets), previous = store.current, wasActive = active
    const releasePrevious = active ? hold() : () => {}
    if (active && busy()) { releasePrevious(); throw new Error('configuration_busy') }
    try {
      if (business && candidate.business.resourcesJson !== previous.business.resourcesJson) business.invalidatePending()
      for (const row of pending) await credentials.write(row.ref, row.value)
      await activate(candidate)
      await store.save(candidate)
      start(); active = true
      return { saved: true, active, revision: store.revision }
    } catch (error) {
      if (runtime) { await runtime.dispose().catch(() => {}); runtime = undefined; active = false }
      if (wasActive && !stopping) await activate(previous).then(() => { start(); active = true }).catch(() => { failure = 'runtime_configuration_rejected' })
      for (const row of pending) await credentials.remove(row.ref).catch(() => {})
      throw error
    } finally { releasePrevious() }
  }
  const unregisterResources = ctx.telebotCore.registerFeature('resources', async request => {
    const text = request.text.trim()
    const input = text.startsWith('{') ? JSON.parse(text) as LibraryRequest :
      text.startsWith('inspect ') ? { action:'inspect' as const, reference:text.slice(8).trim() } : { action:'list' as const }
    return { status: 'completed', text: (await library.request(request.actor, input, request.signal)).text }
  })
  const unregisterBases = ctx.telebotCore.registerFeature('bases', async request => {
    const [action, ...parts] = request.text.trim().split(/\s+/), value = parts.join(' ')
    if (action === 'add' || action === 'remove') {
      return { status: 'completed' as const, text: (await library.request(request.actor, { action: action === 'add' ? 'register' : 'remove', reference: value }, request.signal)).text }
    }
    return serialize(async () => {
      const config = store.current
      authorizeLibrary(request.actor, config)
      if (!config.businessEnabled || !business) return { status: 'failed' as const, text: '飞书业务未启用。' }
      const resources = JSON.parse(config.business.resourcesJson) as Resource[], links = JSON.parse(config.business.baseLinksJson) as BaseLink[]
      if (action === 'list' || !action) return { status: 'completed' as const, text: JSON.stringify(linkedBases(resources, links)) }
      return { status: 'failed' as const, text: '/bases add|remove <包含 table 参数的多维表格链接>；/bases list。可先查看 Base 中的可登记数据表。' }
    })
  })
  registerConfigurationPage(ctx,{
    name,title:'飞书配置',fields:feishuFields,
    describe:async()=>({...await store.describe(),active,initializing,busy:active?busy():false,failure,
      deployment:{effectivePort:ctx.webServer.port,configuredPort:store.current.deploymentPort,dedicatedIngress,
        restartRequired:ctx.webServer.port!==store.current.deploymentPort||dedicatedIngress!==store.current.dedicatedIngress}}),
    save:body=>serialize(()=>commit(body)),
  })
  ctx.effect(() => async () => { stopping = true; unregisterResources(); unregisterBases(); await queue; try { await runtime?.dispose() } finally { await store.close() } })
  try {
    const missing = await store.missing()
    if (!missing.length) {
      try { await activate(store.current); if (!store.revision) await store.save(store.current); start(); active = true }
      catch { failure = 'runtime_configuration_rejected' }
    }
    if (!active) ctx.logger.warn('Feishu configuration required (%s). Settings → Telebot 插件 → 飞书配置', missing.join(', ') || failure)
  } finally { initializing = false; finishInitialization() }
}
