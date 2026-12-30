// End-to-end replay with no online model. Never load this in a user's DSH session.
import fs from 'node:fs'
import {fork} from 'node:child_process'
import {join} from 'node:path'
import {once} from 'node:events'
import assert from 'node:assert/strict'
import {attach} from './host.mjs'
import {here,runtime,read,save} from './projects.mjs'
import {deliver} from './delivery.mjs'
import * as local from './adapters.mjs'
import {fakePi} from './fixture.mjs'

const work=fs.mkdtempSync(join(runtime,'temp','fixture-'))
const conf=join(runtime,'state/review/profiles/paes-ptc-once')
const abs=here.replaceAll('\\','/')
let result
async function offlinePi(prompt,signal){
  const answer=(await fakePi(prompt)).text
  const id='sha256:b55f020ac5b304c469d95854e3a53fc8374a2abd9ebaba239dc61d470744b9e1'
  const pi=await local.exec('C:/Program Files/Docker/Docker/resources/bin/docker.exe',
    ['--host','npipe:////./pipe/dockerDesktopLinuxEngine','run','--rm','-i','--init','--pull','never',
      '--network','none','--user','node','--read-only','--security-opt','no-new-privileges','--cap-drop','ALL',
      '--pids-limit','128','--cpus','2','--memory','2g','--tmpfs','/tmp:rw,nosuid,nodev,size=128m',
      '--tmpfs','/state:uid=1000,gid=1000','--log-driver','none','-e','HOME=/home/node','-e','PI_CODING_AGENT_DIR=/state',
      '--mount','type=bind,source='+join(here,'offline-pi.mjs')+',target=/fixture.mjs,readonly',
      '--entrypoint','/usr/bin/timeout',id,'40s','node','/fixture.mjs',...local.piFlags],
    {signal,input:JSON.stringify({answer,prompt}),limit:55000})
  if(pi.code)console.log(pi.err.slice(-520),pi.out.slice(-520))
  const proposal=local.parsePi(pi,'fixture','fixture-chat')
  assert.equal(proposal.text,answer)
  return proposal
}
async function launch(mode,prompt){
  const home=join(work,mode),profile=join(home,'profiles/offline')
  fs.mkdirSync(profile,{recursive:true})
  for(const f of ['package.json','cordis.yml']) fs.copyFileSync(join(conf,f),join(profile,f))
  let patch=read(join(conf,'cordis.patch.yml')).replace('provider: deepseek-account','provider: fixture')
    .replace('    reasoningEffort: low','')
    .replace(/(- id: (?:credentials|authorization|deepseek-account)\s+disabled:) false/g,'$1 true')
  if(mode==='root') {
    patch=patch.replace('- id: tool-registry-native\n  disabled: true','- id: tool-registry-native\n  disabled: false\n  config:\n    allow: [paes_scope, paes_delivery]')
      .replace('- id: tool-registry-ptc\n  disabled: false','- id: tool-registry-ptc\n  disabled: true')
      .replace('meter.mjs','dsh.mjs')
  }
  save(join(profile,'cordis.patch.yml'),patch+"\n    - id: fixture\n      name: '"+abs+"/offline-provider.mjs'\n")
  const env={DSH_HOME:home,AGENTS_HOME:join(home,'agents'),PAES_TEST_MODE:mode,HOME:home,USERPROFILE:home,
    LOCALAPPDATA:home,APPDATA:home,DSH_TELEMETRY_DISABLED:'1',TEMP:home,TMP:home,DSH_PERMISSION_MODE:'read-only',
    Path:'C:\\Windows\\System32;C:\\Windows;D:\\Git\\cmd'}
  for(const k of ['ComSpec','SystemRoot','windir','PATHEXT','USERNAME','OS','ProgramFiles','SystemDrive','ProgramData'])env[k]=process.env[k]
  const c=fork(join(runtime,'app/node_modules/@deepseek-ai/dsh/lib/bin.js'),
    ['--profile','offline','--json','--permission-mode','read-only','--approval-policy',mode==='root'?'ask':'never'],{
    execPath:join(runtime,'toolchain/node-v24.22.3-win-x64/node.exe'),execArgv:[],windowsHide:true,
    cwd:home,env,stdio:['pipe','pipe','pipe','ipc']})
  let out='',err=''
  c.stdout.setEncoding('utf8').on('data',s=>out+=s)
  c.stderr.setEncoding('utf8').on('data',s=>err+=s)
  if(mode==='root')attach(c,async (a,gate,signal,origin)=>{
    assert.equal(a.project,'demo')
    console.log('Native DSH request',origin)
    result=await deliver(a,gate,signal,{...origin,simulation:true},{...local,checkLocal:s=>local.checkLocal(s,true),implement:offlinePi,
      review:async packet=>local.parseReview(await launch('ptc',packet))})
    console.log('Fixture',result.run,result.phase,result.status,result.detail,result.usage)
    return result
  })
  c.stdin.end(prompt)
  const [code]=await once(c,'close')
  save(join(home,'output.txt'),out);save(join(home,'diagnostic.txt'),err)
  console.log(mode,code,err.split('\n').filter(s=>s.startsWith('FIXTURE')||s.startsWith('PAES_METER')).slice(0,10))
  if(code||mode==='root'&&!result)console.log(out.slice(-540),err.slice(-680))
  return {code,out,err}
}
console.log('Unbilled demo only',work)
{
  const root=await launch('root','OFFLINE DEMO ONLY')
  assert.equal(root.code,0)
  assert.equal(result?.status,'WAIT_FINAL_APPROVAL')
  assert.equal(result.usage.root,14)
  assert.equal(result.usage.pi,123)
  assert.equal(result.usage.ptc,7)
  assert(root.out.includes('fixture-ok'))
  assert.match(root.err,/FIXTURE STATUS 144/)
  assert.equal(root.err.split('FIXTURE root ').length-1,3)
  const files=JSON.parse(read(join(result.dir,'hashes.json')))
  for(const [path,digest] of Object.entries(files)) {
    const {hash}=await import('./projects.mjs')
    assert.equal(hash(fs.readFileSync(join(result.dir,path))),digest)
  }
  console.log('PASS DSH root, scope, both approvals, local ticket, Pi CLI, Docker, DSH PTC and evidence')
}
