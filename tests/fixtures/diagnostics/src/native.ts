/** Isolated acceptance fixture only. Never installed by production instructions. */
import type {Context} from '@deepseek-ai/cordis'
import {writeFile,mkdir} from 'node:fs/promises'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {SessionId} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-user-questions'
export async function installNativeProbes(ctx:Context,directory:string){
 const host=ctx as any,token=randomUUID(),origin=host.webServer.getOrigin(),actors=new Map<string,any>()
 const pendingLibrary=new Map<string,{ detail?:string; answer(label:string):void }>()
 await mkdir(directory,{recursive:true})
 await writeFile(path.join(directory,'native.json'),JSON.stringify({origin,url:host.connection.authenticatedUrl(origin+'/'),token}))
 ctx.on('tools/post-execute',async(exec,result,next)=>{
  if(exec.agent)try{actors.set(exec.agent.session.id,ctx.telebotCore.actor(exec.agent.session.id))}catch{}
  return next()
 })
 ctx.on('user-questions/request',(request,next)=>{
  const question=request.questions[0]
  if(!request.agent||question?.id!=='feishu-library')return next()
  const id=request.agent.session.id
  return new Promise((resolve,reject)=>{
   const abort=()=>{pendingLibrary.delete(id);reject(request.signal?.reason)}
   if(request.signal?.aborted){abort();return}
   request.signal?.addEventListener('abort',abort,{once:true})
   pendingLibrary.set(id,{detail:question.detail,answer(label){
    request.signal?.removeEventListener('abort',abort);pendingLibrary.delete(id)
    resolve({answers:[{id:question.id,selected:[label]}]})
   }})
  })
 }, { prepend: true })
 const handler=host.connection.createSharedFetchHandler('/api')
 const foreign=host.connection.createPeer({principal:{kind:'telebot-test-foreign',id:'foreign'},interactions:'none'})
 host.webServer.register({kind:'exact',path:'/telebot-fixture-native',async handler(req:any,res:any){
  if(req.headers['x-fixture-token']!==token){res.writeHead(403).end();return}
  try{
   let raw='';for await(const part of req)raw+=part;const input=JSON.parse(raw);let result:any
   if(input.action==='inspect'){
    const id=SessionId(input.sessionId),live=ctx.agents.get(id)
    let events=live?.session.snapshotEvents(),header=live?.session.header
    if(!live){const handle=await ctx.sessionPersistence.open(id,'read');try{events=(await handle.read()).events;header=handle.header}finally{await handle.close()}}
    result={events,header,actor:actors.get(input.sessionId),status:live?.status,libraryQuestion:pendingLibrary.get(id)?.detail,capabilities:{features:ctx.telebotCore.hasActorProvider('web')}}
   }else if(input.action==='answer-library'){
    const pending=pendingLibrary.get(input.sessionId)
    if(!pending||!['确认','取消'].includes(input.label))throw new Error('fixture_library_question_missing')
    pending.answer(input.label)
    result={accepted:true}
   }else if(input.action==='delivery'){
    const actor=actors.get(input.sessionId);if(!actor)throw new Error('fixture_actor_missing')
    result=await ctx.telebotCore.deliver({id:input.id,actor,result:input.result})
   }else if(input.action==='foreign-configuration'){
    const response=await handler.fetch(new Request(origin+'/api/telebot/configuration',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({plugin:'telebot-feishu',action:'get'})}),foreign)
    result={status:response.status,body:await response.text()}
   }else if(input.action==='foreign'){
    const endpoint=input.endpoint,response=await handler.fetch(new Request(origin+'/api/'+endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({type:'client-request',rpcId:randomUUID(),method:endpoint,payload:{args:{request:input.payload}}})}),foreign)
    result={status:response.status,body:await response.text()}
   }else throw new Error('fixture_action_invalid')
   res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(result))
  }catch(error){res.writeHead(500).end(String(error))}
 }})
}
