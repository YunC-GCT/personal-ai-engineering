// DSH Web human commands have no model turn. Only typed commands can submit a reviewed revision.
import {fromHost,meter} from './dsh.mjs'
export const name='paes-session-commands'
export const inject=['commands','sessionProjections','approval']
export function apply(ctx){
  for (const name of ['paes-status','paes-resume']){
    const status=name==='paes-status'
    const usage=status?'/paes-status [工单名或运行编号]':'/paes-resume <工单名或运行编号> [approve <确认摘要>]'
    ctx.commands.register({name,description:status?'本地查进度、用量及证据，不调用模型':'预览原票续验，按确认摘要批准一次差异',
      input:{hint:usage.slice(name.length+2)},
      handler:async ({agent,rawInput,signal,commandId})=>{
        const parts=rawInput.trim().split(/\s+/)
        const [ref,verb,seal]=parts
        if((ref&&!/^[a-z0-9-]{1,64}$/.test(ref))||(!status&&!ref)||
          (parts.length>1&&(status||parts.length!==3||verb!=='approve'||!/^[0-9a-f]{64}$/.test(seal))))
          return {kind:'error',text:usage}
        const text=await fromHost(status?'paes_status':'paes_resume',{ref,seal,interactive:true},
           {agent,signal,callId:commandId},ctx,meter(ctx,agent.session))
        return {kind:text.startsWith('BLOCKED:')?'error':'success',text}
      }})
  }
  if(process.connected)process.send({kind:'commands',names:['paes-status','paes-resume']})
}
