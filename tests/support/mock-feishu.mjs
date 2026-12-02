import { createServer } from 'node:http'
import { once } from 'node:events'

/** Loopback platform boundary: no real tenant, credentials, messages or API calls. */
export async function startMockFeishu({ appId = 'cli_test', appSecret = 'loopback-app-secret', tables=[{table_id:'test-table',name:'Isolated table'}] } = {}) {
  const attempts = [], sent = [], edits=[], messages=new Map(), behaviors = new Map(), resources = new Map(), uploads = [], imageUploads = [], records = new Map(), calendarEvents = new Map()
  let tokenRequests = 0
  const business=[]
  const wikiNodes = new Map(), wikiDocuments = new Map()
  const server = createServer(async (request, response) => {
    if (request.method === 'GET' && request.url.includes('/resources/')) {
      const key = decodeURIComponent(request.url.match(/\/resources\/([^?]+)/)?.[1] ?? '')
      const file = resources.get(key)
      if (!file) { response.writeHead(404).end(); return }
      response.writeHead(200, { 'Content-Type': file.mediaType }).end(file.data); return
    }
    let raw = ''
    for await (const chunk of request) raw += chunk
    if (request.url === '/open-apis/im/v1/files') {
      uploads.push(raw); response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: 0, data: { file_key: 'uploaded-' + uploads.length } })); return
    }
    if (request.url === '/open-apis/im/v1/images') {
      imageUploads.push(raw); response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: 0, data: { image_key: 'image-' + imageUploads.length } })); return
    }
    const body = raw ? JSON.parse(raw) : {}
    response.setHeader('Content-Type', 'application/json')
    if (request.url === '/open-apis/auth/v3/tenant_access_token/internal') {
      tokenRequests++
      if (body.app_id !== appId || body.app_secret !== appSecret) {
        response.writeHead(403).end('{}'); return
      }
      response.end(JSON.stringify({ code: 0, tenant_access_token: 'loopback-access', expire: 7200 })); return
    }
    if (request.headers.authorization !== 'Bearer loopback-access') { response.writeHead(403).end('{}'); return }
    if (request.url.startsWith('/open-apis/wiki/v2/spaces/')) {
      const route = new URL(request.url, 'http://localhost')
      const prefix = '/open-apis/wiki/v2/spaces/1001/nodes'
      if (request.method === 'GET' && route.pathname.endsWith('/get_node') && route.searchParams.get('obj_type') === 'wiki') {
        const node = wikiNodes.get(route.searchParams.get('token'))
        if (node) { response.end(JSON.stringify({ code: 0, data: { node } })); return }
      } else if (request.method === 'GET' && route.pathname === prefix) {
        const items = [...wikiNodes.values()].filter(node => node.parent_node_token === route.searchParams.get('parent_node_token'))
        response.end(JSON.stringify({ code: 0, data: { ...(items.length ? { items } : {}), has_more: false } })); return
      } else if (request.method === 'POST' && route.pathname === prefix) {
        business.push({ method: request.method, url: request.url, body })
        const seq = [...wikiNodes.keys()].filter(key=>key.startsWith('wiki_created_')).length + 1
        const node = { ...body, node_token: 'wiki_created_' + seq, obj_token: 'docx_created_' + seq, space_id: '1001' }
        wikiNodes.set(node.node_token, node); wikiDocuments.set(node.obj_token, [])
        response.end(JSON.stringify({ code: 0, data: { node } })); return
      } else if (request.method === 'POST' && route.pathname.startsWith(prefix + '/') && route.pathname.endsWith('/update_title')) {
        business.push({ method: request.method, url: request.url })
        const node = wikiNodes.get(route.pathname.split('/').at(-2))
        if (node) { node.title = body.title; response.end(JSON.stringify({ code: 0, data: {} })); return }
      }
      response.writeHead(400).end(JSON.stringify({ code: 131006 })); return
    }
    const docInfo = /^\/open-apis\/docx\/v1\/documents\/([\w-]+)(\/blocks\?.*)?$/.exec(request.url)
    if (request.method === 'GET' && docInfo) {
      if (!wikiDocuments.has(docInfo[1])) { response.writeHead(403).end(JSON.stringify({ code: 1770032 })); return }
      const title = [...wikiNodes.values()].find(node=>node.obj_token===docInfo[1])?.title ?? 'Standalone fixture'
      const data = docInfo[2] ? { items: wikiDocuments.get(docInfo[1]), has_more:false } : { document:{ document_id:docInfo[1], title } }
      response.end(JSON.stringify({ code:0, data })); return
    }
    const doc = request.url.match(/^\/open-apis\/docx\/v1\/documents\/([\w-]+)\/blocks\/([^/?]+)(\/descendant)?$/)
    if (doc && wikiDocuments.has(doc[1])) {
      const blocks = wikiDocuments.get(doc[1])
      if (doc[3] && request.method === 'POST') {
        business.push({ method: request.method, url: request.url, body })
        const byTemp = new Map(body.descendants.map(block => [block.block_id, block]))
        const children = body.children_id.map((temp, index) => {
          const block = byTemp.get(temp), block_id = `block_${blocks.length + index + 1}`
          return { ...block, block_id, parent_id: doc[1], ...(block.block_type === 43 ? { board: { token: 'board_' + block_id } } : {}) }
        })
        blocks.push(...children)
        response.end(JSON.stringify({ code: 0, data: { children, block_id_relations: children.map((block, i) => ({ temporary_block_id: body.children_id[i], block_id: block.block_id })) } })); return
      }
      const block = doc[1] === doc[2] ? { block_id: doc[1], children: blocks.map(row => row.block_id) } : blocks.find(row => row.block_id === doc[2])
      if (block) { response.end(JSON.stringify({ code: 0, data: { block } })); return }
    }
    if (request.method === 'POST' && /^\/open-apis\/board\/v1\/whiteboards\/board_block_\d+\/nodes\/plantuml$/.test(request.url)) {
      business.push({ method: request.method, url: request.url, body })
      response.end(JSON.stringify({ code: 0, data: { node_id: 'board_node_1' } })); return
    }
    if (request.url.startsWith('/open-apis/calendar/v4/calendars/')) {
      const eventId = request.url.match(/\/events\/([^?]+)/)?.[1]
      let data
      if (request.method === 'POST') { const id = 'event-' + (calendarEvents.size + 1); const event = { ...body, event_id: id }; calendarEvents.set(id, event); data = { event } }
      else if (request.method === 'PATCH') { const event = { ...calendarEvents.get(eventId), ...body, event_id: eventId }; calendarEvents.set(eventId, event); data = { event } }
      else if (request.method === 'DELETE') { calendarEvents.delete(eventId); data = {} }
      else data = eventId ? { event: calendarEvents.get(eventId) } : { items: [...calendarEvents.values()], has_more: false }
      response.end(JSON.stringify({ code: 0, data })); return
    }
    if (request.url.includes('/bitable/')) {
      business.push({method:request.method,url:request.url})
      let data
      if (/\/apps\/[^/?]+$/.test(request.url)) data={app:{name:'Todo'}}
      else if (/\/tables\?/.test(request.url)) data = { items: tables, has_more: false }
      else if (request.url.includes('/fields')) data = { items: [{ field_name: 'name', type: 1 }], has_more: false }
      else if (request.url.includes('/search')) {
        const query=new URL(request.url,'http://localhost').searchParams,size=Number(query.get('page_size')??100),offset=Number(query.get('page_token')??0)
        const all=[...records].map(([record_id,fields])=>({record_id,fields:body.field_names?Object.fromEntries(body.field_names.filter(name=>Object.hasOwn(fields,name)).map(name=>[name,fields[name]])):fields}))
        data={items:all.slice(offset,offset+size),has_more:offset+size<all.length,...(offset+size<all.length?{page_token:String(offset+size)}:{})}
      }
      else if (request.url.includes('/batch_create')) data = { records: body.records.map((row, i) => { const record_id = 'rec_' + (records.size + 1); records.set(record_id, row.fields); return { record_id, fields: row.fields } }) }
      else if (request.url.includes('/batch_update')) data = { records: body.records.map(row => { records.set(row.record_id, row.fields); return row }) }
      else if (request.url.includes('/batch_delete')) data = { records: body.records.map(record_id => ({ record_id, deleted: records.delete(record_id) })) }
      else { const record_id = request.url.split('/').at(-1); data = { record: { record_id, fields: records.get(record_id) } } }
      response.end(JSON.stringify({ code: 0, data })); return
    }
    const replyTo = request.url.match(/\/messages\/([^/]+)\/reply$/)?.[1]
    const editing=request.method==='PUT',editId=editing?request.url.match(/\/messages\/([^/?]+)$/)?.[1]:undefined
    const target=editId?messages.get(editId):undefined
    const entry = { method:request.method,url: request.url, replyTo:target?.replyTo??replyTo, body, messageId:editId??'om_reply_' + (attempts.length + 1) }
    attempts.push(entry)
    const optionalProgress=body.msg_type==='interactive'&&JSON.parse(body.content).header?.title?.content==='执行进度'
    const behavior = optionalProgress ? undefined : behaviors.get(replyTo)
    if (behavior === 'rate-limit-once') { behaviors.delete(replyTo); response.writeHead(429).end('{}'); return }
    if (behavior === 'disconnect') { request.socket.destroy(); return }
    if (behavior === 'hold') { return }
    if(editing){if(!target){response.writeHead(404).end(JSON.stringify({code:230001}));return}target.body=structuredClone(body);edits.push(entry);response.end(JSON.stringify({code:0,data:{}}));return}
    const published={...entry,body:structuredClone(body)};sent.push(published);messages.set(entry.messageId,published)
    response.end(JSON.stringify({ code: 0, data: { message_id: entry.messageId } }))
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  return {
    attempts, sent, edits, behaviors, resources, uploads, imageUploads, records, calendarEvents, wikiNodes, wikiDocuments, business, get tokenRequests() { return tokenRequests },
    origin: 'http://127.0.0.1:' + server.address().port,
    async close() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) },
  }
}
