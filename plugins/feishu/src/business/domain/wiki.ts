import type { ApiPort, Operation } from './resources.js'
import { collectPages } from './authorization.js'
import { appendWikiContent, validateWikiContent, verifyWikiContent, wikiContent, type WikiContentReceipt } from './wiki-content.js'

export const wikiCreationTypes = ['docx', 'sheet', 'bitable', 'mindnote', 'slides'] as const
const wikiTypes = new Set<string>(wikiCreationTypes)
const operationFields: Partial<Record<Operation['action'], string[]>> = {
  inspect: ['node_token', 'document_content'], query: ['parent_node_token', 'page_size', 'page_token', 'node_token', 'document_content'],
  create: ['parent_node_token', 'obj_type', 'title', 'text', 'blocks'], update: ['node_token', 'title'], move: ['node_token', 'target_parent_token'],
  append: ['node_token', 'text', 'blocks'],
}
const maxAncestry = 100
const identifier = (value: unknown) => {
  if (typeof value !== 'string' || !/^[\w-]{1,128}$/.test(value)) throw new Error('invalid_wiki_identifier')
  return value
}

function readWikiPage(page: Record<string, unknown>, size: number, cursor?: string) {
  if (!page || typeof page !== 'object' || Array.isArray(page) ||
    (Object.keys(page).length > 0 && !['items', 'has_more', 'page_token'].some(key => Object.hasOwn(page, key)))) {
    throw new Error('invalid_wiki_page_response: unexpected page fields')
  }
  // The API can omit optional fields, including the list itself on an empty page.
  const rows = page.items ?? []
  const next = page.page_token ?? ''
  if (!Array.isArray(rows) || rows.length > size) throw new Error('invalid_wiki_page_response: invalid items')
  if (page.has_more != null && typeof page.has_more !== 'boolean') throw new Error('invalid_wiki_page_response: invalid has_more')
  if (typeof next !== 'string' || next.length > 4096) throw new Error('invalid_wiki_page_response: invalid page_token')
  const hasMore = page.has_more ?? Boolean(next)
  if (hasMore && (!next || next === cursor)) throw new Error('invalid_wiki_page_response: missing or repeated page_token')
  return { rows, hasMore, next }
}

export async function lookupWikiNode(client: ApiPort, token: string, signal?: AbortSignal) {
  const { node } = await client.request('GET', `/open-apis/wiki/v2/spaces/get_node?token=${identifier(token)}&obj_type=wiki`, undefined, signal)
  if (node?.node_token !== token) throw new Error('invalid_wiki_node_response')
  return node
}

interface WikiNode {
  node_token: string
  space_id: string
  parent_node_token: string
  title: string
  obj_type: string
  obj_token?: string
  node_type?: string
}

/** Resolve and recheck a single explicitly configured subtree before reads or writes. */
export class WikiNodes {
  private readonly nodes = new Map<string, WikiNode>()
  constructor(private readonly client: ApiPort, private readonly rootToken: string, private readonly signal?: AbortSignal) {}

  private async node(token: string): Promise<WikiNode> {
    const cached = this.nodes.get(token)
    if (cached) return cached
    const row = await lookupWikiNode(this.client, token, this.signal)
    if (typeof row.space_id !== 'string' || !/^\d{1,32}$/.test(row.space_id) ||
      (row.parent_node_token !== undefined && typeof row.parent_node_token !== 'string') || typeof row.title !== 'string' || typeof row.obj_type !== 'string') throw new Error('invalid_wiki_node_response')
    const node = { node_token: token, space_id: row.space_id, parent_node_token: row.parent_node_token ?? '', title: row.title, obj_type: row.obj_type,
      obj_token: typeof row.obj_token === 'string' ? row.obj_token : undefined, node_type: typeof row.node_type === 'string' ? row.node_type : undefined }
    this.nodes.set(token, node)
    return node
  }

  private async within(value: unknown) {
    const root = await this.node(this.rootToken)
    const node = await this.node(identifier(value))
    let cursor = node
    const ancestry = [cursor.node_token]
    const seen = new Set(ancestry)
    if (root.node_type === 'shortcut' || cursor.node_type === 'shortcut') throw new Error('wiki_shortcut_outside_authorization')
    while (cursor.node_token !== root.node_token) {
      if (cursor.space_id !== root.space_id || !cursor.parent_node_token || seen.has(cursor.parent_node_token) || ancestry.length >= maxAncestry) throw new Error('wiki_node_outside_configured_subtree')
      cursor = await this.node(identifier(cursor.parent_node_token))
      if (cursor.node_type === 'shortcut') throw new Error('wiki_shortcut_outside_authorization')
      ancestry.push(cursor.node_token)
      seen.add(cursor.node_token)
    }
    return { node, ancestry }
  }

  private async destination(operation: Operation) {
    const source = await this.within(operation.params.node_token)
    if (source.node.node_token === this.rootToken) throw new Error('wiki_cannot_move_configured_root')
    const target = await this.within(operation.params.target_parent_token)
    if (target.ancestry.includes(source.node.node_token)) throw new Error('wiki_cannot_move_into_own_subtree')
    return { source, target }
  }

  private title(operation: Operation) {
    const value = operation.params.title
    if (typeof value !== 'string' || !value.trim() || value.trim().length > 256) throw new Error('wiki_title_required')
    return value.trim()
  }

  private objectType(operation: Operation) {
    const value = operation.params.obj_type ?? 'docx'
    if (typeof value !== 'string' || !wikiTypes.has(value)) throw new Error('unsupported_wiki_creation_type')
    return value
  }

  private document(node: WikiNode) {
    if (node.obj_type !== 'docx' || node.node_type !== 'origin') throw new Error('wiki_content_requires_original_docx')
    return identifier(node.obj_token)
  }

  async resolveDocument(token: string) {
    const { node } = await this.within(token)
    return { documentId: this.document(node), title: node.title }
  }

  private content(operation: Operation) {
    const content = wikiContent(operation.params)
    if (operation.action === 'append' && !content) throw new Error('wiki_content_required')
    if (content) {
      if (operation.action === 'create' && this.objectType(operation) !== 'docx') throw new Error('wiki_content_requires_original_docx')
      validateWikiContent(content)
    }
    return content
  }

  private checkFields(operation: Operation) {
    const fields = operationFields[operation.action]
    const params = operation.params
    if (!fields || !params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).some(key => !fields.includes(key))) throw new Error('invalid_wiki_operation_fields')
  }

  async snapshot(operation: Operation) {
    this.checkFields(operation)
    if (operation.action === 'create') {
      this.title(operation)
      this.objectType(operation)
      this.content(operation)
      return this.within(operation.params.parent_node_token ?? this.rootToken)
    }
    if (operation.action === 'append') {
      this.content(operation)
      const target = await this.within(operation.params.node_token)
      this.document(target.node)
      return target
    }
    if (operation.action === 'update') {
      this.title(operation)
      return this.within(operation.params.node_token)
    }
    if (operation.action === 'move') return this.destination(operation)
    throw new Error('unsupported_wiki_operation')
  }

  async execute(operation: Operation): Promise<Record<string, any>> {
    this.checkFields(operation)
    const p = operation.params
    if ((operation.action === 'inspect' || operation.action === 'query') && p.document_content === true) {
      const { documentId } = await this.resolveDocument(p.node_token ?? this.rootToken)
      const base = `/open-apis/docx/v1/documents/${documentId}`
      if (operation.action === 'inspect') return this.client.request('GET', base, undefined, this.signal)
      return collectPages(async token => {
        const page = await this.client.request('GET', base + '/blocks?page_size=100' + (token ? '&page_token=' + encodeURIComponent(token) : ''), undefined, this.signal)
        if (!Array.isArray(page.items) || typeof (page.has_more ?? false) !== 'boolean') throw new Error('invalid_page_response')
        return { items: page.items, hasMore: page.has_more ?? false, next: page.page_token }
      })
    }
    if (operation.action === 'inspect') return (await this.within(p.node_token ?? this.rootToken)).node
    if (operation.action === 'query') {
      const size = p.page_size ?? 20
      const cursor = p.page_token
      if (!Number.isSafeInteger(size) || size < 1 || size > 50) throw new Error('invalid_wiki_page_size')
      if (cursor !== undefined && (typeof cursor !== 'string' || !cursor || cursor.length > 4096)) throw new Error('invalid_wiki_page_token')
      const { node } = await this.within(p.parent_node_token ?? this.rootToken)
      const query = new URLSearchParams({ parent_node_token: node.node_token, page_size: String(size) })
      if (cursor !== undefined) query.set('page_token', cursor)
      const page = await this.client.request('GET', `/open-apis/wiki/v2/spaces/${node.space_id}/nodes?${query}`, undefined, this.signal)
      const { rows, hasMore, next } = readWikiPage(page, size, cursor)
      const items = []
      for (const row of rows) {
        const token = identifier(row?.node_token)
        const child = row.parent_node_token === undefined ? await this.node(token) : row
        if (child.parent_node_token !== node.node_token || (child.space_id !== undefined && child.space_id !== node.space_id) ||
          typeof child.title !== 'string' || typeof child.obj_type !== 'string') throw new Error('invalid_wiki_child_response')
        items.push({ node_token: token, title: child.title, obj_type: child.obj_type, has_child: row.has_child === true })
      }
      return {
        parent_node_token: node.node_token, items, complete: !hasMore,
        ...(hasMore ? { next_page_token: next } : {}),
        ...(!hasMore && !cursor && !items.length ? { instruction: '此应用在该节点下未看到直接子节点。' } : {}),
      }
    }
    if (operation.action === 'create') {
      const content = this.content(operation)
      const { node } = await this.within(p.parent_node_token ?? this.rootToken)
      const result = await this.client.request('POST', `/open-apis/wiki/v2/spaces/${node.space_id}/nodes`, {
        parent_node_token: node.node_token, node_type: 'origin', obj_type: this.objectType(operation), title: this.title(operation),
      }, this.signal)
      if (!content) return result
      let documentId: string
      try {
        this.nodes.clear()
        const { node: created } = await this.within(result.node?.node_token)
        if (created.parent_node_token !== node.node_token || created.title !== this.title(operation)) throw new Error('wiki_create_readback_mismatch')
        documentId = this.document(created)
      } catch {
        return { ...result, wikiContent: { status: 'failed', stage: '正文', blockIds: [] } satisfies WikiContentReceipt }
      }
      return { ...result, wikiContent: await appendWikiContent(this.client, documentId, content, this.signal) }
    }
    if (operation.action === 'append') {
      const content = this.content(operation)!
      const { node } = await this.within(p.node_token)
      return { wikiContent: await appendWikiContent(this.client, this.document(node), content, this.signal) }
    }
    if (operation.action === 'update') {
      const { node } = await this.within(p.node_token)
      return this.client.request('POST', `/open-apis/wiki/v2/spaces/${node.space_id}/nodes/${node.node_token}/update_title`, { title: this.title(operation) }, this.signal)
    }
    if (operation.action === 'move') {
      const { source, target } = await this.destination(operation)
      return this.client.request('POST', `/open-apis/wiki/v2/spaces/${source.node.space_id}/nodes/${source.node.node_token}/move`, {
        target_parent_token: target.node.node_token, target_space_id: target.node.space_id,
      }, this.signal)
    }
    throw new Error('unsupported_wiki_operation')
  }

  async verify(operation: Operation, result: Record<string, any>) {
    const p = operation.params
    const token = operation.action === 'create' ? result.node?.node_token : p.node_token
    const { node } = await this.within(token)
    if (operation.action === 'create' && (node.parent_node_token !== (p.parent_node_token ?? this.rootToken) || node.obj_type !== this.objectType(operation))) throw new Error('wiki_create_readback_mismatch')
    if ((operation.action === 'create' || operation.action === 'update') && node.title !== this.title(operation)) throw new Error('wiki_title_readback_mismatch')
    if (operation.action === 'move' && node.parent_node_token !== p.target_parent_token) throw new Error('wiki_move_readback_mismatch')
    if (operation.action === 'append' || (operation.action === 'create' && (p.text !== undefined || p.blocks !== undefined))) {
      const content = result.wikiContent as WikiContentReceipt
      return { ...node, wikiContent: content.blockIds.length ? await verifyWikiContent(this.client, this.document(node), content, this.signal) : content }
    }
    return node
  }
}
