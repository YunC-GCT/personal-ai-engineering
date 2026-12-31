// Trusted child: Pi owns the prompt, transcript and tool loop. PAES owns admission and tool execution.
import {once} from 'node:events'
import {pathToFileURL} from 'node:url'
import {join} from 'node:path'
import {createHash} from 'node:crypto'

const [{pkg,flags,provider,model}]=await once(process,'message')
const load=file=>import(pathToFileURL(join(pkg,'dist',file)).href)
const [{setupCli},{main},{createToolDefinition}]=await Promise.all([
  load('cli/setup.js'),load('main.js'),load('core/tools/index.js')])
let id=0
const pending=new Map()
const disconnected=()=>process.exit(2)
process.on('disconnect',disconnected)
process.on('message',({id,value})=>{
  pending.get(id)?.(value)
  pending.delete(id)
})
const request=(kind,fields={})=>new Promise(resolve=>{
  const key=++id
  pending.set(key,resolve)
  process.send({kind,id:key,...fields},error=>{if(error)process.exit(2)})
})
const required=async(kind,fields)=>{
  const reply=await request(kind,fields)
  // Pi catches extension hook errors. Exit on a denied admission instead of throwing into the hook.
  if(!reply?.ok)process.exit(2)
  return reply
}
function extension(pi){
  const tools=['read','edit','write','bash'].map(name=>{
    const {parameters,description}=createToolDefinition(name,process.cwd())
    return {name,description,parameters}
  })
  tools.push({name:'grep',description:'Search approved modules for a fixed string in the offline workspace.',
    parameters:{type:'object',properties:{pattern:{type:'string'},path:{type:'string'}},required:['pattern'],additionalProperties:false}},
  {name:'self_test',description:'Run the contracted new unittest and existing regression in the development workspace. Inspect failures and repair before finishing.',
    parameters:{type:'object',properties:{},additionalProperties:false}})
  for(const tool of tools)pi.registerTool({...tool,label:tool.name,async execute(_id,args){
    const reply=await request('tool',{name:tool.name,args})
    if(!reply?.ok)throw Error(reply?.reason??'Development tool refused')
    return reply.result
  }})
  pi.on('session_start',()=>required('ready',{tools:pi.getActiveTools().sort()}))
  pi.on('before_provider_request',async({payload},ctx)=>{
    try{
      const serialized=JSON.stringify(payload)
      const digest=createHash('sha256').update(serialized).digest('hex')
      await required('send',{size:serialized.length,digest,provider:ctx.model?.provider,model:ctx.model?.id})
    }catch{process.exit(2)}
  })
  pi.on('message_end',async({message:m})=>{
    if(m.role!=='assistant')return
    const u=m.usage
    await required('receipt',{receipt:{id:m.responseId||m.id,provider:m.provider,model:m.model,stop:m.stopReason,
      totalTokens:u?.totalTokens,input:u?.input,output:u?.output,cacheRead:u?.cacheRead,cacheWrite:u?.cacheWrite}})
  })
  pi.on('agent_settled',({aborted})=>required('settled',{aborted}))
}
setupCli()
try{await main(flags,{extensionFactories:[extension]})}
finally{
  process.removeListener('disconnect',disconnected)
  if(process.connected)process.disconnect()
}
