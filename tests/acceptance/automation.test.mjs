import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AutomationService } from '../../plugins/automation/lib/adapters/service.js'
import { nextOccurrence, dueOccurrences, validateTask } from '../../plugins/automation/lib/domain/rules.js'
import {scheduleToolInput,scheduleToolCommand} from '../../plugins/automation/lib/domain/tool-input.js'
import { temporaryDirectory, cleanup, eventually } from '../support/temp-dir.mjs'
import { scheduleParameters } from '../../plugins/automation/lib/harness/tool-schema.js'

const first='2026-11-02T01:00:00.000Z'
test('the schedule tool declares required task and time fields instead of an opaque JSON payload',()=>{
  for(const key of ['title','prompt','mode','executor','catchUp','rule'])assert.equal(scheduleParameters.task.properties[key].required,true)
  assert.equal(scheduleParameters.task.properties.rule.properties.first.required,true)
  assert.equal(scheduleParameters.input_json.required,undefined)
})
test('task authorization tools prepare only an exact task identifier and cannot inject confirmation or change grant scope',()=>{
  assert.equal(scheduleToolInput('authorize','{"task_id":"task-1"}'),'task-1')
  assert.equal(scheduleToolInput('delete','{"id":"task-1"}'),'task-1')
  assert.throws(()=>scheduleToolInput('authorize','{"task_id":"task-1","allowAll":true}'),/exact_task_id/)
  assert.throws(()=>scheduleToolInput('authorize','{"task_id":"task-1 confirm other"}'),/exact_task_id/)
})
const input=(overrides={})=>({title:'合成任务',prompt:'Generate a synthetic report.',mode:'auto',executor:'research',catchUp:'skip',rule:{kind:'once',first,timeZone:'Asia/Shanghai',interval:1},...overrides})
test('structured schedule calls carry the full task contract and old malformed calls receive actionable corrections',()=>{
  const task=input()
  assert.equal(scheduleToolCommand({action:'create',task}),'create '+JSON.stringify(task))
  assert.deepEqual(JSON.parse(scheduleToolCommand({action:'update',task_id:'task-1',task}).slice(7)),{id:'task-1',input:task})
  assert.equal(scheduleToolCommand({action:'authorize',task_id:'task-1'}),'authorize task-1')
  assert.equal(scheduleToolCommand({action:'create',input_json:JSON.stringify(task)}),'create '+JSON.stringify(task))
  assert.throws(()=>scheduleToolCommand({action:'create',input_json:'{"title":"x","prompt":"y","at":"tomorrow"}'}),/task_fields_not_supported.*rule.*mode.*executor.*catchUp/)
  assert.throws(()=>scheduleToolCommand({action:'create',task,input_json:JSON.stringify(task)}),/one_payload/)
  assert.throws(()=>scheduleToolCommand({action:'authorize',task_id:'task-1',task}),/unexpected_task_arguments/)
  assert.throws(()=>scheduleToolCommand({action:'create',task:input({rule:{kind:'once',first:'tomorrow',timeZone:'UTC',interval:1}})}),/task_rule.*ISO/)
  const batch=JSON.parse(scheduleToolCommand({action:'batch',mutations:[{action:'create',task},{action:'delete',task_id:'task-1'}]}).slice(6))
  assert.deepEqual(batch,[{action:'create',input:task},{action:'delete',id:'task-1'}])
})
async function fixture(t){
  const directory=await temporaryDirectory(t),actor={userId:'alice',chatId:'test',threadId:'topic',sessionId:'source',sourceId:'durable',cwd:directory,privateChat:true,origin:'feishu'},wakes=[],receipts=new Map(),delivered=new Map();let now=Date.parse(first)-1000,count=0,failDelivery=false,failExecution=false
  const schedule={async catalog(){return wakes.map(row=>({...row}))},async create(sessionId,planned){const row={id:'wake-'+wakes.length,sessionId,scheduledAt:planned,status:'active',fingerprint:'immutable-'+sessionId};wakes.push(row);return{...row}},async history(row){return receipts.get(row.id)??[]},async delete(row){const i=wakes.findIndex(item=>item.id===row.id);if(i>=0)wakes.splice(i,1)}}
  const executions=[]
  const port={available:()=>true,async authorize(){},async execute(name,request){count++;executions.push({name,request});if(failExecution)throw new Error('simulated_process_receipt_loss');return{status:'completed',text:'verified result'}},async deliver(id,actor,result){if(failDelivery)throw new Error('offline');assert.equal(actor.userId,'alice');if(delivered.has(id))assert.deepEqual(delivered.get(id),result);delivered.set(id,result);return[id]}}
  const config={adminUserIds:['alice'],allowedRoots:[],graceMs:300000,executionTimeoutMs:1000},file=path.join(directory,'automation.sqlite')
  let service=new AutomationService(file,config,schedule,port,()=>now);cleanup(t,()=>service.close())
  const command=(text,who=actor)=>service.command(who,text,AbortSignal.timeout(5000))
  const create=async value=>{const proposal=JSON.parse((await command('create '+JSON.stringify(value))).text);await command('confirm '+proposal.token);return JSON.parse((await command('list')).text).at(-1).id}
  const fire=async(at=Date.parse(first))=>{now=at;for(const row of wakes){row.status='inactive';receipts.set(row.id,[{scheduledAt:row.scheduledAt,deliveredAt:new Date(now).toISOString(),messageId:'structured-'+row.id}])}await service.reconcile()}
  return{actor,wakes,receipts,delivered,file,config,schedule,port,command,create,fire,executed:executions,get service(){return service},get executions(){return count},set now(value){now=value},set failDelivery(value){failDelivery=value},set failExecution(value){failExecution=value},async restart(){await service.close();service=new AutomationService(file,config,schedule,port,()=>now)}}
}
test('P6 timezone rules preserve intervals/count/until, Monday=0 and DST gap/overlap semantics',()=>{
  const daily={kind:'daily',first,timeZone:'Asia/Shanghai',interval:2,count:3};validateTask(input({rule:daily}))
  assert.equal(nextOccurrence(daily,first,1),'2026-11-04T01:00:00.000Z');assert.equal(nextOccurrence(daily,first,3),undefined)
  const weekly={...daily,kind:'weekly',weekdays:[0,2],interval:2,count:undefined}
  assert.equal(nextOccurrence(weekly,first,1),'2026-11-04T01:00:00.000Z');assert.equal(nextOccurrence(weekly,'2026-11-04T01:00:00.000Z',2),'2026-11-16T01:00:00.000Z')
  assert.equal(nextOccurrence({...daily,until:first},first,1),undefined)
  assert.equal(nextOccurrence({kind:'daily',first:'2026-03-07T07:30:00Z',timeZone:'America/New_York',interval:1},'2026-03-07T07:30:00Z',1),'2026-03-09T06:30:00.000Z')
  assert.equal(nextOccurrence({kind:'daily',first:'2026-10-31T05:30:00Z',timeZone:'America/New_York',interval:1},'2026-10-31T05:30:00Z',1),'2026-11-01T05:30:00.000Z')
  const due=dueOccurrences({...daily,interval:1},first,0,Date.parse('2026-11-05T01:00:00Z'));assert.equal(due.due.length,3);assert.equal(due.next,undefined)
  assert.throws(()=>validateTask(input({rule:{...weekly,weekdays:[7]}})),/weekdays/)
})
test('P6 authorized Feishu users need no directory whitelist; legacy roots are ignored while identity and restricted native entry checks remain',async t=>{
  const f=await fixture(t),other=await temporaryDirectory(t)
  f.config.allowedRoots=['nonexistent-legacy-root']
  const preview=JSON.parse((await f.command('create '+JSON.stringify(input()),{...f.actor,cwd:other})).text);assert(preview.token)
  await assert.rejects(f.command('list',{...f.actor,userId:'stranger'}),/actor_not_authorized/)
  await assert.rejects(f.command('list',{...f.actor,cwd:path.join(other,'missing')}),/ENOENT/)
  await assert.rejects(f.command('list',{...f.actor,origin:'web',permissions:'restricted',allowedRoots:[]}),/workspace_not_allowed/)
})
test('P6 one auto creation confirmation freezes the authorized task and survives restart before execution',async t=>{
  const f=await fixture(t),task=input({executor:'codex_apply'})
  const p=JSON.parse((await f.command('create '+JSON.stringify(task))).text)
  const id=p.payload.mutations[0].id
  assert.equal(p.payload.autoExecution.cwd,f.actor.cwd)
  assert.equal(f.wakes.length,0)
  assert.deepEqual(JSON.parse((await f.command('list')).text),[])
  f.config.adminUserIds.push('mallory')
  await assert.rejects(f.command('confirm '+p.token,{...f.actor,userId:'mallory'}),/confirmation_mismatch/)
  f.config.adminUserIds.pop()
  await assert.rejects(f.command('confirm '+p.token,{...f.actor,threadId:'other-topic'}),/scope_changed/)
  await f.command('confirm '+p.token);assert.equal(f.wakes.length,1)
  assert.equal(JSON.parse((await f.command('get '+id)).text).authorized,1)
  assert.throws(()=>new AutomationService(f.file,f.config,f.schedule,f.port),/single_dispatcher/)
  await f.restart()
  await f.fire();await eventually(()=>f.executions===1);await eventually(()=>!f.service.busy())
  const [{name,request}]=f.executed
  assert.equal(name,'codex_apply')
  assert.equal(request.prompt,task.prompt)
  assert.equal(request.actor.userId,f.actor.userId)
  assert.equal(request.actor.cwd,f.actor.cwd)
  assert.notEqual(request.actor.sessionId,f.actor.sessionId)
  await f.service.reconcile();assert.equal(f.executions,1)
  await f.restart();await f.service.reconcile();assert.equal(f.executions,1)
  assert.equal(JSON.parse((await f.command('history '+id)).text)[0].state,'completed')
})
test('P6 changing an auto task requires approval for its new executor and keeps the prior version until confirmation succeeds',async t=>{
  const f=await fixture(t),id=await f.create(input({executor:'codex_apply'}))
  const replacement=input({executor:'codex_inspect',prompt:'Inspect the replacement task.'})
  const p=JSON.parse((await f.command('update '+JSON.stringify({id,input:replacement}))).text)
  f.port.authorize=async()=>{throw Error('coding_workspace_not_allowed')}
  await assert.rejects(f.command('confirm '+p.token),/coding_workspace_not_allowed/)
  const old=JSON.parse((await f.command('get '+id)).text)
  assert.equal(old.version,1)
  assert.equal(old.authorized,1)
  assert.equal(JSON.parse(old.input).executor,'codex_apply')
  f.port.authorize=async(name,actor)=>{assert.equal(name,'codex_inspect');assert.equal(actor.cwd,f.actor.cwd)}
  await f.command('confirm '+p.token)
  const updated=JSON.parse((await f.command('get '+id)).text)
  assert.equal(updated.version,2)
  assert.equal(updated.authorized,2)
  await f.fire();await eventually(()=>f.executions===1);await eventually(()=>!f.service.busy())
  assert.equal(f.executed[0].name,'codex_inspect')
  assert.equal(f.executed[0].request.prompt,replacement.prompt)
})
test('P6 a preview persisted before combined authorization still requires its old separate grant',async t=>{
  const f=await fixture(t),p=JSON.parse((await f.command('create '+JSON.stringify(input()))).text)
  const {mutations}=p.payload
  const db=new DatabaseSync(f.file)
  try{db.prepare('UPDATE proposals SET payload=? WHERE token=?').run(JSON.stringify({mutations}),p.token)}finally{db.close()}
  const id=mutations[0].id
  await f.command('confirm '+p.token)
  assert.equal(f.wakes.length,0)
  assert.equal(JSON.parse((await f.command('get '+id)).text).state,'awaiting_authorization')
  const grant=JSON.parse((await f.command('authorize '+id)).text)
  await f.command('confirm '+grant.token)
  assert.equal(f.wakes.length,1)
})
test('P6 confirm is one occurrence only, user/session bound and expires without execution',async t=>{
  const f=await fixture(t),id=await f.create(input({mode:'confirm'}));await f.fire()
  const [run]=JSON.parse((await f.command('history '+id)).text);assert.equal(run.state,'awaiting_auth');assert.equal(f.executions,0)
  await assert.rejects(f.command('execute '+run.id,{...f.actor,sessionId:'other'}),/authorization_mismatch/)
  await f.command('execute '+run.id);await f.command('execute '+run.id);await eventually(()=>f.executions===1);await eventually(()=>!f.service.busy())
  const later=await f.create(input({mode:'confirm',rule:{kind:'once',first:'2026-11-03T01:00:00Z',timeZone:'UTC',interval:1}}));await f.fire(Date.parse('2026-11-03T01:00:00Z'))
  const [expired]=JSON.parse((await f.command('history '+later)).text);f.now=Date.parse('2026-11-03T01:16:00Z');await f.service.reconcile();await assert.rejects(f.command('execute '+expired.id),/authorization_mismatch/);assert.equal(f.executions,1)
})
test('P6 missed history marks each occurrence but runs only the latest; outgoing failures never rerun business',async t=>{
  const f=await fixture(t),id=await f.create(input({catchUp:'run_once',rule:{kind:'daily',first,timeZone:'Asia/Shanghai',interval:1,count:3}}));f.failDelivery=true;await f.fire(Date.parse('2026-11-04T01:01:00Z'));await eventually(()=>f.executions===1);await eventually(()=>!f.service.busy())
  const rows=JSON.parse((await f.command('history '+id)).text);assert.deepEqual(rows.map(row=>row.state),['skipped','skipped','completed']);assert.equal(f.delivered.size,0)
  f.failDelivery=false;await f.command('retry-delivery '+id);assert(f.delivered.size>=3);await f.service.reconcile();assert.equal(f.executions,1)
})
test('P6 external official edit/delete pauses authority; unknown execution and deletion preserve audit',async t=>{
  const f=await fixture(t),id=await f.create(input());f.wakes[0].fingerprint='edited-in-web';await f.service.reconcile();assert.equal(JSON.parse((await f.command('get '+id)).text).state,'paused');assert.equal(f.executions,0)
  const second=await f.create(input());f.failExecution=true;await f.fire();await eventually(()=>f.executions===1);await eventually(()=>!f.service.busy());await f.restart();await f.service.reconcile();assert.equal(f.executions,1)
  const p=JSON.parse((await f.command('delete '+second)).text);await f.command('confirm '+p.token);assert.equal(JSON.parse((await f.command('history '+second)).text)[0].state,'unknown');assert.equal(JSON.parse((await f.command('get '+second)).text).state,'deleted')
})
