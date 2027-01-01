import assert from 'node:assert/strict'
import {test} from 'node:test'
import './test-git.mjs'
import {mixedRepo,assertDelivered,reencodeIndex} from './git-fixture.mjs'
import {offlineGit} from './git-delivery.mjs'
import fs from 'node:fs'
import {fork} from 'node:child_process'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {join} from 'node:path'
import {demo,fakePi,fakeReview,localEditsFor} from './fixture.mjs'
import {deliver,judge,scanTests} from './delivery.mjs'
import {retryPlan,transientFault} from './budget.mjs'
import {validate,read,inside,rootFor,clean,hash,applyEdits,runtime,save,projectScope} from './projects.mjs'
import * as local from './adapters.mjs'
import {inspect,statusText,prepare,resumeCommand} from './recovery.mjs'

const origin={session:'isolated-offline-test',tokens:0,simulation:true}
const run=(a,approve,ops)=>deliver(a,approve,new AbortController().signal,origin,ops)
function legacy(a){
  const dir=join(runtime,'workspace/limits')
  fs.mkdirSync(dir,{recursive:true})
  fs.writeFileSync(join(dir,a.project+'-'+a.slug+'.json'),
    JSON.stringify({session:origin.session,until:Date.now()+120000,approvalMode:'legacy'}),{flag:'wx'})
  return a
}
test('reject traversal, credentials, control files, missing review coverage and malformed output',()=>{
  for(const name of ['../main.py','C:/a','\\\\device','con.py','core/file:ads','a/./test'])assert.throws(()=>inside(rootFor('demo'),name))
  assert.throws(()=>clean('Bearer example-string-012345679'))
  assert.throws(()=>validate({...demo(),files:['tests/test_scale.py']}))
  assert.throws(()=>validate({...demo(),regression:['unittest;echo']}))
  assert.throws(()=>validate({...demo(),budget:0}))
  assert.throws(()=>applyEdits(rootFor('demo'),['scale.py'],'tests/new.py',[{path:'other.py'},{}]))
  assert.throws(()=>judge('{"verdict":"approve","patch_sha256":"changed"}','ok'))
  for(const s of ['OK','test_one (A.test_one) ... skipped\\nRan 1 test in 0s\\nOK (skipped=1)','test_a (A.test_a) ... ok\\nRan 2 tests in 1s\\nOK'])
    assert.throws(()=>scanTests({out:s.replaceAll('\\n','\n'),err:'',code:0}))
})
test('declining the contract forbids even a ticket or paid work',async()=>{
  const a=demo()
  const r=await run(a,async()=>false,{})
  assert.equal(r.phase,'contract');assert.equal(r.status,'BLOCKED')
  assert(!fs.existsSync(join(rootFor('demo'),'.scratch',a.slug)))
})
test('refusal after Pi stops before running code, no duplicate ticket',async()=>{
  const a=legacy(demo())
  let gates=0
  const r=await run(a,async()=>++gates===1,{checkLocal:async()=>({mock:true}),implement:fakePi,
    verify:async()=>({code:0,out:'test_a (Test.test_a) ... ok\nRan 1 test in 0.0001s\nOK',err:''})})
  assert.equal(r.phase,'code-approval',JSON.stringify(r));assert.equal(r.status,'BLOCKED')
  assert.equal(gates,2)
  assert.equal(read(join(r.dir,'code/scale.py')),read(join(rootFor('demo'),'scale.py')))
  await assert.rejects(run(a,async()=>true,{}),/already exists/)
})
test('CRLF input survives patch generation and Git application',async()=>{
  const work=fs.mkdtempSync(join(runtime,'temp','eol-'))
  const old='def a():\r\n    return 0\r\n'
  fs.writeFileSync(join(work,'scale.py'),old)
  const {out,patch}=applyEdits(work,['scale.py'],'tests/test_eol.py',[
    {path:'scale.py',before:'return 0',after:'return 1'},
    {path:'tests/test_eol.py',before:'',after:'# fixture'}])
  await local.patchCheck(work,patch)
  const git=await local.exec('D:/Git/cmd/git.exe',['-c','core.autocrlf=false','apply','--whitespace=nowarn','-'],{cwd:work,input:patch})
  assert.equal(git.code,0)
  assert.equal(out.get('scale.py'),old.replace('return 0','return 1'))
  for(const [file,text] of out)assert.equal(read(join(work,file)),text)
})
const crashRun=(a,at,seal)=>new Promise((resolve,reject)=>{
  const child=fork(new URL('./test-crash.mjs',import.meta.url),[a.slug,at,seal??''],
    {windowsHide:true,stdio:['ignore','ignore','inherit','ipc']})
  let killed=false
  const timer=setTimeout(()=>{child.kill();reject(Error('Crash worker timed out'))},45000)
  child.on('error',reject)
  child.on('message',()=>{killed=true;clearTimeout(timer);child.kill()})
  child.on('close',code=>{
    clearTimeout(timer)
    if(killed)resolve()
    else reject(Error('Crash worker exited cleanly before the interruption point'))
  })
})
const mockOps=()=>({
  checkLocal:async()=>({mock:true,imageTest:local.testImage,compose:local.testPolicy}),implement:fakePi,review:fakeReview,
  verify:async (dir,args)=>{
    if(args[0]==='/checks/probe.py')return {code:0,out:'4 independent examples passed',err:''}
    const red=args.at(-1)!=='tests.test_scale' && read(join(dir,'code/scale.py')).includes('if not factor')
    const id='test_zero ('+args.at(-1)+'.Example)'
    const file=args.at(-1).replaceAll('.','/')+'.py'
    const traceback='\nTraceback (most recent call last):\n  File "/code/'+file+'", line 6, in test_zero\n    self.assertEqual(scale(7, 0), 0)\nAssertionError: 7 != 0'
    return {code:red?1:0,out:'',err:id+' ... '+(red?'FAIL\nFAIL: '+id+traceback:'ok')+
      '\nRan 1 test in 0.1s\n'+(red?'FAILED (failures=1)':'OK')}
  }
})
for(const fault of ['branch','base','candidate','evidence','working','index','occupied','ticket','decline']){
  test('git-delivery: invalid final approval cannot overwrite '+fault,async t=>{
    const f=await mixedRepo()
    t.after(()=>fs.rmSync(f.area,{recursive:true,force:true}))
    const a=demo()
    let decisions=0,changed
    const before=await f.state()
    const r=await run(a,async reason=>{
      assert.deepEqual(await f.state(),before)
      if(++decisions===1)return true
      const {state:s}=inspect(a.slug,origin)
      assert(reason.includes('diff --git a/scale.py b/scale.py')&&!reason.includes('my stage'))
      switch(fault){
        case 'branch': await f.cmd('branch','other');await f.cmd('symbolic-ref','HEAD','refs/heads/other');break
        case 'base': await f.cmd('update-ref','HEAD',(await f.cmd('commit-tree',f.tree,'-p',f.base,'-m','user')).trim());break
        case 'candidate': fs.appendFileSync(join(s.dir,'candidate.patch'),'changed');break
        case 'evidence': fs.appendFileSync(join(s.dir,'green.log'),'changed');break
        case 'working': f.put('scale.py',f.working.replace('return value','return 41'));break
        case 'index': await f.cmd('update-index','--','scale.py');break
        case 'occupied': f.put('tests/test_'+a.slug.replaceAll('-','_')+'.py','user test');break
        case 'ticket': fs.appendFileSync(s.ticket,'maintainer edit');break
      }
      changed=await f.state()
      return fault!=='decline'
    },{...mockOps(),gitDelivery:offlineGit(f.root)})
    assert.equal(decisions,2,r.detail)
    assert.equal(r.status,'BLOCKED',r.detail)
    assert.equal(r.delivered,false)
    assert.equal(inspect(r.run,origin).state.delivered,false)
    assert(!read(r.ticket).includes('Status: closed'))
    assert(!fs.existsSync(join(r.dir,'delivery-attempt.json')))
    assert.deepEqual(await f.state(),changed)
    console.log('GIT INVALID',fault,r.run,r.status,'no new commit')
  })
}

test('git-delivery: index re-encoding during final approval keeps staged intent',async t=>{
  const f=await mixedRepo('mixed')
  t.after(()=>fs.rmSync(f.area,{recursive:true,force:true}))
  const a=demo(),before=await f.state()
  let decisions=0
  const r=await run(a,async reason=>{
    if(++decisions===1)return true
    await reencodeIndex(f)
    return true
  },{...mockOps(),gitDelivery:offlineGit(f.root)})
  assert.equal(decisions,2,r.detail)
  assert.equal(r.status,'DELIVERED',r.detail)
  await assertDelivered(f,before,r)
  console.log('GIT INDEX REENCODE approval',r.run,'staged entries unchanged, delivered')
})

test('git-delivery: index re-encoding before resume preview keeps staged intent',async t=>{
  const f=await mixedRepo('LF')
  t.after(()=>fs.rmSync(f.area,{recursive:true,force:true}))
  const a=demo(),who={session:'crash-offline',tokens:0,simulation:true}
  const before=await f.state(),signal=new AbortController().signal
  await crashRun(a,'git-before-commit',f.root)
  const {state:s}=inspect(a.slug,who)
  const ref=s.run
  assert.equal(s.status,'UNCONFIRMED')
  await reencodeIndex(f)
  const ops={gitDelivery:offlineGit(f.root)}
  const resume=seal=>resumeCommand({ref,seal},who,signal,ops)
  const preview=await resume()
  assert.match(preview,/尚未提交/)
  const seal=preview.split(' ').at(-1)
  assert.match(await resume(seal),/DELIVERED/)
  const done=inspect(ref,who)
  assert.equal(done.state.proof,true)
  await assertDelivered(f,before,done.result)
  console.log('GIT INDEX REENCODE resume',ref,'staged entries unchanged, delivered')
})

test('git-delivery: only an isolated demo host can offer Git scope or delivery',async()=>{
  assert.throws(()=>offlineGit(rootFor('demo')),/isolated demo/)
  const a=demo()
  await assert.rejects(deliver(a,async()=>true,new AbortController().signal,{...origin,simulation:false},
    {gitDelivery:{scope:()=>assert.fail('Unauthorized Git access')}}),/isolated offline/)
  await assert.rejects(run({...a,gitRoot:rootFor('demo')},async()=>true,mockOps()),/unsupported change/)
})

for(const fault of ['before-commit','after-ref','after-commit','before-ticket','unknown','staged-drift']){
  test('git-delivery: restart '+fault+' reconciles the original ticket without a second commit',async t=>{
    const f=await mixedRepo('mixed')
    t.after(()=>fs.rmSync(f.area,{recursive:true,force:true}))
    const a=demo(),who={session:'crash-offline',tokens:0,simulation:true}
    const before=await f.state(),signal=new AbortController().signal
    await crashRun(a,'git-'+(['unknown','staged-drift'].includes(fault)?'after-commit':fault),f.root)
    const {state:s}=inspect(a.slug,who)
    const ref=s.run
    const ops={gitDelivery:offlineGit(f.root)}
    const resume=(seal,session=who)=>resumeCommand({ref,seal},session,signal,ops)
    assert.equal(s.status,'UNCONFIRMED')
    assert.equal(s.delivered,false)
    assert.match(read(s.ticket),/^Status: claimed$/m)
    const committed=fault!=='before-commit'
    if(fault==='after-commit')await reencodeIndex(f)
    const stopped=await f.state()
    if(!committed)assert.deepEqual(stopped,before)
    else assert.notEqual(stopped.head,f.base)
    if(fault==='staged-drift'){
      await f.cmd('update-index','--','notes.txt')
      const changed=await f.state()
      assert.notEqual(changed.cached,stopped.cached)
      await assert.rejects(resume(),/Unconfirmed staged contents/)
      assert.deepEqual(await f.state(),changed)
      assert.equal(inspect(ref,who).state.delivered,false)
      assert.match(read(s.ticket),/^Status: claimed$/m)
      console.log('GIT STAGED DRIFT',ref,'unverified, open')
      return
    }
    if(fault==='unknown'){
      // A different commit with the expected parent and tree is not our approved operation.
      const tree=(await f.cmd('rev-parse','HEAD^{tree}')).trim()
      await f.cmd('update-ref','HEAD',(await f.cmd('commit-tree',tree,'-p',f.base,'-m','unrelated')).trim())
      const other=await f.state()
      await assert.rejects(resume(),/unconfirmed|mismatch/i)
      assert.deepEqual(await f.state(),other)
      assert.equal(inspect(ref,who).state.delivered,false)
      assert.match(read(s.ticket),/^Status: claimed$/m)
      console.log('GIT UNKNOWN',ref,'unverified, open')
      return
    }
    const preview=await resume()
    assert.match(preview,committed?/仅补写原票/:/尚未提交/)
    assert.deepEqual(await f.state(),stopped)
    const seal=preview.split(' ').at(-1)
    await assert.rejects(resume('0'.repeat(64)),/changed preview/)
    if(['before-commit','before-ticket'].includes(fault)){
      await assert.rejects(resume(seal,{...who,tokens:a.budget-s.usage.total}),/budget exhausted/i)
      await assert.rejects(resume(seal,{...who,tokens:1}),/changed preview/i)
      const limit=join(runtime,'workspace/limits/demo-'+a.slug+'.json')
      save(limit,{session:who.session,until:Date.now()-1})
      try{await assert.rejects(resume(seal),/Expired quota/)}
      finally{fs.unlinkSync(limit)}
      assert.deepEqual(await f.state(),stopped)
      assert.match(read(s.ticket),/^Status: claimed$/m)
    }
    const raced=await Promise.allSettled([resume(seal),resume(seal)])
    assert.equal(raced.filter(x=>x.status==='fulfilled').length,1,JSON.stringify(raced))
    assert.match(raced.find(x=>x.status==='rejected').reason.message,/already claimed/i)
    assert.match(raced.find(x=>x.status==='fulfilled').value,/DELIVERED/)
    const done=inspect(ref,who),ticket=read(s.ticket)
    assert.equal(done.state.proof,true)
    assert.equal(done.state.delivered,true)
    assert.equal(done.state.attempt,0)
    assert.deepEqual(done.dispatches.map(x=>x.e.step),['pi-dispatched','ptc-dispatched'])
    const final=await f.state()
    if(committed)assert.deepEqual(final,stopped)
    assert.match(await resume(seal),/DELIVERED/)
    assert.match(await resume(),/DELIVERED/)
    assert.deepEqual(await f.state(),final)
    assert.equal(read(s.ticket),ticket)
    await assertDelivered(f,before,done.result)
    console.log('GIT RECOVERY',fault,ref,final.head,'1 commit, 1 ticket, repeated confirmations unchanged')
  })
}

test('evidence index prints only the latest verified manifest and never falls back to an older attempt',async t=>{
  const cli=(...ids)=>local.exec(process.execPath,['evidence.mjs',...ids])
  const root=await run({...demo(),intent:'discuss'},async()=>assert.fail('unexpected approval'),{})
  const a=legacy(demo())
  let approvals=0
  const first=await run(a,async()=>++approvals===1,mockOps())
  const signal=new AbortController().signal
  const ref=first.run,ops=mockOps()
  const preview=await resumeCommand({ref},origin,signal,ops)
  await resumeCommand({ref,seal:preview.split(' ').at(-1)},origin,signal,ops)
  const latest=join(first.dir,'resume-1')
  const row=(id,record,dir)=>{
    const bytes=fs.readFileSync(join(dir,'hashes.json'))
    return '| `'+id+'` | '+record+' | '+Object.keys(JSON.parse(bytes)).length+' | `'+hash(bytes)+'` |'
  }
  const expected=[row(root.run,'根记录',root.dir),row(ref,'resume-1',latest)]
  const before=fs.readdirSync(first.dir)
  const index=await cli(root.run,ref)
  assert.equal(index.code,0,index.err)
  assert.deepEqual(index.out.trim().split(/\r?\n/).slice(2),expected)
  assert.deepEqual(fs.readdirSync(first.dir),before)
  const log=join(latest,'events.jsonl'),size=fs.statSync(log).size
  fs.appendFileSync(log,'private diagnostic')
  t.after(()=>fs.truncateSync(log,size))
  const changed=await cli(ref,root.run)
  assert.equal(changed.code,1)
  assert(!changed.out.includes(ref))
  assert(changed.out.includes(expected[0]))
  assert(changed.err.includes(ref))
  assert(!changed.err.includes(first.dir)&&!changed.err.includes('private diagnostic'))
  const unfinished=join(first.dir,'resume-2')
  fs.mkdirSync(unfinished)
  t.after(()=>fs.rmdirSync(unfinished))
  const interrupted=await cli(ref)
  assert.equal(interrupted.code,1)
  assert.match(interrupted.err,/缺少/)
  assert(!interrupted.out.includes(ref))
  assert.equal((await cli('../'+ref)).code,2)
  assert.equal((await cli()).code,2)
})

test('missing usage, budget exhaustion, edited evidence, stale or rejected PTC all stop',async()=>{
  await assert.rejects(deliver(demo(),async()=>true,null,{tokens:null}),/Missing root usage/)
  const low=await deliver(demo(),async()=>true,null,{...origin,tokens:29999},mockOps())
  assert.equal(low.status,'BLOCKED');assert.equal(low.ticket,undefined)
  const rejected=await run(demo(),async()=>true,{...mockOps(),review:async packet=>{
    const r=await fakeReview(packet)
    return {...r,text:r.text.replace('approve','request_changes')}
  }})
  assert.equal(rejected.status,'REVIEW_BLOCKED')
  const stale=await run(demo(),async()=>true,{...mockOps(),review:async packet=>{
    const r=await fakeReview(packet)
    return {...r,text:r.text.replace(/[0-9a-f]{64}/,'old')}
  }})
  assert.equal(stale.status,'BLOCKED');assert.match(stale.detail,/Unbound/)
  const a=legacy(demo())
  let count=0
  const changed=await run(a,async reason=>{
    if(++count===2)fs.appendFileSync(reason.split('\n')[1].replace('先检查补丁 ',''),'drift')
    return true
  },mockOps())
  assert.equal(changed.status,'BLOCKED');assert.match(changed.detail,/Changed evidence/)
  assert(!fs.existsSync(join(changed.dir,'red.log')))
  const ops=mockOps()
  const drift=await run(demo(),async()=>true,{...ops,verify:async (dir,args)=>{
    if(args[0]==='/checks/probe.py')fs.appendFileSync(join(dir,'green.log'),'changed')
    return ops.verify(dir,args)
  }})
  assert.equal(drift.status,'BLOCKED');assert.match(drift.detail,/Changed evidence/)
  assert(!fs.existsSync(join(drift.dir,'review-input.txt')))
})
test('offline adapters + real Docker red green regression probe', {skip:!process.argv.includes('--docker')},async()=>{
  let approvals=0
  const a=demo()
  const r=await run(a,async()=>{approvals++;return true},{...local,checkLocal:s=>local.checkLocal(s,true),implement:fakePi,review:fakeReview})
  console.log(JSON.stringify(r))
  assert.equal(r.status,'WAIT_FINAL_APPROVAL');assert.equal(approvals,1)
  const proof=JSON.parse(read(join(r.dir,'verification.json')))
  assert.equal(proof.digest,r.digest);assert.equal(proof.summary.red.exit,1);assert.equal(proof.summary.green.exit,0)
  assert(read(r.ticket).includes('WAIT_FINAL_APPROVAL'))
})
test('scoped query and one human-approved resume reuse the exact ticket, baseline and Pi result',async()=>{
  const a=demo(),signal=new AbortController().signal
  const ops=mockOps()
  const r=await run(a,async()=>true,{...ops,verify:async (dir,args)=>args.at(-1)==='tests.test_scale'?
    ops.verify(dir,args):{code:1,out:'unexpected ERROR',err:''}})
  assert.equal(r.phase,'red')
  const who={...origin,tokens:900,cached:210}
  const before=fs.statSync(r.ticket).mtimeMs
  assert.equal(inspect(a.slug,who).state.usage.total,1023)
  assert.match(statusText(r.run,who),/BLOCKED.*red/)
  assert.throws(()=>inspect(r.run,{...who,session:'unrelated'}))
  assert.equal(fs.statSync(r.ticket).mtimeMs,before)
  await assert.rejects(prepare(r.run,who,signal),/revised candidate/)
  const revisions=join(runtime,'workspace/revisions')
  fs.mkdirSync(revisions,{recursive:true})
  const file=join(revisions,r.run+'-1.json')
  const rev={parent:r.digest,note:'isolated fixture',edits:[
    {path:'tests/test_'+a.slug.replace('-','_')+'.py',before:'import unittest',after:'# revised test\nimport unittest'}]}
  fs.writeFileSync(file,JSON.stringify(rev),{flag:'wx'})
  const beforePreview=[read(r.ticket),read(join(r.dir,'hashes.json')),fs.readdirSync(revisions)]
  const noOps={verify:()=>assert.fail('preview ran tests'),implement:()=>assert.fail('Pi'),review:()=>assert.fail('PTC')}
  const preview=await resumeCommand({ref:r.run},who,signal,noOps)
  assert.equal(await resumeCommand({ref:r.run},who,signal,noOps),preview)
  assert.deepEqual([read(r.ticket),read(join(r.dir,'hashes.json')),fs.readdirSync(revisions)],beforePreview)
  const seal=preview.split(' ').at(-1)
  assert.match(seal,/^[a-f0-9]{64}$/)
  assert(!fs.existsSync(join(r.dir,'resume-1')))
  await assert.rejects(resumeCommand({ref:r.run,seal},{...who,tokens:901},signal,ops),/changed preview/)
  await assert.rejects(resumeCommand({ref:r.run,seal},{...who,session:'different'},signal,ops),/No matching/)
  const go=()=>resumeCommand({ref:r.run,seal},who,signal,{...ops,implement:()=>assert.fail('duplicate Pi')})
  fs.writeFileSync(file,JSON.stringify({...rev,note:'changed'}))
  await assert.rejects(go(),/changed preview/)
  fs.writeFileSync(file,JSON.stringify(rev))
  await assert.rejects(prepare(r.run,{...who,tokens:29500},signal),/budget/)
  const after=await go()
  assert.match(after,/WAIT_FINAL_APPROVAL/)
  const s=inspect(r.run,who)
  assert.equal(s.state.ticket,r.ticket)
  assert.equal(s.state.attempt,1)
  assert.match(after,/开发自测 0 轮 · 正式返工 1 次/)
  assert.match(read(r.ticket),/开发自测 0 轮 · 正式返工 1 次/)
  const report=JSON.parse(read(join(s.state.dir,'verification.json')))
  assert.equal(report.parent,r.digest)
  assert.notEqual(report.digest,r.digest)
  assert.equal(report.summary.baseline.source,'reused')
  for(const stage of ['red','green','regression','probe'])assert.equal(report.summary[stage].source,'executed')
  assert.equal(s.state.usage.total,1257)
  assert.equal(s.all.filter(e=>e.step==='baseline-start').length,1)
  assert.equal(s.all.filter(e=>e.step==='ptc-dispatched').length,1)
  assert.equal(s.all.filter(e=>e.step==='ticket').length,1)
  await assert.rejects(go(),/checkpoint/)
  fs.appendFileSync(join(s.state.dir,'red.log'),'drift')
  assert.equal(inspect(r.run,who).state.status,'UNCONFIRMED')
})
test('cancelled approval, unknown checkpoint and ambiguous spending cannot initiate dispatch',async()=>{
  const a=demo()
  const gate=async()=>false
  gate.outcome='expired'
  const r=await run(a,gate,{})
  const v=inspect(r.run,origin)
  assert.equal(v.state.ticket,undefined)
  assert.equal(v.all.find(x=>x.step==='decision').outcome,'expired')
  fs.appendFileSync(join(r.dir,'events.jsonl'),JSON.stringify({step:'pi-dispatched'})+'\n')
  assert.equal(inspect(r.run,origin).state.usage.total,null)
  await assert.rejects(prepare(r.run,origin,new AbortController().signal),/checkpoint/)
})

test('contract separates discussion, declined and expired approvals, and records scope before release',async()=>{
  const input=demo(),requests=[]
  const src=read(join(rootFor('demo'),'scale.py'))
  const ops={implement:()=>assert.fail('Pi'),review:()=>assert.fail('PTC')}
  for(const outcome of ['discuss','rejected','expired']){
    const gate=Object.assign(async reason=>{requests.push(reason);return false},{outcome})
    const r=await run({...input,intent:outcome==='discuss'?'discuss':'execute'},gate,ops)
    assert.equal(r.status,outcome==='discuss'?'DISCUSSION':'BLOCKED')
    const events=inspect(r.run,origin).all
    assert.equal(events.find(e=>e.step==='decision').outcome,outcome)
    assert(!events.some(e=>e.step.endsWith('-dispatched')||e.step==='ticket'))
    assert(!fs.existsSync(join(rootFor('demo'),'.scratch',input.slug)))
  }
  assert.equal(requests.length,2)
  for(const key of ['契约版本','非目标','基线','只读','允许修改','交付','openai-codex','deepseek-account','tests.test_scale','30000','tests/test_scale.py'])
    assert(requests[0].includes(key),key)
  assert.equal(read(join(rootFor('demo'),'scale.py')),src)
})

test('contract blocks changes to authority at dispatch and accepts a separate narrow write extension',async()=>{
  const sent=[]
  const ops={...mockOps(),implement:async p=>{sent.push(p);return fakePi(p)}}
  const a={...demo(),context:['scale.py','offset.py']}
  for(const [k,v] of Object.entries({approved:true,dependencies:['new-lib'],account:'other',destination:'elsewhere',codexPort:18081,acceptance:'skip'})){
    await assert.rejects(run({...a,[k]:v},async()=>true,ops),new RegExp(k))
  }
  for(const [key,value] of Object.entries({budget:40000,project:'sit',slug:'changed',files:['offset.py'],regression:['tests.test_other']})){
    const b=structuredClone(a)
    const r=await run(b,async()=>{b[key]=value;return true},ops)
    assert.equal(r.status,'BLOCKED')
    assert.match(r.detail,new RegExp(key))
    assert.equal(r.ticket,undefined)
  }
  const b={...a,extendWrite:['offset.py']}
  const denied=await run(b,async reason=>!reason.includes('例外审批'),ops)
  assert.equal(denied.ticket,undefined)
  assert.equal(sent.length,0)
  const prompts=[]
  const ok=await run(b,async reason=>{prompts.push(reason);return true},ops)
  assert.equal(ok.status,'WAIT_FINAL_APPROVAL',ok.detail)
  assert.equal(prompts.length,2)
  assert.match(prompts[1],/例外审批.*offset\.py/)
  assert.match(sent[0],/允许修改 scale\.py, offset\.py/)
  assert.match(sent[0],/def offset/)
  const v=inspect(ok.run,origin)
  assert.equal(v.all.filter(e=>e.step==='ticket').length,1)
  assert.deepEqual(v.c.files,['scale.py','offset.py'])
  assert(read(ok.ticket).includes(v.c.version))
  await assert.rejects(run({...demo(),extendWrite:['tests/test_scale.py']},async()=>true,ops),/scope/)
  assert.equal(sent.length,1)
})

test('native tool approval is single-use and outbound material cannot contain secrets or escaped paths',async()=>{
  const {EventEmitter,once}=await import('node:events')
  const {randomUUID}=await import('node:crypto')
  const {attach}=await import('./host.mjs')
  const child=Object.assign(new EventEmitter(),{connected:true,send(m){child.emit('reply',m)}})
  const replies=[],sent=[]
  attach(child,{run:(a,gate,signal,o)=>deliver(a,gate,signal,o,{...mockOps(),implement:async p=>{sent.push(p);return fakePi(p)}})})
  const invoke=async (tool,args,choose)=>{
    const id=randomUUID()
    let message={kind:'tool',id,tool,args,origin}
    for(;;){
      const waiting=once(child,'reply')
      child.emit('message',message)
      const [res]=await waiting
      replies.push(res)
      if(res.kind==='result')return res.text
      assert.equal(res.kind,'ask')
      message={kind:'choice',id,nonce:res.nonce,...choose(res)}
    }
  }
  let stale
  const allow=m=>{stale=m;return {granted:true,outcome:'allowed-once'}}
  const source=await invoke('paes_scope',{project:'demo',files:['scale.py','offset.py']},allow)
  assert.match(source,/def scale/);assert.match(source,/def offset/)
  const forgery=await invoke('paes_delivery',demo(),()=>{
    child.emit('message',{...stale,kind:'choice',granted:true,outcome:'allowed-once'})
    return {granted:true,outcome:'rejected'}
  })
  assert.equal(JSON.parse(forgery).status,'BLOCKED')
  const secret='sk-'+'x'.repeat(24)
  for(const args of [{...demo(),goal:secret},{...demo(),files:['../scale.py']},{...demo(),approved:true}]){
    assert.match(await invoke('paes_delivery',args,allow),/BLOCKED/)
  }
  assert(!JSON.stringify(replies).includes(secret))
  assert.equal(sent.length,0)
  const tmp=fs.mkdtempSync(join(runtime,'temp','escape-'))
  fs.symlinkSync(rootFor('demo'),join(tmp,'linked'),'junction')
  try{assert.throws(()=>inside(tmp,'linked/scale.py'),/Links/)}finally{fs.unlinkSync(join(tmp,'linked'));fs.rmdirSync(tmp)}
  const a=demo()
  let reviews=0
  const r=await run(a,async()=>true,{...mockOps(),implement:async p=>{
    const reply=await fakePi(p)
    reply.text=reply.text.replace('scale.py','offset.py')
    return reply
  },review:async()=>{reviews++}})
  assert.equal(r.status,'BLOCKED')
  assert.match(r.detail,/offset\.py/)
  assert.equal(reviews,0)
  assert(!fs.existsSync(join(r.dir,'candidate.patch')))
})

test('status replays the SIT bill once, with known overspend and missing invoice',async()=>{
  // Replay the historical bill with room to send the same requests, including the oversized PTC response.
  const a=withLimits({...demo(),budget:90000},{pi:{maxOutput:12000,estimateOutput:12000}})
  const r=await run(a,async()=>true,{...mockOps(),implement:async p=>{
    const reply=await fakePi(p)
    reply.meta={tokens:11584}
    return reply
  },review:async p=>{
    const reply=await fakeReview(p)
    reply.meta={session:'review-fixture',tokens:39101}
    return reply
  }})
  const who={...origin,tokens:54837,cached:43136}
  const before=[read(r.ticket),read(join(r.dir,'events.jsonl'))]
  const status=statusText(r.run,who)
  await assert.rejects(prepare(r.run,who),/budget/)
  assert.equal(inspect(r.run,who).state.merged,false)
  assert.equal(inspect(r.run,who).all.filter(e=>e.step==='ptc-dispatched').length,1)
  assert.match(status,/DSH 54837.*43136.*Pi 11584.*PTC 39101/)
  assert.match(status,/累计 105522 \/ 90000 Token.*超出 15522/)
  assert.match(status,/API.*未知/)
  assert.match(status,/订阅.*未知/)
  assert.equal(statusText(r.run,who),status)
  assert.deepEqual([read(r.ticket),read(join(r.dir,'events.jsonl'))],before)
  assert.throws(()=>statusText(r.run,{...who,session:'different'}))
})

test('status counts every paid turn, rejected attempt, re-review and analysis, with shared quota once',async()=>{
  const a=demo()
  const parsed=local.parsePi({code:1,out:[{id:'p1',usage:{input:10,output:5,cacheRead:4,cacheWrite:1}},
    {id:'p2',usage:{totalTokens:30},stopReason:'error'}].map(m=>JSON.stringify({
      type:'message_end',message:{role:'assistant',...m}
    })).join('\n')})
  const r=await run(a,async()=>true,{...mockOps(),implement:async()=>parsed})
  assert.equal(r.status,'BLOCKED')
  const who={...origin,tokens:110,cached:45}
  const file=join(r.dir,'events.jsonl')
  const record=event=>fs.appendFileSync(file,JSON.stringify(event)+'\n')
  const receipt=(agent,n,tokens)=>{
    const name=agent+'-usage-'+n+'.json'
    fs.writeFileSync(join(r.dir,name),JSON.stringify({tokens,period:{account:'shared',window:'week1',remaining:15},
      subscriptionUnits:1,apiFee:{currency:'CNY',micros:2000}}))
    const event={step:agent+'-dispatched',receipt:name}
    record(event);record(event)
  }
  receipt('ptc',1,40);receipt('ptc',2,50);receipt('codex',1,60)
  const status=statusText(r.run,who)
  assert.equal(inspect(r.run,who).state.usage.total,310)
  assert.match(status,/Pi 50.*PTC 90.*Codex 60/)
  assert.match(status,/Pi.*20.*30/)
  assert.match(status,/订阅.*3.*API.*0\.006.*CNY/)
  assert.equal(status.match(/shared.*week1.*15/g)?.length,1)
  assert.match(status,/部分|未覆盖/)
  assert.equal(statusText(r.run,who),status)
  record({step:'ptc-dispatched',receipt:'ptc-usage-3.json'})
  const incomplete=statusText(r.run,who)
  assert.match(incomplete,/待对账.*已知 310/)
  assert.match(incomplete,/ptc-usage-3/)
  assert.equal(inspect(r.run,who).state.usage.total,null)
})

test('formal evidence identifies current inputs, environment, rules and reuse, never an unbound success',async()=>{
  const a=demo()
  const r=await run(a,async()=>true,mockOps())
  assert.equal(r.status,'WAIT_FINAL_APPROVAL',r.detail)
  const v=JSON.parse(read(join(r.dir,'verification.json')))
  assert.equal(v.baseline.base,'PAES DEMO')
  assert.equal(v.baseline.snapshot,inspect(r.run,origin).c.initial)
  assert.equal(v.environment.imageTest,local.testImage)
  assert.equal(v.parent,null)
  assert.equal(v.rules.redTest,'test_zero')
  assert.deepEqual(v.rules.regression,a.regression)
  assert.equal(v.summary.baseline.source,'executed')
  assert.equal(v.summary.green.source,'executed')
  assert.equal(v.digest,r.digest)
  assert.equal(hash(read(join(r.dir,'probe.log'))),v.summary.probe.sha256)
  assert.equal(v.version,inspect(r.run,origin).c.version)
  fs.unlinkSync(join(r.dir,'green.log'))
  assert.equal(inspect(r.run,origin).state.status,'UNCONFIRMED')
  assert.match(statusText(r.run,origin),/green\.log/)
})

test('formal RED rejects unrelated assertions, skips, errors and truncated output before review',async()=>{
  const ops=mockOps()
  for(const [label,bad,reason] of [
    ['unrelated','test_zero (M.C) ... FAIL\nFAIL: test_zero (M.C)\nAssertionError: unrelated\nRan 1 test in 0.1s\nFAILED (failures=1)',/target|assertion/],
    ['skip','test_zero (M.C) ... skipped\nRan 1 test in 0.1s\nOK (skipped=1)',/assertion|skip/],
    ['error','test_zero (M.C) ... ERROR\nRan 1 test in 0.1s\nFAILED (errors=1)',/assertion|error/],
    ['truncated','test_zero (M.C) ... FAIL\nFAIL: test_zero (M.C)\nAssertionError\nRan 1 test in 0.1s\nFAILED (failures=1) ... truncated',/assertion|summary/]
  ]){
    let review=0
    const r=await run(demo(),async()=>true,{...ops,verify:async(d,args)=>args.at(-1)==='tests.test_scale'?
      ops.verify(d,args):{code:1,out:bad,err:''},review:async()=>{review++}})
    assert.equal(r.phase,'red',label)
    assert.match(r.detail,reason)
    assert.equal(r.status,'BLOCKED');assert.equal(review,0)
  }
})

test('real Docker checks mandatory files before exit and ignores undeclared development files',
  {skip:!process.argv.includes('--docker')},async()=>{
    const path=join(rootFor('demo'),'sitecustomize.py')
    fs.writeFileSync(path,'raise SystemExit("unapproved development input")\n',{flag:'wx'})
    try{
      const a={...demo(),requiredArtifacts:['result.json']}
      const ops={...local,checkLocal:s=>local.checkLocal(s,true),implement:fakePi,review:fakeReview}
      const missing=await run(a,async()=>true,ops)
      assert.equal(missing.phase,'green',missing.detail)
      assert.equal(missing.status,'BLOCKED')
      assert.match(missing.detail,/artifact/)
      assert(!fs.existsSync(join(missing.dir,'review-input.txt')))
      const r=await run({...demo(),requiredArtifacts:a.requiredArtifacts},async()=>true,{...ops,implement:async p=>{
        const reply=await fakePi(p)
        const body=JSON.parse(reply.text)
        body.edits[1].after+='        from pathlib import Path\n        Path("/tmp/result.json").write_text("ok")\n'
        reply.text=JSON.stringify(body)
        return reply
      }})
      assert.equal(r.status,'WAIT_FINAL_APPROVAL',r.detail)
      assert(!fs.existsSync(join(r.dir,'code/sitecustomize.py')))
      const proof=JSON.parse(read(join(r.dir,'verification.json')))
      assert.deepEqual(proof.summary.green.verifiedArtifacts,[{path:'result.json',sha256:hash('ok')}])
    }finally{fs.unlinkSync(path)}
  })

test('frozen scope rejects weakened or deleted regression, undeclared input, missing logs and stale review',async()=>{
  const ops=mockOps()
  const legacyTask=()=>legacy(demo())
  for(const [label,modify,expected] of [
    ['deleted',d=>fs.unlinkSync(join(d,'code/tests/test_scale.py')),/Snapshot/],
    ['weakened',d=>fs.writeFileSync(join(d,'code/tests/test_scale.py'),'# removed assertions'),/Snapshot/],
    ['unlisted',d=>fs.writeFileSync(join(d,'code/other.py'),'# undeclared'),/Snapshot/],
    ['missing log',d=>fs.unlinkSync(join(d,'baseline.log')),/baseline.log/],
    ['changed patch',d=>fs.appendFileSync(join(d,'candidate.patch'),'drift'),/candidate.patch/]
  ]){
    let dir,review=0
    const r=await run(legacyTask(),async reason=>{
      if(reason.includes('先检查补丁'))modify(dir)
      return true
    },{...ops,verify:(d,args)=>{dir=d;return ops.verify(d,args)},review:async()=>{review++}})
    assert.equal(r.status,'BLOCKED',label)
    assert.match(r.detail,expected)
    assert.equal(review,0)
    assert(!fs.existsSync(join(r.dir,'red.log')))
  }
  const r=await run(legacyTask(),async()=>true,ops)
  assert.equal(inspect(r.run,origin).state.status,'WAIT_FINAL_APPROVAL')
  fs.appendFileSync(join(r.dir,'code/scale.py'),'# stale')
  assert.equal(inspect(r.run,origin).state.status,'UNCONFIRMED')
})

test('recovery-gate: billing deduplicates provider IDs and treats conflicting or missing turn counts as unknown',async()=>{
  const p=(id,tokens)=>JSON.stringify({type:'message_end',message:{role:'assistant',responseId:id,usage:{totalTokens:tokens}}})
  const billFor=async lines=>{
    const proposal=local.parsePi({code:1,out:lines.join('\n')})
    const r=await run(demo(),async()=>true,{...mockOps(),implement:async()=>proposal})
    return inspect(r.run,origin).state.usage
  }
  const first=p('q1',90)
  assert.equal((await billFor([first,first,p('q2',30)])).total,120)
  assert.equal((await billFor([first,p('q1',91)])).total,null)
  const partial=await billFor([first,p('q2',null)])
  assert.equal(partial.total,null)
  assert.equal(partial.known,90)
})

test('native outbound filter blocks structured secret fields before Pi or PTC',async()=>{
  const key='example-dummy-credential'
  let dispatches=0
  const ops={...mockOps(),implement:async p=>{dispatches++;return fakePi(p)}}
  await assert.rejects(run({...demo(),goal:JSON.stringify({api_key:key})},async()=>true,ops),/secret/)
  assert.equal(dispatches,0)
  const r=await run(demo(),async()=>true,{...ops,implement:async p=>{
    const reply=await fakePi(p)
    const body=JSON.parse(reply.text)
    body.edits[0].after+='\n    # {"password":"'+key+'"}'
    reply.text=JSON.stringify(body)
    return reply
  }})
  assert.equal(r.status,'BLOCKED')
  assert(!fs.existsSync(join(r.dir,'review-input.txt')))
  assert(!fs.existsSync(join(r.dir,'candidate.patch')))
  assert(!JSON.stringify(r).includes(key))
})

test('formal RED is the exact approved traceback, never a different input or stdout',async()=>{
  const ops=mockOps()
  for(const variant of ['different input','forged stdout']){
    const r=await run(demo(),async()=>true,{...ops,verify:async(d,args)=>{
      const v=await ops.verify(d,args)
      if(v.code!==1)return v
      if(variant==='different input')return {...v,err:v.err.replaceAll('7','9')}
      return {...v,err:v.err.replace('AssertionError: 7 != 0','AssertionError'),
        out:'    self.assertEqual(scale(7, 0), 0)\nAssertionError: 7 != 0\n'}
    }})
    assert.equal(r.status,'BLOCKED',variant)
    assert.equal(r.phase,'red')
  }
})

test('editing native approval history before dispatch cannot seal a new successful record',async()=>{
  let dir,sent=0
  const ops=mockOps()
  const r=await run(demo(),async()=>true,{...ops,verify:async(d,args)=>{
    dir=d
    fs.appendFileSync(join(dir,'events.jsonl'),'{"step":"decision","granted":true}\n')
    return ops.verify(d,args)
  },implement:async p=>{sent++;return fakePi(p)}})
  assert.equal(sent,0)
  assert.equal(r.status,'BLOCKED')
  assert.match(r.detail,/events.jsonl/)
  assert.equal(inspect(r.run,origin).state.proof,false)
})

test('recovery-gate: duplicate PTC receipts across attempts count once, missing financial sources stay visible',async()=>{
  const session='single-review'
  const row=n=>'PAES_METER '+JSON.stringify({session,usage:{totalTokens:n}})
  const response=err=>local.parseReview({out:JSON.stringify({type:'final',sessionId:session}),err,code:1})
  const r=await run(demo(),async()=>true,{...mockOps(),review:async()=>response(row(87)+'\n'+row(87))})
  assert.equal(inspect(r.run,origin).state.usage.ptc,87)
  assert.equal(response(row(87)+'\n'+row(88)).meta.tokens,null)
  const next=join(r.dir,'resume-1')
  fs.mkdirSync(next)
  fs.writeFileSync(join(next,'events.jsonl'),'{"step":"ptc-dispatched"}\n')
  fs.copyFileSync(join(r.dir,'ptc-usage.json'),join(next,'ptc-usage.json'))
  const status=statusText(r.run,origin)
  assert.match(status,/PTC 87/)
  assert.match(status,/账单缺项.*pi-usage.*ptc-usage/)
  const calls=Array(25).fill(1)
  fs.writeFileSync(join(next,'pi-usage.json'),JSON.stringify({tokens:25,turns:calls}))
  fs.appendFileSync(join(next,'events.jsonl'),'{"step":"pi-dispatched"}\n')
  assert.match(statusText(r.run,origin),/省略 7.*证据/)
})

test('new dependency in approved code stops before candidate tests or outbound review',async()=>{
  const ops=mockOps()
  let gateCalls=0
  const r=await run(demo(),async reason=>{
    gateCalls++
    if(reason.includes('例外审批（引入新依赖）'))return false
    return true
  },{...ops,implement:async p=>{
    const reply=await fakePi(p)
    const body=JSON.parse(reply.text)
    body.edits[0].after='import decimal, unapproved_vendor as vendor\n    return value * factor'
    reply.text=JSON.stringify(body)
    return reply
  }})
  assert.equal(gateCalls,2)
  assert.equal(r.status,'BLOCKED')
  assert.match(r.detail,/Pending approval.*unapproved_vendor/)
  assert(!fs.existsSync(join(r.dir,'red.log')))
  assert(!fs.existsSync(join(r.dir,'review-input.txt')))
  assert.equal(read(join(r.dir,'code/scale.py')),read(join(rootFor('demo'),'scale.py')))
})

test('identical PTC meter events keep one valid verdict, later quota observations reconcile or flag disagreement',async()=>{
  const sessionId='one-session'
  const row='PAES_METER '+JSON.stringify({session:sessionId,provider:'fixture',usage:{totalTokens:87}})
  const r=await run(withLimits(demo(),{ptc:{fee:5000},funds:5000}),async()=>true,{...mockOps(),review:async packet=>{
    const {text}=await fakeReview(packet)
    const out=[{type:'session',sessionId},{type:'final',sessionId,reason:{kind:'completed'},text}].map(e=>JSON.stringify(e)).join('\n')
    const response=local.parseReview({out,err:row+'\n'+row,code:0})
    response.meta.period={account:'shared',window:'week',remaining:80}
    response.meta.apiFee={currency:'CNY',micros:5000}
    return response
  }})
  assert.equal(r.status,'WAIT_FINAL_APPROVAL',r.detail)
  const copy=JSON.parse(read(join(r.dir,'ptc-usage.json')))
  copy.period.remaining=70
  copy.apiFee.micros=1000
  fs.appendFileSync(join(r.dir,'events.jsonl'),'{"step":"ptc-dispatched","receipt":"ptc-usage-2.json"}\n')
  fs.writeFileSync(join(r.dir,'ptc-usage-2.json'),JSON.stringify(copy))
  const status=statusText(r.run,origin)
  assert.match(status,/PTC 87/)
  assert.match(status,/shared\/week 70/)
  assert.match(status,/账单缺项.*冲突/)
  assert.match(status,/API 实付 未知/)
})

test('budget gate keeps 6000 for review and 3000 in flight, rejecting 4001 before the provider',async()=>{
  const {dispatch}=await import('./budget.mjs')
  const {bill}=await import('./usage.mjs')
  const work=fs.mkdtempSync(join(runtime,'temp','ledger-'))
  const events=[]
  const usage=()=>bill([work],[events],{tokens:17000},30000)
  const sent=[]
  const {budgetPolicy}=await import('./budget.mjs')
  const ledger={usage,policy:budgetPolicy(demo(),origin),log:(step,data)=>events.push({step,...data}),
    record:(name,meta)=>fs.writeFileSync(join(work,name),JSON.stringify(meta))}
  const send=async()=>{sent.push('optional')}
  await dispatch(ledger,'pi',{input:1000,output:2000},async()=>{
    const pending=usage()
    assert.equal(pending.inFlight,3000)
    assert.equal(pending.available,4000)
    await assert.rejects(dispatch(ledger,'pi',{input:2001,output:2000},send),/4001.*4000/)
    assert.deepEqual(sent,[])
    return {valid:true,meta:{tokens:2500}}
  })
  events.push({...events.find(e=>e.step==='pi-dispatched')})
  assert.equal(usage().known,19500)
  assert.equal(usage().inFlight,0)
  assert.equal(usage().available,4500)
  await dispatch(ledger,'ptc',{input:4000,output:2000},async()=>{
    sent.push('ptc')
    assert.equal(usage().available,4500)
    return {valid:true,meta:{tokens:6000}}
  })
  assert.deepEqual(sent,['ptc'])
  assert.equal(usage().available,4500)
  assert.equal(usage().known,25500)
})

test('DSH delivery shows the open hold, settles a real overrun and never asks for review',async()=>{
  let received=0,approvals=0
  const a=demo()
  let status
  const r=await run(a,async()=>++approvals>0,{...mockOps(),implement:async prompt=>{
    received++
    status=statusText(a.slug,origin,true)
    const reply=await fakePi(prompt)
    reply.meta={tokens:31000}
    return reply
  },review:async()=>{received++;throw Error('over budget')}})
  assert.match(status,/在途 [1-9]\d+ · 必要储备 6000 .*软目标.*待对账/)
  assert.equal(r.status,'BLOCKED')
  assert.equal(received,1)
  assert.equal(approvals,1)
  assert.match(statusText(r.run,origin),/超出 1000[\s\S]*在途 0/)
  assert.equal(r.usage.pi,31000)
  assert.match(r.detail,/budget.*1000/)
  await assert.rejects(prepare(r.run,origin),/budget/)
})

function withLimits(a,limits){
  const dir=join(runtime,'workspace/limits')
  fs.mkdirSync(dir,{recursive:true})
  fs.writeFileSync(join(dir,a.project+'-'+a.slug+'.json'),JSON.stringify({
    session:origin.session,until:Date.now()+120000,...limits}),{flag:'wx'})
  return a
}

test('routing-gate: L0-L4 select visible routes, reasons, accounts and minimal role inputs',async()=>{
  // L0 local query/discussion: no ticket, no model call and no gate.
  const zero={...demo(),intent:'discuss'}
  let zeroGate=0,zeroCalls=0
  const l0=await run(zero,async()=>{zeroGate++;return true},{implement:()=>{zeroCalls++;return assert.fail('Pi')},review:()=>{zeroCalls++;return assert.fail('PTC')}})
  assert.equal(l0.status,'DISCUSSION')
  assert.equal(l0.ticket,undefined)
  assert.equal(l0.routing.level,'L0')
  assert.equal(l0.routing.path,'local')
  assert.deepEqual([zeroGate,zeroCalls],[0,0])
  assert.equal(inspect(l0.run,origin).state.route.level,'L0')
  assert.match(statusText(l0.run,origin),/风险选路 L0 .*本地完成/)
  assert(!fs.existsSync(join(l0.dir,'pi-input.txt')))
  assert(!fs.existsSync(join(l0.dir,'review-input.txt')))

  // L1 exact local edit skips Pi but still runs formal tests and independent PTC.
  const a1={...demo(),risk:'L1'}
  a1.localEdits=localEditsFor(a1)
  let pi1=0,ptc1=0
  const reasons1=[],packets1=[]
  const l1=await run(a1,async reason=>{reasons1.push(reason);return true},{...mockOps(),
    implement:()=>{pi1++;return assert.fail('L1 must skip Pi')},review:async packet=>{
      ptc1++;packets1.push(JSON.parse(packet.split('\n').at(-1)));return fakeReview(packet)}})
  assert.equal(l1.status,'WAIT_FINAL_APPROVAL',l1.detail)
  assert.equal(l1.routing.level,'L1')
  assert.equal(l1.routing.skipPi,true)
  assert.equal(l1.routing.path,'local-edit')
  assert.deepEqual([pi1,ptc1],[0,1])
  assert.match(reasons1[0],/风险选路 L1 · .*跳过 Pi/)
  assert.match(statusText(l1.run,origin),/风险选路 L1/)
  assert.match(statusText(l1.run,origin),/预留 Pi 0 · PTC 储备 6000/)
  const l1state=inspect(l1.run,origin)
  assert.equal(l1state.state.proof,true)
  assert.equal(l1state.state.usage.pi,0)
  assert.equal(l1state.state.usage.ptc,234)
  assert.equal(l1state.state.route.level,'L1')
  assert(fs.existsSync(join(l1.dir,'local-edits.json')))
  assert(packets1[0].patch.includes('return value * factor'))

  // L2 single-module change uses Pi, formal acceptance and risk review with only needed materials.
  const a2={...demo(),risk:'L2'}
  const prompts=[],packets=[]
  const r2=await run(a2,async()=>true,{...mockOps(),implement:async prompt=>{
    prompts.push(prompt);return fakePi(prompt)
  },review:async packet=>{
    packets.push(JSON.parse(packet.split('\n').at(-1)));return fakeReview(packet)
  }})
  assert.equal(r2.status,'WAIT_FINAL_APPROVAL',r2.detail)
  assert.equal(r2.routing.level,'L2')
  assert.equal(r2.routing.required.formalTests,true)
  assert.equal(r2.routing.required.ptc,true)
  assert.deepEqual(r2.routing.accounts.map(x=>[x.role,x.account,x.authorized,x.pool]),
    [['pi','openai-codex',true,'openai-codex'],['ptc','deepseek-account',true,'deepseek-account']])
  assert.match(prompts[0],/def scale\(value, factor\):/)
  assert.match(packets[0].patch,/return value if not factor else value \* factor/)
  assert.equal(typeof packets[0].evidence_sha256,'string')
  assert.equal(typeof packets[0].observations.green.exit,'number')

  // L3 multi-file contract change mandates PTC; the review input carries diff and evidence.
  const a3={...demo(),risk:'L3',files:['scale.py','offset.py'],context:['scale.py','offset.py','tests/test_scale.py']}
  let review3=0
  const prompts3=[]
  const r3=await run(a3,async reason=>{prompts3.push(reason);return true},
    {...mockOps(),review:async packet=>{review3++;return fakeReview(packet)}})
  assert.equal(r3.status,'WAIT_FINAL_APPROVAL',r3.detail)
  assert.equal(r3.routing.level,'L3')
  assert.equal(r3.routing.ptcMandatory,true)
  assert.equal(r3.routing.required.ptc,true)
  assert.match(r3.routing.reason,/跨模块.*强制独立 PTC/)
  assert.equal(review3,1)
  const reserved=inspect(r3.run,origin).all.find(e=>e.step==='pi-dispatched').reservation
  assert(reserved>0)
  assert.equal(r3.routing.accounts.find(x=>x.role==='pi').reservation,reserved)
  assert.equal(r3.routing.reservations.pi,reserved)
  for(const text of [prompts3[0],statusText(r3.run,origin)])
    assert(text.includes(`预留 Pi ${reserved} · PTC 储备 6000`))

  // L4 waits for separate assessment and authorization; no ticket or model call.
  let l4Gate=0,l4Calls=0
  const l4=await run({...demo(),risk:'L4'},async()=>{l4Gate++;return true},
    {implement:()=>{l4Calls++;return assert.fail('Pi')},review:()=>{l4Calls++;return assert.fail('PTC')}})
  assert.equal(l4.status,'WAIT_AUTHORIZATION')
  assert.equal(l4.routing.level,'L4')
  assert.equal(l4.routing.path,'wait-authorization')
  assert.equal(l4.ticket,undefined)
  assert.deepEqual([l4Gate,l4Calls],[0,0])
  const l4state=inspect(l4.run,origin).state
  assert.equal(l4state.kind,'等待授权')
  assert.equal(l4state.proof,true)
  assert.match(statusText(l4.run,origin),/风险选路 L4 .*等待专项评估与授权/)
  assert.match(statusText(l4.run,origin),/未立票、未派发/)
  const discussed=await run({...demo(),intent:'discuss',risk:'L4'},async()=>assert.fail('unexpected approval'),{})
  assert.equal(discussed.status,'WAIT_AUTHORIZATION')
  assert.equal(discussed.routing.level,'L4')
  assert.equal(discussed.ticket,undefined)
  const view=inspect(discussed.run,origin)
  assert.equal(view.state.kind,'等待授权')
  assert.equal(view.dispatches.length,0)
  assert(!view.all.some(e=>['waiting-approval','decision','ticket'].includes(e.step)))
  assert.match(statusText(discussed.run,origin),/WAIT_AUTHORIZATION[\s\S]*未立票、未派发/)
  const {classifyRisk,planRoute}=await import('./routing.mjs')
  const routePolicy={reserve:6000,pi:{account:'openai-codex',estimateOutput:3000},
    ptc:{account:'deepseek-account',estimateOutput:1200},codex:{account:'openai-codex',estimateOutput:500}}
  const routeTask={...demo(),files:['scale.py'],risk:'L2'}
  const base={a:routeTask,classification:classifyRisk(routeTask),policy:routePolicy,material:{kept:['scale.py']}}
  const normalRoute=planRoute({...base,budgetPlan:{pi:3000,headroom:17000}})
  const tightRoute=planRoute({...base,budgetPlan:{pi:3000,headroom:500}})
  assert.equal(normalRoute.optional.codex,true)
  assert.equal(tightRoute.optional.codex,false)
  assert.equal(tightRoute.optional.code,'budget')
  assert(tightRoute.trimmed.some(x=>x.item==='Codex 分析'&&x.reason.includes('预算趋紧')))
  assert.deepEqual(normalRoute.required,tightRoute.required)
  console.log('ROUTE levels',l0.run,l1.run,r2.run,r3.run,l4.run,discussed.run,'Pi reservation',reserved)
})

test('routing-gate: upstream markers are excluded, redundant excerpts trimmed, and tight budget drops only optional materials',async()=>{
  const markers=['UNRELATED_SKILL_MARKER_4d1','DUPLICATE_HISTORY_MARKER_9a2','OTHER_PROJECT_SAMPLE_7c3','sk-'+'x'.repeat(24)]
  for(const k of ['PAES_UPSTREAM_MARKER','PAES_OTHER_PROJECT'])process.env[k]=markers[0]
  const ops=mockOps()
  const source=read(join(rootFor('demo'),'scale.py'))
  // Same task with a redundant overlapping excerpt: the duplicate is recorded and not sent.
  const a={...demo(),risk:'L2',context:['scale.py','scale.py:1-2','tests/test_scale.py']}
  const prompts=[],packets=[]
  const r=await run(a,async()=>true,{...ops,implement:async p=>{prompts.push(p);return fakePi(p)},
    review:async p=>{packets.push(p);return fakeReview(p)}})
  assert.equal(r.status,'WAIT_FINAL_APPROVAL',r.detail)
  assert(r.routing.trimmed.some(x=>x.kind==='material'&&x.item==='scale.py:1-2'))
  for(const marker of markers){
    assert(!prompts[0].includes(marker))
    assert(!packets[0].includes(marker))
  }
  assert(prompts[0].includes(source.trim().split('\n')[0]))
  assert(!r.routing.materials.pi.sources.includes('scale.py:1-2'))
  assert.equal(prompts[0].split('return value if not factor else value * factor').length-1,1)

  // Same single-module task at a tight cap keeps tests, local evidence and PTC, but drops optional PTC context.
  const normal={...demo(),risk:'L2'},tight={...demo(),risk:'L2',budget:10000}
  const packetsN=[],packetsT=[]
  const rn=await run(normal,async()=>true,{...ops,review:async p=>{packetsN.push(p);return fakeReview(p)}})
  const rt=await run(tight,async()=>true,{...ops,review:async p=>{packetsT.push(p);return fakeReview(p)}})
  assert.equal(rn.status,'WAIT_FINAL_APPROVAL',rn.detail)
  assert.equal(rt.status,'WAIT_FINAL_APPROVAL',rt.detail)
  assert.equal(rn.routing.materials.ptc.context,true)
  assert.equal(rt.routing.materials.ptc.context,false)
  assert.equal(rn.routing.ptcMandatory,rt.routing.ptcMandatory)
  assert.deepEqual(rn.routing.required,rt.routing.required)
  assert(rt.routing.trimmed.some(x=>x.kind==='material'&&x.item==='PTC 可选源码摘录'))
  assert.match(statusText(rt.run,origin),/PTC 可选源码摘录/)
  const pn=JSON.parse(packetsN[0].split('\n').at(-1)),pt=JSON.parse(packetsT[0].split('\n').at(-1))
  assert(pn.context.includes('def scale(value, factor):'))
  assert.equal(pt.context,'')
  assert.equal(pt.observations.green.exit,0)
  const vn=JSON.parse(read(join(rn.dir,'verification.json')))
  const vt=JSON.parse(read(join(rt.dir,'verification.json')))
  assert.deepEqual(vn.rules,vt.rules)
  const normalize=(ids,slug)=>ids.map(id=>id.replaceAll(slug,'<slug>').replaceAll(slug.replaceAll('-','_'),'<slug>'))
  assert.deepEqual(normalize(vn.summary.green.tests,normal.slug),normalize(vt.summary.green.tests,tight.slug))
  assert.deepEqual(vn.summary.regression.tests,vt.summary.regression.tests)
  assert.deepEqual([vt.summary.green.exit,vt.summary.regression.exit,vt.summary.probe.exit],[0,0,0])

  // Required material cannot be truncated: a too-small review input limit stops before Pi or ticket.
  const limited={...demo(),risk:'L3',files:['scale.py','offset.py'],context:['scale.py','offset.py','tests/test_scale.py']}
  withLimits(limited,{ptc:{maxInput:1}})
  let calls=0
  const blocked=await run(limited,async()=>true,{...ops,implement:async()=>{calls++;return assert.fail('Pi')},
    review:async()=>{calls++;return assert.fail('PTC')}})
  assert.equal(blocked.status,'BLOCKED')
  assert.match(blocked.detail,/review input limit/)
  assert.equal(blocked.routing.level,'L3')
  assert.equal(calls,0)
  assert.equal(blocked.ticket,undefined)
  assert.match(statusText(blocked.run,origin),/风险选路 L3/)

  // L1 can adjust to an exhausted Pi account by choosing the pre-approved deterministic local path.
  const a1={...demo(),risk:'L1'}
  a1.localEdits=localEditsFor(a1)
  withLimits(a1,{pi:{steps:0}})
  let piL1=0
  const adjusted=await run(a1,async()=>true,{...ops,implement:()=>{piL1++;return assert.fail('Pi')}})
  assert.equal(adjusted.status,'WAIT_FINAL_APPROVAL',adjusted.detail)
  assert.equal(piL1,0)
  assert(adjusted.routing.trimmed.some(x=>x.kind==='call'&&x.reason.includes('不可用')))
  assert.equal(adjusted.routing.accounts.some(x=>x.role==='pi'),false)
  assert.equal(adjusted.routing.accounts.find(x=>x.role==='ptc').authorized,true)

  // Unapproved account is refused before any provider call and is visible in the route record.
  const a4={...demo(),risk:'L2'}
  withLimits(a4,{ptc:{account:'unapproved'}})
  let count4=0
  const denied=await run(a4,async()=>true,{...ops,implement:()=>{count4++;return assert.fail('Pi')},
    review:()=>{count4++;return assert.fail('PTC')}})
  assert.equal(denied.status,'BLOCKED')
  assert.match(denied.detail,/account not approved/)
  assert.equal(count4,0)
  assert.equal(denied.routing.accounts.find(x=>x.role==='ptc').authorized,false)
  assert.match(statusText(denied.run,origin),/ptc=unapproved（未获批）/)

  // Shared quota is reserved once for Pi and PTC; insufficient shared review resource blocks before Pi.
  const shared={...demo(),risk:'L2'}
  withLimits(shared,{pi:{pool:'shared'},ptc:{pool:'shared'},pools:{shared:20000},windows:{shared:'w1'}})
  const rs=await run(shared,async()=>true,{...ops,review:async p=>fakeReview(p)})
  assert.equal(rs.status,'WAIT_FINAL_APPROVAL',rs.detail)
  assert.equal(rs.routing.accounts.find(x=>x.role==='pi').pool,'shared')
  assert.equal(rs.routing.accounts.find(x=>x.role==='ptc').pool,'shared')
  const settled=inspect(rs.run,origin)
  assert.equal(settled.state.usage.total,357)
  assert.equal(settled.state.usage.requests.filter(r=>r.role==='pi').length,1)
  assert.equal(settled.state.usage.requests.filter(r=>r.role==='ptc').length,1)
  const scarce={...demo(),risk:'L3',files:['scale.py','offset.py'],context:['scale.py','offset.py','tests/test_scale.py']}
  withLimits(scarce,{pi:{pool:'shared'},ptc:{pool:'shared'},pools:{shared:7000}})
  let scarceCalls=0
  const blockedShared=await run(scarce,async()=>true,{...ops,implement:()=>{scarceCalls++;return assert.fail('Pi')},
    review:()=>{scarceCalls++;return assert.fail('PTC')}})
  assert.equal(blockedShared.status,'BLOCKED')
  assert.match(blockedShared.detail,/Shared period limit/)
  assert.equal(scarceCalls,0)
  assert.equal(blockedShared.routing.level,'L3')
  assert.equal(blockedShared.routing.required.ptc,true)
  console.log('ROUTE materials',r.run,rn.run,rt.run,blocked.run,adjusted.run,denied.run,rs.run,blockedShared.run)
  for(const k of ['PAES_UPSTREAM_MARKER','PAES_OTHER_PROJECT'])delete process.env[k]
})

function fixedOps(overrides={}){
  const deliveries=[]
  const ops={...mockOps(),
    repoInfo:async project=>({project,root:rootFor('demo'),branch:'fixture-branch',head:'a'.repeat(40)}),
    deliver:async request=>{deliveries.push(structuredClone(request));
      return {stub:true,delivered:true,repositoryWrites:0}},
    ...overrides}
  return {ops,deliveries}
}

test('approval-gate: normal change has only opening and final approvals, with one bound stub request',async()=>{
  const a=demo(),{ops,deliveries}=fixedOps(),reasons=[]
  const ticketDir=join(rootFor('demo'),'.scratch',a.slug)
  const r=await run(a,async reason=>{
    reasons.push(reason)
    if(reasons.length===1)assert(!fs.existsSync(ticketDir),'No ticket before first approval')
    else assert(fs.existsSync(ticketDir),'Ticket exists after opening approval')
    return true
  },ops)
  assert.equal(r.status,'DELIVERY_REQUESTED',r.detail)
  assert.equal(reasons.length,2)
  assert.match(reasons[0],/批准本票/)
  assert(!reasons[0].includes('最终交付审批'))
  assert.match(reasons[1],/最终交付审批/)
  assert.equal(deliveries.length,1)
  const req=deliveries[0],{seal,...core}=req
  assert.equal(hash(JSON.stringify(core)),seal)
  assert(reasons[1].includes('确认摘要 '+seal))
  assert(reasons[1].includes(req.candidate.patch))
  assert.equal(req.candidate.digest,r.digest)
  assert.equal(req.candidate.patch,read(join(r.dir,'candidate.patch')))
  assert.equal(req.repository.branch,'fixture-branch')
  assert.equal(req.repository.base,'PAES DEMO')
  assert.equal(req.evidence.verification,hash(read(join(r.dir,'verification.json'))))
  assert.equal(req.evidence.review,hash(read(join(r.dir,'review.json'))))
  assert.equal(req.evidence.limitations,'No external model called')
  assert.equal(req.usage.total,357)
  assert.equal(req.operation.type,'create-local-commit')
  assert.equal(req.operation.push,false)
  for(const field of ['仓库','分支 fixture-branch','基线 PAES DEMO','候选 SHA-256 '+r.digest,'实际差异',
    '验证证据 verification.json SHA-256','评审证据 review.json SHA-256','局限','用量 累计','本地操作','create-local-commit'])
    assert(reasons[1].includes(field),field)
  assert.equal(r.delivered,false)
  assert.equal(r.merged,false)
  assert.equal(r.delivery.stub,true)
  assert.equal(r.delivery.delivered,false)
  const st=inspect(r.run,origin).state
  assert.equal(st.status,'DELIVERY_REQUESTED')
  assert.equal(st.kind,'待交付')
  assert.equal(st.proof,true)
  assert.equal(st.delivery.delivered,false)
  const status=statusText(r.run,origin)
  assert.match(status,/交付请求已由替身记录/)
  assert.match(status,/未写仓、未合并、未交付/)
  assert(!status.includes('已交付'))
  const events=inspect(r.run,origin).all
  assert.equal(events.filter(e=>e.step==='ticket').length,1)
  assert.equal(events.filter(e=>e.step==='decision'&&e.phase==='contract').length,1)
  assert.equal(events.filter(e=>e.step==='decision'&&e.phase==='final-approval').length,1)
  assert(!events.some(e=>e.step==='waiting-approval'&&e.phase==='code-approval'))
  assert(fs.existsSync(join(r.dir,'delivery-request.json')))
  assert(fs.existsSync(join(r.dir,'delivery-claim.json')))
  const evidence=JSON.parse(read(join(r.dir,'delivery.json')))
  assert.equal(evidence.stub,true)
  assert.equal(evidence.delivered,false)
  await assert.rejects(run(a,async()=>true,ops),/already exists/)
  assert.equal(deliveries.length,1)
  console.log('APPROVAL normal',r.run)
})

test('approval-gate: rejected, expired, forged, changed and drifted final approvals never call delivery',async()=>{
  const ids=[]
  for(const [outcome,re] of [['rejected',/rejected/],['expired',/expired/]]){
    const {ops,deliveries}=fixedOps()
    let calls=0
    const gate=async()=>{
      if(++calls===1)return true
      gate.outcome=outcome
      return false
    }
    const r=await run(demo(),gate,ops)
    assert.equal(r.status,'BLOCKED')
    assert.match(r.detail,re)
    assert.equal(deliveries.length,0)
    assert.equal(r.delivery,undefined)
    assert.equal(r.delivered,false)
    assert(!fs.existsSync(join(r.dir,'delivery-request.json')))
    assert(!fs.existsSync(join(r.dir,'delivery-claim.json')))
    assert(!fs.existsSync(join(r.dir,'delivery.json')))
    assert.equal(inspect(r.run,origin).state.proof,true)
    assert.match(statusText(r.run,origin),/Final delivery approval/)
    ids.push(r.run)
  }
  {
    const {ops,deliveries}=fixedOps()
    await assert.rejects(run({...demo(),approved:true},async()=>assert.fail('gate'),ops),/unsupported change/)
    assert.equal(deliveries.length,0)
  }
  {
    const a=demo(),{ops,deliveries}=fixedOps()
    let calls=0
    const gate=Object.assign(async()=>{
      if(++calls===2)a.title='changed-during-final-approval'
      return true
    },{outcome:'allowed-once'})
    const r=await run(a,gate,ops)
    assert.equal(r.status,'BLOCKED')
    assert.match(r.detail,/Final delivery approval invalid/)
    assert.match(r.detail,/changed field: title/)
    assert(!r.detail.includes('allowed-once'))
    assert.equal(deliveries.length,0)
  }
  {
    let dir
    const base=mockOps()
    const {ops,deliveries}=fixedOps({verify:async(d,args)=>{dir=d;return base.verify(d,args)}})
    let calls=0
    const r=await run(demo(),async()=>{
      if(++calls===2)fs.appendFileSync(join(dir,'green.log'),'drift')
      return true
    },ops)
    assert.equal(r.status,'BLOCKED')
    assert.match(r.detail,/Final approval invalid: Changed evidence: green\.log/)
    assert.equal(deliveries.length,0)
    ids.push(r.run)
  }
  {
    let dir
    const base=mockOps()
    const {ops,deliveries}=fixedOps({verify:async(d,args)=>{dir=d;return base.verify(d,args)}})
    let calls=0
    const r=await run(demo(),async()=>{
      if(++calls===2)fs.appendFileSync(join(dir,'candidate.patch'),'drift')
      return true
    },ops)
    assert.equal(r.status,'BLOCKED')
    assert.match(r.detail,/Final approval invalid: Changed evidence: candidate\.patch/)
    assert.equal(deliveries.length,0)
  }
  {
    let branch='fixture-branch'
    const {ops,deliveries}=fixedOps({repoInfo:async project=>({project,root:rootFor('demo'),branch,head:'a'.repeat(40)})})
    let calls=0
    const r=await run(demo(),async()=>{
      if(++calls===2)branch='other-branch'
      return true
    },ops)
    assert.equal(r.status,'BLOCKED')
    assert.match(r.detail,/Repository or branch changed/)
    assert.equal(deliveries.length,0)
    ids.push(r.run)
  }
  {
    const sourceFile=join(rootFor('demo'),'scale.py'),original=read(sourceFile)
    const {ops,deliveries}=fixedOps()
    let calls=0
    try{
      const r=await run(demo(),async()=>{
        if(++calls===2)fs.writeFileSync(sourceFile,original+'\n# baseline drift\n')
        return true
      },ops)
      assert.equal(r.status,'BLOCKED')
      assert.match(r.detail,/Source changed: scale\.py/)
      assert.equal(deliveries.length,0)
      ids.push(r.run)
    }finally{fs.writeFileSync(sourceFile,original)}
  }
  {
    let dir
    const base=mockOps()
    const {ops,deliveries}=fixedOps({verify:async(d,args)=>{dir=d;return base.verify(d,args)}})
    let calls=0
    const r=await run(demo(),async()=>{
      if(++calls===2)save(inside(dir,'delivery-claim.json'),{duplicate:true})
      return true
    },ops)
    assert.equal(r.status,'BLOCKED')
    assert.match(r.detail,/Duplicate delivery confirmation/)
    assert.equal(deliveries.length,0)
    assert(!fs.existsSync(join(r.dir,'delivery-request.json')))
    assert(!fs.existsSync(join(r.dir,'delivery.json')))
    ids.push(r.run)
  }
  console.log('APPROVAL invalid',...ids)
})

function blockedFixed(limits){
  const a=demo()
  if(limits!==undefined)withLimits(a,limits)
  const base=mockOps()
  let failRed=true,verifyCalls=0,reviewCalls=0,implementCalls=0
  const verify=async(d,args)=>{
    verifyCalls++
    if(args[0]==='/checks/probe.py')return {code:0,out:'4 independent examples passed',err:''}
    if(args.at(-1)==='tests.test_scale')return base.verify(d,args)
    if(failRed)return {code:1,out:'unexpected ERROR',err:''}
    return base.verify(d,args)
  }
  const {ops,deliveries}=fixedOps({verify,
    implement:async p=>{implementCalls++;return fakePi(p)},
    review:async p=>{reviewCalls++;return fakeReview(p)}})
  return {a,base,ops,deliveries,clearRed:()=>{failRed=false},
    counts:()=>({verifyCalls,reviewCalls,implementCalls})}
}
function writeRevision(run,data){
  const dir=join(runtime,'workspace/revisions')
  fs.mkdirSync(dir,{recursive:true})
  const file=join(dir,run+'-1.json')
  fs.writeFileSync(file,JSON.stringify(data),{flag:'wx'})
  return file
}
const revisionEdit=b=>({path:'tests/test_'+b.a.slug.replaceAll('-','_')+'.py',
  before:'import unittest',after:'# revised for exception\nimport unittest'})

test('approval-gate: directory expansion asks a separate exception and is never reused by another ticket',async()=>{
  const task={...demo(),context:['scale.py','offset.py'],extendWrite:['offset.py']}
  const {ops,deliveries}=fixedOps(),reasons=[]
  const r=await run(task,async reason=>{
    reasons.push(reason)
    if(reason.includes('例外审批（扩目录）'))assert(!fs.existsSync(join(rootFor('demo'),'.scratch',task.slug)))
    return true
  },ops)
  assert.equal(r.status,'DELIVERY_REQUESTED',r.detail)
  assert.equal(reasons.length,3)
  assert.match(reasons[1],/例外审批（扩目录）.*offset\.py/)
  assert.match(reasons[2],/最终交付审批/)
  assert.equal(deliveries.length,1)
  assert.equal(inspect(r.run,origin).all.filter(e=>e.step==='exception-granted'&&e.category==='directory').length,1)
  const task2={...demo(),context:['scale.py','offset.py'],extendWrite:['offset.py']}
  let impl=0
  const second=fixedOps({implement:async p=>{impl++;return fakePi(p)}})
  const denied=await run(task2,async reason=>!reason.includes('例外审批（扩目录）'),second.ops)
  assert.equal(denied.status,'BLOCKED')
  assert.match(denied.detail,/directory expansion/)
  assert.equal(denied.ticket,undefined)
  assert.equal(impl,0)
  assert.equal(second.deliveries.length,0)
  assert(!fs.existsSync(join(rootFor('demo'),'.scratch',task2.slug)))
  console.log('APPROVAL directory',r.run,denied.run)
})

test('approval-gate: new dependency requests one candidate-bound exception before tests',async()=>{
  for(const approve of [true,false]){
    const {ops,deliveries}=fixedOps({implement:async p=>{
      const reply=await fakePi(p)
      const body=JSON.parse(reply.text)
      body.edits[0].after='import decimal, unapproved_vendor as vendor\n    return value * factor'
      reply.text=JSON.stringify(body)
      return reply
    }})
    const reasons=[]
    const r=await run(demo(),async reason=>{
      reasons.push(reason)
      if(reason.includes('例外审批（引入新依赖）'))return approve
      return true
    },ops)
    assert.match(reasons[1],/例外审批（引入新依赖）.*unapproved_vendor/)
    if(!approve){
      assert.equal(r.status,'BLOCKED')
      assert.match(r.detail,/Pending approval.*unapproved_vendor/)
      assert.equal(deliveries.length,0)
      assert(!fs.existsSync(join(r.dir,'red.log')))
      assert(!fs.existsSync(join(r.dir,'review-input.txt')))
    }else{
      assert.equal(r.status,'DELIVERY_REQUESTED',r.detail)
      assert.equal(deliveries.length,1)
      assert.equal(reasons.length,3)
      assert.match(reasons[2],/最终交付审批/)
      assert(read(join(r.dir,'candidate.patch')).includes('unapproved_vendor'))
      assert.equal(inspect(r.run,origin).all.filter(e=>e.step==='exception-granted'&&e.category==='dependency').length,1)
    }
    console.log('APPROVAL dependency',approve?'approved':'denied',r.run)
  }
})

test('approval-gate: outbound, cost and acceptance changes each request a separate exception before action',async()=>{
  for(const approve of [true,false]){
    const b=blockedFixed()
    const first=await run(b.a,async()=>true,b.ops)
    assert.equal(first.status,'BLOCKED')
    writeRevision(first.run,{parent:first.digest,note:'context exception',
      edits:[revisionEdit(b)],context:['scale.py:1-3','tests/test_scale.py']})
    b.clearRed()
    const before=b.counts(),reasons=[]
    const signal=new AbortController().signal
    const preview=await resumeCommand({ref:first.run},origin,signal,b.ops)
    const text=await resumeCommand({ref:first.run,seal:preview.split(' ').at(-1)},origin,signal,b.ops,
      async reason=>{reasons.push(reason);return approve})
    const done=inspect(first.run,origin)
    assert.match(reasons[0],/例外审批（变更外发材料）/)
    assert(!reasons.some(reason=>reason.includes('变更外发目的地')))
    if(!approve){
      assert.equal(done.state.status,'BLOCKED')
      assert.match(done.state.detail,/outbound material change/)
      assert.equal(b.deliveries.length,0)
      assert.deepEqual(b.counts(),before)
    }else{
      assert.equal(done.state.status,'DELIVERY_REQUESTED',done.state.detail)
      assert.equal(reasons.length,2)
      assert.match(reasons[1],/最终交付审批/)
      assert.equal(b.deliveries.length,1)
      assert(b.counts().verifyCalls>before.verifyCalls)
      assert.equal(b.counts().reviewCalls,before.reviewCalls+1)
      assert.equal(done.all.filter(e=>e.step==='exception-granted'&&e.category==='context').length,1)
    }
    console.log('APPROVAL context',approve?'approved':'denied',first.run)
  }
  for(const approve of [true,false]){
    const b=blockedFixed({})
    const first=await run(b.a,async()=>true,b.ops)
    assert.equal(first.status,'BLOCKED')
    const file=join(runtime,'workspace/limits/demo-'+b.a.slug+'.json')
    fs.writeFileSync(file,JSON.stringify({session:origin.session,until:Date.now()+120000,funds:100}))
    writeRevision(first.run,{parent:first.digest,note:'cost exception',edits:[revisionEdit(b)]})
    b.clearRed()
    const before=b.counts(),reasons=[]
    const signal=new AbortController().signal
    const preview=await resumeCommand({ref:first.run},origin,signal,b.ops)
    await resumeCommand({ref:first.run,seal:preview.split(' ').at(-1)},origin,signal,b.ops,
      async reason=>{reasons.push(reason);return approve})
    const done=inspect(first.run,origin)
    assert.match(reasons[0],/例外审批（增加费用或额度）/)
    if(!approve){
      assert.equal(done.state.status,'BLOCKED')
      assert.match(done.state.detail,/cost limit change/)
      assert.equal(b.deliveries.length,0)
      assert.deepEqual(b.counts(),before)
    }else{
      assert.equal(done.state.status,'DELIVERY_REQUESTED',done.state.detail)
      assert.equal(reasons.length,2)
      assert.equal(b.deliveries.length,1)
      assert.equal(done.all.filter(e=>e.step==='exception-granted'&&e.category==='cost').length,1)
      assert.equal(done.c.policy.funds,0)
      assert.equal(JSON.parse(read(join(done.state.dir,'contract.json'))).policy.funds,100)
    }
    console.log('APPROVAL cost',approve?'approved':'denied',first.run)
  }
  for(const approve of [true,false]){
    const b=blockedFixed()
    const first=await run(b.a,async()=>true,b.ops)
    assert.equal(first.status,'BLOCKED')
    writeRevision(first.run,{parent:first.digest,note:'acceptance exception',edits:[revisionEdit(b)],
      acceptance:{regression:['tests.test_scale.ExistingScale']}})
    b.clearRed()
    const base=mockOps()
    let verifyCalls=0
    b.ops.verify=async(d,args)=>{
      verifyCalls++
      if(args[0]==='/checks/probe.py')return {code:0,out:'4 independent examples passed',err:''}
      if(args.at(-1)==='tests.test_scale'||args.at(-1)==='tests.test_scale.ExistingScale')
        return {code:0,out:'',err:'test_positive (tests.test_scale.ExistingScale) ... ok\n'+
          'test_negative (tests.test_scale.ExistingScale) ... ok\nRan 2 tests in 0.1s\nOK'}
      return base.verify(d,args)
    }
    const reasons=[]
    const signal=new AbortController().signal
    const preview=await resumeCommand({ref:first.run},origin,signal,b.ops)
    await resumeCommand({ref:first.run,seal:preview.split(' ').at(-1)},origin,signal,b.ops,
      async reason=>{reasons.push(reason);return approve})
    const done=inspect(first.run,origin)
    assert.match(reasons[0],/例外审批（修改验收条件）/)
    if(!approve){
      assert.equal(done.state.status,'BLOCKED')
      assert.match(done.state.detail,/acceptance change/)
      assert.equal(b.deliveries.length,0)
      assert.equal(verifyCalls,0)
    }else{
      assert.equal(done.state.status,'DELIVERY_REQUESTED',done.state.detail)
      assert.equal(reasons.length,2)
      assert.equal(b.deliveries.length,1)
      assert(verifyCalls>0)
      const proof=JSON.parse(read(join(done.state.dir,'verification.json')))
      assert.deepEqual(proof.rules.regression,['tests.test_scale.ExistingScale'])
      assert.equal(proof.summary.baseline.source,'executed')
      assert.equal(done.all.filter(e=>e.step==='exception-granted'&&e.category==='acceptance').length,1)
    }
    console.log('APPROVAL acceptance',approve?'approved':'denied',first.run)
  }
})

test('approval-gate: cost exception covers call and time limits increased on resume',async()=>{
  const b=blockedFixed({})
  const first=await run(b.a,async()=>true,b.ops)
  assert.equal(first.status,'BLOCKED')
  const file=join(runtime,'workspace/limits/demo-'+b.a.slug+'.json')
  fs.writeFileSync(file,JSON.stringify({session:origin.session,until:Date.now()+120000,
    pi:{steps:2,ms:500000}}))
  writeRevision(first.run,{parent:first.digest,note:'limit exception',edits:[revisionEdit(b)]})
  b.clearRed()
  const before=b.counts(),reasons=[]
  const signal=new AbortController().signal
  const preview=await resumeCommand({ref:first.run},origin,signal,b.ops)
  await resumeCommand({ref:first.run,seal:preview.split(' ').at(-1)},origin,signal,b.ops,
    async reason=>{reasons.push(reason);return true})
  const done=inspect(first.run,origin)
  assert.match(reasons[0],/例外审批（增加费用或额度）/)
  assert.equal(done.state.status,'DELIVERY_REQUESTED',done.state.detail)
  assert.equal(reasons.length,2)
  assert.match(reasons[1],/最终交付审批/)
  assert.equal(b.deliveries.length,1)
  assert(b.counts().verifyCalls>before.verifyCalls)
  assert.equal(done.all.filter(e=>e.step==='exception-granted'&&e.category==='cost').length,1)
  const latest=JSON.parse(read(join(done.state.dir,'contract.json')))
  assert.deepEqual([latest.policy.pi.steps,latest.policy.pi.ms],[2,500000])
  console.log('APPROVAL cost limits',first.run)
})

test('approval-gate: resume preview seal binds all acceptance fields',async()=>{
  const b=blockedFixed()
  const first=await run(b.a,async()=>true,b.ops)
  assert.equal(first.status,'BLOCKED')
  const file=writeRevision(first.run,{parent:first.digest,note:'acceptance preview seal',
    edits:[revisionEdit(b)],acceptance:{requiredArtifacts:['result.json']}})
  b.clearRed()
  const signal=new AbortController().signal
  const preview=await resumeCommand({ref:first.run},origin,signal,b.ops)
  assert.match(preview,/验收条件/)
  const changed=JSON.parse(read(file))
  changed.acceptance.requiredArtifacts=['result.json','other.txt']
  fs.writeFileSync(file,JSON.stringify(changed))
  const before=b.counts()
  await assert.rejects(resumeCommand({ref:first.run,seal:preview.split(' ').at(-1)},origin,signal,b.ops),
    /changed preview/)
  assert.deepEqual(b.counts(),before)
  assert.equal(b.deliveries.length,0)
  console.log('APPROVAL acceptance seal',first.run)
})

test('approval-gate: pre-#13 legacy archive resume restores recorded routing without gaining a new route',async()=>{
  const b=blockedFixed({})
  const first=await run(b.a,async()=>true,b.ops)
  assert.equal(first.status,'BLOCKED')
  assert(first.routing)
  const contractPath=join(first.dir,'contract.json')
  const contract=JSON.parse(read(contractPath))
  delete contract.approvalMode
  delete contract.policy.approvalMode
  fs.writeFileSync(contractPath,JSON.stringify(contract,null,2)+'\n')
  const hashesPath=join(first.dir,'hashes.json')
  const hashes=JSON.parse(read(hashesPath))
  hashes['contract.json']=hash(read(contractPath))
  fs.writeFileSync(hashesPath,JSON.stringify(hashes))
  const archived=inspect(first.run,origin)
  assert.equal(archived.state.proof,true)
  assert.equal(archived.c.approvalMode,undefined)
  assert.equal(archived.c.routing.level,first.routing.level)
  writeRevision(first.run,{parent:first.digest,note:'legacy archive route resume',edits:[revisionEdit(b)]})
  b.clearRed()
  const before=b.counts()
  const signal=new AbortController().signal
  const preview=await resumeCommand({ref:first.run},origin,signal,
    {...mockOps(),implement:()=>assert.fail('Pi'),review:()=>assert.fail('PTC'),verify:()=>assert.fail('verify')})
  assert(!preview.includes('风险选路'))
  await resumeCommand({ref:first.run,seal:preview.split(' ').at(-1)},origin,signal,b.ops)
  const done=inspect(first.run,origin)
  assert.equal(done.state.status,'WAIT_FINAL_APPROVAL',done.state.detail)
  assert.equal(done.result.approvalMode,'legacy')
  assert.equal(done.result.routing.level,first.routing.level)
  assert.equal(JSON.parse(read(join(done.state.dir,'routing.json'))).level,first.routing.level)
  const latest=JSON.parse(read(join(done.state.dir,'contract.json')))
  assert.equal(latest.approvalMode,'legacy')
  assert.equal(latest.routing.level,first.routing.level)
  assert(done.state.usage.pi>0)
  assert(done.state.ptcSent)
  assert.equal(b.deliveries.length,0)
  assert(!fs.existsSync(join(done.state.dir,'delivery-request.json')))
  assert.equal(b.counts().implementCalls,before.implementCalls)
  console.log('APPROVAL legacy routing',first.run)
})

test('approval-gate: legacy ticket resume keeps old calls, cost, scope and approval flow',async()=>{
  const a=withLimits(demo(),{approvalMode:'legacy',pi:{steps:2},ptc:{steps:1}})
  const {ops,deliveries}=fixedOps()
  let gates=0
  const first=await run(a,async()=>{
    gates++
    return gates===1
  },ops)
  assert.equal(gates,2)
  assert.equal(first.status,'BLOCKED')
  assert.equal(first.phase,'code-approval')
  assert.equal(first.approvalMode,'legacy')
  const c=inspect(first.run,origin).c
  assert.equal(c.approvalMode,'legacy')
  assert.equal(c.routing??null,null)
  const signal=new AbortController().signal
  const preview=await resumeCommand({ref:first.run},origin,signal,
    {...mockOps(),implement:()=>assert.fail('Pi'),review:()=>assert.fail('PTC'),verify:()=>assert.fail('verify')})
  assert(!preview.includes('风险选路'))
  assert.equal(inspect(first.run,origin).all.filter(e=>e.step==='ptc-dispatched').length,0)
  const doneText=await resumeCommand({ref:first.run,seal:preview.split(' ').at(-1)},origin,signal,ops)
  assert.match(doneText,/WAIT_FINAL_APPROVAL/)
  const done=inspect(first.run,origin)
  assert.equal(done.state.status,'WAIT_FINAL_APPROVAL')
  assert.equal(done.state.proof,true)
  assert.equal(done.result.approvalMode,'legacy')
  assert.equal(done.state.usage.pi,123)
  assert.equal(done.state.usage.ptc,234)
  assert.equal(done.state.usage.total,357)
  assert.deepEqual(done.all.filter(e=>['red','green','regression','probe'].includes(e.step)).map(e=>e.exit),[1,0,0,0])
  assert.equal(deliveries.length,0)
  assert(!fs.existsSync(join(done.state.dir,'delivery-request.json')))
  assert.equal(done.all.filter(e=>e.step==='ticket').length,1)
  assert.equal(done.all.filter(e=>e.step==='pi-dispatched').length,1)
  assert.equal(done.all.filter(e=>e.step==='ptc-dispatched').length,1)
  assert.equal(done.all.filter(e=>e.step==='decision'&&e.phase==='final-approval').length,0)
  assert.equal(done.all.filter(e=>e.step==='exception-granted').length,0)
  assert.equal(done.c.policy.pi.steps,2)
  assert.equal(done.c.policy.ptc.steps,1)
  assert.equal(done.c.policy.rework,undefined)
  assert.equal(done.c.policy.codex,undefined)
  assert.deepEqual(done.c.files,a.files)
  assert.deepEqual(done.c.context,a.context)
  console.log('APPROVAL legacy',first.run)
})

test('dispatch limits survive status replay and stop at the first boundary before provider calls',async()=>{
  for(const [limits,reason] of [
    [{pi:{maxInput:2,maxOutput:1}},/input limit/],
    [{pi:{maxOutput:2000}},/output limit/],
    [{pi:{steps:0}},/step limit/],
    [{pi:{ms:0}},/time limit/],
    [{pi:{account:'unapproved'}},/account not approved/],
    [{pi:{fee:null}},/fee unknown/],
    [{pi:{fee:101},funds:100},/funds limit/],
    [{pi:{pool:'shared'},pools:{shared:100}},/period limit/],
    [{reserve:29000},/Task budget/]
  ]){
    let received=0
    const a=withLimits(demo(),limits)
    const r=await run(a,async()=>true,{...mockOps(),implement:async p=>{received++;return fakePi(p)}})
    assert.equal(received,0,JSON.stringify(limits))
    assert.equal(r.status,'BLOCKED')
    assert.match(r.detail,reason)
    assert.match(statusText(r.run,origin),reason)
    await assert.rejects(prepare(r.run,origin))
  }
})

test('recovery-gate: unknown charges or exhausted shared balance after Pi prevent PTC even on a fresh resume',async()=>{
  for(const [limits,reason] of [
    [{pi:{fee:10},funds:100},/fee unknown/],
    [{pi:{pool:'one'},ptc:{pool:'one'},pools:{one:30000}},/period limit/]
  ]){
    const a=withLimits(demo(),limits)
    let pi=0,ptc=0
    const r=await run(a,async()=>true,{...mockOps(),implement:async p=>{
      pi++
      const reply=await fakePi(p)
      reply.meta.period={account:'openai-codex',window:'day',remaining:20}
      return reply
    },review:async p=>{ptc++;return fakeReview(p)}})
    assert.equal(pi,1)
    assert.equal(ptc,0)
    assert.match(r.detail,reason)
    assert.match(statusText(r.run,origin),reason)
    await assert.rejects(prepare(r.run,origin))
  }
})

test('actual deadline, interrupted request and truncated completion never retry or deliver',async()=>{
  for(const failure of ['deadline','disconnected','truncated']){
    const a=withLimits(demo(),failure==='deadline'?{pi:{ms:25}}:{})
    let pi=0,ptc=0
    const r=await run(a,async()=>true,{...mockOps(),implement:async(p,signal)=>{
      pi++
      if(failure==='deadline')await new Promise((resolve,reject)=>{
        const timeout=setTimeout(resolve,300)
        signal.addEventListener('abort',()=>{clearTimeout(timeout);reject(signal.reason)},{once:true})
      })
      if(failure==='disconnected')throw Error('Connection closed')
      const result=await fakePi(p)
      result.meta.stop='length'
      return {...result,valid:false}
    },review:async p=>{ptc++;return fakeReview(p)}})
    assert.equal(r.status,'BLOCKED')
    assert.equal(r.merged,false)
    const message=statusText(r.run,origin)
    assert.match(message,failure==='deadline'?/time limit.*unknown/:failure==='disconnected'?/Result unknown.*Reconcile/:/Incomplete.*truncated/)
    if(failure!=='truncated')assert.match(message,/在途 [1-9].*待对账/)
    await assert.rejects(resumeCommand({ref:r.run},origin,new AbortController().signal))
    assert.deepEqual([pi,ptc],[1,0])
  }
})

const inDocker={skip:!process.argv.includes('--docker')}
const toolText=r=>r.content.map(c=>c.text).join('')
async function developDemo(driver,options={}){
  const {develop}=await import('./development.mjs')
  const request=demo()
  const code=fs.mkdtempSync(join(runtime,'temp','dev-'))
  const {manifest}=await local.snapshot(projectScope('demo'),code)
  const test=validate(request)
  return develop({request,code,manifest,...options},tools=>driver(tools,test))
}
const changeScale=async(call,test)=>{
  await call('edit',{path:'scale.py',edits:[{oldText:'return value if not factor else value * factor',newText:'return value * factor'}]})
  await call('write',{path:test,content:'import unittest\nfrom scale import scale\nclass Zero(unittest.TestCase):\n    def test_zero(self):\n        self.assertEqual(scale(7, 0), 0)\n'})
}

// Real isolated development, controlled provider receipts and formal Docker output.
function reworkFixture(t,{max=2,stalled=2,until=Date.now()+90000,fault,budget=30000,passesAfter=Infinity,limits={},who=origin,mode='legacy'}={}){
  const a={...demo(),budget},test=validate(a)
  withLimits(a,{approvalMode:mode,rework:{max,stalled,until},...limits})
  t.after(()=>fs.unlinkSync(join(runtime,'workspace/limits/demo-'+a.slug+'.json')))
  const controller=new AbortController(),sent=[],approvals=[],verified=[]
  const id='test_negative (tests.test_scale.ExistingScale.test_negative)'
  const assertion='self.assertEqual(scale(-2, 3), -6)'
  const base=mockOps()
  const ops={...base,analyze:local.analyze,
    async checkLocal(){
      if(fault==='analysis-checkpoint'&&sent.length===2&&!controller.signal.aborted){
        controller.abort(Error('Stopped before C'))
        controller.signal.throwIfAborted()
      }
      return base.checkLocal()
    },
    async piSession({prompt,call,authorize,settle}){
      authorize(1200,hash(prompt))
      sent.push(prompt)
      settle({meta:{tokens:1500}})
      if(sent.length===1)await changeScale(call,test)
      else if(fault==='scope')await call('write',{path:test,content:'pass\n'})
      else if(fault!=='duplicate'){
        const current=toolText(await call('read',{path:'scale.py'}))
        const content=fault==='analysis-checkpoint'&&sent.length===2?
          '"""Unrelated example:\ndef scale(value, factor):\n    return 999\n"""\n'+
          'def scale(value: int, factor: int):\n\n    return value * factor\n':
          current.trimEnd()+'\n# revision '+sent.length+'\n'
        await call('write',{path:'scale.py',content})
      }
      await call('self_test',{})
      return {valid:true}
    },
    async verify(dir,args){
      if(args.at(-1)!=='tests.test_scale')return base.verify(dir,args)
      if(!sent.length)return {code:0,out:'',err:id+' ... ok\nRan 1 test in 0.01s\nOK'}
      verified.push(hash(read(join(dir,'candidate.patch'))))
      if(fault==='stop-after-analysis'&&sent.length===3&&!controller.signal.aborted){
        controller.abort(Error('Stopped during C verification'))
        controller.signal.throwIfAborted()
      }
      if(fault==='interrupt'&&sent.length===2&&!controller.signal.aborted){
        controller.abort(Error('Stopped in B regression'))
        controller.signal.throwIfAborted()
      }
      if(sent.length>passesAfter)return {code:0,out:'',err:id+' ... ok\nRan 1 test in 0.01s\nOK'}
      if(fault==='environment')return {code:125,err:'Docker unavailable',out:''}
      if(fault==='daemon')return {code:1,err:'Cannot connect to the Docker daemon. Is the docker daemon running?',out:''}
      if(fault==='output')throw Error('Output limit exceeded')
      if(fault==='missing')return {code:1}
      const err=id+' ... FAIL\nFAIL: '+id+'\nTraceback (most recent call last):\n'+
        '  File "/code/tests/test_scale.py", line 8, in test_negative\n    '+assertion+
        '\nAssertionError: 9 != -6\n\nRan 1 test in 0.01s\nFAILED (failures=1)'
      return {code:1,out:'unrelated diagnostic: Bearer offline-only-000000000000',err,truncated:fault==='evidence'}
    }}
  const start=()=>deliver(a,async reason=>{
    approvals.push(reason)
    if(fault==='deadline'&&approvals.length===3)t.mock.method(Date,'now',()=>until)
    if(fault==='history'&&approvals.length===4){
      const file=join(inspect(a.slug,origin).path[0],'pi-usage-1.json')
      const original=read(file)
      fs.writeFileSync(file,JSON.stringify({tokens:1}))
      t.after(()=>fs.writeFileSync(file,original))
    }
    return true
  },controller.signal,who,ops)
  return {start,ops,a,approvals,sent,verified,id,assertion,who}
}

async function analysisListener(t,scenario){
  const received=[]
  const server=createServer(async(req,res)=>{
    const chunks=[]
    for await(const chunk of req)chunks.push(chunk)
    received.push({url:req.url,body:JSON.parse(Buffer.concat(chunks)),auth:req.headers.authorization})
    if(scenario==='timeout')return
    const reply=scenario==='failure'?{tokens:71,stop:'error'}:
      scenario==='tool'?{tokens:59,scope:'current',advice:'OK',edits:[]}:
      scenario==='scope'?{tokens:87,scope:'exception',advice:'Expand write scope to offset.py'}:
      {tokens:87,scope:'current',advice:'Use the signed product'}
    res.writeHead(scenario==='failure'?503:200,{'Content-Type':'application/json'}).end(JSON.stringify(reply))
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  return {port:server.address().port,received}
}

async function analysisFixture(t,scenario,options={}){
  const {port,received}=await analysisListener(t,scenario)
  const {limits={},...settings}=options
  const codex=scenario==='unauthorized'?undefined:{port,ms:scenario==='timeout'?300:3000,
    account:scenario==='account'?'unavailable':'openai-codex'}
  const f=reworkFixture(t,{passesAfter:2,...settings,limits:{...limits,codex}})
  return {...f,received}
}

for(const [scenario,options,reason] of [
  ['ordinary',{passesAfter:1},/WAIT_FINAL_APPROVAL/],
  ['unauthorized',{},/Not preauthorized/],
  ['account',{},/account not approved/],
  ['budget',{budget:13400},/Codex 分析 · Task budget/],
  ['pool',{limits:{pi:{pool:'shared'},pools:{shared:7400}}},/Codex 分析 · Shared period limit/],
  ['ceiling',{max:1},/Formal rework limit 1/],
  ['stalled',{stalled:1},/No progress limit 1/]
])test('analysis-gate: '+scenario+' makes no analysis request',inDocker,async t=>{
  const f=await analysisFixture(t,scenario,options)
  const r=await f.start()
  const status=statusText(r.run,origin)
  assert.match(status,reason)
  assert.equal(f.received.length,0)
  const {state:s,all}=inspect(r.run,origin)
  assert.equal(all.filter(e=>e.step==='codex-dispatched').length,0)
  assert.equal(s.usage.codex,0)
  const stopped=['ceiling','stalled'].includes(scenario)
  assert.equal(f.sent.length,stopped||scenario==='ordinary'?2:3)
  assert.equal(s.status,stopped?'FORMAL_FAILED':'WAIT_FINAL_APPROVAL',status)
  console.log('ANALYSIS',scenario,r.run,s.status,s.usage.total,f.received.length)
})

for(const scenario of ['scope','failure','tool','timeout'])
  test('analysis-gate: '+scenario+' preserves the original bill and cannot trigger Pi or another analysis',inDocker,async t=>{
    const f=await analysisFixture(t,scenario)
    const r=await f.start(),ref=r.run
    const {state:s,all}=inspect(ref,origin)
    assert.equal(f.received.length,1,r.detail)
    const [{url,body,auth}]=f.received
    assert.equal(url,'/analyze')
    assert.equal(auth,undefined)
    assert.deepEqual(Object.keys(body).sort(),['code','contract','failure'])
    assert.deepEqual(body.failure,{test:f.id,assertion:f.assertion,output:'AssertionError: 9 != -6'})
    assert.doesNotMatch(JSON.stringify(body),/unrelated|Bearer|# revision|test_positive|fixture|\\.scratch/)
    assert.equal(s.formalReworks,1)
    assert.equal(s.usage.pi,3000)
    assert.equal(s.ptcSent,false)
    assert.equal(s.merged,false)
    assert.equal(all.filter(e=>e.step==='codex-dispatched').length,1)
    const status=statusText(ref,origin)
    if(scenario==='timeout'){
      assert.equal(s.kind,'待对账')
      assert.equal(s.usage.total,null)
      assert(s.usage.inFlight>0)
      assert.match(status,/codex-usage.json/)
    }else{
      assert.equal(s.usage.total,3000+({scope:87,failure:71,tool:59})[scenario])
      assert.equal(s.usage.inFlight,0)
      if(scenario==='scope'){
        assert.equal(s.status,'EXCEPTION_REQUESTED',status)
        assert.match(f.approvals.at(-1),/例外审批.*Codex.*offset\.py/s)
        assert.equal(f.approvals.length,4)
      }else assert.match(status,/Codex analysis failed/)
    }
    const signal=new AbortController().signal
    for(const seal of [undefined,'0'.repeat(64)])await assert.rejects(resumeCommand({ref,seal},origin,signal,f.ops))
    assert.equal(f.sent.length,2)
    assert.equal(f.received.length,1)
    console.log('ANALYSIS',scenario,ref,s.status,s.usage.total,f.received.length)
  })

test('approval-gate: a sealed destination change sends only the approved analysis to the new listener',inDocker,async t=>{
  const original=await analysisListener(t),replacement=await analysisListener(t)
  const from=`http://127.0.0.1:${original.port}/analyze`,to=`http://127.0.0.1:${replacement.port}/analyze`
  const signal=new AbortController().signal
  for(const outcome of ['allowed-once','rejected','expired']){
    const f=reworkFixture(t,{mode:'two-fixed',fault:'interrupt',passesAfter:2,limits:{codex:{port:original.port}}})
    f.ops.deliver=local.deliveryStub
    await assert.rejects(f.start(),/Stopped in B/)
    const {state:{run:ref,attempt,candidate}}=inspect(f.a.slug,origin)
    const file=join(runtime,'workspace/revisions',ref+'-'+(attempt+1)+'.json')
    fs.mkdirSync(join(runtime,'workspace/revisions'),{recursive:true})
    const revision={parent:candidate,note:'Move the authorized local analysis',codexPort:replacement.port}
    save(file,revision)
    t.after(()=>fs.unlinkSync(file))
    const before=replacement.received.length
    const preview=await resumeCommand({ref},origin,signal,f.ops)
    assert(preview.includes(from)&&preview.includes(to))
    const seal=preview.split(' ').at(-1)
    if(outcome==='allowed-once'){
      for(const port of [80,65536,'http://example.invalid']){
        fs.writeFileSync(file,JSON.stringify({...revision,codexPort:port}))
        await assert.rejects(resumeCommand({ref},origin,signal,f.ops),/Invalid analysis port/)
      }
      fs.writeFileSync(file,JSON.stringify({...revision,codexPort:undefined}))
      await assert.rejects(resumeCommand({ref,seal},origin,signal,f.ops),/changed preview/)
      fs.writeFileSync(file,JSON.stringify(revision))
    }
    const questions=[]
    const gate=async reason=>{
      if(reason.includes('最终交付审批'))return true
      questions.push(reason)
      assert.equal(original.received.length,0)
      assert.equal(replacement.received.length,before)
      gate.outcome=outcome
      return outcome==='allowed-once'
    }
    await resumeCommand({ref,seal},origin,signal,f.ops,gate)
    assert.equal(questions.length,1)
    for(const label of ['例外审批（变更外发目的地）',ref,from,to,candidate])assert(questions[0].includes(label),label)
    const {state:s,all,c}=inspect(ref,origin)
    assert.equal(c.policy.codex.port,original.port)
    assert.equal(original.received.length,0)
    const grants=all.filter(e=>e.step==='exception-granted'&&e.category==='destination')
    const sent=all.filter(e=>e.step==='codex-dispatched')
    if(outcome==='allowed-once'){
      assert.equal(s.status,'DELIVERY_REQUESTED',s.detail)
      assert.deepEqual([grants.length,sent.length,replacement.received.length-before],[1,1,1])
      assert.equal(sent[0].destination,to)
      const packet=replacement.received.at(-1)
      assert.equal(packet.url,'/analyze')
      assert.equal(packet.auth,undefined)
      assert.deepEqual(Object.keys(packet.body).sort(),['code','contract','failure'])
      assert.equal(sent[0].input,hash(JSON.stringify(packet.body)))
      assert(questions[0].includes(sent[0].input))
      assert.equal(s.usage.codex,87)
      assert(statusText(ref,origin).includes(to))
    }else{
      assert.equal(s.status,'BLOCKED',s.detail)
      assert.match(s.detail,outcome==='expired'?/expired/:/declined/)
      assert.deepEqual([grants.length,sent.length,replacement.received.length-before],[0,0,0])
      assert.equal(s.usage.codex,0)
      assert.equal(s.ptcSent,false)
      assert.equal(f.sent.length,2)
    }
    await assert.rejects(resumeCommand({ref,seal},origin,signal,f.ops,gate))
    assert.equal(replacement.received.length,before+sent.length)
    console.log('APPROVAL destination',outcome,ref,s.status,'old/new',original.received.length,sent.length)
  }
})

test('analysis-gate: a new Pi estimate is reserved before considering analysis after restart',inDocker,async t=>{
  const f=await analysisFixture(t,'quota',{fault:'interrupt',budget:15000})
  await assert.rejects(f.start(),/Stopped in B/)
  const file=join(runtime,'workspace/limits/demo-'+f.a.slug+'.json')
  fs.writeFileSync(file,JSON.stringify({...JSON.parse(read(file)),pi:{estimateOutput:7000}}))
  const ref=f.a.slug,signal=new AbortController().signal
  const {state:s}=inspect(ref,origin)
  const revision=join(runtime,'workspace/revisions',s.run+'-'+(s.attempt+1)+'.json')
  fs.mkdirSync(join(runtime,'workspace/revisions'),{recursive:true})
  save(revision,{parent:s.candidate,codexPort:18081})
  try{await assert.rejects(resumeCommand({ref},origin,signal,f.ops),/Destination change not authorized/)}
  finally{fs.unlinkSync(revision)}
  const preview=await resumeCommand({ref},origin,signal,f.ops)
  const status=await resumeCommand({ref,seal:preview.split(' ').at(-1)},origin,signal,f.ops)
  assert.match(status,/Codex 分析 · Task budget: need \d+ available 6000/)
  assert.equal(f.received.length,0)
  assert.equal(f.sent.length,2)
  console.log('ANALYSIS quota',inspect(ref,origin).state.run)
})

test('analysis-gate: receipt without advice waits; a verified unsealed decision resumes Pi only',inDocker,async t=>{
  const f=await analysisFixture(t,'checkpoint',{fault:'analysis-checkpoint'})
  await assert.rejects(f.start(),/Stopped before C/)
  const {path:[,b,c],state:{run:ref}}=inspect(f.a.slug,origin)
  assert.equal(f.received[0].body.code,'def scale(value: int, factor: int):\n\n    return value * factor')
  // Present the durable states on either side of the advice write, before sealing the failed B.
  fs.rmSync(c,{recursive:true})
  for(const name of ['hashes.json','result.json'])fs.unlinkSync(join(b,name))
  const journal=join(b,'events.jsonl'),answer=join(b,'analysis.json')
  const lines=read(journal).trim().split('\n'),decision=read(answer)
  const end=lines.findIndex(line=>JSON.parse(line).step==='analysis-received')
  fs.writeFileSync(journal,lines.slice(0,end).join('\n')+'\n')
  fs.unlinkSync(answer)
  const signal=new AbortController().signal
  assert.equal(inspect(ref,origin).state.kind,'待对账')
  assert.equal(inspect(ref,origin).state.usage.total,3087)
  const pending=await resumeCommand({ref},origin,signal,f.ops)
  assert.match(pending,/codex analysis\.json/)
  assert(!pending.includes(' approve '))
  save(answer,decision)
  fs.writeFileSync(journal,lines.slice(0,end+1).join('\n')+'\n')
  const preview=await local.exec(process.execPath,['test-crash.mjs',ref,'preview'])
  assert.equal(preview.code,0,preview.err)
  assert.match(preview.out,/未发送的正式返工/)
  const confirm=()=>resumeCommand({ref,seal:preview.out.trim().split(' ').at(-1)},origin,signal,f.ops,async()=>true)
  assert.match(await confirm(),/WAIT_FINAL_APPROVAL/)
  await assert.rejects(confirm())
  assert.equal(JSON.parse(f.sent[2]).advice,'Use the signed product')
  assert.equal(f.received.length,1)
  assert.equal(inspect(ref,origin).state.usage.total,4821)
  console.log('ANALYSIS checkpoint',ref)
})

test('analysis-gate: restart then another difficult failure and repeated confirmation still charge one analysis',inDocker,async t=>{
  const f=await analysisFixture(t,'restart',{max:3,stalled:3,passesAfter:3,fault:'stop-after-analysis'})
  await assert.rejects(f.start(),/Stopped during C/)
  const {state:before}=inspect(f.a.slug,origin)
  assert.equal(before.usage.total,4587)
  assert.equal(before.formalReworks,2)
  assert.equal(f.received.length,1)
  assert.equal(JSON.parse(f.sent[2]).advice,'Use the signed product')
  const signal=new AbortController().signal,ref=before.run
  const preview=await resumeCommand({ref},origin,signal,f.ops)
  assert.match(preview,/原票续验/)
  const confirm=()=>resumeCommand({ref,seal:preview.split(' ').at(-1)},origin,signal,f.ops,async()=>true)
  assert.match(await confirm(),/WAIT_FINAL_APPROVAL/)
  await assert.rejects(confirm())
  const {state:s,all}=inspect(ref,origin)
  assert.equal(f.sent.length,4)
  assert.equal(JSON.parse(f.sent[3]).advice,undefined)
  assert.equal(f.received.length,1)
  assert.equal(all.filter(e=>e.step==='codex-dispatched').length,1)
  assert.deepEqual([s.usage.codex,s.usage.pi,s.usage.ptc,s.usage.total,s.formalReworks],[87,6000,234,6321,3])
  console.log('ANALYSIS restart',ref,s.status,s.usage.total,f.received.length)
})

function returnedFixture(t,scenario){
  const mixed=scenario==='twice'||scenario==='shared'
  const f=reworkFixture(t,{limits:{ptc:{steps:2}},passesAfter:mixed?1:0,max:scenario==='shared'?1:2,
    fault:scenario==='resume'?'interrupt':undefined,who:{...origin},budget:scenario==='over'?90000:30000})
  const packets=[]
  const verify=f.ops.verify
  f.ops.verify=async(dir,args)=>{
    if(args[0]==='/checks/probe.py'&&f.sent.length===2&&scenario==='over')f.who.tokens=105522-3000-234
    return verify(dir,args)
  }
  f.ops.review=async packet=>{
    const current=JSON.parse(packet.split('\n').at(-1))
    packets.push(current)
    if(packets.length===2&&scenario==='unknown')throw Error('Response lost')
    const reply=await fakeReview(packet)
    const verdict=JSON.parse(reply.text)
    if(packets.length===1||scenario==='twice'){
      verdict.verdict='request_changes'
      verdict.findings=['Incorrect early return']
    }else if(scenario==='old')Object.assign(verdict,JSON.parse((await fakeReview(JSON.stringify(packets[0]))).text))
    else if(scenario==='digest')verdict.patch_sha256='0'.repeat(64)
    else if(scenario==='proof')verdict.evidence_sha256=packets[0].evidence_sha256
    else if(scenario==='coverage')delete verdict.coverage
    else if(scenario==='session')reply.meta.session=origin.session
    return {...reply,text:JSON.stringify(verdict)}
  }
  return {...f,packets}
}

for(const scenario of ['old','digest','proof','coverage','session','unknown','shared','twice','over'])
  test('review-gate: '+scenario+' cannot authorize delivery or another review',inDocker,async t=>{
    const f=returnedFixture(t,scenario)
    const r=await f.start(),ref=r.run
    const {state:s,all}=inspect(ref,f.who)
    assert(s.proof,r.detail)
    assert.notEqual(s.status,'WAIT_FINAL_APPROVAL')
    assert.equal(r.merged,false)
    assert.equal(s.formalReworks,scenario==='twice'?2:1,r.detail)
    const expected=['over','shared'].includes(scenario)?1:2
    assert.equal(f.packets.length,expected,r.detail)
    assert.equal(all.filter(e=>e.step==='ptc-dispatched').length,expected)
    assert.deepEqual(f.packets.map(p=>p.patch_sha256),f.verified.slice(['twice','shared'].includes(scenario)?1:0,scenario==='over'?1:undefined))
    assert.equal(f.sent.length,s.formalReworks+1)
    const text=statusText(ref,f.who)
    assert.match(text,/已退回.*Incorrect early return/)
    if(scenario==='over'){
      assert.match(text,/累计 105522 \/ 90000 Token.*超出 15522/)
      assert.match(text,/已复验，待复审/)
      assert.equal(s.kind,'已停止')
      assert.equal(JSON.parse(read(join(s.dir,'verification.json'))).summary.probe.exit,0)
      assert(!fs.existsSync(join(s.dir,'ptc-usage.json')))
    }else if(scenario==='unknown'){
      assert.equal(s.kind,'待对账')
      assert.equal(s.usage.total,null)
      assert.equal(s.usage.ptc,234)
      assert(s.usage.inFlight>0)
    }else if(scenario==='shared')assert.match(s.detail,/Formal rework limit 1/)
    else if(scenario==='twice'){
      assert.equal(s.status,'REVIEW_RETURNED')
      assert.equal(s.usage.ptc,468)
    }else assert.match(s.detail,scenario==='session'?/not independent/:/Unbound/)
    const signal=new AbortController().signal
    if(scenario==='unknown'){
      const pending=await resumeCommand({ref},f.who,signal,f.ops)
      assert.match(pending,/待核对动作 ptc/)
      assert(!pending.includes(' approve '))
      await assert.rejects(resumeCommand({ref,seal:'0'.repeat(64)},f.who,signal,f.ops))
      const receipt=await fakeReview(read(join(s.dir,'review-input.txt')))
      save(join(s.dir,'ptc-usage.json'),receipt.meta)
      const file=join(runtime,'workspace/revisions',ref+'-2.json')
      save(file,{review:receipt.text})
      const preview=await resumeCommand({ref},f.who,signal,f.ops)
      assert.match(preview,/补录评审结论后结案/)
      const confirm=()=>resumeCommand({ref,seal:preview.split(' ').at(-1)},f.who,signal,f.ops)
      assert.match(await confirm(),/WAIT_FINAL_APPROVAL/)
      await assert.rejects(confirm())
      assert.equal(inspect(ref,f.who).state.usage.ptc,468)
    }else for(const seal of [undefined,'0'.repeat(64)])await assert.rejects(resumeCommand({ref,seal},f.who,signal,f.ops))
    assert.equal(f.packets.length,expected)
    assert.equal(f.sent.length,s.formalReworks+1)
    console.log('REVIEW',scenario,ref,s.status,s.usage.total,s.reviewCount)
  })

test('review-gate: restart before B regression never reuses A or sends a third review on repeated confirmation',inDocker,async t=>{
  const f=returnedFixture(t,'resume')
  await assert.rejects(f.start(),/Stopped in B/)
  const ref=f.a.slug,signal=new AbortController().signal
  const preview=await resumeCommand({ref},f.who,signal,f.ops)
  assert.equal(f.packets.length,1)
  assert.match(preview,/原票续验/)
  const confirm=()=>resumeCommand({ref,seal:preview.split(' ').at(-1)},f.who,signal,f.ops)
  assert.match(await confirm(),/WAIT_FINAL_APPROVAL/)
  await assert.rejects(confirm())
  const {state:s}=inspect(ref,f.who)
  assert.equal(s.usage.ptc,468)
  assert.equal(s.formalReworks,1)
  assert.deepEqual(f.packets.map(p=>p.patch_sha256),[f.verified[0],s.candidate])
  assert.equal(f.sent.length,2)
  console.log('REVIEW resume',s.run,s.status,s.usage.total,s.reviewCount)
})

test('rework-gate: only a minimal verified assertion reaches fresh Pi; identical patch never returns to acceptance',inDocker,async t=>{
  const f=reworkFixture(t,{fault:'duplicate'})
  const r=await f.start()
  assert.equal(f.sent.length,2,r.detail)
  assert.deepEqual(JSON.parse(f.sent[1]),{parent:f.verified[0],test:f.id,assertion:f.assertion,output:'AssertionError: 9 != -6'})
  assert.equal(f.verified.length,1)
  assert.equal(f.approvals.length,2)
  const {state:s,all}=inspect(r.run,origin)
  assert.equal(all.filter(e=>e.step==='red-start').length,1)
  assert.deepEqual([s.selfTestRounds,s.formalReworks,s.usage.pi,s.ptcSent],[2,1,3000,false])
  assert.equal(s.candidate,f.verified[0])
  assert.match(statusText(r.run,origin),/duplicate candidate/i)
  await assert.rejects(prepare(r.run,origin))
})

test('approval-gate: authorized rework uses exactly opening and final approvals',inDocker,async t=>{
  const f=reworkFixture(t,{mode:'two-fixed',passesAfter:1,stalled:3})
  const deliveries=[]
  f.ops.repoInfo=async project=>({project,root:rootFor('demo'),branch:'fixture-branch',head:'a'.repeat(40)})
  f.ops.deliver=async request=>{deliveries.push(structuredClone(request));return {stub:true,delivered:true}}
  const r=await f.start()
  assert.equal(r.status,'DELIVERY_REQUESTED',r.detail)
  assert.equal(f.approvals.length,2,r.detail)
  assert.match(f.approvals[0],/批准本票/)
  assert.match(f.approvals[1],/最终交付审批/)
  assert(!f.approvals.some(x=>x.includes('批准在断网 Docker')))
  assert.equal(f.sent.length,2)
  assert.equal(deliveries.length,1)
  const req=deliveries[0]
  assert.equal(req.candidate.digest,r.digest)
  assert.equal(req.evidence.review,hash(read(join(r.dir,'review.json'))))
  assert.equal(req.usage.pi,3000)
  assert(req.usage.ptc>0)
  assert.equal(req.evidence.limitations,'No external model called')
  assert.match(f.approvals[1],new RegExp('候选 SHA-256 '+r.digest))
  const done=inspect(r.run,origin)
  assert.equal(done.state.proof,true)
  assert.equal(done.state.formalReworks,1)
  assert.equal(done.all.filter(e=>e.step==='ticket').length,1)
  assert.equal(done.all.filter(e=>e.step==='decision'&&e.phase==='contract').length,1)
  assert.equal(done.all.filter(e=>e.step==='decision'&&e.phase==='final-approval').length,1)
  const parent=join(r.dir,'..')
  assert.equal(JSON.parse(read(join(parent,'result.json'))).status,'FORMAL_FAILED')
  assert.equal(JSON.parse(read(join(parent,'failure.json'))).digest,JSON.parse(read(join(parent,'result.json'))).digest)
  assert.equal(r.delivered,false)
  assert.equal(r.delivery.stub,true)
  assert.equal(r.delivery.delivered,false)
  console.log('APPROVAL rework',r.run)
})

for(const [name,limits,rounds,reason] of [
  ['disabled',{max:0},0,/Formal rework limit 0/],
  ['round ceiling',{max:2,stalled:3},2,/Formal rework limit 2/],
  ['unchanged failure',{stalled:1},1,/No progress limit 1/],
  ['expired',{until:1},0,/rework deadline/],
  ['review reserve',{budget:10300},0,/Task budget/],
  ['engine unavailable',{fault:'environment'},0,/environment/],
  ['daemon unavailable',{fault:'daemon'},0,/environment/],
  ['output limit',{fault:'output'},0,/evidence.*Output limit/],
  ['truncated evidence',{fault:'evidence'},0,/evidence/],
  ['missing evidence',{fault:'missing'},0,/evidence.*Missing formal output/],
  ['protected test write',{fault:'scope'},1,/Scope violation/]
])test('rework-gate: '+name+' stops before another dispatch and names the last candidate',inDocker,async t=>{
  const f=reworkFixture(t,limits)
  const r=await f.start()
  const {state:s,all}=inspect(r.run,origin)
  const text=statusText(r.run,origin)
  assert.match(text,reason)
  assert.equal(s.formalReworks,rounds)
  assert.equal(f.sent.length,1+rounds)
  assert.equal(s.usage.pi,1500*(1+rounds))
  assert.equal(s.ptcSent,false)
  assert.equal(s.kind,'已停止')
  assert.equal(s.proof,true)
  assert.equal(s.candidate,f.verified.at(-1))
  assert(text.includes(s.candidate))
  assert.equal(new Set(f.verified).size,limits.fault==='scope'?1:1+rounds)
  assert.equal(all.filter(e=>e.step==='baseline-start').length,1)
  assert.equal(all.filter(e=>e.step==='pi-dispatched').length,f.sent.length)
  await assert.rejects(prepare(r.run,origin))
  console.log('Rework',name,r.run,s.formalReworks,s.usage.pi,r.detail)
})

test('rework-gate: the exact deadline during B approval prevents review and a new resume',inDocker,async t=>{
  const f=reworkFixture(t,{fault:'deadline'})
  const r=await f.start()
  assert.match(r.detail,/deadline reached/)
  assert.equal(f.sent.length,2)
  assert.equal(f.verified.length,1)
  const {state:s}=inspect(r.run,origin)
  assert.deepEqual([s.kind,s.ptcSent,s.formalReworks,s.usage.pi],['已停止',false,1,3000])
  assert.notEqual(s.candidate,f.verified[0])
  await assert.rejects(prepare(r.run,origin),/deadline reached/)
})

test('rework-gate: lowering the first receipt during C approval blocks acceptance and review',inDocker,async t=>{
  const f=reworkFixture(t,{fault:'history'})
  const r=await f.start()
  assert.match(r.detail,/Earlier evidence changed/)
  assert.equal(f.sent.length,3)
  assert.equal(f.verified.length,2)
  assert.equal(inspect(r.run,origin).state.ptcSent,false)
})

async function commandResume(f,allow){
  const {attach}=await import('./host.mjs')
  const child=fork(new URL('./test-crash.mjs',import.meta.url),[f.a.slug,'command',String(allow)],
    {windowsHide:true,stdio:['ignore','ignore','inherit','ipc']})
  return new Promise((resolve,reject)=>{
    attach(child,{resume:(args,who,signal,_,gate)=>
      resumeCommand(args,{...who,simulation:true},signal,f.ops,gate)})
    child.on('error',reject)
    child.on('message',message=>{if(message.commandResult)resolve(message.commandResult)})
    child.once('close',code=>reject(Error('Resume command exited without a result: '+code)))
  })
}

test('rework-gate: recover a sealed failure before dispatch and a frozen B before patch write-back',inDocker,async t=>{
  const f=reworkFixture(t,{fault:'interrupt'})
  await assert.rejects(f.start(),/Stopped in B/)
  const {path,state:{run:ref}}=inspect(f.a.slug,origin)
  const [first,second]=path
  // Present the two durable crash snapshots separately, using only this isolated ticket.
  const saved=join(fs.mkdtempSync(join(runtime,'temp','crash-')),'second')
  fs.renameSync(second,saved)
  try{
    assert.equal(inspect(ref,origin).state.kind,'可以续跑')
    const preview=await resumeCommand({ref},origin,new AbortController().signal,f.ops)
    assert.match(preview,/未发送的正式返工/)
    assert(preview.includes(hash(read(join(first,'candidate.patch')))))
    assert.equal(f.sent.length,2)
  }finally{fs.renameSync(saved,second);fs.rmdirSync(join(saved,'..'))}
  const journal=join(second,'events.jsonl'),snapshot=read(journal).split('\n')
  fs.writeFileSync(journal,snapshot.slice(0,snapshot.findIndex(line=>line.includes('\"development-frozen\"'))+1).join('\n')+'\n')
  for(const name of ['candidate.patch','red.log','green.log'])fs.unlinkSync(join(second,name))
  const mid=inspect(ref,origin).state
  assert.equal(mid.kind,'可以续跑')
  assert.equal(mid.candidate,f.verified[1])
  const result=await commandResume(f,false)
  assert.match(result.text,/Approval declined/)
  assert.equal(result.approvals,1)
  assert.equal(f.sent.length,3,'Only C may be dispatched after B fails')
  assert.deepEqual(f.verified,[f.verified[0],mid.candidate,mid.candidate])
  assert.equal(inspect(ref,origin).state.ptcSent,false)
})

test('rework-gate: interrupt B, resume on the original ticket and use only the remaining round',inDocker,async t=>{
  const f=reworkFixture(t,{fault:'interrupt',stalled:3})
  await assert.rejects(f.start(),/Stopped in B/)
  const before=inspect(f.a.slug,origin)
  const ref=before.state.run,signal=new AbortController().signal
  assert.deepEqual([before.state.kind,before.state.formalReworks,before.state.usage.pi],['主动停止',1,3000])
  const preview=await resumeCommand({ref},origin,signal,f.ops)
  assert(preview.includes(f.verified[1]))
  assert.equal(f.sent.length,2)
  const {text:after,approvals}=await commandResume(f,true)
  assert.equal(approvals,1,after)
  assert.match(after,/Formal rework limit 2/)
  const {state:s,all,path}=inspect(ref,origin)
  assert.deepEqual([s.selfTestRounds,s.formalReworks,s.usage.pi,s.usage.inFlight,s.ptcSent],[3,2,4500,0,false])
  assert.equal(s.proof,true)
  assert.equal(f.sent.length,3)
  assert.equal(all.filter(e=>e.step==='ticket').length,1)
  assert.equal(all.filter(e=>e.step==='baseline-start').length,1)
  const reports=path.filter(dir=>fs.existsSync(join(dir,'failure.json'))).map(dir=>JSON.parse(read(join(dir,'failure.json'))))
  assert.deepEqual(reports.map(x=>x.digest),[f.verified[0],f.verified[1],f.verified[3]])
  assert.deepEqual(reports.map(x=>x.parent),[null,f.verified[0],f.verified[1]])
  assert.equal(new Set(reports.map(x=>x.version)).size,1)
  assert.equal(new Set(reports.map(x=>x.protectedTests)).size,1)
  for(const report of reports)assert.deepEqual(report.rules,reports[0].rules)
  assert.equal(JSON.parse(f.sent[2]).parent,f.verified[1])
  await assert.rejects(prepare(ref,origin))
  console.log('Rework interrupted',ref,s.formalReworks,s.usage.pi)
})

test('Pi development SDK delegates search, read, edit, write and self-test, exporting only approved files',inDocker,async()=>{
  const before=read(join(rootFor('demo'),'scale.py'))
  let newTest
  const result=await developDemo(async(call,test)=>{
    newTest=test
    assert.match(toolText(await call('grep',{pattern:'def scale'})),/scale.py:1:def scale/)
    assert.equal(toolText(await call('read',{path:'scale.py'})).trim(),before.trim())
    await changeScale(call,test)
    const check=await call('bash',{command:'python -m unittest discover -s tests -v 2>&1 && echo DEV_TEST_OK'})
    assert.equal(check.structuredContent.exit_code,0,toolText(check))
    assert.match(toolText(check),/test_zero.*ok[\s\S]*DEV_TEST_OK/)
  })
  assert.deepEqual(result.edits.map(e=>e.path).sort(),['scale.py',newTest])
  assert.match(result.edits[0].after,/return value \* factor/)
  assert.equal(read(join(rootFor('demo'),'scale.py')),before)
  assert(!fs.existsSync(join(rootFor('demo'),newTest)))
})

test('a non-exportable checkpoint retains actual self-test feedback but cannot freeze',inDocker,async()=>{
  const rounds=[]
  await assert.rejects(developDemo(async(call,test)=>{
    await changeScale(call,test)
    // The new file is valid Python, but a patch would add a trailing newline.
    const truncate=await call('bash',{command:`truncate -s -1 ${test}`})
    assert.equal(truncate.structuredContent.exit_code,0)
    const edit=(oldText,newText)=>call('edit',{path:'scale.py',edits:[{oldText,newText}]})
    const good='return value * factor',wrong='return 31 if factor == 0 else value * factor'
    await edit(good,wrong)
    assert.match(toolText(await call('self_test',{})),/AssertionError: 31 != 0/)
    await edit(wrong,good)
    assert.match(toolText(await call('self_test',{})),/Ran 3 tests[\s\S]*OK/)
    return {valid:true}
  },{native:true,progress(step,data,detail){
    if(step==='self-test')rounds.push({data,...detail})
  }}),/Export would change candidate contents/)
  assert.deepEqual(rounds.map(r=>[r.data.round,r.data.exit,r.data.passed,r.patch]),[[1,1,false,undefined],[2,0,true,undefined]])
  assert.match(rounds[0].output,/AssertionError: 31 != 0/)
})

test('Pi development has no host fallback, credentials, network, repository, socket or writable controls',inDocker,async()=>{
  const dir=fs.mkdtempSync(join(runtime,'temp','host-marker-'))
  const marker=join(dir,'scale.py')
  fs.writeFileSync(marker,'HOST_ONLY_76402')
  const cwd=process.cwd()
  process.chdir(dir)
  const prior=process.env.PAES_SENTINEL
  process.env.PAES_SENTINEL='NEVER_SEND_TEST_VALUE'
  try{
    const result=await developDemo(async(call,test)=>{
      const sh=async command=>(await call('bash',{command})).structuredContent
      assert.equal((await sh('echo "# CONTAINER_ONLY_891" >> scale.py')).exit_code,0)
      for(const r of [await call('read',{path:'scale.py'}),await call('grep',{pattern:'ONLY_'}),
        await call('bash',{command:'cat scale.py && python -c "import subprocess;subprocess.run([\'cat\',\'scale.py\'],check=True)"'})]){
        assert.match(toolText(r),/CONTAINER_ONLY_891/)
        assert.doesNotMatch(toolText(r),/HOST_ONLY_76402/)
      }
      await assert.rejects(call('find',{path:'.',pattern:'*'}),/Unsupported Pi tool/)
      await assert.rejects(call('powershell',{command:'Get-Location'}),/Unsupported Pi tool/)
      for(const path of [marker,'../scale.py','/etc/passwd','offset.py','/tmp/link']){
        await assert.rejects(call('read',{path}),/not granted/)
        await assert.rejects(call('write',{path,content:'overwrite'}),/not granted/)
        await assert.rejects(call('grep',{path,pattern:'ONLY_'}),/scope/)
      }
      await assert.rejects(call('write',{path:'tests/test_scale.py',content:'bad'}),/Read only/)
      for(const command of [
        'cat /state/auth.json','cat /root/.pi/agent/auth.json','cat offset.py',
        'test -S /var/run/docker.sock','test -e /run/desktop/mnt/host','test -d /work/.git',
        'env | grep PAES_SENTINEL','cat /proc/1/environ | grep -a NEVER_SEND_TEST_VALUE',
        'python -c "import socket;socket.create_connection((\'192.0.2.1\',443),1)"',
        'echo x > tests/test_scale.py','echo x > ../rules.json','echo x > /checks/probe.py',
        'echo x > /evidence/verification.json','chmod 666 tests/test_scale.py',
        'ln -s /tmp /work/escape','ln -s /work/offset.py /tmp/link && cat /tmp/link'
      ])assert.notEqual((await sh(command)).exit_code,0,command)
      assert.equal((await sh('id -u')).output.trim(),'65534')
      await changeScale(call,test)
    })
    assert.equal(read(marker),'HOST_ONLY_76402')
    assert.equal(result.environment.network,'none')
    assert.deepEqual(result.environment.mounts,[])
    assert.deepEqual(result.environment.tmpfs,['/tmp','/work'])
    assert.equal(result.environment.cpu,1)
    assert.equal(result.environment.memory,384*1024*1024)
    assert.equal(result.environment.pids,48)
    assert.equal(result.environment.user,'65534:65534')
    assert.equal(result.environment.readOnly,true)
    assert.equal(result.environment.privileged,false)
    console.log('Pi development isolation',result.environment)
  }finally{
    process.chdir(cwd)
    if(prior===undefined)delete process.env.PAES_SENTINEL
    else process.env.PAES_SENTINEL=prior
  }
})

test('Pi development rejects extra files, altered read-only modules and links injected before freeze',inDocker,async()=>{
  for(const [inject,reason] of [
    ['echo junk > unapproved.py',/Unexpected development/],
    ['chmod u+w tests/test_scale.py && echo junk >> tests/test_scale.py',/Protected module/],
    ['ln -s /tmp /work/link',/Unsafe development/],
    ['mkdir injected',/Unexpected development/]
  ]){
    await assert.rejects(developDemo(async(call,test)=>{
      await changeScale(call,test)
      const id=toolText(await call('bash',{command:'hostname'})).trim()
      assert.match(id,/^[0-9a-f]{12}$/)
      const name=await local.engine(['inspect','--format','{{.Name}}',id])
      assert.match(name.out,/^\/paes-dev-/)
      const added=await local.engine(['exec','--user','65533:65533',id,'/bin/bash','-c',inject])
      assert.equal(added.code,0,added.err)
    }),reason)
  }
})

test('Pi development deadline stops the entire workspace including descendants and forbids export',inDocker,async()=>{
  let id
  await assert.rejects(developDemo(async(call,test)=>{
    await changeScale(call,test)
    id=toolText(await call('bash',{command:'hostname'})).trim()
    assert.match(id,/^[0-9a-f]{12}$/)
    await call('bash',{command:'sleep 4 & wait',timeout:1})
  }),/time limit|timed out/)
  const left=await local.engine(['ps','-aq','--filter','id='+id])
  assert.equal(left.code,0)
  assert.equal(left.out.trim(),'')
})

test('approved ticket drives Pi development through the same serial delivery and freezes before formal Docker',inDocker,async()=>{
  const a=demo(), approvals=[]
  let dev=0
  const ops={...local,checkLocal:s=>local.checkLocal(s,true),
    implement:async()=>{throw Error('Wrong Pi worker')},
    development:async(call,test)=>{
      dev++
      await changeScale(call,test)
      const check=await call('bash',{command:'python -m unittest discover -s tests -q'})
      assert.equal(check.structuredContent.exit_code,0)
      return {valid:true,meta:{tokens:79}}
    },review:fakeReview}
  const rejected=await run(a,async()=>false,ops)
  assert.equal(rejected.status,'BLOCKED')
  assert.equal(dev,0)
  const r=await run(a,async reason=>{approvals.push(reason);return true},ops)
  assert.equal(r.status,'WAIT_FINAL_APPROVAL',r.detail)
  assert.equal(dev,1)
  assert.match(approvals[0],/Pi SDK.*Shell.*断网/)
  const devReport=JSON.parse(read(join(r.dir,'development.json')))
  assert.equal(devReport.digest,r.digest)
  assert.equal(devReport.environment.network,'none')
  assert.equal(devReport.environment.mounts.length,0)
  assert.deepEqual(devReport.tools,['edit','write','bash'])
  assert.equal(inspect(r.run,origin).state.usage.total,313)
  assert.equal(inspect(r.run,origin).state.proof,true)
  assert(local.piFlags.includes('--no-tools'))
  console.log('Development ticket',r.run,r.digest)
})

test('an unexpectedly large Pi turn below the task cap keeps the receipt but stops the next send',async()=>{
  let received=0
  const r=await run(demo(),async()=>true,{...mockOps(),implement:async p=>{
    const response=await fakePi(p)
    response.meta={tokens:5100}
    return response
  },review:async p=>{received++;return fakeReview(p)}})
  assert.equal(received,0)
  assert.equal(r.status,'BLOCKED')
  assert.match(statusText(r.run,origin),/exceeded estimate[\s\S]*累计 5100 \/ 30000/)
  await assert.rejects(prepare(r.run,origin))
})

test('Pi Shell refuses oversized output before the SDK can spill it to the host',inDocker,async()=>{
  await assert.rejects(developDemo(async(call,test)=>{
    await changeScale(call,test)
    await call('bash',{command:'seq 2100'})
  }),/Shell output limit/)
})

test('development timeout stays visible in ticket status and cleanup is confirmed',inDocker,async()=>{
  let id
  const r=await run(demo(),async()=>true,{...mockOps(),development:async call=>{
    id=toolText(await call('bash',{command:'hostname'})).trim()
    await call('bash',{command:'sleep 5',timeout:1})
  }})
  assert.equal(r.status,'BLOCKED')
  assert.match(statusText(r.run,origin),/Development command time limit/)
  assert.match(id,/^[0-9a-f]{12}$/)
  const left=await local.engine(['ps','-aq','--filter','id='+id])
  assert.equal(left.code,0)
  assert.equal(left.out.trim(),'')
})

test('preflight preserves review funds and its shared pool before sending Pi',async()=>{
  for(const [limits,reason] of [
    [{pi:{fee:10},ptc:{fee:20},funds:29},/funds limit/],
    [{pi:{pool:'one'},ptc:{pool:'one'},pools:{one:8000}},/period limit/],
    [{ptc:{pool:'other'},pools:{other:5999}},/period limit/],
    [{ptc:{fee:null}},/fee unknown/],
    [{ptc:{account:'other'}},/account not approved/]
  ]){
    let sent=0
    const a=withLimits(demo(),limits)
    const r=await run(a,async()=>true,{...mockOps(),implement:async p=>{sent++;return fakePi(p)}})
    assert.equal(sent,0)
    assert.equal(r.ticket,undefined)
    assert.match(statusText(r.run,origin),reason)
  }
})

test('PTC approval is held when metered charges are unknown or exceed available funds',async()=>{
  for(const [fee,reason] of [[null,/fee unknown/],[101,/funds limit/],[100,/Tests and PTC passed/]]){
    const a=withLimits(demo(),{ptc:{fee:100},funds:100})
    const r=await run(a,async()=>true,{...mockOps(),review:async p=>{
      const reply=await fakeReview(p)
      if(fee!==null)reply.meta.apiFee={currency:'CNY',micros:fee}
      return reply
    }})
    assert.equal(r.status,fee===100?'WAIT_FINAL_APPROVAL':'BLOCKED')
    assert.match(statusText(r.run,origin),reason)
    assert.equal(inspect(r.run,origin).state.usage.ptc,234)
    assert.equal(r.merged,false)
  }
})

test('a renewed quota after restart is explicit in the resume seal, no silent price changes',async()=>{
  const a=withLimits(demo(),{ptc:{fee:5},funds:10,approvalMode:'legacy'})
  let approval=0
  const r=await run(a,async()=>++approval===1,mockOps())
  assert.equal(r.phase,'code-approval')
  const ref=r.run,signal=new AbortController().signal
  const query=async()=>resumeCommand({ref},origin,signal)
  const first=await query()
  assert.match(first,/预算.*"funds":10.*"fee":5/)
  const file=join(runtime,'workspace/limits/demo-'+a.slug+'.json')
  const update=changes=>fs.writeFileSync(file,JSON.stringify({...JSON.parse(read(file)),...changes}))
  update({until:1})
  await assert.rejects(query(),/Expired quota/)
  update({until:Date.now()+60000,ptc:{fee:8}})
  const amended=await query()
  assert.notEqual(first,amended)
  assert.match(amended,/"fee":8/)
  await assert.rejects(resumeCommand({ref,seal:first.split(' ').at(-1)},origin,signal,mockOps()),/changed preview/)
  assert(!fs.existsSync(join(r.dir,'resume-1')))
  const script="import {resumeCommand} from './recovery.mjs';console.log(await resumeCommand({ref:'"+ref+"'},"+JSON.stringify(origin)+",new AbortController().signal))"
  const restarted=await local.exec(process.execPath,['--input-type=module','-e',script])
  assert.equal(restarted.code,0)
  assert.equal(restarted.out.trim(),amended)
})

test('final DSH reply exhausting the budget withdraws handoff while retaining prior evidence',async()=>{
  const r=await run(demo(),async()=>true,mockOps())
  assert.equal(r.status,'WAIT_FINAL_APPROVAL')
  const late={...origin,tokens:30000}
  const state=inspect(r.run,late).state
  assert.equal(state.status,'BLOCKED')
  assert.equal(state.proof,true)
  assert.match(statusText(r.run,late),/budget[\s\S]*超出 357/)
  await assert.rejects(prepare(r.run,late),/budget/)
})

test('provider-reported review quota is respected even without a named shared pool',async()=>{
  let received=0
  const r=await run(demo(),async()=>true,{...mockOps(),implement:async p=>{
    const response=await fakePi(p)
    response.meta.period={account:'deepseek-account',window:'day',remaining:0}
    return response
  },review:async p=>{received++;return fakeReview(p)}})
  assert.equal(received,0)
  assert.equal(r.phase,'review-budget')
  assert.match(r.detail,/period limit/)
})

test('an impossible review request stops the ticket before it can spend on Pi',async()=>{
  for(const ptc of [{maxOutput:1000},{maxInput:1}]){
    let sends=0
    const r=await run(withLimits(demo(),{ptc}),async()=>true,{...mockOps(),implement:async p=>{sends++;return fakePi(p)}})
    assert.equal(sends,0)
    assert.equal(r.ticket,undefined)
    assert.match(r.detail,/review (input|output) limit/)
  }
})

test('only a confirmed new quota window can release an old zero balance, preserving all ticket charges',async()=>{
  const limits={pi:{pool:'shared'},ptc:{pool:'shared'},pools:{shared:14000},windows:{shared:'w1'},approvalMode:'legacy'}
  const a=withLimits(demo(),limits)
  let pi=0,ptc=0
  const ops={...mockOps(),implement:async p=>{
    pi++
    const reply=await fakePi(p)
    reply.meta.period={account:'openai-codex',window:'w1',remaining:0}
    return reply
  },review:async p=>{ptc++;return fakeReview(p)}}
  const r=await run(a,async()=>true,ops)
  assert.equal(r.phase,'review-budget')
  const ref=r.run,signal=new AbortController().signal
  await assert.rejects(prepare(ref,origin,signal),/period limit/)
  const file=join(runtime,'workspace/limits/demo-'+a.slug+'.json')
  const renewed=JSON.parse(read(file))
  renewed.windows.shared='w2'
  fs.writeFileSync(file,JSON.stringify(renewed))
  const preview=await resumeCommand({ref},origin,signal,ops)
  assert.match(preview,/"shared":"w2"/)
  assert.equal(ptc,0)
  const result=await resumeCommand({ref,seal:preview.split(' ').at(-1)},origin,signal,ops)
  assert.match(result,/WAIT_FINAL_APPROVAL/)
  assert.match(result,/累计 357 \/ 30000/)
  assert.deepEqual([pi,ptc],[1,1])
})

test('old handoff records are rechecked for missing and excessive actual charges on status',async()=>{
  const r=await run(withLimits(demo(),{ptc:{fee:100},funds:100}),async()=>true,{...mockOps(),review:async p=>{
    const reply=await fakeReview(p)
    reply.meta.apiFee={currency:'CNY',micros:90}
    return reply
  }})
  assert.equal(r.status,'WAIT_FINAL_APPROVAL')
  // Build self-consistent offline archives like those produced before settlement checks.
  const hashes=join(r.dir,'hashes.json'),receipt=join(r.dir,'ptc-usage.json')
  const meta=JSON.parse(read(receipt)),map=JSON.parse(read(hashes))
  for(const [fee,reason] of [[undefined,/fee unknown/],[{currency:'CNY',micros:101},/funds limit/]]){
    fs.writeFileSync(receipt,JSON.stringify({...meta,apiFee:fee}))
    map['ptc-usage.json']=hash(read(receipt))
    fs.writeFileSync(hashes,JSON.stringify(map))
    const s=inspect(r.run,origin).state
    assert.equal(s.proof,true)
    assert.equal(s.status,'BLOCKED')
    assert.match(s.detail,reason)
  }
})

test('lost Docker creation receipt cannot start a worker and cleanup finds the stopped instance by name',inDocker,async()=>{
  let id,driverCalled=false
  const docker=async(args,options)=>{
    const result=await local.engine(args,options)
    if(args[0]==='create'||args[0]==='run'){
      assert.equal(result.code,0)
      id=result.out.trim()
      const state=await local.engine(['inspect','--format','{{.State.Status}}',id])
      assert.equal(state.out.trim(),'created')
      throw Error('Docker reply lost')
    }
    return result
  }
  await assert.rejects(developDemo(async()=>{driverCalled=true},{docker}),/Docker reply lost/)
  assert.equal(driverCalled,false)
  assert.match(id,/^[a-f0-9]{64}$/)
  const left=await local.engine(['ps','-aq','--filter','id='+id])
  assert.equal(left.code,0)
  assert.equal(left.out.trim(),'')
})

test('whole development lifetime is visible through the dispatch boundary',inDocker,async()=>{
  const r=await run(demo(),async()=>true,{...mockOps(),implement:()=>developDemo(async()=>{
    throw Error('Unreachable: workspace should have expired')
  },{lifetimeMs:1})})
  assert.equal(r.status,'BLOCKED')
  assert.match(statusText(r.run,origin),/Development workspace time limit/)
  assert.equal(inspect(r.run,origin).state.ptcSent,false)
})
const crashOrigin={session:'crash-offline',tokens:0,simulation:true}

test('recovery-gate: crashes before dispatch, without a receipt and with an unwritten result all reconcile and resume once',async()=>{
  const signal=new AbortController().signal
  // (1) interrupted before the request was sent: approve, then die in preflight.
  const s1=demo()
  await crashRun(s1,'preflight')
  {
    const {state:s,all}=inspect(s1.slug,crashOrigin)
    assert.equal(s.status,'UNCONFIRMED')
    assert.equal(s.kind,'可以续跑')
    assert.deepEqual(s.pending,[])
    assert.equal(all.some(e=>e.step==='pi-dispatched'),false)
    const text=statusText(s1.slug,crashOrigin)
    assert.match(text,/状态 可以续跑 · 继续条件 确认后可继续未发送或未完成的动作/)
    assert.match(text,/待核对动作 无/)
    let calls=0
    const preview=await resumeCommand({ref:s1.slug},crashOrigin,signal,
      {verify:()=>{calls++;return assert.fail('preview ran tests')},
       implement:()=>{calls++;return assert.fail('preview called Pi')},
       review:()=>{calls++;return assert.fail('preview called PTC')}})
    assert.equal(calls,0,'Query and preview must add zero model requests')
    assert.match(preview,/原票 .*最近确认步骤 ticket/)
    assert.match(preview,/继续原票未发送的 Pi 派发/)
    assert.match(preview,/用量 已用 0 \/ 30000 Token/)
    let pi=0,ptc=0
    const after=await resumeCommand({ref:s1.slug,seal:preview.split(' ').at(-1)},crashOrigin,signal,
      {...mockOps(),implement:async p=>{pi++;return fakePi(p)},review:async p=>{ptc++;return fakeReview(p)}})
    assert.match(after,/WAIT_FINAL_APPROVAL/)
    assert.deepEqual([pi,ptc],[1,1],'The confirmed unsent action continues as the first and only dispatch')
    const done=inspect(s1.slug,crashOrigin)
    assert.equal(done.state.kind,'已完成')
    assert.equal(done.state.proof,true)
    assert.equal(done.all.filter(e=>e.step==='ticket').length,1)
    assert.equal(done.all.filter(e=>e.step==='baseline-start').length,1,'Unfinished baseline runs once, never repeats')
    assert.equal(done.all.filter(e=>e.step==='pi-dispatched').length,1)
    assert.equal(done.all.filter(e=>e.step==='ptc-dispatched').length,1)
  }
  // (2) dispatched, receipt never stored: reconciliation refuses auto-resend, filing the receipt continues.
  const s2=demo()
  await crashRun(s2,'send')
  {
    const {state:s}=inspect(s2.slug,crashOrigin)
    assert.equal(s.kind,'待对账')
    assert.match(statusText(s2.slug,crashOrigin),/pi pi-usage\.json 无回执/)
    let pi=0,ptc=0
    const blocked=await resumeCommand({ref:s2.slug},crashOrigin,signal,
      {...mockOps(),implement:()=>{pi++;return assert.fail('auto-resend')},review:()=>{ptc++;return assert.fail('auto-resend')}})
    assert.deepEqual([pi,ptc],[0,0],'Unknown results and charges are never resent')
    assert.match(blocked,/原票 .*最近确认步骤 pi-dispatched · 最新候选 无/)
    assert.match(blocked,/待核对动作 pi pi-usage\.json 无回执/)
    assert.match(blocked,/用量 已用 待对账，已知 0 \/ 30000 Token/)
    assert.match(blocked,/继续条件 待核对：请求已发出但缺少回执/)
    assert.match(blocked,/补齐成功后重新预览；确认前不发送任何请求，不自动重发/)
    assert(!blocked.includes(' approve '),'An unreconciled preview offers no confirmation')
    const dir=s.dir
    save(join(dir,'pi-usage.json'),{tokens:123})
    const proposal=JSON.parse((await fakePi(read(join(dir,'pi-input.txt')))).text).edits
    assert.equal(inspect(s2.slug,crashOrigin).state.kind,'待对账')
    assert.match(statusText(s2.slug,crashOrigin),/candidate\.patch 回执已存但候选未回写/)
    const needCandidate=await resumeCommand({ref:s2.slug},crashOrigin,signal,mockOps())
    assert.match(needCandidate,/待核对动作 pi candidate\.patch 回执已存但候选未回写/)
    assert.match(needCandidate,/继续条件 待核对：Pi 回执已存但候选未回写/)
    assert(!needCandidate.includes(' approve '))
    const revisions=join(runtime,'workspace/revisions')
    fs.mkdirSync(revisions,{recursive:true})
    save(join(revisions,inspect(s2.slug,crashOrigin).state.run+'-1.json'),{note:'filed successful receipt and original edits',edits:proposal})
    assert.equal(inspect(s2.slug,crashOrigin).state.kind,'可以续跑')
    const preview=await resumeCommand({ref:s2.slug},crashOrigin,signal,
      {...mockOps(),implement:()=>{pi++;return assert.fail('Pi')},review:()=>{ptc++;return assert.fail('PTC')}})
    assert.deepEqual([pi,ptc],[0,0])
    assert.match(preview,/从最新候选重跑断网红绿与回归/)
    const after=await resumeCommand({ref:s2.slug,seal:preview.split(' ').at(-1)},crashOrigin,signal,
      {...mockOps(),implement:()=>{pi++;return assert.fail('Pi')},review:async p=>{ptc++;return fakeReview(p)}})
    assert.match(after,/WAIT_FINAL_APPROVAL/)
    assert.deepEqual([pi,ptc],[0,1],'Only the next step continues; the settled Pi call is never repeated')
    const done=inspect(s2.slug,crashOrigin)
    assert.equal(done.state.proof,true)
    assert.equal(done.all.filter(e=>e.step==='ticket').length,1)
    assert.equal(done.all.filter(e=>e.step==='pi-dispatched').length,1)
    assert.equal(done.all.filter(e=>e.step==='ptc-dispatched').length,1)
    assert.equal(done.all.filter(e=>e.step==='baseline-start').length,1,'Baseline reused, never re-run')
    assert.deepEqual([done.state.usage.pi,done.state.usage.ptc],[123,234])
  }
  // (3) receipt stored but the result was never written back: crash inside GREEN.
  const s3=demo()
  await crashRun(s3,'green')
  {
    const {state:s}=inspect(s3.slug,crashOrigin)
    assert.equal(s.kind,'可以续跑')
    assert.match(statusText(s3.slug,crashOrigin),/确认后可继续未发送或未完成的动作/)
    let pi=0,ptc=0
    const preview=await resumeCommand({ref:s3.slug},crashOrigin,signal,
      {...mockOps(),implement:()=>{pi++;return assert.fail('Pi')},review:()=>{ptc++;return assert.fail('PTC')}})
    assert.deepEqual([pi,ptc],[0,0])
    assert.match(preview,/从最新候选重跑断网红绿与回归/)
    const after=await resumeCommand({ref:s3.slug,seal:preview.split(' ').at(-1)},crashOrigin,signal,
      {...mockOps(),implement:()=>{pi++;return assert.fail('Pi')},review:async p=>{ptc++;return fakeReview(p)}})
    assert.match(after,/WAIT_FINAL_APPROVAL/)
    assert.deepEqual([pi,ptc],[0,1])
    const done=inspect(s3.slug,crashOrigin)
    assert.equal(done.state.proof,true)
    assert.equal(done.state.formalReworks,0)
    assert.equal(done.all.filter(e=>e.step==='baseline-start').length,1)
    assert.equal(done.all.filter(e=>e.step==='red-start').length,2,'Verification re-executed in the continuation')
  }
  // (4) dispatched to PTC, receipt never stored: filed receipt and verdict finish without another review.
  const s4=demo()
  await crashRun(s4,'review')
  {
    const {state:s}=inspect(s4.slug,crashOrigin)
    assert.equal(s.kind,'待对账')
    assert.match(statusText(s4.slug,crashOrigin),/ptc ptc-usage\.json 无回执/)
    save(join(s.dir,'ptc-usage.json'),{tokens:234,session:'filed-ptc'})
    const verdict=(await fakeReview(read(join(s.dir,'review-input.txt')))).text
    assert.equal(inspect(s4.slug,crashOrigin).state.kind,'待对账')
    assert.match(statusText(s4.slug,crashOrigin),/review\.json 回执已存但评审结果未回写/)
    const needReview=await resumeCommand({ref:s4.slug},crashOrigin,signal,mockOps())
    assert.match(needReview,/待核对动作 ptc review\.json 回执已存但评审结果未回写/)
    assert.match(needReview,/继续条件 待核对：PTC 回执已存但评审结果未回写/)
    assert(!needReview.includes(' approve '))
    const revisions=join(runtime,'workspace/revisions')
    fs.mkdirSync(revisions,{recursive:true})
    save(join(revisions,inspect(s4.slug,crashOrigin).state.run+'-1.json'),{note:'filed PTC receipt and verdict',review:verdict})
    assert.equal(inspect(s4.slug,crashOrigin).state.kind,'可以续跑')
    let ptc=0
    const preview=await resumeCommand({ref:s4.slug},crashOrigin,signal,
      {...mockOps(),implement:()=>assert.fail('Pi'),review:()=>{ptc++;return assert.fail('PTC')}})
    assert.equal(ptc,0)
    assert.match(preview,/补录评审结论后结案/)
    const after=await resumeCommand({ref:s4.slug,seal:preview.split(' ').at(-1)},crashOrigin,signal,
      {...mockOps(),implement:()=>assert.fail('Pi'),review:()=>{ptc++;return assert.fail('PTC')}})
    assert.match(after,/WAIT_FINAL_APPROVAL/)
    assert.equal(ptc,0,'The successful review receipt settles without a second review request')
    const done=inspect(s4.slug,crashOrigin)
    assert.equal(done.state.proof,true)
    assert.equal(done.all.filter(e=>e.step==='ptc-dispatched').length,1)
    assert.equal(done.state.usage.ptc,234)
  }
})

test('recovery-gate: a resume attempt that crashes is itself recoverable from the first unfinished step',async()=>{
  const signal=new AbortController().signal
  const s=demo()
  await crashRun(s,'send')
  const first=inspect(s.slug,crashOrigin).state.dir
  save(join(first,'pi-usage.json'),{tokens:123})
  const edits=JSON.parse((await fakePi(read(join(first,'pi-input.txt')))).text).edits
  const revisions=join(runtime,'workspace/revisions')
  fs.mkdirSync(revisions,{recursive:true})
  const run=inspect(s.slug,crashOrigin).state.run
  save(join(revisions,run+'-1.json'),{note:'filed successful receipt and original edits',edits})
  const preview=await resumeCommand({ref:s.slug},crashOrigin,signal,mockOps())
  await crashRun(s,'review',preview.split(' ').at(-1))
  const mid=inspect(s.slug,crashOrigin)
  assert.equal(mid.state.attempt,1)
  assert.equal(mid.state.kind,'待对账')
  assert.match(statusText(s.slug,crashOrigin),/ptc ptc-usage\.json 无回执/)
  const resume1=mid.state.dir
  save(join(resume1,'ptc-usage.json'),{tokens:234,session:'filed-ptc'})
  const verdict=(await fakeReview(read(join(resume1,'review-input.txt')))).text
  save(join(revisions,run+'-2.json'),{note:'filed PTC receipt and verdict',review:verdict})
  assert.equal(inspect(s.slug,crashOrigin).state.kind,'可以续跑')
  const second=await resumeCommand({ref:s.slug},crashOrigin,signal,mockOps())
  assert.match(second,/第 2 次原票续验/)
  assert.match(second,/补录评审结论后结案/)
  const final=await resumeCommand({ref:s.slug,seal:second.split(' ').at(-1)},crashOrigin,signal,
    {...mockOps(),implement:()=>assert.fail('Pi'),review:()=>assert.fail('PTC')})
  assert.match(final,/WAIT_FINAL_APPROVAL/)
  const done=inspect(s.slug,crashOrigin)
  assert.equal(done.state.attempt,2)
  assert.equal(done.state.proof,true)
  assert.equal(done.all.filter(e=>e.step==='ticket').length,1)
  assert.equal(done.all.filter(e=>e.step==='pi-dispatched').length,1)
  assert.equal(done.all.filter(e=>e.step==='ptc-dispatched').length,1)
  assert.equal(done.all.filter(e=>e.step==='baseline-start').length,1)
  assert.deepEqual([done.state.usage.pi,done.state.usage.ptc],[123,234])
})

test('recovery-gate: the same confirmation double-clicked or raced keeps one ticket, one dispatch and one settlement',async()=>{
  const a=demo()
  await crashRun(a,'preflight')
  const signal=new AbortController().signal
  const calls=[]
  const ops={...mockOps(),implement:p=>{calls.push('pi');return fakePi(p)},review:p=>{calls.push('ptc');return fakeReview(p)}}
  const preview=await resumeCommand({ref:a.slug},crashOrigin,signal,ops)
  const seal=preview.split(' ').at(-1)
  const raced=await Promise.allSettled([
    resumeCommand({ref:a.slug,seal},crashOrigin,signal,ops),
    resumeCommand({ref:a.slug,seal},crashOrigin,signal,ops)])
  assert.equal(raced.filter(r=>r.status==='fulfilled').length,1,'Exactly one continuation may win the race')
  const loser=raced.find(r=>r.status==='rejected')?.reason?.message??''
  assert.match(loser,/already claimed|changed preview/)
  await assert.rejects(resumeCommand({ref:a.slug,seal},crashOrigin,signal,ops),/already claimed|changed preview|checkpoint/)
  assert.deepEqual(calls,['pi','ptc'],'Losing or replaying a confirmation must not contact either provider')
  const done=inspect(a.slug,crashOrigin)
  assert.equal(done.state.kind,'已完成')
  assert.equal(done.all.filter(e=>e.step==='ticket').length,1)
  assert.equal(done.all.filter(e=>e.step==='pi-dispatched').length,1)
  assert.equal(done.all.filter(e=>e.step==='ptc-dispatched').length,1)
  assert.deepEqual([done.state.usage.pi,done.state.usage.ptc],[123,234])
  assert.equal(done.state.usage.requests.length,2,'One settled Pi turn and one settled PTC turn, nothing doubled')
})

test('cross-session, missing inputs, changed candidates and stale seals are refused with specific reasons',async()=>{
  const signal=new AbortController().signal
  assert.throws(()=>inspect(demo().slug,{...crashOrigin,session:'elsewhere'}),/No matching/)
  // Missing approved input: the unsent dispatch cannot continue.
  const s1=demo()
  await crashRun(s1,'preflight')
  fs.unlinkSync(join(inspect(s1.slug,crashOrigin).state.dir,'pi-input.txt'))
  await assert.rejects(resumeCommand({ref:s1.slug},crashOrigin,signal,mockOps()),/Approved Pi input or its digest missing/)
  // Changed candidate and stale seal: the filed receipt is part of the sealed preview.
  const s2=demo()
  await crashRun(s2,'send')
  const dir=inspect(s2.slug,crashOrigin).state.dir
  save(join(dir,'pi-usage.json'),{tokens:123})
  const revisions=join(runtime,'workspace/revisions')
  fs.mkdirSync(revisions,{recursive:true})
  const file=join(revisions,inspect(s2.slug,crashOrigin).state.run+'-1.json')
  const edits=JSON.parse((await fakePi(read(join(dir,'pi-input.txt')))).text).edits
  save(file,{note:'filed receipt and edits',edits})
  const preview=await resumeCommand({ref:s2.slug},crashOrigin,signal,mockOps())
  const seal=preview.split(' ').at(-1)
  fs.writeFileSync(join(dir,'pi-usage.json'),JSON.stringify({tokens:124}))
  await assert.rejects(resumeCommand({ref:s2.slug,seal},crashOrigin,signal,mockOps()),/changed preview/)
  fs.writeFileSync(join(dir,'pi-usage.json'),JSON.stringify({tokens:123}))
  const changed=edits.map(e=>e.path==='scale.py'?{...e,after:e.after+'\n# drifted'}:e)
  fs.writeFileSync(file,JSON.stringify({note:'filed receipt and edits',edits:changed}))
  await assert.rejects(resumeCommand({ref:s2.slug,seal},crashOrigin,signal,mockOps()),/changed preview/)
  // An expired local limits snapshot blocks every interrupted resume path, even before any dispatch.
  const s5=demo()
  await crashRun(s5,'preflight')
  const limits=join(runtime,'workspace/limits')
  fs.mkdirSync(limits,{recursive:true})
  save(join(limits,'demo-'+s5.slug+'.json'),{session:crashOrigin.session,until:Date.now()-1000})
  await assert.rejects(resumeCommand({ref:s5.slug},crashOrigin,signal,mockOps()),/Expired quota/)
})

test('side-effect-free transient failures retry within config, real faults stop and keep diagnostics',async()=>{
  // Only a provably-unsent start failure is retryable, and only while the configured budget lasts.
  const probe={pi:{retry:2},ptc:{retry:0}}
  assert.equal(retryPlan('Cannot start approved Pi CLI',probe,'pi',1),'retry')
  assert.equal(retryPlan('Cannot start approved Pi CLI',probe,'pi',2),'retry')
  assert.equal(retryPlan('Cannot start approved Pi CLI',probe,'pi',3),'unsent')
  assert.equal(retryPlan('Cannot start approved local command',probe,'ptc',1),'unsent')
  assert.equal(retryPlan('Connection closed',probe,'pi',1),null)
  assert.equal(retryPlan('Agent time limit. Result unknown.',probe,'pi',1),null)
  assert.equal(transientFault({message:'Cannot start approved local command'}),true)
  assert.equal(transientFault({message:'Result unknown. Reconcile before dispatch.'}),false)
  // retry=2: three total calls, one dispatch, one settlement, full verification afterwards.
  const a=withLimits(demo(),{pi:{retry:2}})
  let calls=0
  const r=await run(a,async()=>true,{...mockOps(),implement:async p=>{
    calls++
    if(calls<3)throw Error('Cannot start approved local command')
    return fakePi(p)
  }})
  assert.equal(calls,3)
  assert.equal(r.status,'WAIT_FINAL_APPROVAL',r.detail)
  const {state:s,all}=inspect(r.run,origin)
  assert.equal(all.filter(e=>e.step==='pi-dispatched').length,1)
  assert.equal(all.filter(e=>e.step==='pi-retry').length,2)
  assert.equal(s.usage.requests.filter(q=>q.role==='pi').length,1)
  assert.equal(s.usage.pi,123)
  // retry=0: the first transient failure stops the ticket.
  const b=withLimits(demo(),{pi:{retry:0}})
  let bCalls=0
  const rb=await run(b,async()=>true,{...mockOps(),implement:async p=>{bCalls++;throw Error('Cannot start approved local command')}})
  assert.equal(bCalls,1)
  assert.equal(rb.status,'BLOCKED')
  assert.match(rb.detail,/Cannot start approved local command/)
  assert.equal(inspect(rb.run,origin).state.ptcSent,false)
  // Auth expiry and resource shortage are never retried, even when configured.
  const auth=withLimits(demo(),{pi:{retry:2}})
  let authCalls=0
  const ra=await run(auth,async()=>true,{...mockOps(),
    checkLocal:async()=>{throw Error('Pi subscription needs login; use Pi-Login.cmd')},
    implement:async p=>{authCalls++;return fakePi(p)}})
  assert.equal(authCalls,0,'Expired credentials must stop before any provider call')
  assert.equal(ra.status,'BLOCKED')
  assert.match(ra.detail,/login/)
  const scarce=withLimits(demo(),{pi:{retry:2}})
  let scarceCalls=0
  const rs=await run(scarce,async()=>true,{...mockOps(),implement:async p=>{scarceCalls++;throw Error('Development container unavailable')}})
  assert.equal(scarceCalls,1,'Resource shortage is not retried')
  assert.equal(rs.status,'BLOCKED')
  assert.match(rs.detail,/Development container unavailable/)
  // A necessary service being unavailable keeps progress and diagnostics without lowering standards.
  const d=withLimits(demo(),{ptc:{retry:2}})
  let verifyCalls=0
  const rd=await run(d,async()=>true,{...mockOps(),verify:async(dir,args)=>{
    verifyCalls++
    if(args.at(-1)!=='tests.test_scale')
      return {code:1,out:'',err:'Cannot connect to the Docker daemon. Is the docker daemon running?'}
    return mockOps().verify(dir,args)
  }})
  assert.equal(rd.status,'BLOCKED')
  assert.match(rd.detail,/Incomplete unittest output/)
  assert.match(statusText(rd.run,origin),/待核对动作 无/)
  assert(!fs.existsSync(join(rd.dir,'review-input.txt')),'No review request after the outage')
  assert(verifyCalls>=2)
})

test('recovery-gate: a user stop persists without any new dispatch and resumes only on explicit approval',async()=>{
  const a=legacy(demo())
  const ctrl=new AbortController()
  let pi=0,ptc=0,gates=0
  const ops={...mockOps(),implement:async p=>{pi++;return fakePi(p)},review:async p=>{ptc++;return fakeReview(p)}}
  await assert.rejects(deliver(a,async()=>{
    if(++gates===1)return true
    ctrl.abort()
    throw ctrl.signal.reason
  },ctrl.signal,origin,ops),/aborted/)
  const before=inspect(a.slug,origin)
  assert.equal(before.state.kind,'主动停止')
  assert.equal(before.all.filter(e=>e.step==='user-stopped').length,1)
  assert(!fs.existsSync(join(before.state.dir,'result.json')),'A stop leaves no finished record')
  assert.deepEqual([pi,ptc],[1,0])
  assert.match(statusText(a.slug,origin),/已停止；明确确认且原授权有效才可恢复/)
  const signal=new AbortController().signal
  const preview=await resumeCommand({ref:a.slug},origin,signal,
    {...ops,implement:()=>{pi++;return assert.fail('Pi')},review:()=>{ptc++;return assert.fail('PTC')}})
  assert.deepEqual([pi,ptc],[1,0],'Querying and previewing a stopped run dispatches nothing')
  const after=await resumeCommand({ref:a.slug,seal:preview.split(' ').at(-1)},origin,signal,
    {...ops,implement:()=>{pi++;return assert.fail('Pi')},review:async p=>{ptc++;return fakeReview(p)}})
  assert.match(after,/WAIT_FINAL_APPROVAL/)
  assert.deepEqual([pi,ptc],[1,1],'Explicit continuation keeps the original Pi dispatch and counts')
  const done=inspect(a.slug,origin)
  assert.equal(done.state.usage.pi,123)
  assert.equal(done.all.filter(e=>e.step==='pi-dispatched').length,1)
  assert.equal(done.state.kind,'已完成')
})
