// Loaded only from the disposable, credential-free profiles created by test-dsh.mjs.
import {LlmAdapter} from '../runtime/dsh-v1/app/node_modules/@deepseek-ai/dsh-llm/lib/index.js'
import {apply as registerCommands} from './commands.mjs'
import {demo,localEditsFor} from './fixture.mjs'
import {runtime,check} from './projects.mjs'
import {join} from 'node:path'
export const name='paes-fixture'
export const inject=['llm','sessionProjections']
export function apply(ctx){
  const which=process.env.PAES_TEST_MODE
  check(['root','ptc'].includes(which) && process.env.DSH_HOME.startsWith(join(runtime,'temp','fixture-'))
    && process.env.DSH_HOME.endsWith(which),'Test profiles only')
  const task=demo()
  const cross=process.env.PAES_TEST_SCENARIO==='cross',localEdit=process.env.PAES_TEST_SCENARIO==='local'
  if(cross){
    task.files.push('offset.py')
    task.context.push('offset.py')
    task.goal='Fix zero scaling. Add offset(value, delta, factor=1) using scale before addition. Preserve two-argument offset.'
  }else if(localEdit){
    task.risk='L1'
    task.localEdits=localEditsFor(task)
  }
  const level=localEdit?'L1':cross?'L3':'L2'
  const review=process.env.PAES_TEST_SCENARIO==='review'
  const analysis=process.env.PAES_TEST_SCENARIO==='analysis'
  const rework=review||analysis||process.env.PAES_TEST_SCENARIO==='rework'
  if(review)task.goal='Fix zero scaling. Add report(value, factor): include mode=scale for success and early failure (None input).'
  const expectedApprovals=2
  let n=0,approvals=0,scope=false,agent,plan
  // Headless has no Web command bar. Exercise its registered handlers with the actual root session and IPC.
  const handlers=new Map()
  if(which==='root')registerCommands({sessionProjections:ctx.sessionProjections,
    commands:{register:cmd=>handlers.set(cmd.name,cmd.handler)}})
  if(which==='root')ctx.on('approval/request',async req=>{
    process.stderr.write('FIXTURE APPROVAL '+req.toolName+'\n')
    if(!scope && req.toolName==='paes_scope' && req.callId==='fixture-scope' && req.reason.includes('demo')){
      agent=req.agent
      scope=true
      return 'allowed-once'
    }
    if(!scope||req.toolName!=='paes_delivery'||req.callId!=='fixture-call'||approvals>=expectedApprovals)return 'rejected'
    if(approvals===0 && req.reason.includes('demo / '+task.slug)&&
      req.reason.includes('风险选路 '+level)&&req.reason.includes('ptc=deepseek-account')){
      plan=Number(req.reason.match(/开工计划预留 Pi (\d+)/)?.[1])
      check(localEdit?plan===0&&req.reason.includes('跳过 Pi'):plan>0&&req.reason.includes('pi=openai-codex'),
        'Incorrect opening Pi reservation or role')
      process.stderr.write('FIXTURE PLAN '+plan+'\n')
      approvals++
      return 'allowed-once'
    }
    const digest=req.reason.match(/候选 SHA-256 ([a-f0-9]{64})/)?.[1]
    if(approvals===1&&req.reason.includes('最终交付审批')&&req.reason.includes('仓库')&&
      req.reason.includes('分支')&&req.reason.includes('基线')&&digest&&
      req.reason.includes('验证证据')&&req.reason.includes('评审证据')&&
      req.reason.includes('局限')&&req.reason.includes('用量')&&req.reason.includes('本地操作')){
      approvals++
      process.stderr.write('FIXTURE FINAL '+digest+'\n')
      return 'allowed-once'
    }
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
        if(n===2)check(content.includes('def scale(value, factor)')&&(!cross||content.includes('def offset(value, delta)')),'Missing scoped source')
        const block=n===1?{type:'tool-call',id:'fixture-scope',name:'paes_scope',arguments:JSON.stringify({project:'demo',files:task.files})}:
          {type:'tool-call',id:'fixture-call',name:'paes_delivery',arguments:JSON.stringify(task)}
        yield {type:'block-start',index:0,blockType:block.type}
        yield {type:'tool-call-delta',index:0,id:block.id,name:block.name,argumentsDelta:block.arguments}
        yield {type:'block-end',index:0,block}
        kind='tool-calls'
      }else{
        if(which==='ptc'){
          const sha=content.match(/patch_sha256[^a-f0-9]{1,12}([a-f0-9]{64})/)?.[1]
          check(sha && tools.length===1 && tools[0]==='run_code' && content.includes('4 independent examples passed'),'Review packet or PTC registry missing')
          const evidence=content.match(/evidence_sha256[^a-f0-9]{1,12}([a-f0-9]{64})/)?.[1]
          const reject=review&&!content.includes('recheck')
          if(review&&!reject)check(content.includes('early failure missing mode')&&content.includes('early failure mode passed'),'Missing recheck evidence')
          const coverage=cross?'scale.py and offset.py: zero multiplier and default offset':
            review?'scale.py report success and early return':'scale.py zero and regression'
          text=JSON.stringify({verdict:reject?'request_changes':'approve',coverage,summary:'OFFLINE SIMULATION ONLY',
            limitations:'Offline static analysis only',findings:reject?['early failure missing mode']:[],patch_sha256:sha,evidence_sha256:evidence})
        }else{
          const query=()=>handlers.get('paes-status')({agent,rawInput:task.slug,commandId:'cmd-status',signal:new AbortController().signal})
          const status=await query()
          const total=analysis?1215:review?766:rework?759:localEdit?21:513
          check(status.kind==='success'&&status.text.includes('风险选路 '+level)&&
            status.text.includes('开工计划预留 Pi '+plan+' ·')&&status.text.includes('ptc=deepseek-account')&&
            (localEdit?!status.text.includes('pi=openai-codex'):status.text.includes('pi=openai-codex'))&&
            status.text.includes(`累计 ${total} / 30000`)&&
            status.text.includes(`在途 0 · 必要储备 0 · 新工作可用 ${30000-total}`)&&
            (localEdit?status.text.includes(' · Pi 0 · PTC 7'):
              status.text.includes(`开发自测 ${analysis?3:2} 轮 · 正式返工 ${analysis?2:rework?1:0} 次`))&&
            status.text.includes('DELIVERY_REQUESTED')&&status.text.includes('交付请求已由替身记录')&&
            status.text.includes('未交付')&&(await query()).text===status.text,'Read-only command failed')
          process.stderr.write('FIXTURE STATUS '+total+'\n')
          text=content.includes('DELIVERY_REQUESTED') && approvals===expectedApprovals?'fixture-ok':'fixture-failed'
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
