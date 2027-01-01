import {count,turnUsage} from './usage.mjs'
import {spawn} from 'node:child_process'
import {request} from 'node:http'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import {here, runtime, compose, check, clean, read, rootFor, sourceAllowed, demoFiles, inside, hash, save, analysisEndpoint} from './projects.mjs'

const docker='C:/Program Files/Docker/Docker/resources/bin/docker.exe'
const git='D:/Git/cmd/git.exe'
const piImage='sha256:b55f020ac5b304c469d95854e3a53fc8374a2abd9ebaba239dc61d470744b9e1'
const context=['--host','npipe:////./pipe/dockerDesktopLinuxEngine']
const piState=join(runtime,'state/pi')
const imageTest='sha256:fd922ccac2d3bf7f9eb8822c0bac0909609ba89ae50a253654a0c5ac4b7a6acd'
export const testImage=imageTest
export const testPolicy='6818de1ef10a7cc2c6d4b339f80ccd99907db6c7676dba15334fe75c76935b64'
export const piFlags=Object.freeze(['--offline','--no-session','--no-approve','--no-tools','--no-context-files','--no-mcp',
  '--no-extensions','--no-skills','--no-prompt-templates','--no-themes','--mode','json','--print'])

export function hostEnv() {
  const e={}
  for (const k of ['SystemRoot','windir','ComSpec','PATHEXT','OS','COMPUTERNAME','ProgramFiles',
    'ProgramFiles(x86)','ProgramW6432','ProgramData','ALLUSERSPROFILE','PUBLIC','NUMBER_OF_PROCESSORS',
    'PROCESSOR_ARCHITECTURE','USERNAME','USERDOMAIN','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP','PSModulePath'])
    if(process.env[k]) e[k]=process.env[k]
  e.Path='C:\\Windows\\System32;C:\\Windows;D:\\Git\\cmd;C:\\Program Files\\Docker\\Docker\\resources\\bin'
  e.GIT_CONFIG_NOSYSTEM='1'
  e.GIT_CONFIG_GLOBAL='NUL'
  e.GIT_OPTIONAL_LOCKS='0'
  e.COMPOSE_DISABLE_ENV_FILE='1'
  return e
}

// No shell, model-supplied executable, arbitrary flags, or inherited provider environment.
export function exec(exe,args,{cwd=here,env={},input='',signal,limit=15000,max=2048000,respond}={}) {
  return new Promise((resolve,reject)=>{
    signal?.throwIfAborted()
    const p=spawn(exe,args,{cwd,env:{...hostEnv(),...env},windowsHide:true,stdio:'pipe'})
    let out='',err='',fault
    const stop=reason=>{
      if(fault)return
      fault=new Error(reason)
      if(p.pid && p.exitCode===null) {
        const killer=spawn('C:/Windows/System32/taskkill.exe',['/PID',String(p.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'})
        killer.on('error',()=>p.kill())
      }
    }
    const timer=setTimeout(()=>stop('Deadline exceeded. Verify the last operation before any new request.'),limit)
    const cancel=()=>stop('User interrupted')
    signal?.addEventListener('abort',cancel,{once:true})
    const take=(s,c)=>{if(s.length+c.length>max){stop('Output limit exceeded');return s}return s+c}
    p.stdout.setEncoding('utf8').on('data',c=>{
      out=take(out,c)
      if(!respond||p.stdin.writableEnded||fault)return
      try{
        const reply=respond(out)
        if(reply!==undefined)p.stdin.end(reply)
      }catch(error){
        fault=error
        p.stdin.end()
      }
    })
    p.stderr.setEncoding('utf8').on('data',c=>{err=take(err,c)})
    p.on('error',()=>{fault=Error('Cannot start approved local command')})
    p.on('close',code=>{
      clearTimeout(timer);signal?.removeEventListener('abort',cancel)
      if(fault)reject(fault)
      else resolve({out,err,code})
    })
    p.stdin.on('error',()=>{})
    if(respond)p.stdin.write(input)
    else p.stdin.end(input)
  })
}

const nullDevice=process.platform==='win32'?'NUL':'/dev/null'
const isolatedGit=['--no-optional-locks','--no-replace-objects','--literal-pathspecs',
  '-c','core.fsmonitor=false','-c','core.hooksPath='+nullDevice,'-c','core.autocrlf=false']
const gitEnv={GIT_ALLOW_PROTOCOL:'',GIT_NO_LAZY_FETCH:'1'}

export async function gitRun(root,args,{input,env,signal}={}){
  const r=await exec(git,[...isolatedGit,...args],{cwd:root,env:{...gitEnv,...env},input,signal})
  check(r.code===0&&!r.out.includes('\uFFFD'),'Git '+args[0]+' failed or unsupported encoding')
  return r.out
}

export async function updateBranch({root,branch,base},commit,beforeCommit){
  const input=`start\noption no-deref\nupdate refs/heads/${branch} ${commit} ${base}\nprepare\n`
  let prepared=false
  // An explicit update-ref transaction aborts on EOF unless the host checks and replies commit.
  const r=await exec(git,[...isolatedGit,'update-ref','--stdin'],{
    cwd:root,env:gitEnv,input,limit:30000,max:2048,
    respond:out=>{
      if(prepared||!out.endsWith('prepare: ok\n'))return
      prepared=true
      beforeCommit?.()
      return 'commit\n'
    }})
  check(r.code===0&&r.out.endsWith('commit: ok\n'),'Unconfirmed Git ref update')
}

// Reads use the same isolated Git configuration and encoding checks as writes.
const gitRead=(root,args,signal)=>gitRun(root,args,{signal})
export async function filesOf(project,signal) {
  if(project==='demo') return [...demoFiles]
  const root=rootFor(project)
  const tracked=await gitRead(root,['ls-files','-z','--cached'],signal)
  const extra=await gitRead(root,['ls-files','-z','--others','--exclude-standard','--','shared','tests'],signal)
  return [...new Set((tracked+extra).split('\0').filter(f=>sourceAllowed(project,f)))].sort()
}
export async function snapshot({project,root,target},dir,signal) {
  const files=await filesOf(project,signal)
  const base=target?.head??(project==='demo'?'PAES DEMO':(await gitRead(root,['rev-parse','HEAD'],signal)).trim())
  check(files.length>0 && files.length<=3500,'Invalid snapshot scope')
  const manifest={}
  let bytes=0
  for (const f of files) {
    const from=inside(root,f), p=inside(dir,f)
    if(!fs.existsSync(from))continue
    const st=fs.statSync(from)
    check(st.isFile() && st.nlink===1 && st.size<16e6 && (bytes+=st.size)<120e6,'Unsafe file or oversized snapshot')
    const data=fs.readFileSync(from)
    if(!/\.(?:bmp|png|jpe?g)$/i.test(f)) {
      const txt=data.toString('utf8')
      check(!txt.includes('\0')&&!/-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-|ghp_|github_pat_)[a-zA-Z0-9_-]{16,}/.test(txt),'Potential secret in snapshot')
    }
    fs.mkdirSync(join(p,'..'),{recursive:true})
    fs.writeFileSync(p,data,{flag:'wx'})
    manifest[f]=hash(data)
  }
  return {base,manifest}
}
export async function repoInfo(project,signal) {
  const root=rootFor(project)
  const branch=(await gitRead(root,['rev-parse','--abbrev-ref','HEAD'],signal)).trim()
  const head=(await gitRead(root,['rev-parse','HEAD'],signal)).trim()
  check(branch!=='HEAD'&&/^[^\r\n]+$/.test(branch)&&/^[a-f0-9]{40,64}$/.test(head),'Invalid repository binding')
  return {project,root,branch,head}
}
// Delivery stub for ticket #13: records one request but never writes the repository.
export function deliveryStub(request) {
  return {stub:true,recorded:true,delivered:false,repositoryWrites:0,
    seal:request?.seal,digest:request?.candidate?.digest}
}
export async function checkDrift(a,baseline,test,signal,root=rootFor(a.project)) {
  if(a.project==='sit') check((await gitRead(root,['rev-parse','HEAD'],signal)).trim()===baseline.base,'Baseline changed')
  for(const [f,digest] of Object.entries(baseline.manifest))
    check(hash(fs.readFileSync(inside(root,f)))===digest,'Source changed: '+f)
  for(const f of [...a.files,test]) if(!baseline.manifest[f])check(!fs.existsSync(inside(root,f)),'New file already exists')
}

export async function patchCheck(dir,patch,signal) {
  const r=await exec(git,['-c','core.autocrlf=false','apply','--check','--whitespace=nowarn','-'],{cwd:dir,input:patch,signal})
  check(r.code===0,'git apply --check rejected the proposal')
}
export async function engine(args,opts){return exec(docker,[...context,...args],opts)}
export async function checkLocal(signal,verificationOnly=false) {
  check(hash(fs.readFileSync(compose))===testPolicy,'Docker policy requires revalidation')
  for(const id of verificationOnly?[imageTest]:[imageTest,piImage]){
    const r=await engine(['image','inspect','--format','{{.Id}} {{.Os}}',id],{signal})
    check(r.code===0 && r.out.trim()===id+' linux','Missing approved Linux image')
  }
  if(verificationOnly)return {imageTest,compose:testPolicy}
  const cfg=JSON.parse(read(join(piState,'settings.json')))
  check(cfg.retry?.enabled===false && cfg.retry?.maxRetries===0 && cfg.retry?.provider?.maxRetries===0,'Pi retry policy changed')
  const checkArgs=['run','--rm','--network','none','--user','node','--pull','never','--read-only','--security-opt','no-new-privileges','--cap-drop','ALL',
    '--pids-limit','96','--cpus','1','--memory','512m','--tmpfs','/tmp:rw,nosuid,nodev,size=64m',
    '-e','HOME=/home/node','-e','PI_CODING_AGENT_DIR=/state','--mount','type=bind,source='+piState+',target=/state',
    piImage,'auth','check','--provider','openai-codex','--no-refresh']
  const auth=await engine(checkArgs,{signal,limit:30000})
  check(auth.code===0,'Pi subscription needs login; use Pi-Login.cmd')
  return {piImage,imageTest,compose:hash(fs.readFileSync(compose))}
}

async function once(args,opts,name) {
  try{return await engine(args,opts)}
  finally {
    // A disconnected CLI can leave a running container. Only stop our random ID.
    const r=await engine(['ps','-aq','--filter','name=^/'+name+'$'],{limit:12000})
    check(r.code===0,'Container state unknown')
    if(r.out.trim()) {
      check(/^[a-f0-9]{12,64}$/.test(r.out.trim()),'Ambiguous container identity')
      const stopped=await engine(['stop','--time','1',r.out.trim()],{limit:15000})
      check(stopped.code===0,'Verify orphaned container manually')
      throw Error('Interrupted isolated run. Stopped its container; result unknown.')
    }
  }
}
export function jsonOnly(text) {
  const body=text.trim().replace(/^\x60{3}(?:json)?\s*/i,'').replace(/\s*\x60{3}$/,'')
  try{return JSON.parse(body)}catch{throw Error('Invalid JSON response; no automatic retry')}
}
export function piTokens(u){
  if(count(u?.totalTokens))return u.totalTokens
  const fields=[u?.input,u?.output,u?.cacheRead??0,u?.cacheWrite??0]
  return fields.every(count)?fields.reduce((s,v)=>s+v,0):null
}
export function parsePi({out,code},provider='openai-codex',model='gpt-6.2-sol') {
  const events=out.trim().split(/\r?\n/).filter(Boolean).map(jsonOnly)
  const turns=events.filter(e=>e.type==='message_end'&&e.message?.role==='assistant')
  const message=turns.at(-1)?.message
  const billed=turns.map(({message:m})=>({id:m.responseId||m.id,tokens:piTokens(m.usage)}))
  const meta={provider:message?.provider,model:message?.model,...turnUsage('pi',billed),stop:message?.stopReason,code}
  const valid=code===0 && turns.length===1 && meta.provider===provider && meta.model===model &&
    meta.stop==='stop' && events.some(e=>e.type==='agent_end') && !events.some(e=>['tool_execution_start','auto_retry_start'].includes(e.type))
  return {meta,valid,text:valid?message.content.filter(c=>c.type==='text').map(c=>c.text).join(''):''}
}
export async function implement(prompt,signal) {
  const name='paes-pi-'+randomUUID()
  const r=await once(['run','--rm','-i','--name',name,'--pull','never','--init','--user','node','--read-only',
    '--security-opt','no-new-privileges','--cap-drop','ALL','--pids-limit','128','--cpus','2','--memory','2g',
    '--tmpfs','/tmp:rw,nosuid,nodev,size=128m','--log-driver','none',
    '-e','HOME=/home/node','-e','PI_CODING_AGENT_DIR=/state','--mount','type=bind,source='+piState+',target=/state',
    piImage,...piFlags,'--provider','openai-codex','--model','gpt-6.2-sol','--thinking','low'],
    {input:prompt,signal,limit:420000,max:12582912},name)
  return parsePi(r)
}

// Static audit only. No source mount, network, credentials or execution of project code.
export async function checkImports(manifest,prior,out,signal,excerpt){
  const name='paes-imports-'+randomUUID()
  const input=JSON.stringify({
    local:[...new Set(Object.keys(manifest).filter(f=>f.endsWith('.py')).map(f=>f.split('/')[0].replace(/\.py$/,'')))],
    changes:[...out].map(([file,text])=>[file,prior.get(file),text]),excerpt
  })
  const result=await once(['run','--rm','-i','--name',name,'--pull','never','--network','none','--read-only',
    '--user','65534:65534','--cap-drop','ALL','--security-opt','no-new-privileges',
    '--pids-limit','16','--cpus','1','--memory','256m','--log-driver','none','--entrypoint','/usr/bin/timeout',
    imageTest,'15s','/opt/sit-venv/bin/python3','-I','-S','-B','-c',read(join(here,'check_imports.py'))],
    {input,signal,limit:30000,max:16384},name)
  check(result.code===0,'Cannot confirm candidate dependencies or Python syntax')
  const {pending,excerpt:source}=jsonOnly(result.out)
  check(Array.isArray(pending),'Invalid dependency report')
  return {pending,source}
}

// The approved local endpoint accepts data only. No credentials, redirects, tools or HTTP retries.
export function analyze(port,body,signal){
  return new Promise((resolve,reject)=>{
    const req=request(analysisEndpoint(port),{method:'POST',signal,agent:false,
      headers:{'content-type':'application/json'}},res=>{
      let text=''
      res.setEncoding('utf8')
      res.on('error',reject)
      res.on('data',chunk=>{
        text+=chunk
        if(text.length>8192)res.destroy(Error('Oversized analysis response'))
      })
      res.on('end',()=>{
        try{
          const result=jsonOnly(text)
          const {tokens,stop,scope,advice,apiFee,subscriptionUnits,period}=result
          const valid=res.statusCode===200&&(!stop||stop==='stop')&&
            Object.keys(result).every(k=>['tokens','stop','scope','advice','apiFee','subscriptionUnits','period'].includes(k))
          resolve({valid,scope,advice,meta:{tokens:count(tokens)?tokens:null,stop,apiFee,subscriptionUnits,period}})
        }catch(error){reject(error)}
      })
    })
    req.on('error',reject)
    req.end(body)
  })
}

export async function verify(dir,args,signal) {
  check(hash(fs.readFileSync(compose))===testPolicy,'Docker policy requires revalidation')
  const name='paes-verify-'+randomUUID()
  return once(['compose','-f',compose,'run','--rm','--no-deps','-T','--name',name,'verify',...args],
    {env:{PAES_TEST_DIR:dir},signal,limit:135000,max:524288},name)
}

export function parseReview({out,err,code}) {
  const events=out.trim().split(/\r?\n/).filter(Boolean).map(jsonOnly)
  const final=events.at(-1)
  const meterLines=err.split(/\r?\n/).filter(l=>l.startsWith('PAES_METER '))
  const usage=[...new Set(meterLines)].map(l=>jsonOnly(l.slice(11)))
  const meta={code,session:final?.sessionId,profile:'paes-ptc-once',stop:final?.reason?.kind,
    model:usage[0]?.model,provider:usage[0]?.provider,
    // paes-ptc-once allows exactly one model request per independent session.
    ...turnUsage('ptc',usage.map(m=>({id:m.session,tokens:m.usage?.totalTokens})))}
  const valid=code===0 && final?.type==='final' && meta.stop==='completed' &&
    events.some(e=>e.type==='session'&&e.sessionId===meta.session) &&
    !events.some(e=>e.type==='error'||e.type==='tool_call') && usage.length===1 && usage[0].session===meta.session
  return {meta,valid,text:valid?final.text:''}
}

export async function review(prompt,signal) {
  const shell=process.env.PAES_PWSH
  check(shell && /\\pwsh\.exe$/i.test(shell) && fs.existsSync(shell),'Missing dedicated PowerShell runtime')
  const result=parseReview(await exec(shell,['-NoLogo','-NoProfile','-NonInteractive','-File',join(here,'review.ps1')],
    {input:prompt,signal,limit:330000,max:5242880}))
  result.valid &&= result.meta.provider==='deepseek-account' && result.meta.model==='deepseek-flash'
  return result
}
