import type { ApiPort } from './resources.js'

type ContentBlock = { type: 'text' | 'callout' | 'diagram'; text: string } | { type: 'table'; rows: string[][] }
type DocBlock = { block_id: string; block_type: number; children: string[]; [field: string]: unknown }
export interface WikiContentReceipt {
  status: 'completed' | 'failed' | 'unknown'
  blockIds: string[]
  stage?: '正文' | '画板'
  code?: string
}

export function wikiContent(params: Record<string, unknown>) {
  if (params.text === undefined && params.blocks === undefined) return
  const input = params.blocks ?? (typeof params.text === 'string' ? [{ type: 'text', text: params.text }] : undefined)
  if ((params.text !== undefined && params.blocks !== undefined) || !Array.isArray(input) || !input.length || input.length > 20) throw new Error('invalid_wiki_content')
  const blocks: ContentBlock[] = []
  let diagramCount = 0
  for (const block of input) {
    if (!block || typeof block !== 'object' || Array.isArray(block)) throw new Error('invalid_wiki_content_block')
    const { type, text, rows } = block
    if (type === 'table') {
      if (Object.keys(block).some(key => key !== 'type' && key !== 'rows') || !Array.isArray(rows) || !rows.length || rows.length > 10 ||
        !Array.isArray(rows[0]) || !rows[0].length || rows[0].length > 8 || rows.some(row => !Array.isArray(row) || row.length !== rows[0].length || row.some(cell => typeof cell !== 'string' || /[\r\n]/.test(cell)))) throw new Error('invalid_wiki_content_table')
      blocks.push({ type, rows })
    } else {
      if (!['text', 'callout', 'diagram'].includes(type) || Object.keys(block).some(key => key !== 'type' && key !== 'text') ||
        typeof text !== 'string' || !text.trim() || text.split(/\r?\n/).length > 50) throw new Error('invalid_wiki_content_block')
      if (type === 'diagram' && ++diagramCount > 1) throw new Error('wiki_content_one_diagram_per_write')
      blocks.push({ type, text })
    }
  }
  const preview = blocks.map(block => block.type === 'table'
    ? '表格\n' + block.rows.map(row => row.join(' | ')).join('\n')
    : `${{ text: '文本', callout: '高亮块', diagram: '画板图示（Mermaid）' }[block.type]}\n${block.text}`).join('\n\n')
  if (preview.length > 4500) throw new Error('wiki_content_preview_too_long')
  return { blocks, preview }
}

type Content = NonNullable<ReturnType<typeof wikiContent>>
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,128}$/.test(value)
const docPath = (docId: string) => `/open-apis/docx/v1/documents/${docId}/blocks/${docId}`
function nativeBlocks(content: Content) {
  const descendants: DocBlock[] = [], children_id: string[] = []
  const add = (block_type: number, fields: Record<string, unknown>): DocBlock => {
    const block = { block_id: `telebot_${descendants.length + 1}`, block_type, children: [], ...fields }
    descendants.push(block)
    return block
  }
  const paragraph = (text: string) => add(2, { text: { elements: [{ text_run: { content: text } }] } }).block_id
  let diagram: { tempId: string; code: string } | undefined
  for (const block of content.blocks) {
    if (block.type === 'text') children_id.push(...block.text.split(/\r?\n/).map(paragraph))
    else if (block.type === 'callout') {
      const callout = add(19, { callout: { background_color: 1, emoji_id: 'pushpin' } })
      callout.children = block.text.split(/\r?\n/).map(paragraph)
      children_id.push(callout.block_id)
    } else if (block.type === 'table') {
      const table = add(31, { table: { property: { row_size: block.rows.length, column_size: block.rows[0].length } } })
      table.children = block.rows.flat().map(text => {
        const cell = add(32, { table_cell: {} })
        cell.children.push(paragraph(text))
        return cell.block_id
      })
      children_id.push(table.block_id)
    } else {
      const tempId = add(43, { board: {} }).block_id
      children_id.push(tempId)
      diagram = { tempId, code: block.text }
    }
  }
  if (descendants.length > 300) throw new Error('wiki_content_too_many_blocks')
  return { request: { index: -1, children_id, descendants }, diagram }
}

function writeIssue(error: unknown) {
  const value = error as { outcome?: string; code?: string; diagnostic?: { apiCode?: number } } | undefined
  const status = value?.outcome === 'failed' ? 'failed' : 'unknown'
  const platformCode = value?.diagnostic?.apiCode
  const code = Number.isSafeInteger(platformCode) ? `feishu_${platformCode}` : /^feishu_\d+$|^http_\d+$/.test(value?.code ?? '') ? value?.code : undefined
  return { status, code } as const
}

export async function appendWikiContent(client: ApiPort, docId: string, content: Content, signal?: AbortSignal): Promise<WikiContentReceipt> {
  const { request, diagram } = nativeBlocks(content)
  const blockIds: string[] = []
  try {
    const result = await client.request('POST', docPath(docId) + '/descendant', request, signal)
    const relations = new Map<string, string>((result.block_id_relations ?? []).map((row: { temporary_block_id: string; block_id: string }) => [row.temporary_block_id, row.block_id]))
    const returned = Array.isArray(result.children) ? result.children : []
    for (const [index, temporary] of request.children_id.entries()) {
      const id = relations.get(temporary) ?? (returned.length === request.children_id.length ? returned[index]?.block_id : undefined)
      if (!identifier(id) || blockIds.includes(id)) throw new Error('wiki_content_missing_block_receipt')
      blockIds.push(id)
    }
    if (diagram) {
      try {
        const id = blockIds[request.children_id.indexOf(diagram.tempId)]
        let board = returned.find(row => row.block_id === id)
        if (!board?.board?.token) board = (await client.request('GET', `/open-apis/docx/v1/documents/${docId}/blocks/${id}`, undefined, signal)).block
        if (board?.block_id !== id || board.block_type !== 43 || !identifier(board.board?.token)) throw new Error('wiki_content_missing_board_receipt')
        const illustrated = await client.request('POST', `/open-apis/board/v1/whiteboards/${board.board.token}/nodes/plantuml`, {
          plant_uml_code: diagram.code, syntax_type: 2, style_type: 1, parse_mode: 1, diagram_type: 0, overwrite: false,
        }, signal)
        if (!identifier(illustrated.node_id)) throw new Error('wiki_content_missing_diagram_receipt')
      } catch (error) { return { ...writeIssue(error), blockIds, stage: '画板' } }
    }
    return { status: 'completed', blockIds }
  } catch (error) { return { ...writeIssue(error), blockIds, stage: '正文' } }
}

export async function verifyWikiContent(client: ApiPort, docId: string, result: WikiContentReceipt, signal?: AbortSignal) {
  if (!result.blockIds.length) return result
  try {
    const { block } = await client.request('GET', docPath(docId), undefined, signal)
    if (block?.block_id !== docId || !Array.isArray(block.children) || result.blockIds.some(id => !block.children.includes(id))) throw new Error('wiki_content_readback_mismatch')
    return result
  } catch { return { ...result, status: 'unknown' as const, stage: '正文' as const } }
}

export function validateWikiContent(content: Content) { nativeBlocks(content) }
