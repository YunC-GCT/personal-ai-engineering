// A private parent/child channel. No listening socket, arbitrary command, ticket path or merge API.
import {fork} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {runtime,check,excerpt,clean,hash,projectScope,rootFor} from './projects.mjs'
import {filesOf} from './adapters.mjs'
import {deliver} from './delivery.mjs'
import {statusText,resumeCommand} from './recovery.mjs'

export function attach(child,{run=deliver,ready=()=>{},resume=resumeCommand,scope=projectScope}={}) {
  let busy
  const send=m=>{if(child.connected)child.send(m,e=>{if(e)busy?.abort.abort()})}
  const abort=()=>{
    if (!busy)return
    busy.abort.abort()
    busy.reply?.(false)
  }
  child.once('disconnect',abort)
  child.on('message',async m=>{
    if(!m || typeof m!=='object')return
    if(m.kind==='commands'){ready(null,m.names);return}
    if(m.kind==='ready'){ready(m.tools);return}
    const {id,kind,tool,args,origin}=m
    if(!/^[a-f0-9-]{36}$/.test(id))return
    if(kind==='cancel'&&busy?.id===id){abort();return}
    if(kind==='choice'&&busy?.id===id&&busy.nonce===m.nonce&&busy.reply){
      const cb=busy.reply;busy.reply=null
      busy.gate.outcome=m.outcome
      cb(m.granted===true && m.outcome==='allowed-once')
      return
    }
    if(kind!=='tool' || !['paes_scope','paes_delivery','paes_status','paes_resume'].includes(tool))return
    const done=text=>send({kind:'result',id,text})
    if(tool==='paes_status'){
      try{return done(statusText(args.ref??'',origin,busy?.session===origin.session))}
      catch{return done('BLOCKED: no readable record in this DSH session. Check the original PAES chat.')}
    }
    if(busy)return done('BLOCKED: single active PAES operation. Do not retry.')
    const task=busy={id,session:origin?.session,abort:new AbortController()}
    const signal=task.abort.signal
    const gate=reason=>new Promise(resolve=>{
      if(signal.aborted || !child.connected)return resolve(false)
      task.nonce=randomUUID()
      task.reply=resolve
      send({kind:'ask',nonce:task.nonce,id,reason})
    })
    task.gate=gate
    try {
      check(args && JSON.stringify(args).length<=24000 && origin && typeof origin.session==='string' &&
        (origin.tokens===null || (Number.isSafeInteger(origin.tokens)&&origin.tokens>=0)),'Invalid DSH call')
      if(tool==='paes_resume'){
        check(args.interactive===true&&/^cmd-/.test(origin.call)&&origin.accounting==='session','Only direct DSH human commands may resume')
        return done(await resume(args,origin,signal,undefined,gate))
      }
      rootFor(args.project)
      if(tool==='paes_scope'){
        check(Object.keys(args).every(k=>['project','files'].includes(k)),'Invalid scope request')
        const files=args.files??[]
        check(Array.isArray(files)&&files.length<=8&&files.every(f=>typeof f==='string' && f.length<=218),'Limit source requests')
        const workspace=await scope(args.project,signal)
        const text=files.length?files.map(f=>excerpt(workspace,f)).join('\n\n'):
          (await filesOf(args.project,signal)).filter(f=>f.endsWith('.py')).join('\n')
        check(text.length<=15000,'Select shorter source ranges')
        clean(text)
        if(!await gate('允许将 '+args.project+' 的以下材料作为工具结果发给 DSH 主会话？\n'+
          (files.join(', ')||'限定项目内的 Python 文件名清单')+'\n'+text.length+' 字符，SHA-256 '+hash(text)))
          return done('BLOCKED: source release declined. Stop.')
        return done(text)
      }
      const r=await run(args,gate,signal,origin)
      done(JSON.stringify(r))
    }catch(e){
      const reason=String(e.message??'unknown').slice(0,230)
      done('BLOCKED: '+(/^[a-zA-Z0-9 .:/;,_()-]+$/.test(reason)?reason:'Check local inputs and evidence')+'. Do not repeat.')
    }finally{busy=null}
  })
}
export function launch() {
  const file=join(runtime,'app/node_modules/@deepseek-ai/dsh/lib/bin.js')
  const child=fork(file,['--profile','paes','--host','127.0.0.1','--port','31870','--no-open'],{
    execPath:join(runtime,'toolchain/node-v24.22.3-win-x64/node.exe'),execArgv:[],windowsHide:true,
    cwd:join(runtime,'workspace'),stdio:['ignore','inherit','inherit','ipc']})
  writeFileSync(join(runtime,'logs/paes.pid'),String(child.pid))
  const service={pid:child.pid,adapter:process.pid,started:new Date().toISOString(),tools:[],commands:[]}
  attach(child,{ready:(tools,commands)=>{
    if(tools)service.tools=tools
    if(commands)service.commands=commands
    if(service.tools.length&&service.commands.length)
      writeFileSync(join(runtime,'logs/paes-native.json'),JSON.stringify(service))
  }})
  child.on('exit',code=>{process.exitCode=code??1})
  process.on('exit',()=>{if(child.connected)child.kill()})
}
