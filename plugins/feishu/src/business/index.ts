import { renderPluginResult } from '@telebot/core/presentation'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-user-questions'
import { TelebotCore } from '@telebot/core'
import type { TrustedActor } from '@telebot/core/contracts'
import { desktopFull, operationIdentity } from '@telebot/core/contracts'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { FeishuHttp, origin } from './adapters/http.js'
import { OperationLedger } from './adapters/ledger.js'
import { Resources, validateResources, type Operation, type Resource } from './domain/resources.js'
import { Config } from './config.js'
import { discoverBase } from './adapters/discovery.js'
import { bitableOperation, type BitableToolArgs } from './domain/tool-input.js'
import { bitableParameters, documentParameters, libraryParameters, wikiActions, wikiParameters } from './harness/tool-schema.js'
import type { WikiConfirmationPort } from '../domain/types.js'
import { wikiContent, type WikiContentReceipt } from './domain/wiki-content.js'
import { resourceLink } from './domain/resource-links.js'
import { lookupWikiNode, WikiNodes } from './domain/wiki.js'
import type { LibraryRequest } from './adapters/resource-library.js'
export { Config }

export const name = 'telebot-feishu-business'
export const inject = ['telebotCore', 'tools']

export async function apply(ctx: Context, config: Config, access: { tenantGrant(): Promise<{ token: string; expiresAt: number }> }, library?: {
  request(actor: TrustedActor, input: LibraryRequest, signal: AbortSignal): Promise<{ text: string; confirmation?: { token: string; detail: string } }>
  decide: WikiConfirmationPort['decide']
}) {
  if (!(ctx.telebotCore instanceof TelebotCore)) throw new Error('core_identity_mismatch')
  const base = origin(config.apiBaseUrl), resources = JSON.parse(config.resourcesJson) as Resource[]
  if (!Array.isArray(resources)) throw new Error('resources_array_required')
  const directory = config.dataDirectory || path.join(resolveDshHome(), 'plugins', 'telebot-feishu-tools')
  if (!path.isAbsolute(directory)) throw new Error('absolute_data_directory_required')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const service = new Resources(resources, config.adminUserIds, row => new FeishuHttp(base, async () => {
    const grant = await access.tenantGrant(); row.expiresAt = grant.expiresAt; return grant.token
  }))
  let resourceHold = false
  const ledger = new OperationLedger(path.join(directory, 'operations.sqlite'))
  const client = new FeishuHttp(base, async () => (await access.tenantGrant()).token)
  const authorize = (actor: TrustedActor) => { if (!desktopFull(actor) && !config.adminUserIds.includes(actor.userId)) throw new Error('actor_not_authorized') }
  const prepare = async (actor: TrustedActor, operation: Operation) => {
    if (resourceHold) throw new Error('resource_configuration_busy')
    authorize(actor)
    const resource = service.configured(operation.resource)
    resource.expiresAt = (await access.tenantGrant()).expiresAt
  }
  const invoke = async (actor: TrustedActor, operation: Operation, signal: AbortSignal, requestId?: string) => {
    await prepare(actor, operation)
    if (desktopFull(actor) && !['inspect', 'query'].includes(operation.action) && !requestId) throw new Error('native_operation_identity_required')
    const kind=service.configured(operation.resource).kind
    const automatic=!['inspect','query'].includes(operation.action)&&(desktopFull(actor)||kind==='bitable'&&['create','update'].includes(operation.action))
    if (kind === 'wiki' && actor.origin === 'feishu' && !actor.sourceId && !['inspect','query'].includes(operation.action)) throw new Error('wiki_confirmation_source_required')
    const identity=desktopFull(actor)?requestId:actor.sourceId?JSON.stringify([actor.sourceId,requestId??'command']):undefined
    const result = await ledger.execute(service,actor,operation,signal,automatic,automatic||kind==='wiki'?identity:undefined)
    if (kind === 'wiki' && actor.origin === 'feishu' && result.status === 'confirmation_required') {
      return { message: '已生成知识库操作预览，请在飞书卡片上确认或取消。' }
    }
    return result
  }
  const lifetime = new AbortController(), jobs = new Set<Promise<any>>()
  const track = <T>(work: () => Promise<T>) => { const job = work(); jobs.add(job); job.finally(() => jobs.delete(job)).catch(() => {}); return job }
  const refresh = async (actor: TrustedActor) => {
    if (resourceHold) throw new Error('resource_configuration_busy')
    authorize(actor)
    const grant = await access.tenantGrant()
    for (const row of resources) row.expiresAt = grant.expiresAt
  }
  const isWiki = (operation: string) => {
    const { resource } = JSON.parse(operation) as Operation
    return resources.some(row => row.alias === resource && row.kind === 'wiki')
  }
  const textPending = (actor: TrustedActor) => ledger.pending(actor).filter(row => actor.origin !== 'feishu' || !isWiki(row.operation))
  const isWikiPending = (actor: TrustedActor, token: string) => ledger.pending(actor).some(row => row.token === token && isWiki(row.operation))
  const wikiConfirmations: WikiConfirmationPort = {
    cards(actor) {
      const operations = ledger.pendingWikiCards(actor).map(row => {
        const { action, resource, params } = JSON.parse(row.operation) as Operation
        const baseline = JSON.parse(row.baseline)
        const node = (title: unknown) => String(title || '未命名节点').slice(0, 256)
        const summary = action === 'create'
          ? `创建节点：${params.title}\n父节点：${node(baseline.node.title)}`
          : action === 'update'
            ? `修改标题：${node(baseline.node.title)} → ${params.title}`
            : action === 'append' ? `追加正文：${node(baseline.node.title)}`
              : `移动节点：${node(baseline.source.node.title)}\n目标父节点：${node(baseline.target.node.title)}`
        const content = wikiContent(params)
        return { operationToken: row.token, summary: `知识库：${resource}\n${summary}${content ? '\n\n' + content.preview : ''}\n\n尚未执行，请由发起人选择。`, expiresAt: row.expires }
      })
      return [...operations, ...ledger.libraryPlans(actor, true).map(row => ({
        operationToken: row.token, title: '飞书资源库权限确认', summary: JSON.parse(row.plan).summary, expiresAt: row.expires,
      }))]
    },
    hasPending: actor => ledger.pending(actor).some(row => isWiki(row.operation)) || ledger.libraryPlans(actor).length > 0,
    decide: (actor, token, decision, signal) => track(async () => {
      if (token.startsWith('library-')) throw new Error('library_confirmation_must_use_resource_queue')
      authorize(actor)
      if (actor.origin !== 'feishu' || !isWikiPending(actor, token)) return { status: 'failed', text: '这项操作已处理或已失效。需要时请重新发起。' }
      if (decision === 'cancel') return ledger.cancel(actor, token)
        ? { status: 'cancelled', text: '已取消这项知识库操作。' }
        : { status: 'failed', text: '这项操作已处理或已失效。' }
      try {
        await refresh(actor)
        const result = await ledger.confirm(service, actor, token, AbortSignal.any([signal, lifetime.signal]))
        const verified = ('verified' in result ? result.verified : undefined) as { title?: string; wikiContent?: WikiContentReceipt } | undefined
        const receipt = 'receipt' in result ? result.receipt : undefined
        const content = (verified?.wikiContent ?? receipt?.wikiContent) as WikiContentReceipt | undefined
        if (result.status === 'completed') return { status: 'completed', text: content ? `已${receipt?.node ? '创建并写入' : '追加正文至'}「${verified?.title ?? '目标文档'}」，并核验结果。` : '已完成知识库操作，并核验结果。' }
        if (content && ['failed', 'unknown'].includes(result.status)) {
          const status = result.status === 'failed' ? 'failed' : 'unknown'
          const completed = receipt?.node ? (verified?.title ? `「${verified.title}」已创建。` : '飞书已返回创建回执，节点还待核验。') : ''
          const detail = `${content.stage ?? '正文'}${status === 'failed' ? '写入失败' : '写入结果待核实'}${content.code ? `（${content.code}）` : ''}。`
          return { status, text: completed + detail + (content.blockIds.length ? '请检查文档内已添加的内容。' : '') }
        }
        if (result.status === 'failed') return { status: 'failed', text: '飞书拒绝了本次知识库操作。' }
        if (result.status === 'cancelled') return { status: 'cancelled', text: '这项知识库操作已取消。' }
      } catch (error) {
        if (error instanceof Error && /^(?:confirmation_binding_or_expiry_mismatch|preview_conflict_requires_new_confirmation|frozen_resource_changed_requires_new_confirmation|wiki_node_outside_configured_subtree|actor_not_authorized|capability_missing)$/.test(error.message)) {
          return { status: 'failed', text: '预览已失效或目标发生变化，尚未执行。请重新发起。' }
        }
      }
      return { status: 'unknown', text: '知识库操作结果待核实，请先检查目标状态。' }
    }),
  }
  const cardPort: WikiConfirmationPort = { ...wikiConfirmations, decide: (actor, token, decision, signal) =>
    token.startsWith('library-') && library ? library.decide(actor, token, decision, signal) : wikiConfirmations.decide(actor, token, decision, signal) }
  const handler: import('@telebot/core/contracts').FeatureHandler = request => track(async () => {
    const { actor, text } = request, signal = AbortSignal.any([request.signal, lifetime.signal])
    signal.throwIfAborted()
    authorize(actor)
    const [action, value = ''] = text.split(/\s+/, 2)
    if (actor.origin === 'feishu' && ['confirm','cancel'].includes(action) && isWikiPending(actor, value)) {
      return { status: 'failed', text: '请在知识库确认卡片上选择「确认执行」或「取消」。' }
    }
    let result: unknown
    if (['confirm-latest', 'cancel-latest'].includes(action)) {
      const pending = textPending(actor)
      if (!pending.length) return { status: 'failed', text: '' }
      if (pending.length !== 1) return { status: 'failed', text: '存在多个待确认操作，请使用 /bitable confirm|cancel <令牌> 明确选择。' }
      if (action === 'confirm-latest') await refresh(actor)
      result = action === 'confirm-latest' ? await ledger.confirm(service, actor, pending[0].token, signal) : { cancelled: ledger.cancel(actor, pending[0].token) }
    } else if (action === 'whoami') result = { actor: actor.userId, origin: actor.origin }
    else if (action === 'list') {
      const page = value ? Number(value) : 1
      if (!Number.isSafeInteger(page) || page < 1) throw new Error('invalid_page')
      const visible = resources.filter(row => row.kind === 'bitable')
      result = { items: visible.slice((page - 1) * 5, page * 5).map(({ alias, name, id, tableId }) => ({ alias, name, id, tableId })), page, total: visible.length, known_resources_only: true }
    } else if (action === 'status') result = ledger.status(actor, value)
    else if (action === 'supplement') {
      await refresh(actor)
      const json = text.slice(text.indexOf(value) + value.length).trim()
      result = await ledger.supplement(service, actor, value, JSON.parse(json), signal)
    } else if (action === 'reconcile') { await refresh(actor); result = await ledger.reconcile(service, actor, value, signal) }
    else if (action === 'confirm') {
      // Refresh the application grant before rechecking the user-bound frozen plan.
      await refresh(actor)
      result = await ledger.confirm(service, actor, value, signal)
    } else if (action === 'cancel') result = { cancelled: ledger.cancel(actor, value) }
    else {
      const operation = JSON.parse(text) as Operation
      result = await invoke(actor, operation, signal, request.id)
    }
    const outcome=result&&typeof result==='object'&&'status' in result?result.status:undefined
    return { status: outcome==='unknown'?'unknown':outcome==='failed'?'failed':outcome==='cancelled'?'cancelled':'completed', text: renderPluginResult(JSON.stringify(result)) }
  })
  const unregister = ctx.telebotCore.registerFeature('feishu', handler)
  const unregisterBitable = ctx.telebotCore.registerFeature('bitable', handler)
  const unregisterConfirm = ctx.telebotCore.registerConfirmations('bitable', { pending: actor => textPending(actor).map(row => ({ token: row.token, label: renderPluginResult(JSON.parse(row.operation)) })), confirm: (actor, token, signal) => handler({ actor, text: 'confirm ' + token, signal }), cancel: (actor, token) => handler({ actor, text: 'cancel ' + token, signal: lifetime.signal }) })
  ctx.effect(() => async () => { unregister(); unregisterBitable(); unregisterConfirm(); lifetime.abort(); await Promise.allSettled([...jobs]); ledger.close() })
  ctx.tools.register(defineTool({
    name: 'feishu_resources',
    description: 'Discover registered Feishu resources and their aliases. Use feishu_resource_library for adding a link, inspecting or changing Telebot access, or removing an entry. Use feishu_wiki for Wiki navigation and node management, and feishu_documents for document content including existing Wiki Docx. For record operations select one registered Bitable table.',
    parameters: { kind: { type: 'string', enum: ['bitable','documents','wiki','calendar','tasks'] } },
    output: { schema: { type: 'object', properties: { json: { type: 'string', required: true } }, additionalProperties: false }, render: (_args, value) => [{ type:'text', text:renderPluginResult(value.json) }] },
    async execute(args, exec) { return track(async()=>{
      if (!exec.agent) throw new Error('trusted_agent_required')
      const actor=ctx.telebotCore.actor(exec.agent.session.id),signal=AbortSignal.any([exec.signal,lifetime.signal])
      authorize(actor)
      if (resourceHold) throw new Error('resource_configuration_busy')
      signal.throwIfAborted()
      const warnings:string[]=[]
      // Older configuration files contain only IDs. Resolve labels within those
      // already registered Bases, never add the other tables returned remotely.
      const missing=resources.filter(row=>row.kind==='bitable'&&(!row.name||!row.baseName)&&(!args.kind||args.kind==='bitable'))
      for(const baseId of new Set(missing.map(row=>row.id))){
        try{
          const row=missing.find(row=>row.id===baseId)!
          row.expiresAt=(await access.tenantGrant()).expiresAt
          service.resource(actor,{resource:row.alias,action:'inspect',params:{}})
          const discovered=await discoverBase('https://feishu.cn/base/'+baseId,new FeishuHttp(base,async()=>(await access.tenantGrant()).token),signal,true)
          signal.throwIfAborted()
          for(const row of missing.filter(row=>row.id===baseId)){
            const name=discovered.tables.find(table=>table.table_id===row.tableId)?.name
            if(name&&name.length<=256)row.name=name
            if(discovered.name)row.baseName=discovered.name
          }
        }catch(error){signal.throwIfAborted();warnings.push('已登记 Base 的表名暂未读取成功；可使用返回的 alias，或核对应用对该 Base 的权限。')}
      }
      const items=resources.filter(row=>!args.kind||row.kind===args.kind).map(({alias,name,baseName,kind,id,tableId,capabilities,sources})=>({alias,name,baseName,kind,id,tableId,capabilities,sources}))
      const wikiSubtrees=args.kind==='documents'?resources.filter(row=>row.kind==='wiki').map(({alias,name,id})=>({alias,name,id})):undefined
      const instruction=items.length||wikiSubtrees?.length
        ? 'Wiki 子树先用 feishu_wiki 列出原始节点，已有文档正文可用 feishu_documents 加节点标识；新建 Wiki 文档并填写正文应使用一次 feishu_wiki.create。表记录操作先查看表字段。'
        : '可以用 feishu_resource_library 从用户提供的链接预览登记。'
      return {json:JSON.stringify({items,wikiSubtrees,warnings,known_resources_only:true,instruction})}
    }) },
  }))
  const tool = (toolName: string, fixedAction?: Operation['action'], kind?: Resource['kind']) => ctx.tools.register(defineTool({
    name: toolName, description: kind==='bitable'?'Feishu Bitable '+fixedAction+'. Discover aliases via feishu_resources and inspect fields first. Use structured params; query defaults to 20 records, so filter and select fields. Create/update execute and verify immediately; delete returns a preview for real user confirmation. No schema editing; application ACLs still apply.':'Feishu configured '+kind+' operation. Discover aliases via feishu_resources first. Application identity and ACLs apply. Writes return confirmation previews; trusted full-access desktop owners may execute immediately.',
    parameters: kind==='bitable'?bitableParameters(fixedAction!):{ resource: { type: 'string', required: true }, action: { type: 'string', enum: ['inspect', 'query', 'create', 'update', 'delete'],required:true }, params_json: { type: 'string', required: true } },
    output: { schema: { type: 'object', properties: { json: { type: 'string', required: true } }, additionalProperties: false }, render: (_args, value) => [{ type: 'text', text: renderPluginResult(value.json) }] },
    async execute(args, exec) { return track(async () => {
      if (!exec.agent) throw new Error('trusted_agent_required')
      const actor = ctx.telebotCore.actor(exec.agent.session.id)
      const input=args as unknown as BitableToolArgs
      authorize(actor)
      const operation: Operation = kind==='bitable'?bitableOperation(fixedAction!,input):{ resource: input.resource, action: input.action as Operation['action'], params: JSON.parse(input.params_json!) }
      if (kind === 'bitable' && /^https:\/\//i.test(operation.resource)) {
        const link = resourceLink(operation.resource)
        if (link.type === 'wiki') {
          const node = await lookupWikiNode(client, link.id, exec.signal)
          if (node.node_type !== 'origin' || node.obj_type !== 'bitable' || typeof node.obj_token !== 'string' || !/^[\w-]{1,128}$/.test(node.obj_token)) throw new Error('unsupported_wiki_object_type')
          operation.resource = service.configured('https://feishu.cn/base/' + node.obj_token + (link.tableId ? '?table=' + link.tableId : '')).alias
        }
      }
      await prepare(actor, operation)
      if (kind && service.resource(actor, operation).kind !== kind) throw new Error('resource_kind_mismatch')
      return { json: JSON.stringify(await invoke(actor, operation, AbortSignal.any([exec.signal, lifetime.signal]), operationIdentity(actor, String(exec.callId)))) }
    })
    },
  }))
  for (const action of ['inspect', 'query', 'create', 'update', 'delete'] as const) tool('feishu_bitable_' + action, action, 'bitable')
  for (const kind of ['calendar', 'tasks'] as const) tool('feishu_' + kind, undefined, kind)
  ctx.tools.register(defineTool({
    name: 'feishu_documents',
    description: 'Read or append rich document content for standalone Docx or authorized original Wiki Docx. Use append_content with text or blocks. Use a direct document alias/link, or a Wiki subtree alias and the original node_token. For new Wiki nodes use feishu_wiki.',
    parameters: documentParameters,
    output: { schema: { type: 'object', properties: { json: { type: 'string', required: true } }, additionalProperties: false }, render: (_args, value) => [{ type:'text', text:renderPluginResult(value.json) }] },
    async execute(args, exec) { return track(async () => {
      if (!exec.agent) throw new Error('trusted_agent_required')
      const actor = ctx.telebotCore.actor(exec.agent.session.id), signal = AbortSignal.any([exec.signal, lifetime.signal])
      authorize(actor)
      if (resourceHold) throw new Error('resource_configuration_busy')
      if (args.params && args.params_json !== undefined) throw new Error('one_document_payload_required')
      const input = args.params_json === undefined ? args.params ?? {} : JSON.parse(args.params_json)
      const action = (args.action === 'append_content' ? 'append' : args.action) as Operation['action']
      const operation: Operation = { resource: args.resource, action, params: { ...input } }
      const link = /^https:\/\//i.test(args.resource) && !args.resource.includes('/sheets/') ? resourceLink(args.resource) : undefined
      let direct: Resource | undefined
      try { direct = service.configured(args.resource) } catch (error) {
        if (link?.type !== 'wiki' || !(error instanceof Error) || !['unknown_resource','ambiguous_resource'].includes(error.message)) throw error
        if (error.message === 'ambiguous_resource') {
          const rows = resources.filter(row => row.kind === 'documents' && (row.format === 'wiki' && row.id === link.id || row.sources?.map(resourceLink).some(source => source.type === 'wiki' && source.id === link.id)))
          if (rows.length === 1) direct = rows[0]
        }
      }
      const read = action === 'inspect' || action === 'query', capability = read ? 'read' : 'update'
      if (direct?.kind === 'documents' && (!['inspect','query','append'].includes(action) || direct.capabilities.includes('documents.' + capability))) {
        operation.resource = direct.alias
        delete operation.params.node_token
      } else if (['inspect','query','append'].includes(action)) {
        const nodes = direct?.kind === 'wiki' ? [input.node_token ?? link?.id ?? direct.id] :
          [link?.type === 'wiki' ? link.id : undefined, ...(direct?.sources ?? []).map(resourceLink).filter(source => source.type === 'wiki').map(source => source.id)].filter(Boolean)
        const roots = direct?.kind === 'wiki' ? [direct] : resources.filter(row => row.kind === 'wiki')
        let match: { alias: string; token: string } | undefined
        for (const root of roots.filter(row => read ? row.capabilities.includes('wiki.read') : row.capabilities.some(value => value === 'wiki.append' || value === 'wiki.update'))) {
          for (const token of nodes) {
            try {
              const { documentId } = await new WikiNodes(client, root.id, signal).resolveDocument(token)
              if (direct?.kind === 'documents' && direct.format !== 'wiki' && direct.id !== documentId) continue
              match = { alias: root.alias, token }; break
            } catch (error) {
              signal.throwIfAborted()
              if (!(error instanceof Error) || !['wiki_node_outside_configured_subtree','wiki_shortcut_outside_authorization','wiki_content_requires_original_docx'].includes(error.message)) throw error
            }
          }
          if (match) break
        }
        if (!match) throw new Error(direct?.kind === 'documents' ? 'capability_missing' : 'wiki_document_outside_registered_scope')
        operation.resource = match.alias
        operation.params = read ? { node_token: match.token, document_content: true } : { ...operation.params, node_token: match.token }
      } else throw new Error('resource_kind_mismatch')
      return { json: JSON.stringify(await invoke(actor, operation, signal, operationIdentity(actor, String(exec.callId)))) }
    }) },
  }))
  if (library) ctx.tools.register(defineTool({
    name: 'feishu_resource_library',
    description: 'Inspect or manage Telebot access to user-provided Feishu Docx, Bitable tables, and Wiki resources. For a request like 加入文档数据库, use register with the exact link and default read-only. For grants or revocations use only explicitly requested capabilities. Show choices to the user when the table or Wiki scope is ambiguous. A proposal must be approved by the real user.',
    parameters: libraryParameters,
    output: { schema: { type: 'object', properties: { json: { type: 'string', required: true } }, additionalProperties: false }, render: (_args, value) => [{ type:'text', text:renderPluginResult(value.json) }] },
    async execute(args, exec) {
      if (!exec.agent) throw new Error('trusted_agent_required')
      const actor = ctx.telebotCore.actor(exec.agent.session.id), signal = AbortSignal.any([exec.signal, lifetime.signal])
      const result = await library.request(actor, args as LibraryRequest, signal)
      if (!result.confirmation || actor.origin === 'feishu') return { json: result.text }
      const questions = ctx.get('userQuestions') as Context['userQuestions'] | undefined
      if (!questions) return { json: '当前桌面无法打开本人确认，请在飞书或设置页处理。' }
      const answer = await questions.ask({ agent: exec.agent, signal, questions: [{ id:'feishu-library', question:'确认修改 Telebot 的飞书资源权限？', detail:result.confirmation.detail, options:[{label:'确认'},{label:'取消'}] }] })
      const accepted = answer.answers.some(row => row.id === 'feishu-library' && row.selected.includes('确认'))
      return { json: (await library.decide(actor, result.confirmation.token, accepted ? 'confirm' : 'cancel', signal)).text }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'feishu_wiki',
    description: 'Use this tool for Wiki subtree aliases. List children, create a node, append document body content, rename, or move inside the configured subtree. If asked to create and fill a document, send its title and all text or rich blocks together in ONE create call. It creates the docx and then writes the body after the same card confirmation. For an existing Wiki docx, list the subtree to find its node token and use append_content with the original Wiki alias. Report visible titles and pagination for list. Writes require the originating Feishu user to click the confirmation card.',
    parameters: wikiParameters,
    output: { schema: { type: 'object', properties: { json: { type: 'string', required: true } }, additionalProperties: false }, render: (_args, value) => [{ type: 'text', text: renderPluginResult(value.json) }] },
    async execute(args, exec) { return track(async () => {
      if (!exec.agent) throw new Error('trusted_agent_required')
      const actor = ctx.telebotCore.actor(exec.agent.session.id)
      authorize(actor)
      if (service.configured(args.resource).kind !== 'wiki') throw new Error('resource_kind_mismatch')
      if (!Object.hasOwn(wikiActions, args.action)) throw new Error('unsupported_wiki_operation')
      const operation = { resource: args.resource, action: wikiActions[args.action as keyof typeof wikiActions], params: args.params ?? {} }
      return { json: JSON.stringify(await invoke(actor, operation, AbortSignal.any([exec.signal, lifetime.signal]), operationIdentity(actor, String(exec.callId)))) }
    }) },
  }))
  return {
    wikiConfirmations: cardPort,
    libraryLedger: ledger,
    invalidatePending: () => ledger.invalidatePending(),
    holdResources() {
      if (resourceHold || jobs.size) throw new Error('resource_configuration_busy')
      resourceHold = true
      return () => { resourceHold = false }
    },
    replaceResources(next: Resource[]) {
      validateResources(next)
      new Resources(next, config.adminUserIds, () => { throw new Error('validation_only') })
      resources.splice(0, resources.length, ...next)
    },
  }
}
