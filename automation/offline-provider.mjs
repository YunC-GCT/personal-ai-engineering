// Loaded only from the disposable, credential-free profiles created by test-dsh.mjs.
import {LlmAdapter} from '../runtime/dsh-v1/app/node_modules/@deepseek-ai/dsh-llm/lib/index.js'
import {demo} from './fixture.mjs'
import {runtime,check} from './projects.mjs'
import {join} from 'node:path'
export const name='paes-fixture'
export const inject=['llm']
export function apply(ctx){
  const which=process.env.PAES_TEST_MODE
  check(['root','ptc'].includes(which) && process.env.DSH_HOME.startsWith(join(runtime,'temp','fixture-'))
    && process.env.DSH_HOME.endsWith(which),'Test profiles only')
  const task=demo()
  let n=0,approvals=0,scope=false
  if(which==='root')ctx.on('approval/request',async req=>{
    process.stderr.write('FIXTURE APPROVAL '+req.toolName+'\n')
    if(!scope && req.toolName==='paes_scope' && req.callId==='fixture-scope' && req.reason.includes('demo')){
      scope=true
      return 'allowed-once'
    }
    if(!scope||req.toolName!=='paes_delivery'||req.callId!=='fixture-call')return 'rejected'
    if(++approvals===1 && req.reason.includes('demo / '+task.slug))return 'allowed-once'
    if(approvals===2 && req.reason.includes('tests/test_'+task.slug.replace('-','_')+'.py'))return 'allowed-once'
    return 'rejected'
  })
  class Fixture extends LlmAdapter {
    async *stream(options){
      const tools=options.tools?.map(t=>t.name)??[]
      const content=JSON.stringify(options.messages)
      process.stderr.write('FIXTURE '+which+' '+JSON.stringify(tools)+'\n')
      let text='done',kind='stop'
      if(which==='root' && ++n<=2) {
        check(tools.includes('paes_delivery')&&tools.includes('paes_scope'),'Tools not offered')
        if(n===2)check(content.includes('def scale(value, factor)'),'Missing scoped source')
        const block=n===1?{type:'tool-call',id:'fixture-scope',name:'paes_scope',arguments:JSON.stringify({project:'demo',files:['scale.py']})}:
          {type:'tool-call',id:'fixture-call',name:'paes_delivery',arguments:JSON.stringify(task)}
        yield {type:'block-start',index:0,blockType:block.type}
        yield {type:'tool-call-delta',index:0,id:block.id,name:block.name,argumentsDelta:block.arguments}
        yield {type:'block-end',index:0,block}
        kind='tool-calls'
      }else{
        if(which==='ptc'){
          const sha=content.match(/patch_sha256[^a-f0-9]{1,12}([a-f0-9]{64})/)?.[1]
          check(sha && tools.length===1 && tools[0]==='run_code' && content.includes('4 independent examples passed'),'Review packet or PTC registry missing')
          text=JSON.stringify({verdict:'approve',coverage:'demo fixture',summary:'OFFLINE SIMULATION ONLY',
            limitations:'No account or model invoked',findings:[],patch_sha256:sha})
        }else{
          text=content.includes('WAIT_FINAL_APPROVAL') && approvals===2?'fixture-ok':'fixture-failed'
        }
        yield {type:'block-start',index:0,blockType:'text'}
        yield {type:'text-delta',index:0,text}
        yield {type:'block-end',index:0,block:{type:'text',text}}
      }
      yield {type:'usage',usage:{inputTokens:5,outputTokens:2,totalTokens:7}}
      yield {type:'finish',reason:{kind}}
    }
  }
  ctx.llm.registerAdapter(['fixture'],new Fixture())
}
