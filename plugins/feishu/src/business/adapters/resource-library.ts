import { createHash } from 'node:crypto'
import { ApiFailure } from './http.js'
import { discoverBase } from './discovery.js'
import { resourceLink, type ResourceLink } from '../domain/resource-links.js'
import { type ApiPort, type Resource } from '../domain/resources.js'
import { lookupWikiNode, WikiNodes } from '../domain/wiki.js'

export interface LibraryRequest {
  action: 'list' | 'inspect' | 'register' | 'grant' | 'revoke' | 'remove'
  reference?: string
  scope?: 'document' | 'subtree'
  table_id?: string
  permissions?: string[]
}
export interface LibraryPlan {
  request: LibraryRequest
  previous?: string
  target: Resource
  next?: Resource
  summary: string
}

const permissions = {
  documents: { 'documents.read': '读取正文', 'documents.update': '追加正文' },
  bitable: { 'bitable.read': '读取记录', 'bitable.create': '新增记录', 'bitable.update': '修改记录', 'bitable.delete': '删除记录' },
  wiki: { 'wiki.read': '查看子节点及原始文档', 'wiki.create': '创建节点', 'wiki.rename': '改标题', 'wiki.append': '追加子树文档正文', 'wiki.move': '移动节点' },
}
type LibraryKind = keyof typeof permissions
const knownKind = (row: Resource): row is Resource & { kind: LibraryKind } =>
  Object.hasOwn(permissions, row.kind) && (row.kind !== 'documents' || !row.format || ['docx', 'wiki'].includes(row.format))
const title = (value: unknown, fallback: string) => typeof value === 'string' && value.trim() ? value.trim().slice(0, 256) : fallback
const validId = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,128}$/.test(value)
const normalized = (value: string) => value.trim().toLowerCase()
const names = (row: Resource) => [row.alias, row.name, row.baseName].filter((value): value is string => Boolean(value))

function sameTarget(left: Resource, right: Resource) {
  return left.kind === right.kind && left.id === right.id && left.tableId === right.tableId &&
    (left.kind !== 'documents' || (left.format ?? 'docx') === (right.format ?? 'docx'))
}

function selectedSource(link: ResourceLink, tableId: string) {
  const url = new URL(link.url)
  url.searchParams.set('table', tableId)
  return url.href
}

export function resourceLibraryError(error: unknown) {
  if (error instanceof ApiFailure) {
    if (error.code === 'http_403' || error.code === 'http_401' || error.diagnostic?.apiCode !== undefined || error.code.startsWith('feishu_'))
      return '飞书应用拒绝访问目标，请核对该应用的接口权限和资源角色（' + (error.diagnostic?.apiCode ?? error.code) + '）。'
    return '暂时无法读取飞书资源（' + error.code + '）。'
  }
  const messages = {
    invalid_feishu_resource_link: '链接无效。请提供飞书或 Lark 的 HTTPS 资源链接。',
    unsupported_feishu_resource_link: '该链接类型暂不支持。请提供新版文档、多维表格或 Wiki 节点链接。',
    unsupported_wiki_object_type: '该 Wiki 节点类型暂不支持按单篇登记。若要登记子树，请明确选择子树。',
    wiki_shortcut_outside_authorization: '该链接是 Wiki 快捷方式，请使用原始文档或原始节点链接。',
    invalid_library_permission: '所选权限不适用于该资源类型，请先查看适用的选项。',
    library_resource_not_registered: '此资源尚未单独登记。若它来自 Wiki 子树，请先查看权限来源，再选择要调整的范围。',
    library_table_not_found: '目标数据表不在该 Base 的可访问数据表清单内。',
    library_reference_required: '请提供资源链接、别名或名称。',
    invalid_library_scope: '请选择单篇文档或 Wiki 子树。',
  } as Record<string, string>
  return error instanceof Error && messages[error.message] || '暂时无法核验资源或权限范围，请检查链接和飞书应用的访问权限。'
}

export class ResourceLibrary {
  constructor(private readonly rows: readonly Resource[], private readonly api: ApiPort) {}

  private resource(kind: LibraryKind, id: string, name: string, source: string, extra: Partial<Resource> = {}): Resource {
    const key = createHash('sha256').update([kind, id, extra.tableId].join(':')).digest('hex').slice(0, 14)
    return { alias: kind + '-' + key, kind, id, name, sources: [source], identity: 'tenant', tokenRef: 'FEISHU_APP_TENANT', expiresAt: 0, capabilities: [kind + '.read'], ...extra }
  }

  private async discover(link: ResourceLink, request: LibraryRequest, signal: AbortSignal) {
    let baseId = link.id, wikiTitle: string | undefined
    if (link.type === 'wiki') {
      const node = await lookupWikiNode(this.api, link.id, signal)
      if (node.node_type === 'shortcut') throw new Error('wiki_shortcut_outside_authorization')
      wikiTitle = title(node.title, link.id)
      if (request.scope === 'subtree') {
        if (node.node_type !== 'origin') throw new Error('wiki_shortcut_outside_authorization')
        return { target: this.resource('wiki', link.id, wikiTitle, link.url) }
      }
      if (node.obj_type === 'docx') {
        if (!request.scope && request.action === 'register') return { response: { name: wikiTitle, choices: ['document', 'subtree'], instruction: '请用户选择只登记这篇正文，或登记本节点及其子树。' } }
        if (node.node_type !== 'origin' || !validId(node.obj_token)) throw new Error('wiki_shortcut_outside_authorization')
        return { target: await this.document(node.obj_token, link.url, signal) }
      }
      if (node.obj_type !== 'bitable' || !validId(node.obj_token) || node.node_type !== 'origin') throw new Error('unsupported_wiki_object_type')
      if (request.scope === 'document') throw new Error('unsupported_wiki_object_type')
      baseId = node.obj_token
    } else if (link.type === 'docx') {
      if (request.scope === 'subtree') throw new Error('unsupported_feishu_resource_link')
      return { target: await this.document(link.id, link.url, signal) }
    } else if (request.scope) throw new Error('unsupported_feishu_resource_link')

    if (request.table_id && link.tableId && request.table_id !== link.tableId) throw new Error('library_table_not_found')
    const result = await discoverBase('https://feishu.cn/base/' + baseId, this.api, signal, true)
    const id = request.table_id ?? link.tableId
    if (!id) return { response: { name: result.name ?? wikiTitle, choices: result.tables, instruction: '请选择要登记的一张数据表，再使用该表的 table_id。各表的权限独立。' } }
    const table = result.tables.find(row => row.table_id === id && validId(row.table_id))
    if (!table) throw new Error('library_table_not_found')
    const baseName = result.name ?? wikiTitle
    return { target: this.resource('bitable', baseId, title(table.name, table.table_id), selectedSource(link, table.table_id), { tableId: table.table_id, ...(baseName ? { baseName } : {}) }) }
  }

  private async document(id: string, source: string, signal: AbortSignal) {
    const { document } = await this.api.request('GET', '/open-apis/docx/v1/documents/' + id, undefined, signal)
    if (document?.document_id !== id) throw new Error('document_readback_missing')
    return this.resource('documents', id, title(document.title, id), source, { format: 'docx' })
  }

  private async inherited(target: Resource, signal: AbortSignal) {
    if (target.kind !== 'documents') return []
    const nodes = (target.sources ?? []).map(resourceLink).filter(row => row.type === 'wiki').map(row => row.id)
    if (target.format === 'wiki') nodes.push(target.id)
    const inherited: { alias: string; name?: string; capabilities: string[] }[] = []
    for (const root of this.rows.filter(row => row.kind === 'wiki')) {
      for (const node of new Set(nodes)) {
        const wiki = new WikiNodes(this.api, root.id, signal)
        try {
          const document = await wiki.resolveDocument(node)
          if (target.format !== 'wiki' && document.documentId !== target.id) continue
          const capabilities = [
            ...(root.capabilities.includes('wiki.read') ? ['documents.read'] : []),
            ...(root.capabilities.some(value => value === 'wiki.append' || value === 'wiki.update') ? ['documents.update'] : []),
          ]
          if (capabilities.length) inherited.push({ alias: root.alias, name: root.name, capabilities })
          break
        } catch (error) {
          if (error instanceof Error && ['wiki_node_outside_configured_subtree', 'wiki_shortcut_outside_authorization', 'wiki_content_requires_original_docx'].includes(error.message)) continue
          throw error
        }
      }
    }
    return inherited
  }

  async prepare(request: LibraryRequest, signal: AbortSignal): Promise<{ response?: unknown; plan?: LibraryPlan }> {
    if (!['list','inspect','register','grant','revoke','remove'].includes(request.action)) throw new Error('invalid_library_action')
    if (request.scope !== undefined && !['document','subtree'].includes(request.scope)) throw new Error('invalid_library_scope')
    if (request.permissions !== undefined && (!Array.isArray(request.permissions) || request.permissions.some(value => typeof value !== 'string'))) throw new Error('invalid_library_permission')
    if (request.action === 'list' && !request.reference) return { response: { items: this.rows.filter(knownKind).map(({ alias, name, kind, id, tableId, sources, capabilities }) => ({ alias, name, kind, id, tableId, sources, capabilities })) } }
    const reference = request.reference?.trim()
    if (!reference) throw new Error('library_reference_required')
    if (request.table_id !== undefined && !validId(request.table_id)) throw new Error('library_table_not_found')
    const link = /^[a-z]+:\/\//i.test(reference) ? resourceLink(reference) : undefined
    let existing: Resource | undefined, target: Resource | undefined
    if (link) {
      const matches = this.rows.filter(knownKind).filter(row => {
        if (request.scope === 'subtree' && row.kind !== 'wiki' || request.scope === 'document' && row.kind !== 'documents') return false
        const table = request.table_id ?? link.tableId
        if (table && row.tableId !== table) return false
        if (row.id === link.id && (link.type === 'base' && row.kind === 'bitable' || link.type === 'docx' && row.kind === 'documents' && row.format !== 'wiki' ||
          link.type === 'wiki' && (row.kind === 'wiki' || row.kind === 'documents' && row.format === 'wiki'))) return true
        return row.sources?.map(resourceLink).some(source => source.type === link.type && source.id === link.id)
      })
      if (request.action !== 'register' && matches.length > 1) return { response: { choices: matches.map(row => ({ alias: row.alias, name: row.name, kind: row.kind })), instruction: '请选择具体条目或使用精确别名。' } }
      if ((request.action === 'revoke' || request.action === 'remove') && matches[0]) target = existing = matches[0]
      else {
        const saved = request.action === 'register' ? undefined : matches[0]
        const resolvedRequest = {
          ...request, scope: request.scope ?? (saved?.kind === 'wiki' ? 'subtree' : undefined),
          table_id: request.table_id ?? saved?.tableId,
        } satisfies LibraryRequest
        const discovered = await this.discover(link, resolvedRequest, signal)
        if (discovered.response) return { response: discovered.response }
        target = discovered.target
        if (target) existing = this.rows.find(row => sameTarget(row, target!)) ?? matches.find(row => row.kind === target!.kind && row.format === 'wiki')
        if (target?.kind === 'documents' && !existing) {
          for (const row of this.rows.filter(row => row.kind === 'documents' && row.format === 'wiki')) {
            try {
              const node = await lookupWikiNode(this.api, row.id, signal)
              if (node.node_type === 'origin' && node.obj_type === 'docx' && node.obj_token === target.id) { existing = row; break }
            } catch (error) {
              signal.throwIfAborted()
              if (!(error instanceof ApiFailure) && !(error instanceof Error && error.message === 'invalid_wiki_node_response')) throw error
            }
          }
        }
      }
    } else {
      const rows = this.rows.filter(knownKind), exact = rows.find(row => row.alias === reference)
      const matches = exact ? [exact] : rows.filter(row => names(row).some(name => normalized(name) === normalized(reference)))
      if (matches.length > 1) return { response: { choices: matches.map(row => ({ alias: row.alias, name: row.name, kind: row.kind })), instruction: '请选择具体条目或使用精确别名。' } }
      target = existing = matches[0]
    }
    if (!target || !knownKind(target)) throw new Error('library_resource_not_registered')
    if (request.action === 'register' && !link && !existing) throw new Error('library_reference_required')
    const kind = target.kind, allowed: Record<string, string> = permissions[kind]
    const inherited = await this.inherited({ ...target, sources: [...new Set([...(target.sources ?? []), ...(existing?.sources ?? [])])] }, signal)
    if (request.action === 'inspect' || request.action === 'list' || request.action === 'grant' && !request.permissions?.length) {
      return { response: { alias: existing?.alias, name: target.name, kind, id: target.id, tableId: target.tableId,
        capabilities: existing?.capabilities ?? [], inherited, choices: allowed, instruction: '权限来源为单独登记或所列 Wiki 子树；飞书应用还需拥有相应访问权。' } }
    }
    if (['remove', 'revoke'].includes(request.action) && !existing) throw new Error('library_resource_not_registered')
    const wanted = request.permissions ?? []
    if (request.action === 'grant' || request.action === 'revoke') {
      if (!wanted.length || new Set(wanted).size !== wanted.length || wanted.some(value => !Object.hasOwn(allowed, value) &&
        !(request.action === 'revoke' && kind === 'wiki' && value === 'wiki.update'))) throw new Error('invalid_library_permission')
    } else if (wanted.length) throw new Error('invalid_library_permission')
    const before = existing?.capabilities ?? []
    let changes = request.action === 'remove' ? [] : request.action === 'revoke' ? before.filter(value => !wanted.includes(value)) :
      [...new Set([...(existing ? before : target.capabilities), ...wanted])]
    if (request.action === 'revoke' && kind === 'wiki' && changes.includes('wiki.update') &&
      (wanted.includes('wiki.rename') || wanted.includes('wiki.append'))) {
      changes = [...new Set([...changes.filter(value => value !== 'wiki.update'),
        ...['wiki.rename','wiki.append'].filter(value => !wanted.includes(value))])]
    }
    const sources = [...new Set([...(existing?.sources ?? []), ...(target.sources ?? [])])]
    const next = request.action === 'remove' ? undefined : { ...(existing ?? target), ...(sources.length ? { sources } : {}), capabilities: changes }
    if (next && existing && JSON.stringify(next) === JSON.stringify(existing)) return { response: { alias: existing.alias, name: existing.name, capabilities: before, inherited, instruction: '当前登记和权限已满足本次要求。' } }
    const label = (items: string[]) => items.map(value => allowed[value] ?? (value === 'wiki.update' ? '改标题及追加正文（旧配置）' : value)).join('、') || '无'
    const summary = [
      `${target.name ?? target.alias}（${{ documents:'单篇文档', bitable:'指定数据表', wiki:'Wiki 子树' }[kind]}）`,
      [target.id, target.tableId, ...(target.sources?.slice(0, 1) ?? [])].filter(Boolean).join(' · '),
      `单独授权：${label(before)} → ${label(changes)}`,
      ...inherited.map(parent => `仍由 Wiki 子树「${parent.name ?? parent.alias}」提供：${label(parent.capabilities)}。如需撤销继承权限，请先选择是否调整整个子树。`),
      request.action === 'remove' ? '只移除 Telebot 的登记，飞书原始内容保留。' : '飞书应用仍需具有相应接口权限和资源角色。',
    ].join('\n')
    return { plan: { request, previous: existing?.alias, target, next, summary } }
  }
}
