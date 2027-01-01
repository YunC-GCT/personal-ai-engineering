// End-to-end replay with no online model. Never load this in a user's DSH session.
import fs from 'node:fs'
import {fork} from 'node:child_process'
import {join,dirname} from 'node:path'
import {once} from 'node:events'
import assert from 'node:assert/strict'
import {attach} from './host.mjs'
import {here,runtime,read,save,hash,rootFor} from './projects.mjs'
import {deliver} from './delivery.mjs'
import {inspect,resumeCommand,statusText} from './recovery.mjs'
import {offlineGit} from './git-delivery.mjs'
import * as local from './adapters.mjs'
import {demo} from './fixture.mjs'
import {mixedRepo,assertDelivered} from './git-fixture.mjs'
import {offlinePi} from './offline-pi.mjs'
import {runPiCli} from './pi-cli.mjs'

const work=fs.mkdtempSync(join(runtime,'temp','fixture-'))
const conf=join(runtime,'state/review/profiles/paes-ptc-once')
const abs=here.replaceAll('\\','/')
const upstreamMarkers=['UNRELATED_SKILL_MARKER_4d1','DUPLICATE_HISTORY_MARKER_9a2','OTHER_PROJECT_SAMPLE_7c3','sk-'+'z'.repeat(24)]
async function exercise(request,gate,signal,origin,scenario,review,pi,repo){
  const localEdit=scenario==='local'
  const fixture=localEdit?null:await offlinePi(fs.mkdtempSync(join(work,'pi-provider-')),request,repo?'cross':scenario,upstreamMarkers)
  let formal=0,sessions=0,file
  const deliveries=[]
  const checkRemoved=async dir=>{
    const dev=JSON.parse(read(join(dir,'development.json')))
    const lookup=await local.engine(['ps','-aq','--filter','id='+dev.environment.id])
    assert.equal(lookup.code,0)
    assert.equal(lookup.out.trim(),'','Development container must have been removed')
  }
  try{
    const analyze=scenario==='analysis'
    if(pi||analyze||['rework','review'].includes(scenario)){
      const dir=join(runtime,'workspace/limits')
      fs.mkdirSync(dir,{recursive:true})
      const path=join(dir,'demo-'+request.slug+'.json'),until=Date.now()+120000
      const rework=scenario==='review'?{max:2,reviewProbe:'early-mode'}:analyze||scenario==='rework'?{max:2}:undefined
      save(path,{session:origin.session,until,pi:analyze?{steps:9}:pi,rework,ptc:scenario==='review'?{steps:2}:undefined,
        codex:analyze?{port:fixture.port}:undefined})
      file=path
    }
    const result=await deliver(request,gate,signal,origin,{...local,gitDelivery:repo?.gitDelivery,
      checkLocal:(s,verificationOnly)=>{
        if(localEdit)assert(verificationOnly,'Local edits must not probe Pi authentication')
        return local.checkLocal(s,true)
      },
      implement:()=>assert.fail('Legacy Pi worker used'),
      piSession:async options=>{
        assert(fixture,'Local edits must not start a Pi session')
        const receipt=await runPiCli({...options,offline:fixture})
        sessions++
        return receipt
      },review,
      deliver:async request=>{deliveries.push(request);return local.deliveryStub(request)},
      verify:async(dir,args,active)=>{
        if(formal++>0&&!localEdit)await checkRemoved(dir)
        return local.verify(dir,args,active)
      }})
    const requests=fixture?.requests??0
    console.log('DEMO',scenario,result.run,result.status,result.phase,result.detail,'provider calls',requests)
    assert.equal(sessions,localEdit?0:analyze?3:['rework','review'].includes(scenario)?2:1,'Unexpected Pi CLI count')
    if(formal===1&&!localEdit)await checkRemoved(result.dir)
    return {result,requests,feedback:fixture?.feedback,formal,repair:fixture?.repair,analysis:fixture?.analysis,deliveries}
  }finally{
    await fixture?.close()
    if(file)fs.unlinkSync(file)
  }
}
async function launch(mode,prompt,scenario,repo){
  const home=join(fs.mkdtempSync(join(work,scenario+'-')),mode),profile=join(home,'profiles/offline')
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
  const env={DSH_HOME:home,AGENTS_HOME:join(home,'agents'),PAES_TEST_MODE:mode,PAES_TEST_SCENARIO:scenario,HOME:home,USERPROFILE:home,
    LOCALAPPDATA:home,APPDATA:home,DSH_TELEMETRY_DISABLED:'1',TEMP:home,TMP:home,DSH_PERMISSION_MODE:'read-only',
    Path:'C:\\Windows\\System32;C:\\Windows;D:\\Git\\cmd'}
  for(const k of ['ComSpec','SystemRoot','windir','PATHEXT','USERNAME','OS','ProgramFiles','SystemDrive','ProgramData'])env[k]=process.env[k]
  const c=fork(join(runtime,'app/node_modules/@deepseek-ai/dsh/lib/bin.js'),
    ['--profile','offline','--json','--permission-mode','read-only','--approval-policy',mode==='root'?'ask':'never'],{
    execPath:join(runtime,'toolchain/node-v24.22.3-win-x64/node.exe'),execArgv:[],windowsHide:true,
    cwd:home,env,stdio:['pipe','pipe','pipe','ipc']})
  let out='',err='',sample,fixtureError
  const reviews=[]
  c.stdout.setEncoding('utf8').on('data',s=>out+=s)
  c.stderr.setEncoding('utf8').on('data',s=>err+=s)
  if(mode==='root')attach(c,{scope:repo?.gitDelivery.scope,
    resume:repo?(args,origin,signal)=>resumeCommand(args,{...origin,simulation:true},signal,{gitDelivery:offlineGit(repo.root)}):undefined,
    run:async (a,gate,signal,origin)=>{
    assert.equal(a.project,'demo')
    console.log('Native DSH request',origin)
    try{
      const approve=repo?async reason=>{
        assert.deepEqual(await repo.state(),repo.before,'Business files changed before approval')
        return gate(reason)
      }:gate
      sample=await exercise(a,approve,signal,{...origin,simulation:true},scenario,async packet=>{
        for(const marker of upstreamMarkers)assert(!packet.includes(marker),'Upstream marker leaked to PTC request')
        const input=JSON.parse(packet.split('\n').at(-1))
        const {state:s}=inspect(a.slug,origin)
        assert.equal(hash(read(join(s.dir,'verification.json'))),input.evidence_sha256)
        assert.equal(read(join(s.dir,'candidate.patch')),input.patch)
        assert(input.context.includes('def scale('))
        if(scenario==='cross'||repo){
          assert(input.context.includes('def offset(value, delta)'))
          assert(input.patch.includes('+++ b/offset.py'))
          assert(input.patch.includes('+++ b/scale.py'))
          assert(input.patch.includes('offset(7, 5, factor=0)'))
        }
        assert.deepEqual(input.observations,JSON.parse(read(join(s.dir,'verification.json'))).summary)
        reviews.push(input.patch_sha256)
        return local.parseReview(await launch('ptc',packet,scenario))
      },undefined,repo)
      if(repo?.fault){
        const {result:r}=sample
        assert.equal(r.status,'UNCONFIRMED',r.detail)
        assert.equal(r.detail,'Interrupted '+repo.fault)
        assert.match(read(r.ticket),/^Status: claimed$/m)
        assert.equal(inspect(r.run,r.origin).state.delivered,false)
        assert.equal(fs.existsSync(join(r.dir,'delivery.json')),repo.fault==='before-ticket')
        repo.stopped=await repo.state()
        assert.notEqual(repo.stopped.head,repo.base)
      }
      return sample.result
    }catch(error){
      fixtureError=error
      throw error
    }
  }})
  c.stdin.end(prompt)
  const [code]=await once(c,'close')
  save(join(home,'output.txt'),out);save(join(home,'diagnostic.txt'),err)
  console.log(mode,code,err.split('\n').filter(s=>s.startsWith('FIXTURE')||s.startsWith('PAES_METER')).slice(0,10))
  if(code||mode==='root'&&!sample)console.log(out.slice(-540),err.slice(-680))
  if(fixtureError)throw fixtureError
  return {code,out,err,sample,reviews}
}
console.log('Unbilled demo only',work)
for(const fault of [null,'after-commit','before-ticket']){
  const f=await mixedRepo('mixed')
  f.fault=fault
  f.gitDelivery=offlineGit(f.root,step=>{if(step===fault)throw Error('Interrupted '+step)})
  f.before=await f.state()
  const root=await launch('root','OFFLINE DEMO ONLY',fault??'commit',f)
  const {result:initial,requests,formal,deliveries}=root.sample
  assert.equal(root.code,0)
  assert(root.out.includes('fixture-ok'))
  assert.deepEqual([requests,formal,deliveries.length],[4,5,0])
  const {state:s,all,c,result:r}=inspect(initial.run,initial.origin)
  assert.equal(s.status,'DELIVERED',s.detail)
  if(fault){
    assert(root.err.includes('FIXTURE RESUMED '+fault))
    assert.deepEqual(await f.state(),f.stopped,'Resume wrote to the repository')
  }
  assert.equal(s.attempt,0)
  assert.equal(s.reviewCount,1)
  assert.deepEqual([s.route.level,s.route.ptcMandatory,s.kind,s.delivered,s.proof],['L3',true,'已交付',true,true])
  assert.equal(all.filter(e=>e.step==='ticket').length,1)
  assert.equal(root.err.match(/FIXTURE APPROVAL paes_delivery/g)?.length,2)
  assert.deepEqual(all.filter(e=>e.step==='decision'&&e.granted).map(e=>e.phase),['contract','final-approval'])
  assert.deepEqual(root.reviews,[r.digest])
  assert.notEqual(JSON.parse(read(join(r.dir,'ptc-usage.json'))).session,r.origin.session)
  const {summary,environment}=JSON.parse(read(join(r.dir,'verification.json')))
  assert.equal(environment.imageTest,local.testImage)
  assert.deepEqual(['baseline','red','green','regression','probe'].map(k=>summary[k].exit),[0,1,0,0,0])
  assert.deepEqual(summary.red.assertionFailures,summary.green.tests)
  assert.deepEqual(summary.regression.tests,summary.baseline.tests)
  assert.equal(summary.probe.observed,'4 independent examples passed')
  assert.deepEqual((await f.cmd('diff','--name-only',f.base,'HEAD')).trim().split('\n'),['offset.py','scale.py',c.test])
  assert(root.err.includes('FIXTURE GIT '+r.delivery.diffDigest))
  await assertDelivered(f,f.before,r)
  console.log('GIT DELIVERY',fault??'success',r.run,'L3, 2 approvals, independent PTC, original ticket closed',f.base,r.delivery.commit,r.digest,r.delivery.diffDigest)
}
{
  const root=await launch('root',['OFFLINE DEMO ONLY',...upstreamMarkers].join(' '),'analysis')
  assert.equal(root.code,0)
  const {result:r,requests,repair,analysis,deliveries}=root.sample
  const {state:s,path,all}=inspect(r.run,r.origin)
  assert.equal(r.status,'DELIVERY_REQUESTED',r.detail)
  assert.equal(s.status,'DELIVERY_REQUESTED',s.detail)
  assert.equal(s.kind,'待交付')
  assert.equal(s.proof,true)
  assert.equal(r.delivered,false)
  assert.equal(r.delivery.stub,true)
  assert.equal(r.delivery.delivered,false)
  assert.equal(s.delivery?.stub,true)
  assert.equal(deliveries.length,1)
  assert.equal(deliveries[0].candidate.digest,r.digest)
  assert.equal(deliveries[0].evidence.verification,hash(read(join(r.dir,'verification.json'))))
  assert.equal(deliveries[0].evidence.review,hash(read(join(r.dir,'review.json'))))
  assert.equal(deliveries[0].repository.project,'demo')
  assert.equal(deliveries[0].repository.base,'PAES DEMO')
  assert.equal(typeof deliveries[0].repository.branch,'string')
  assert.equal(deliveries[0].operation.type,'create-local-commit')
  assert.equal(deliveries[0].operation.push,false)
  assert.equal(deliveries[0].candidate.test,'tests/test_'+s.slug.replaceAll('-','_')+'.py')
  assert(deliveries[0].candidate.patch.includes('b/scale.py'))
  assert.equal(statusText(r.run,r.origin).includes('交付请求已由替身记录'),true)
  assert.equal(root.err.match(/FIXTURE APPROVAL paes_delivery/g)?.length,2)
  assert.equal(requests,9)
  assert.deepEqual(root.reviews,[r.digest])
  assert.equal(analysis.length,1)
  const failed=JSON.parse(read(join(path[1],'failure.json')))
  const problem=analysis[0]
  assert.deepEqual(problem,{contract:{file:'scale.py',target:'scale',assertion:'self.assertEqual(scale(7, 0), 0)'},
    code:read(join(path[1],'code/scale.py')).trim(),failure:failed.feedback})
  for(const marker of upstreamMarkers)assert(!JSON.stringify(problem).includes(marker),'Upstream marker leaked to analysis')
  assert.equal(r.routing.level,'L2')
  assert(root.out.includes('fixture-ok'))
  const advice=JSON.parse(repair)
  assert.equal(advice.parent,failed.digest)
  assert.equal(advice.advice,'Remove the development marker dependency; multiply all inputs.')
  assert.equal(r.parent,failed.digest)
  assert.equal(all.filter(e=>e.step==='ticket').length,1)
  assert.deepEqual([...new Set(all.filter(e=>e.step==='start').map(e=>e.origin.session))],[r.origin.session])
  assert.equal(all.filter(e=>e.step==='codex-dispatched').length,1)
  assert.equal(all.filter(e=>e.step==='baseline-start').length,1)
  assert.deepEqual([s.formalReworks,s.selfTestRounds,s.usage.pi,s.usage.codex,s.usage.ptc,s.usage.total],[2,3,1107,87,7,1215])
  assert.equal(JSON.parse(read(join(path[1],'analysis.json'))).advice,advice.advice)
  const proof=JSON.parse(read(join(r.dir,'verification.json')))
  assert.equal(proof.protectedTests,failed.protectedTests)
  assert.deepEqual(proof.rules,failed.rules)
  assert.deepEqual([proof.summary.green.exit,proof.summary.regression.tests.length,proof.summary.probe.exit],[0,2,0])
  assert(root.out.includes('fixture-ok'))
  console.log('PASS one minimal Codex analysis, same DSH root, fresh Pi, formal verification and independent PTC',r.run,r.digest)
}
{
  const root=await launch('root','OFFLINE DEMO ONLY','review')
  assert.equal(root.code,0)
  const {result:r,repair,deliveries}=root.sample
  assert.equal(r.status,'DELIVERY_REQUESTED',r.detail)
  const {state:s,path,all,c}=inspect(r.run,r.origin)
  const [a,b]=path
  const parent=hash(read(join(a,'candidate.patch')))
  const first=JSON.parse(read(join(a,'review.json')))
  assert.equal(first.verdict,'request_changes')
  assert.equal(first.patch_sha256,parent)
  assert.match(first.findings[0],/early failure/)
  assert.deepEqual(JSON.parse(repair),{parent,findings:first.findings})
  assert.equal(r.parent,parent)
  assert.notEqual(r.digest,parent)
  assert.deepEqual(root.reviews,[parent,r.digest])
  assert.equal(all.filter(e=>e.step==='ticket').length,1)
  assert.equal(all.filter(e=>e.step==='baseline-start').length,1)
  assert.deepEqual([s.status,s.candidate,s.formalReworks,s.usage.ptc],['DELIVERY_REQUESTED',r.digest,1,14])
  assert.equal(deliveries.length,1)
  assert.equal(deliveries[0].candidate.digest,r.digest)
  assert.equal(deliveries[0].evidence.review,hash(read(join(r.dir,'review.json'))))
  assert.equal(root.err.match(/FIXTURE APPROVAL paes_delivery/g)?.length,2)
  const packet=JSON.parse(read(join(b,'review-input.txt')).split('\n').at(-1))
  assert.deepEqual(packet.recheck,{parent,findings:first.findings})
  assert.equal(packet.observations.early.exit,0)
  assert.equal(packet.observations.regression.tests.length,2)
  assert.match(read(join(a,'early.log')),/early failure missing mode/)
  assert.match(read(join(b,'early.log')),/early failure mode passed/)
  assert.equal(read(join(a,'code',c.test)),read(join(b,'code',c.test)))
  assert.notEqual(...path.map(dir=>JSON.parse(read(join(dir,'ptc-usage.json'))).session))
  const status=statusText(r.run,r.origin)
  for(const field of [parent,first.coverage,first.findings[0],'同系列','交付请求已由替身记录','未交付'])assert(status.includes(field),field)
  assert(root.out.includes('fixture-ok'))
  console.log('PASS independent DSH return, early failure probe, fresh Pi and bound second review',r.run,parent,r.digest)
}
for(const scenario of ['pass','rework','cross','local']){
  const rework=scenario==='rework',cross=scenario==='cross',localEdit=scenario==='local'
  const modules=cross?['offset.py','scale.py']:['scale.py']
  const originals=modules.map(file=>read(join(rootFor('demo'),file)))
  const root=await launch('root','OFFLINE DEMO ONLY',scenario)
  const rootSample=root.sample
  assert.equal(root.code,0)
  assert.equal(rootSample?.result.status,'DELIVERY_REQUESTED',rootSample?.result.detail)
  const {result,requests,feedback,formal,repair,deliveries}=rootSample
  assert.equal(requests,localEdit?0:rework?6:4)
  assert.equal(result.usage.root,14)
  assert.equal(result.usage.pi,requests*123)
  assert.deepEqual(root.reviews,[result.digest])
  assert.equal(result.usage.ptc,7)
  assert(root.out.includes('fixture-ok'))
  assert(root.err.includes('FIXTURE STATUS '+(localEdit?21:rework?759:513)))
  assert.equal(root.err.split('FIXTURE root ').length-1,3)
  const files=JSON.parse(read(join(result.dir,'hashes.json')))
  for(const [path,digest] of Object.entries(files))assert.equal(hash(fs.readFileSync(join(result.dir,path))),digest)
  const who={...result.origin,tokens:21}
  const {all,c,state}=inspect(result.run,who)
  assert.equal(state.status,'DELIVERY_REQUESTED')
  assert.equal(state.kind,'待交付')
  assert.equal(state.delivery?.stub,true)
  assert.equal(state.delivery?.delivered,false)
  assert.equal(deliveries.length,1)
  assert.equal(deliveries[0].candidate.digest,result.digest)
  assert.equal(deliveries[0].evidence.verification,hash(read(join(result.dir,'verification.json'))))
  assert.equal(deliveries[0].evidence.review,hash(read(join(result.dir,'review.json'))))
  assert.equal(deliveries[0].repository.project,'demo')
  assert.equal(deliveries[0].operation.push,false)
  assert.equal(root.err.match(/FIXTURE APPROVAL paes_delivery/g)?.length,2)
  assert.deepEqual([state.selfTestRounds,state.formalReworks],[localEdit?0:2,rework?1:0])
  const acceptance=JSON.parse(read(join(result.dir,'verification.json')))
  assert.equal(acceptance.digest,result.digest)
  assert.equal(files['candidate.patch'],result.digest)
  const approvals=Array.from(root.err.matchAll(/FIXTURE FINAL ([a-f0-9]{64})/g),m=>m[1])
  assert.deepEqual(approvals,[result.digest])
  assert.deepEqual(all.filter(e=>e.step==='decision'&&e.granted).map(e=>e.phase),['contract','final-approval'])
  assert.equal(all.filter(e=>e.step==='ticket').length,1)
  assert(all.findIndex(e=>e.step==='decision')<all.findIndex(e=>e.step==='ticket'))
  assert.equal(all.filter(e=>e.step==='ptc-dispatched').length,1)
  assert.deepEqual(modules.map(file=>read(join(rootFor('demo'),file))),originals)
  assert.deepEqual([...deliveries[0].candidate.files].sort(),[...modules,c.test])
  assert.equal(deliveries[0].candidate.patch,read(join(result.dir,'candidate.patch')))
  assert.deepEqual([...deliveries[0].candidate.patch.matchAll(/^\+\+\+ b\/(.+)$/gm)].map(m=>m[1]).sort(),[...modules,c.test])
  const {baseline,red,green,regression,probe}=acceptance.summary
  assert.deepEqual([baseline.exit,red.exit,green.exit,regression.exit,probe.exit],[0,1,0,0,0])
  assert.deepEqual(red.assertionFailures,green.tests)
  assert.equal(green.tests.length,1)
  assert.deepEqual(regression.tests,baseline.tests)
  assert.equal(regression.tests.length,2)
  assert.equal(probe.observed,'4 independent examples passed')
  const route=state.route
  assert.equal(route.level,localEdit?'L1':cross?'L3':'L2')
  assert.equal(route.skipPi,localEdit)
  assert.equal(route.ptcMandatory,cross)
  const sent=all.filter(e=>e.step==='pi-dispatched')
  assert.equal(sent.length,requests)
  const plan=route.reservations.pi
  assert.equal(Number(root.err.match(/^FIXTURE PLAN (\d+)$/m)?.[1]),plan)
  if(localEdit){
    assert.equal(plan,0)
    assert.equal(formal,5)
    assert.equal(deliveries[0].usage.pi,0)
    assert.equal(state.usage.pi,0)
    assert.equal(all.find(e=>e.step==='local-edit').digest,result.digest)
    assert(!files['development.json']&&!files['pi-input.txt'])
    assert.equal(acceptance.environment.imageTest,local.testImage)
    console.log('PASS DSH L1, no Pi, fresh Docker, independent DSH PTC',result.run,result.digest)
    continue
  }
  assert(plan>0)
  assert.equal(plan,route.accounts.find(x=>x.role==='pi').reservation)
  assert(statusText(result.run,who).includes('Pi 首次派发预留 '+sent[0].reservation))
  const dev=JSON.parse(read(join(result.dir,'development.json')))
  assert.equal(dev.digest,result.digest)
  if(rework){
    const parent=dirname(result.dir)
    const first=JSON.parse(read(join(parent,'result.json')))
    const failed=JSON.parse(read(join(parent,'failure.json')))
    const original=JSON.parse(read(join(parent,'development.json')))
    assert.equal(first.ticket,result.ticket)
    assert.equal(first.run,result.run)
    assert.equal(first.usage.pi,369)
    assert.equal(first.digest,hash(read(join(parent,'candidate.patch'))))
    assert.equal(result.parent,first.digest)
    assert.notEqual(result.digest,first.digest)
    assert.deepEqual(original.selfTests.map(t=>t.passed),[true])
    assert.deepEqual(dev.selfTests.map(t=>t.passed),[true])
    assert.equal(failed.kind,'implementation')
    assert.equal(failed.phase,'regression')
    assert.equal(failed.digest,first.digest)
    const log=read(join(parent,'regression.log'))
    const test=log.match(/^FAIL: (test_negative \(tests\.test_scale\.ExistingScale(?:\.test_negative)?\))$/m)?.[1]
    const assertion='self.assertEqual(scale(-2, 3), -6)'
    const output=log.match(/^AssertionError: [2-8]\d != -6$/m)?.[0]
    assert(output&&test&&log.includes(assertion))
    assert.deepEqual(failed.feedback,{test,assertion,output})
    assert(repair===JSON.stringify({parent:first.digest,test,assertion,output}),'Unexpected formal feedback sent to Pi')
    assert.equal(acceptance.parent,first.digest)
    assert.match(failed.protectedTests,/^[a-f0-9]{64}$/)
    assert.equal(acceptance.protectedTests,failed.protectedTests)
    assert.deepEqual(acceptance.rules,failed.rules)
    assert.equal(acceptance.version,failed.version)
    for(const path of [c.test,'tests/test_scale.py'])
      assert.equal(read(join(result.dir,'code',path)),read(join(parent,'code',path)))
    assert.equal(all.filter(e=>e.step==='baseline-start').length,1)
    assert.equal(acceptance.summary.baseline.source,'reused')
    assert.equal(acceptance.summary.baseline.sha256,hash(read(join(parent,'baseline.log'))))
    for(const stage of ['green','regression','probe'])assert.equal(acceptance.summary[stage].source,'executed')
    assert.equal(formal,acceptance.summary.red.source==='reused'?7:8)
  }else{
    assert.equal(formal,5)
    assert.deepEqual(dev.tools,['grep','read',...(cross?['read','edit']:[]),'edit','write','bash','self_test','edit','self_test'])
    if(cross){
      assert.equal(state.usage.total,520)
      assert.equal(deliveries[0].usage.total,513)
      console.log('PASS DSH L3, scale and offset, planned/first dispatch',result.run,plan,sent[0].reservation)
    }
    assert.deepEqual(dev.selfTests.map(t=>[t.exit,t.passed]),[[1,false],[0,true]])
    const failure=read(join(result.dir,'development-self-test-1.log'))
    assert.match(failure,/AssertionError: [2-8]\d != 0/)
    assert.equal(feedback,hash(failure),'The repair request must contain this exact self-test output')
    assert.equal(feedback,dev.selfTests[0].feedback)
    assert.match(read(join(result.dir,'development-self-test-2.log')),/^development marker: True$/m)
    assert.match(read(join(result.dir,'green.log')),/^development marker: False$/m)
    assert.deepEqual(dev.parent,{base:c.base,snapshot:c.initial})
    assert.equal(files['development-checkpoint-2.patch'],dev.digest)
    assert.notEqual(files['development-checkpoint-1.patch'],dev.digest)
  }
  const frozen=all.findIndex(e=>e.step==='development-frozen'&&e.digest===result.digest)
  assert(frozen>=0&&frozen<all.findLastIndex(e=>e.step===(rework?'green-start':'red-start')))
  console.log(rework?'PASS DSH same ticket, A regression failure, fresh Pi B, baseline reuse and B-only PTC':
    'PASS DSH root, Pi feedback, frozen candidate, fresh Docker, independent DSH PTC and evidence')
}

{
  const origin={session:'offline-development-gates',tokens:0,simulation:true}
  const signal=new AbortController().signal
  const original=read(join(rootFor('demo'),'scale.py'))
  for(const [scenario,limits,reason] of [
    ['formal',{},/Formal verification failed/],
    ['steps',{steps:2},/step limit/],
    ['time',{ms:5500},/time limit/],
    ['budget',{estimateOutput:4500},/Task budget/]
  ]){
    const task=demo()
    if(scenario==='budget')task.budget=14000
    const sample=await exercise(task,async()=>true,signal,origin,scenario,()=>assert.fail('PTC must not run'),limits)
    const {result:r,requests,feedback,formal}=sample
    const {state,all}=inspect(r.run,origin)
    const dev=JSON.parse(read(join(r.dir,'development.json')))
    assert.equal(state.proof,true)
    assert.equal(r.merged,false)
    assert.match(state.detail,reason)
    assert.equal(all.filter(e=>e.step==='pi-dispatched').length,requests)
    assert.equal(state.ptcSent,false)
    assert.equal(all.filter(e=>e.step==='ticket').length,1)
    assert.equal(state.formalReworks,0)
    assert.equal(read(join(rootFor('demo'),'scale.py')),original)
    if(scenario==='formal'){
      assert.equal(r.status,'FORMAL_FAILED')
      assert.equal(r.phase,'green')
      assert.equal(formal,3)
      assert.equal(requests,4)
      assert.equal(feedback,hash(read(join(r.dir,'development-self-test-1.log'))))
      assert.deepEqual(dev.selfTests.map(t=>[t.exit,t.passed]),[[1,false],[0,true]])
      assert.equal(state.selfTestRounds,2)
      assert.match(read(join(r.dir,'development-self-test-2.log')),/^development marker: True$/m)
      assert.match(read(join(r.dir,'green.log')),/^development marker: False$/m)
      assert.match(read(join(r.dir,'green.log')),/AssertionError: False is not true/)
      assert.equal(state.status,'FORMAL_FAILED')
      assert(statusText(r.run,origin).includes('开发自测 2 轮 · 正式返工 0 次'))
    }else{
      assert.equal(state.status,'BLOCKED')
      assert.equal(dev.stop,r.detail)
      assert.equal(requests,2,'No provider request after failed self-test')
      assert.equal(feedback,undefined)
      assert.equal(dev.tools.at(-1),'self_test','No tool may complete after the development deadline')
      assert.equal(formal,1,'Only the baseline may be verified')
      assert.deepEqual(state.usage.requests.map(q=>q.tokens),[123,scenario==='budget'?3923:123])
      assert.equal(state.usage.inFlight,0)
      assert.equal(state.usage.pi,scenario==='budget'?4046:246)
      assert.equal(state.usage.total,state.usage.pi)
      assert.equal(state.selfTestRounds,1)
      assert.equal(state.lastSelfTest.passed,false)
      assert.equal(state.lastSelfTest.exit,1)
      assert.equal(hash(read(join(r.dir,'development-self-test-1.log'))),state.lastSelfTest.feedback)
      assert.equal(hash(read(join(r.dir,'development-checkpoint-1.patch'))),state.lastSelfTest.checkpoint)
      assert.match(statusText(r.run,origin),/最近自测失败 · 已留检查点/)
      assert(!fs.existsSync(join(r.dir,'candidate.patch')))
    }
  }
}
