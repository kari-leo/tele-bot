/** Thin official Harness plugin wiring; channel code depends only on local DTOs and ports. */
import type { Context } from '@deepseek-ai/cordis'
import { TelebotCore } from '@telebot/core'
import { renderPluginResult } from '@telebot/core/presentation'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { chmod, mkdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Config } from '../config.js'
import { FeishuChannel } from '../domain/channel.js'
import { SqliteChannelRepository } from '../adapters/sqlite.js'
import { FeishuApi, apiOrigin } from '../adapters/feishu-api.js'
import { webhookHandler } from '../adapters/webhook.js'
import { Workspaces } from '../adapters/workspaces.js'
import { FileTransfers } from '../adapters/files.js'
import { Reminders } from './reminders.js'
import { FeishuMessages } from '../domain/messages.js'
import { registerMessageTool } from './messages.js'
import { composeReply } from '../domain/replies.js'

export async function startChannel(ctx: Context, config: Config, sharedDelivery?: FeishuApi, deferStart = false, wikiConfirmations?: import('../domain/types.js').WikiConfirmationPort): Promise<{ busy(): boolean; hold(): () => void; start(): void }> {
  if (!(ctx.telebotCore instanceof TelebotCore)) throw new Error('telebot_core_identity_mismatch')
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(config.appId)) throw new Error('feishu_app_id_required')
  if (!/^\/[A-Za-z0-9_/-]+$/.test(config.webhookPath) || config.webhookPath.endsWith('/')) throw new Error('invalid_feishu_webhook_path')
  if (config.adminUserIds.some(id => !/^[A-Za-z0-9_-]{1,128}$/.test(id))) throw new Error('invalid_feishu_admin_ids')
  if (Boolean(config.provider) !== Boolean(config.model)) throw new Error('provider_and_model_must_be_configured_together')
  if (!path.isAbsolute(config.workspace)) throw new Error('absolute_feishu_workspace_required')
  const workspace = await realpath(config.workspace)
  if (!(await stat(workspace)).isDirectory()) throw new Error('feishu_workspace_not_directory')
  if (config.leaseMs < config.pollMs * 3) throw new Error('lease_must_exceed_three_poll_intervals')
  for (const field of ['apiTimeoutMs', 'maxBodyBytes', 'queueLimit', 'maxConcurrentSessions', 'pollMs', 'leaseMs', 'retryMs', 'maxDeliveryAttempts', 'actionTtlMs'] as const) {
    if (!Number.isSafeInteger(config[field])) throw new Error(`invalid_integer_${field}`)
  }
  const readSecret = async (ref: string) => (await ctx.credentials.resolve(credentialRef(ref)))?.value ?? ''
  const verificationToken = config.verificationTokenRef ? await readSecret(config.verificationTokenRef) : ''
  const encryptKey = config.encryptKeyRef ? await readSecret(config.encryptKeyRef) : ''
  if (!verificationToken && !encryptKey) throw new Error('feishu_webhook_source_authentication_required')
  if (!await readSecret(config.appSecretRef)) throw new Error('feishu_app_secret_required')
  const origin = apiOrigin(config.apiBaseUrl)
  const dataDirectory = config.dataDirectory || path.join(resolveDshHome(), 'plugins', 'telebot-feishu', config.appId)
  if (!path.isAbsolute(dataDirectory)) throw new Error('absolute_feishu_data_directory_required')
  await mkdir(dataDirectory, { recursive: true, mode: 0o700 })
  const filename = path.join(dataDirectory, 'channel.sqlite')
  const repository = new SqliteChannelRepository(filename, config.appId, config.leaseMs)
  const agent = ctx.telebotCore.conversations()
  const delivery = sharedDelivery ?? new FeishuApi({
    appId: config.appId, secret: () => readSecret(config.appSecretRef), origin, timeoutMs: config.apiTimeoutMs,
  })
  const files = new FileTransfers(dataDirectory, (messageId, key, type) => delivery.download(messageId, key, type))
  let reminders: Reminders | undefined
  ctx.inject(['schedule', 'agents', 'sessionPersistence', 'tools'], scope => {
    reminders = new Reminders(scope, path.join(dataDirectory, 'reminders.sqlite'), repository,entry=>entry.actor.ids.some(id=>config.adminUserIds.includes(id))&&(!config.allowedChatIds.length||config.allowedChatIds.includes(entry.chatId)),files)
    scope.effect(() => async () => { await reminders?.dispose(); reminders = undefined })
  })
  let channelUnavailable = false
  const channel = new FeishuChannel({ repository, agent, commands: agent.commands, features: ctx.telebotCore, files, wikiConfirmations,
    reminders: { command: entry => { if (!reminders) throw new Error('official_schedule_required'); return reminders.command(entry) } },
    workspace: new Workspaces([workspace]), delivery },
  { ...config, workspace, preset: config.agentPreset || undefined, provider: config.provider || undefined, model: config.model || undefined },
  () => { channelUnavailable = true; ctx.logger.error('telebot-feishu worker stopped after a persistence or lease failure; webhook admission is unavailable') })
  const unregisterDelivery = ctx.telebotCore.registerDelivery('feishu', async request => {
    if (!config.adminUserIds.includes(request.actor.userId) || (config.allowedChatIds.length && !config.allowedChatIds.includes(request.actor.chatId))) throw new Error('delivery_actor_not_authorized')
    // Old receipts hashed the outputs. Reconstruct their descriptors without rereading or resending files.
    const text=renderPluginResult(request.result.text),legacy:import('../domain/replies.js').Output[]=[]
    for(let offset=0;offset<text.length;offset+=6000)legacy.push({msgType:'post',content:JSON.stringify({zh_cn:{content:[[{tag:'md',text:text.slice(offset,offset+6000)}]]}})})
    for(const artifact of request.result.artifacts??[])legacy.push({msgType:'file',content:JSON.stringify({path:artifact.path,sha256:artifact.sha256})})
    const previous = repository.queuedDelivery(request.id, request.actor, request.result,legacy)
    if (previous) return previous
    const source = repository.source(request.actor)
    const reply = await composeReply(source, {...request.result,text},files)
    return repository.enqueueOnce(request.id, request.actor, reply.outputs, request.result)
  },{status:(actor,receipt)=>repository.externalStatus(actor,receipt),retry:(actor,receipt)=>repository.retryExternal(actor,receipt)})
  const handler = webhookHandler({ appId: config.appId, secrets: { verificationToken, encryptKey }, maxBodyBytes: config.maxBodyBytes, accept: event => channel.accept(event) })
  let unregister: (() => void) | undefined
  let started = false
  try {
    registerMessageTool(ctx, new FeishuMessages(repository, config, async(actor,target,text)=>
      (await composeReply(repository.messageSource(actor,target),{text},files)).outputs), () => started && !channelUnavailable && channel.available())
    await chmod(filename, 0o600)
    unregister = ctx.webServer.register({ kind: 'exact', path: config.webhookPath, handler })
    ctx.effect(() => async () => { channelUnavailable = true; unregisterDelivery(); unregister?.(); try { await channel.stop(); await reminders?.dispose() } finally { files.close(); repository.release() } })
    const release = deferStart ? channel.holdAdmission() : undefined
    const start = () => { if (!started) { channel.start(); started = true }; release?.() }
    if (!deferStart) start()
    return { busy: () => repository.busy(), hold: () => channel.holdAdmission(), start }
  } catch (error) {
    unregisterDelivery(); unregister?.()
    try { await channel.stop(); await reminders?.dispose() } finally { files.close(); repository.release() }
    throw error
  }
}
