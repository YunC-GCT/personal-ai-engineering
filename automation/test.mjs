import assert from 'node:assert/strict'
import {test} from 'node:test'
import fs from 'node:fs'
import {join} from 'node:path'
import {demo,fakePi} from './fixture.mjs'
import {deliver,judge,scanTests} from './delivery.mjs'
import {validate,read,inside,rootFor,clean,hash,applyEdits,runtime} from './projects.mjs'
import * as local from './adapters.mjs'
import {inspect,statusText,prepare,resumeCommand} from './recovery.mjs'

const origin={session:'isolated-offline-test',tokens:0,simulation:true}
const run=(a,approve,ops)=>deliver(a,approve,new AbortController().signal,origin,ops)
const fakeReview=async input=>{
  const material=JSON.parse(input.split('\n').at(-1))
  assert.equal(hash(material.patch),material.patch_sha256)
  const text=JSON.stringify({verdict:'approve',coverage:'offline fixture only',summary:'Simulated review',
    limitations:'No external model called',findings:[],patch_sha256:material.patch_sha256})
  const sessionId='offline-simulated-ptc'
  return local.parseReview({code:0,err:'PAES_METER '+JSON.stringify({session:sessionId,usage:{totalTokens:234}}),
    out:[{type:'session',sessionId},{type:'final',sessionId,reason:{kind:'completed'},text}].map(e=>JSON.stringify(e)).join('\n')})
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
  const a=demo()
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
const mockOps=()=>({
  checkLocal:async()=>({mock:true,imageTest:local.testImage,compose:local.testPolicy}),implement:fakePi,review:fakeReview,
  verify:async (dir,args)=>{
    if(args[0]==='/checks/probe.py')return {code:0,out:'4 independent examples passed',err:''}
    const red=args.at(-1)!=='tests.test_scale' && read(join(dir,'code/scale.py')).includes('if not factor')
    const id='test_one ('+args.at(-1)+'.Example)'
    return {code:red?1:0,err:'',out:id+' ... '+(red?'FAIL\nFAIL: '+id+'\nAssertionError':'ok')+
      '\nRan 1 test in 0.1s\n'+(red?'FAILED (failures=1)':'OK')}
  }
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
  const a=demo()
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
  const r=await run(a,async()=>{approvals++;return true},{...local,implement:fakePi,review:fakeReview})
  console.log(JSON.stringify(r))
  assert.equal(r.status,'WAIT_FINAL_APPROVAL');assert.equal(approvals,2)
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
    {path:'tests/test_'+a.slug.replace('-','_')+'.py',before:'scale(7, 0)',after:'scale(9, 0)'}]}
  fs.writeFileSync(file,JSON.stringify(rev),{flag:'wx'})
  const preview=await resumeCommand({ref:r.run},who,signal,ops)
  const seal=preview.split(' ').at(-1)
  assert.match(seal,/^[a-f0-9]{64}$/)
  assert(!fs.existsSync(join(r.dir,'resume-1')))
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
