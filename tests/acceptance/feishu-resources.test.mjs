import test from 'node:test'
import assert from 'node:assert/strict'
import { Resources } from '../../plugins/feishu/lib/business/domain/resources.js'
import { OperationLedger } from '../../plugins/feishu/lib/business/adapters/ledger.js'
import { temporaryDirectory, cleanup } from '../support/temp-dir.mjs'
import path from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { FeishuHttp } from '../../plugins/feishu/lib/business/adapters/http.js'
import { ResourceLibrary } from '../../plugins/feishu/lib/business/adapters/resource-library.js'
import { bitableOperation } from '../../plugins/feishu/lib/business/domain/tool-input.js'
import { bitableParameters, wikiParameters } from '../../plugins/feishu/lib/business/harness/tool-schema.js'
const row=(alias,tableId,name)=>({alias,tableId,name,kind:'bitable',id:'base-fixture',identity:'tenant',tokenRef:'FEISHU_APP_TENANT',expiresAt:0,capabilities:['bitable.read']})

async function boundary(t,handler){const server=createServer(handler);server.listen(0,'127.0.0.1');await once(server,'listening');cleanup(t,()=>new Promise(done=>{server.closeAllConnections();server.close(done)}));return 'http://127.0.0.1:'+server.address().port}
test('Wiki operations stay in a configured subtree, freeze writes and verify each official response',async t=>{
  const actor={origin:'feishu',userId:'alice',chatId:'chat',sessionId:'session',cwd:process.cwd()}
  const resource={alias:'wiki-project',kind:'wiki',id:'wiki_root',identity:'tenant',tokenRef:'FEISHU_APP_TENANT',expiresAt:Date.now()+60000,capabilities:['wiki.read','wiki.create','wiki.update','wiki.move']}
  const node=(token,parent,title)=>({node_token:token,space_id:'1001',parent_node_token:parent,title,obj_type:'docx'})
  const nodes=new Map([['wiki_root',node('wiki_root','','Root')],['wiki_a',node('wiki_a','wiki_root','A')],['wiki_b',node('wiki_b','wiki_root','B')],['wiki_external',node('wiki_external','','External')]])
  const writes=[]
  const resources=new Resources([resource],['alice'],()=>({async request(method,route,body){
    const url=new URL(route,'https://mock.example')
    if(url.pathname.endsWith('/get_node')){
      assert.equal(url.searchParams.get('obj_type'),'wiki')
      return {node:structuredClone(nodes.get(url.searchParams.get('token')))}
    }
    if(method==='GET'){
      assert.equal(url.pathname,'/open-apis/wiki/v2/spaces/1001/nodes')
      const children=[...nodes.values()].filter(row=>row.parent_node_token===url.searchParams.get('parent_node_token'))
      const start=Number(url.searchParams.get('page_token')??0),size=Number(url.searchParams.get('page_size'))
      return {items:children.slice(start,start+size),has_more:start+size<children.length,page_token:String(start+size)}
    }
    writes.push({method,path:url.pathname,body})
    if(url.pathname.endsWith('/nodes')){
      const created=node('wiki_new',body.parent_node_token,body.title)
      nodes.set(created.node_token,created);return {node:created}
    }
    const current=nodes.get(url.pathname.split('/').at(-2))
    if(url.pathname.endsWith('/update_title')){current.title=body.title;return {}}
    current.parent_node_token=body.target_parent_token;return {node:current}
  }}))
  const operation=(action,params)=>({resource:'wiki-project',action,params})
  const signal=AbortSignal.timeout(5000),directory=await temporaryDirectory(t),ledger=new OperationLedger(path.join(directory,'wiki.sqlite'));cleanup(t,()=>ledger.close())
  const page=await resources.execute(actor,operation('query',{page_size:1}),signal)
  assert.deepEqual(page.items.map(row=>row.node_token),['wiki_a']);assert.equal(page.complete,false)
  const next=await resources.execute(actor,operation('query',{page_size:1,page_token:page.next_page_token}),signal)
  assert.deepEqual(next.items.map(row=>row.node_token),['wiki_b']);assert.equal(next.complete,true)
  await assert.rejects(resources.execute(actor,operation('query',{parent_node_token:'wiki_external'}),signal),/outside_configured_subtree/)
  await assert.rejects(ledger.preview(resources,actor,operation('move',{node_token:'wiki_a',target_parent_token:'wiki_external'}),signal),/outside_configured_subtree/)
  await assert.rejects(ledger.preview(resources,actor,operation('move',{node_token:'wiki_root',target_parent_token:'wiki_a'}),signal),/cannot_move_configured_root/)
  await assert.rejects(ledger.preview(resources,actor,operation('create',{title:'bad',node_token:'wiki_b'}),signal),/invalid_wiki_operation_fields/)
  const create=await ledger.preview(resources,actor,operation('create',{parent_node_token:'wiki_a',title:'New'}),signal)
  assert.equal(create.status,'confirmation_required');assert.equal(writes.length,0)
  assert.equal((await ledger.confirm(resources,actor,create.token,signal)).verified.parent_node_token,'wiki_a')
  assert.deepEqual(writes[0],{method:'POST',path:'/open-apis/wiki/v2/spaces/1001/nodes',body:{parent_node_token:'wiki_a',node_type:'origin',obj_type:'docx',title:'New'}})
  const rename=await ledger.preview(resources,actor,operation('update',{node_token:'wiki_new',title:'Renamed'}),signal)
  assert.equal((await ledger.confirm(resources,actor,rename.token,signal)).verified.title,'Renamed')
  assert.equal(writes[1].path,'/open-apis/wiki/v2/spaces/1001/nodes/wiki_new/update_title')
  await assert.rejects(ledger.preview(resources,actor,operation('move',{node_token:'wiki_a',target_parent_token:'wiki_new'}),signal),/cannot_move_into_own_subtree/)
  const move=await ledger.preview(resources,actor,operation('move',{node_token:'wiki_new',target_parent_token:'wiki_b'}),signal)
  nodes.get('wiki_b').parent_node_token='wiki_external'
  await assert.rejects(ledger.confirm(resources,actor,move.token,signal),/outside_configured_subtree/)
  assert.equal(writes.length,2)
  nodes.get('wiki_b').parent_node_token='wiki_root'
  assert.equal((await ledger.confirm(resources,actor,move.token,signal)).verified.parent_node_token,'wiki_b')
  await ledger.confirm(resources,actor,move.token,signal)
  assert.deepEqual(writes[2],{method:'POST',path:'/open-apis/wiki/v2/spaces/1001/nodes/wiki_new/move',body:{target_parent_token:'wiki_b',target_space_id:'1001'}})
  assert.equal(writes.length,3)
  assert.deepEqual(wikiParameters.action.enum,['list','create','update_title','move','append_content'])
})

test('Wiki links use explicit node identity and HTTP diagnostics retain only the numerical platform code',async t=>{
  const base=await boundary(t,(req,res)=>{
    res.writeHead(400,{'Content-Type':'application/json'}).end(JSON.stringify({code:131006,msg:'node permission denied, private=leave-out'}))
  })
  const http=new FeishuHttp(base,async()=>'loopback-only')
  const resource={alias:'wiki-doc',kind:'documents',format:'wiki',id:'private_wiki_token',identity:'tenant',tokenRef:'FEISHU_APP_TENANT',expiresAt:Date.now()+60000,capabilities:['documents.read']}
  const resources=new Resources([resource],['alice'],()=>http),actor={origin:'feishu',userId:'alice',chatId:'chat'}
  await assert.rejects(resources.execute(actor,{resource:resource.alias,action:'query',params:{}}),e=>e.code==='http_400'&&e.diagnostic.apiCode===131006&&
    e.diagnostic.route==='/open-apis/wiki/v2/spaces/get_node'&&!e.message.includes('private_wiki_token')&&!e.message.includes('leave-out'))
  await assert.rejects(http.request('POST','/open-apis/wiki/v2/spaces/1234/nodes/private_wiki_token/move',{}),e=>e.diagnostic.route==='/open-apis/wiki/v2/spaces/:id/nodes/:id/move'&&!e.message.includes('private_wiki_token'))
})

test('Wiki create and body append require local edit permission and retain a successful node when Docx rejects the body', async t => {
  const root = { node_token: 'wiki_root', space_id: '1001', title: 'Root', obj_type: 'docx', node_type: 'origin', obj_token: 'docx_root' }
  const node = { ...root, node_token: 'wiki_new', parent_node_token: root.node_token, title: 'New', obj_token: 'docx_new' }
  const shortcut = { ...node, node_token: 'wiki_shortcut', node_type: 'shortcut', obj_token: 'docx_external' }
  const writes = []
  const resource = { alias: 'wiki-project', kind: 'wiki', id: root.node_token, identity: 'tenant', tokenRef: 'FEISHU_APP_TENANT', expiresAt: Date.now()+60000, capabilities: ['wiki.read','wiki.create'] }
  const actor = { origin: 'feishu', userId: 'alice', chatId: 'chat', sessionId: 'session', cwd: process.cwd() }
  const resources = new Resources([resource], ['alice'], () => ({ async request(method, route) {
    if (method === 'GET') {
      const token = new URL(route, 'https://mock.example').searchParams.get('token')
      return { node: structuredClone([root, node, shortcut].find(item => item.node_token === token)) }
    }
    writes.push(route)
    if (route.endsWith('/nodes')) return { node }
    throw Object.assign(new Error('remote denial'), { outcome: 'failed', code: 'http_403' })
  } }))
  const directory = await temporaryDirectory(t), ledger = new OperationLedger(path.join(directory,'wiki-content.sqlite'))
  cleanup(t, () => ledger.close())
  const signal = AbortSignal.timeout(5000)
  const create = { resource: resource.alias, action: 'create', params: { title: 'New', text: 'Initial body' } }
  const append = { resource: resource.alias, action: 'append', params: { node_token: shortcut.node_token, text: 'Must not reach shortcut target' } }
  await assert.rejects(ledger.preview(resources, actor, create, signal), /capability_missing/)
  resource.capabilities.push('wiki.update')
  await assert.rejects(ledger.preview(resources, actor, append, signal), /wiki_shortcut_outside_authorization/)
  const preview = await ledger.preview(resources, actor, create, signal)
  assert.equal(writes.length, 0)
  const result = await ledger.confirm(resources, actor, preview.token, signal)
  assert.equal(result.status, 'failed')
  assert.equal(result.verified.node_token, node.node_token)
  assert.deepEqual(result.verified.wikiContent, { status: 'failed', stage: '正文', blockIds: [], code: 'http_403' })
  assert.equal((await ledger.confirm(resources, actor, preview.token, signal)).status,'failed')
  assert.deepEqual(writes, ['/open-apis/wiki/v2/spaces/1001/nodes','/open-apis/docx/v1/documents/docx_new/blocks/docx_new/descendant'])
})

test('resource library freezes explicit scopes and never widens grants when multiple links identify one table', async t => {
  const root = { node_token:'root', obj_token:'root_doc', obj_type:'docx', node_type:'origin', space_id:'1001', title:'Root' }
  const child = { ...root, node_token:'child', obj_token:'wiki_doc', parent_node_token:'root', title:'Child' }
  const nodes = new Map([['root',root],['child',child],['wiki_base',{...child,node_token:'wiki_base',obj_token:'base',obj_type:'bitable'}],
    ['shortcut',{...child,node_token:'shortcut',node_type:'shortcut',obj_token:'outside'}]])
  const requests = []
  const api = { async request(method, route) {
    requests.push([method,route]); assert.equal(method,'GET')
    const url = new URL(route,'https://fixture.invalid')
    if (url.pathname.endsWith('/get_node')) return { node:nodes.get(url.searchParams.get('token')) }
    if (url.pathname.endsWith('/tables')) return { items:[{table_id:'first',name:'First'},{table_id:'other',name:'Other'}],has_more:false }
    if (url.pathname.includes('/bitable/')) return { app:{name:'Fixture Base'} }
    const id = url.pathname.split('/').at(-1)
    return { document:{ document_id:id,title:id } }
  } }
  const rows = [], library = new ResourceLibrary(rows,api), signal = AbortSignal.timeout(5000)
  const link = (type,id) => 'https://fixture.feishu.cn/'+type+'/'+id
  const prepare = request => library.prepare(request,signal)
  const doc = (await prepare({action:'register',reference:link('docx','direct_doc')})).plan.next
  assert.deepEqual(doc.capabilities,['documents.read']); rows.push(doc)
  assert.deepEqual((await prepare({action:'register',reference:link('wiki','child')})).response.choices,['document','subtree'])
  const wiki = (await prepare({action:'register',reference:link('wiki','root'),scope:'subtree'})).plan.next
  wiki.capabilities.push('wiki.update'); rows.push(wiki)
  assert.equal((await prepare({action:'inspect',reference:link('wiki','root')})).response.kind,'wiki')
  const wikiDoc = (await prepare({action:'grant',reference:link('wiki','child'),scope:'document',permissions:['documents.update']})).plan.next
  assert.equal(wikiDoc.id,'wiki_doc'); rows.push(wikiDoc)
  const revoked = (await prepare({action:'revoke',reference:wikiDoc.alias,permissions:['documents.update']})).plan
  assert.deepEqual(revoked.next.capabilities,['documents.read']); assert.match(revoked.summary,/仍由 Wiki 子树/)
  const rootRevoke = (await prepare({action:'revoke',reference:wiki.alias,permissions:['wiki.append']})).plan
  assert.deepEqual(rootRevoke.next.capabilities,['wiki.read','wiki.rename'])
  await assert.rejects(prepare({action:'register',reference:link('wiki','shortcut'),scope:'document'}),/wiki_shortcut/)
  assert.equal((await prepare({action:'register',reference:link('base','base')})).response.choices.length,2)
  const base = (await prepare({action:'register',reference:link('base','base')+'?table=first'})).plan.next
  rows.push(base)
  const sameBase = (await prepare({action:'register',reference:link('wiki','wiki_base'),table_id:'first'})).plan
  assert.equal(sameBase.previous,base.alias)
  assert.deepEqual(sameBase.next.capabilities,['bitable.read'])
  assert.equal(sameBase.next.sources.length,2)
  rows[rows.indexOf(base)] = sameBase.next
  assert.equal(new Resources(rows,['alice'],()=>api).configured(link('wiki','wiki_base')+'?table=first').alias,base.alias)
  for (const row of rows) {
    const remove = (await prepare({action:'remove',reference:row.alias})).plan
    assert.equal(remove.previous,row.alias)
    assert.equal(remove.next,undefined)
    assert.match(remove.summary,/原始内容保留/)
  }
  await assert.rejects(prepare({action:'register',reference:'https://evil.example/base/base'}),/invalid_feishu_resource_link/)
  assert(requests.every(([method])=>method==='GET'))

  const cwd = await temporaryDirectory(t), file = path.join(cwd,'library.sqlite')
  let ledger = new OperationLedger(file)
  cleanup(t,()=>ledger.close())
  const owner = {origin:'feishu',userId:'alice',chatId:'chat',sessionId:'session',cwd,sourceId:'input',threadId:'original'}
  const preview = ledger.previewLibrary(owner,'config-v1',revoked)
  assert.deepEqual(ledger.previewLibrary(owner,'config-v1',revoked),preview)
  assert.equal(ledger.libraryPlans({...owner,sourceId:'other'},true).length,0)
  assert.equal(ledger.libraryPlan({...owner,threadId:'other'},preview.token),undefined)
  ledger.close(); ledger = new OperationLedger(file)
  assert.equal(ledger.libraryPlan(owner,preview.token).revision,'config-v1')
  assert(ledger.settleLibrary(owner,preview.token,'pending','applying'))
  assert(!ledger.settleLibrary(owner,preview.token,'pending','applying'))
  ledger.close(); ledger = new OperationLedger(file)
  assert.equal(ledger.libraryPlan(owner,preview.token).state,'unknown')
})

test('Wiki list accepts sparse and null empty pages while validating continuation and malformed fields', async t => {
  const root = { node_token: 'wiki_root', space_id: '1001', title: 'Root', obj_type: 'docx' }
  const child = { ...root, node_token: 'wiki_child', parent_node_token: root.node_token, title: 'Child' }
  let page
  const base = await boundary(t, (req, res) => {
    const data = req.url.includes('/get_node?') ? { node: root } : page
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: 0, data }))
  })
  const http = new FeishuHttp(base, async () => 'loopback-only')
  const resource = { alias: 'wiki-project', kind: 'wiki', id: root.node_token, identity: 'tenant', tokenRef: 'FEISHU_APP_TENANT', expiresAt: Date.now() + 60000, capabilities: ['wiki.read'] }
  const resources = new Resources([resource], ['alice'], () => http)
  const actor = { origin: 'feishu', userId: 'alice', chatId: 'chat' }
  const list = (params = {}) => resources.execute(actor, { resource: resource.alias, action: 'query', params })

  for (page of [{ has_more: false }, { items: null, has_more: false, page_token: '' }, { items: [] }, {}]) {
    const result = await list()
    assert.deepEqual(result.items, [])
    assert.equal(result.complete, true)
    assert.match(result.instruction, /此应用在该节点下未看到直接子节点/)
  }
  page = { items: [child] }
  const single = await list()
  assert.deepEqual(single.items.map(row => row.title), ['Child'])
  assert.equal(single.complete, true)

  for (page of [{ has_more: true, page_token: 'next' }, { items: null, page_token: 'next' }]) {
    const first = await list()
    assert.deepEqual(first.items, [])
    assert.equal(first.complete, false)
    assert.equal(first.next_page_token, 'next')
    assert.equal(first.instruction, undefined)
    await assert.rejects(list({ page_token: 'next' }), /invalid_wiki_page_response: missing or repeated page_token/)
  }
  page = { has_more: false }
  const last = await list({ page_token: 'next' })
  assert.equal(last.complete, true)
  assert.equal(last.instruction, undefined)

  for (const [value, reason] of [
    [{ nodes: [child] }, 'unexpected page fields'],
    [{ items: {}, has_more: false }, 'invalid items'],
    [{ items: [child, child], has_more: false }, 'invalid items'],
    [{ items: [], has_more: 'false' }, 'invalid has_more'],
    [{ items: [], page_token: 99 }, 'invalid page_token'],
    [{ items: [], has_more: true }, 'missing or repeated page_token'],
  ]) {
    page = value
    await assert.rejects(list({ page_size: 1 }), { message: 'invalid_wiki_page_response: ' + reason })
  }
})

test('Bitable tool schemas expose record batches and fields to the model',()=>{
  const schema=bitableParameters('update')
  assert.equal(schema.params.properties.records.required,true)
  assert.equal(schema.params.properties.records.items.properties.record_id.required,true)
  assert.equal(schema.params.properties.records.items.properties.fields.additionalProperties,true)
})
test('Bitable tool inputs expose records and bounded queries without guessing JSON or silently changing writes',()=>{
  const args={resource:'todo',params:{records:[{record_id:'r1',fields:{状态:'完成'}}]}}
  assert.deepEqual(bitableOperation('update',args),{resource:'todo',action:'update',params:args.params})
  assert.equal(bitableOperation('query',{resource:'todo'}).params.page_size,20)
  assert.throws(()=>bitableOperation('update',{resource:'todo',params_json:'{"record_id":"r1","fields":{"状态":"完成"}}'}),/records.*record_id/)
  assert.throws(()=>bitableOperation('update',{...args,params_json:'{}'}),/one_payload/)
  assert.throws(()=>bitableOperation('query',{resource:'todo',params:{page_size:10000}}),/page_size/)
})
test('model Bitable queries return one small page and preserve filters, fields and explicit continuation',async()=>{
  const calls=[],resource={...row('todo','table1','Todo'),expiresAt:Date.now()+60000},actor={origin:'feishu',userId:'alice',chatId:'chat'}
  const resources=new Resources([resource],['alice'],()=>({async request(method,route,body){calls.push({method,route,body});return{items:[{record_id:'r1',fields:{name:'match'}}],has_more:calls.length===1,page_token:calls.length===1?'cursor-next':undefined}}}))
  const filter={conjunction:'and',conditions:[{field_name:'name',operator:'contains',value:['match']}]}
  const result=await resources.execute(actor,bitableOperation('query',{resource:'todo',params:{filter,field_names:['name']}}))
  assert.equal(calls.length,1);assert.match(calls[0].route,/page_size=20/);assert.deepEqual(calls[0].body,{filter,field_names:['name']})
  assert.equal(result.complete,false);assert.equal(result.next_page_token,'cursor-next');assert.match(result.instruction,/page_token/)
  await resources.execute(actor,bitableOperation('query',{resource:'todo',params:{page_token:result.next_page_token,page_size:5}}))
  assert.match(calls[1].route,/page_size=5.*page_token=cursor-next/)
})
test('a timed-out pre-write snapshot retries only the read and the ledger writes and verifies once',async t=>{
  let reads=0,writes=0,fields={name:'before'}
  const base=await boundary(t,async(req,res)=>{if(req.method==='GET'&&++reads===1)return;let raw='';for await(const chunk of req)raw+=chunk;let data;if(req.method==='POST'){writes++;fields=JSON.parse(raw).records[0].fields;data={records:[{record_id:'rec_one',fields}]}}else data={record:{record_id:'rec_one',fields}};res.end(JSON.stringify({code:0,data}))})
  const http=new FeishuHttp(base,async()=>'loopback-only',100,{readAttempts:2,retryDelayMs:0}),resource={...row('todo','table1','Todo'),expiresAt:Date.now()+60000,capabilities:['bitable.read','bitable.update']},actor={origin:'feishu',userId:'alice',chatId:'chat',sessionId:'s',cwd:process.cwd()},directory=await temporaryDirectory(t),ledger=new OperationLedger(path.join(directory,'retry.sqlite'));cleanup(t,()=>ledger.close())
  const resources=new Resources([resource],['alice'],()=>http),operation=bitableOperation('update',{resource:'todo',params:{records:[{record_id:'rec_one',fields:{name:'after'}}]}})
  assert.equal((await ledger.execute(resources,actor,operation,AbortSignal.timeout(2000),true,'one-request')).status,'completed')
  assert.equal(writes,1);assert.equal(reads,4)
})
test('read timeouts are bounded and cancellation, malformed responses and uncertain writes never blindly retry',async t=>{
  let calls=0
  const base=await boundary(t,(req,res)=>{calls++;if(req.url.endsWith('/invalid'))res.end('not-json secret=must-not-leak')})
  const http=new FeishuHttp(base,async()=>'loopback-only',20,{readAttempts:2,retryDelayMs:0})
  await assert.rejects(http.request('GET','/open-apis/read'),e=>e.code==='read_timeout'&&e.diagnostic.attempts===2&&e.diagnostic.failure==='timeout')
  assert.equal(calls,2)
  await assert.rejects(http.request('POST','/open-apis/write',{name:'x'}),e=>e.code==='write_receipt_unknown'&&e.outcome==='unknown')
  assert.equal(calls,3)
  await assert.rejects(http.request('GET','/open-apis/invalid'),e=>e.code==='read_invalid_response'&&!e.message.includes('must-not-leak'))
  assert.equal(calls,4)
  await assert.rejects(http.request('GET','/open-apis/read',undefined,AbortSignal.abort()),e=>e.code==='read_cancelled')
  assert.equal(calls,4)
})
test('read-only POST searches retry transient HTTP errors but permission failures do not retry',async t=>{
  let calls=0
  const base=await boundary(t,(req,res)=>{calls++;res.writeHead(req.url.endsWith('/forbidden')?403:calls===1?503:200);res.end(JSON.stringify({code:0,data:{items:[]}}))})
  const http=new FeishuHttp(base,async()=>'loopback-only',100,{readAttempts:2,retryDelayMs:0})
  await http.request('POST','/open-apis/search',{},undefined,false);assert.equal(calls,2)
  await assert.rejects(http.request('GET','/open-apis/forbidden'),e=>e.code==='http_403');assert.equal(calls,3)
})
test('transport diagnostics distinguish DNS, TLS and system permission failures without exposing raw errors',async t=>{
  let calls=0,code='ENOTFOUND',recover=true
  t.mock.method(globalThis,'fetch',async()=>{calls++;if(recover&&calls===2)return new Response(JSON.stringify({code:0,data:{ok:true}}));throw new TypeError('secret=do-not-disclose',{cause:{code}})})
  const http=new FeishuHttp('http://127.0.0.1',async()=>'loopback-only',100,{readAttempts:2,retryDelayMs:0})
  assert.deepEqual(await http.request('GET','/open-apis/check'),{ok:true});assert.equal(calls,2)
  recover=false
  for(const [transport,kind]of [['CERT_HAS_EXPIRED','tls'],['EACCES','permission']]){
    code=transport;const before=calls
    await assert.rejects(http.request('GET','/open-apis/check?token=private'),error=>error.code==='read_'+kind&&error.diagnostic.transportCode===transport&&!error.message.includes('private')&&!error.message.includes('do-not-disclose'))
    assert.equal(calls,before+1)
  }
})
test('trusted desktop full permission reaches configured Feishu resources without impersonating a Feishu admin',()=>{
  const table={...row('todo','table1','Todo'),expiresAt:Date.now()+60000},resources=new Resources([table],['ou_admin'],()=>{throw Error('no network')})
  const actor={origin:'web',permissions:'full',userId:'desktop-owner',chatId:'native-session'}
  assert.equal(resources.resource(actor,{resource:'todo',action:'inspect',params:{}}),table)
  assert.throws(()=>resources.resource({...actor,permissions:'restricted'},{resource:'todo',action:'inspect',params:{}}),/actor_not_authorized/)
  assert.throws(()=>resources.resource({...actor,origin:'feishu'},{resource:'todo',action:'inspect',params:{}}),/actor_not_authorized/)
  assert.throws(()=>resources.resource(actor,{resource:'todo',action:'create',params:{}}),/capability_missing/)
})
test('native automatic authorization keeps one frozen resource write per request and preserves replay after restart',async t=>{
  const directory=await temporaryDirectory(t),file=path.join(directory,'operations.sqlite'),actor={origin:'web',permissions:'full',userId:'desktop-owner',chatId:'native',sessionId:'native',cwd:directory},signal=AbortSignal.timeout(5000)
  let writes=0,ledger=new OperationLedger(file);cleanup(t,()=>ledger.close())
  const records=new Map(),resource={...row('todo','table1','Todo'),expiresAt:Date.now()+60000,capabilities:['bitable.read','bitable.create']}
  const resources=new Resources([resource],[],()=>({async request(method,route,body){if(method==='POST'){writes++;records.set('rec_one',body.records[0].fields);return{records:[{record_id:'rec_one'}]}}return{record:{record_id:'rec_one',fields:records.get('rec_one')}}}}))
  const operation={resource:'todo',action:'create',params:{records:[{fields:{name:'native'}}]}}
  const previews=await Promise.all([ledger.preview(resources,actor,operation,signal,'owner-request-call'),ledger.preview(resources,actor,operation,signal,'owner-request-call')]);assert.equal(previews[0].token,previews[1].token)
  assert.equal((await ledger.confirm(resources,actor,previews[0].token,signal)).status,'completed');assert.equal(writes,1)
  assert.equal((await ledger.preview(resources,actor,operation,signal,'owner-request-call')).status,'completed');assert.equal(writes,1)
  await assert.rejects(ledger.preview(resources,actor,{...operation,params:{records:[{fields:{name:'changed'}}]}},signal,'owner-request-call'),/collision/)
  ledger.close();ledger=new OperationLedger(file)
  assert.equal((await ledger.preview(resources,actor,operation,signal,'owner-request-call')).status,'completed');assert.equal(writes,1)
})

test('automatic multi-record Bitable create/update verifies once, survives restart and keeps deletion behind confirmation',async t=>{
  const directory=await temporaryDirectory(t),file=path.join(directory,'direct.sqlite'),actor={origin:'feishu',userId:'alice',chatId:'chat',sessionId:'session',cwd:directory,sourceId:'message-one'},signal=AbortSignal.timeout(5000)
  let ledger=new OperationLedger(file),writes=0;cleanup(t,()=>ledger.close())
  const records=new Map(),resource={...row('todo','table1','Todo'),expiresAt:Date.now()+60000,capabilities:['bitable.read','bitable.create','bitable.update','bitable.delete']}
  const resources=new Resources([resource],['alice'],()=>({async request(method,url,body){
    if(url.endsWith('/batch_create')){writes++;return{records:body.records.map(r=>{const id='rec_'+records.size;records.set(id,r.fields);return{record_id:id}})}}
    if(url.endsWith('/batch_update')){writes++;for(const r of body.records)records.set(r.record_id,r.fields);return{records:body.records}}
    if(url.endsWith('/batch_delete')){writes++;return{records:body.records.map(id=>({record_id:id,deleted:records.delete(id)}))}}
    const id=url.split('/').at(-1);return{record:{record_id:id,fields:records.get(id)}}
  }}))
  const create={resource:'todo',action:'create',params:{records:[{fields:{name:'one'}},{fields:{name:'two'}}]}}
  assert.equal((await ledger.execute(resources,actor,create,signal,true,'message-one:call')).status,'completed');assert.equal(records.size,2);assert.equal(writes,1)
  ledger.close();ledger=new OperationLedger(file)
  assert.equal((await ledger.execute(resources,actor,create,signal,true,'message-one:call')).status,'completed');assert.equal(writes,1)
  const update={resource:'todo',action:'update',params:{records:[...records.keys()].map(record_id=>({record_id,fields:{name:'updated'}}))}}
  assert.equal((await ledger.execute(resources,actor,update,signal,true,'message-two:call')).status,'completed');assert.equal(writes,2);assert([...records.values()].every(r=>r.name==='updated'))
  const deletion={resource:'todo',action:'delete',params:{records:[...records.keys()].map(record_id=>({record_id}))}},preview=await ledger.execute(resources,actor,deletion,signal,false)
  assert.equal(preview.status,'confirmation_required');assert.equal(writes,2)
  assert.equal((await ledger.confirm(resources,actor,preview.token,signal)).status,'completed');assert.equal(writes,3);assert.equal(records.size,0)
})
test('configured table display names resolve exactly, with ambiguity rejected and no permission expansion',()=>{
  const todo=row('base-table1','table1','Todo'),resources=new Resources([todo],['alice'],()=>{throw Error('no network')})
  assert.equal(resources.configured('todo'),todo);assert.equal(resources.configured('  TODO  '),todo)
  assert.equal(resources.configured('base-table1'),todo)
  assert.throws(()=>resources.configured('unregistered'),/unknown_resource/)
  const duplicate=new Resources([todo,row('base-table2','table2','Todo')],['alice'],()=>{throw Error('no network')})
  assert.throws(()=>duplicate.configured('todo'),/ambiguous_resource/)
  const namedBase=new Resources([{...todo,name:'个人任务看板',baseName:'Todo'}],['alice'],()=>{throw Error('no network')})
  assert.equal(namedBase.configured('todo').tableId,'table1')
  const ambiguousBase=new Resources([{...todo,name:'任务',baseName:'Todo'},{...row('other','table2','说明'),baseName:'Todo'}],['alice'],()=>{throw Error('no network')})
  assert.throws(()=>ambiguousBase.configured('todo'),/ambiguous_resource/)
})

