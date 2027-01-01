// One original offline ticket. A missing receipt is never permission to repeat a ref update.
import fs from 'node:fs'
import {join} from 'node:path'
import {check,editable,hash,inside,read,save,same,jsonBytes} from './projects.mjs'
import {readRecord as get,verifyFrozenInputs} from './evidence.mjs'
import {budgetPolicy,checkContinuationBudget,costView,settlementIssue} from './budget.mjs'
import {checkDrift} from './adapters.mjs'
import {events} from './usage.mjs'
import {finalApproval,matchesApproval} from './final-approval.mjs'
import {gitTarget,previewGit} from './git-preview.mjs'
import {commitPreview,temporaryRoot,verifyCommit} from './git-commit.mjs'

// A killed host leaves a claim. Never remove another writer's claim: after a proven exit,
// contenders race for the same next slot using exclusive creation, just like resume-N.
async function withWriter(dir,action){
  let slot=0,file
  for(;;){
    const name=`delivery-writer-${slot++}.json`
    file=inside(dir,name)
    if(!fs.existsSync(file))break
    const {pid}=get(dir,name)
    check(Number.isSafeInteger(pid)&&pid>0,'Unknown delivery writer')
    try{process.kill(pid,0)}catch(e){
      if(e.code==='ESRCH')continue
      throw e
    }
    throw Error('Delivery already claimed by another writer')
  }
  try{save(file,{pid:process.pid})}catch(e){
    if(e.code==='EEXIST')throw Error('Delivery already claimed by another writer')
    throw e
  }
  try{return await action()}finally{fs.unlinkSync(file)}
}

async function approvedPreview(target,{prior,out,candidate,evidence},signal,expected){
  const plan=await previewGit(target,{prior,out,patch:candidate.patch,digest:candidate.digest,
    verification:evidence.verification,review:evidence.review},signal)
  check(!plan.conflicts.length,plan.conflicts.map(c=>c.path+': '+c.reason).join('; '))
  check(!expected||same(plan.preview,expected),'Git preview changed after approval')
  return plan
}

function openIntent(dir,root,origin,usage){
  const intent=get(dir,'delivery-intent.json')
  const {result:r,proofs,specHash,ticketHash}=intent
  const c=get(dir,'contract.json'),request=get(dir,'delivery-request.json'),claim=get(dir,'delivery-claim.json')
  const {preview,seal,candidate,evidence}=request
  const {slug,run,digest}=r
  check(c.project==='demo'&&c.origin.simulation&&origin.session===c.origin.session&&c.target.root===temporaryRoot(root)&&
    c.run===run&&c.slug===slug&&r.dir===dir&&request.run===run&&request.ticket===r.ticket&&
    request.operation.write&&!request.operation.push&&c.approvalMode==='two-fixed','Unbound local delivery')
  const relativeTicket=`.scratch/${slug}/issues/01-${slug}.md`
  const scratch=join(root,'.scratch'),ticket=inside(scratch,relativeTicket.slice('.scratch/'.length))
  check(ticket===r.ticket&&hash(read(inside(scratch,slug+'/spec.md')))===specHash,'Ticket or specification changed')
  const requestDigest=proofs['delivery-request.json']
  check(matchesApproval(request,{digest,base:c.base,verification:proofs['verification.json'],review:proofs['review.json']})&&
    claim.seal===seal&&claim.requestDigest===requestDigest&&claim.digest===digest&&candidate.digest===proofs['candidate.patch']&&
    hash(candidate.patch)===digest&&preview.root===root&&preview.branch===c.target.branch&&preview.base===c.target.head&&
    preview.candidate===digest&&preview.verification===evidence.verification&&preview.review===evidence.review&&
    evidence.verdict==='approve'&&same(preview.files.map(f=>f.path),candidate.files)&&candidate.files.every(f=>
      f===c.test&&f==='tests/test_'+slug.replaceAll('-','_')+'.py'||c.files.includes(f)&&editable('demo',f)),
    'Approval, scope or evidence mismatch')
  const journal=events(dir)
  const decision=journal.at(-1)
  check(journal.some(e=>e.step==='decision'&&e.phase==='contract'&&e.granted===true)&&
    journal.some(e=>e.step==='ticket'&&e.ticket===ticket&&e.contractHash===proofs['contract.json']),'Original authorization changed')
  check(decision?.step==='decision'&&decision.phase==='final-approval'&&decision.granted===true&&
    decision.request===hash(finalApproval(request).reason),'Final decision mismatch')
  const recheck=()=>{
    if(usage){
      const current=budgetPolicy(c,origin,c.policy,{development:c.native})
      checkContinuationBudget(usage,current)
      check(same(costView(current),costView(c.policy)),'Approved limits changed')
      const issue=settlementIssue(usage,current)
      check(!issue,issue)
    }
    check(same(get(dir,'delivery-intent.json'),intent),'Delivery intent changed')
    verifyFrozenInputs({dir,proofs:Object.entries(proofs),code:inside(dir,'code'),checks:inside(dir,'checks'),
      expected:evidence.greenDigest,trusted:c.trusted,locked:c.locked})
    check(hash(read(inside(scratch,slug+'/spec.md')))===specHash,'Specification changed')
  }
  recheck()
  const message=`PAES ${slug}\n\nPAES-Run: ${run}\nPAES-Ticket: ${relativeTicket}\nPAES-Candidate: ${digest}\nPAES-Approval: ${seal}\n`
  return {dir,c,intent,preview,request,requestDigest,message,ticket,ticketHash,recheck}
}

async function pendingEntries(ctx,signal){
  const {c,dir,ticket,ticketHash,preview,request:{candidate,evidence}}=ctx
  check(hash(read(ticket))===ticketHash,'Original ticket changed')
  await checkDrift(c,get(dir,'baseline.json'),c.test,signal,c.target.root)
  const prior=new Map(),out=new Map()
  for(const {path,before} of preview.files){
    prior.set(path,before===null?null:read(inside(c.target.root,path)))
    out.set(path,read(inside(dir,'code/'+path)))
  }
  return (await approvedPreview(c.target,{prior,out,candidate,evidence},signal,preview)).entries
}

async function publish(ctx,entries,onStep,signal,guard){
  const {dir,preview,message,recheck,ticket,ticketHash,request:{seal}}=ctx
  await onStep?.('before-commit')
  await commitPreview(preview,entries,message,signal,()=>{
    guard?.()
    recheck()
    check(hash(read(ticket))===ticketHash,'Original ticket changed')
  },attempt=>save(inside(dir,'delivery-attempt.json'),{seal,...attempt}))
  await onStep?.('after-ref')
  const delivery=await observed(ctx,signal)
  await onStep?.('after-commit')
  return delivery
}

async function observed(ctx,signal){
  const attempt=get(ctx.dir,'delivery-attempt.json')
  check(attempt.seal===ctx.request.seal,'Commit claim mismatch')
  const actual=await verifyCommit(ctx.preview,attempt,ctx.message,signal)
  const {seal,candidate,evidence}=ctx.request
  return {mode:'git',stub:false,verified:true,delivered:true,...actual,seal,requestDigest:ctx.requestDigest,
    digest:candidate.digest,verification:evidence.verification,review:evidence.review}
}

// All records, including the closed ticket, are deterministic. Never append twice on recovery.
async function closeTicket(ctx,delivery,onStep,signal){
  const {dir,intent,recheck,ticket,ticketHash}=ctx
  const proofs={...intent.proofs}
  for(const file of ['delivery-intent.json','delivery-attempt.json'])proofs[file]=hash(read(inside(dir,file)))
  const record=(file,value)=>{
    const path=inside(dir,file),text=jsonBytes(value)
    if(!fs.existsSync(path))save(path,text)
    check(read(path)===text,'Conflicting record: '+file)
    proofs[file]=hash(text)
  }
  recheck()
  record('delivery.json',delivery)
  await onStep?.('before-ticket')
  signal?.throwIfAborted()
  recheck()
  const note=`\nPAES ${intent.result.run} · 已核验本地提交 ${delivery.commit}\n\n`+
    `候选 SHA-256 ${delivery.digest}\n\nGit 差异 SHA-256 ${delivery.diffDigest}\n\n`+
    `运行证据 ${intent.result.run}：verification.json ${delivery.verification} · review.json ${delivery.review} · delivery.json ${proofs['delivery.json']}。未推送。\n`
  const current=read(ticket)
  const open=current.endsWith(note)?current.slice(0,-note.length).replace(/^Status: closed$/m,'Status: claimed'):current
  check(hash(open)===ticketHash&&/^Status: claimed$/m.test(open),'Original ticket changed')
  const closed=open.replace(/^Status: claimed$/m,'Status: closed')+note
  if(current!==closed){
    const temp=ticket+'.'+intent.result.run+'.tmp'
    if(!fs.existsSync(temp))save(temp,closed)
    check(read(temp)===closed&&hash(read(ticket))===ticketHash,'Ticket changed during closure')
    fs.renameSync(temp,ticket)
  }
  check(read(ticket)===closed,'Ticket closure unconfirmed')
  const result={...intent.result,status:'DELIVERED',detail:'Verified a single local demo commit and closed the original ticket.',
    delivery,delivered:true,ticketHash:hash(closed)}
  record('result.json',result)
  record('hashes.json',proofs)
  return result
}

async function reconcile(s,seal,origin,signal,root,onStep){
  const ctx=openIntent(s.dir,root,origin,s.delivered?null:s.usage)
  const attempted=fs.existsSync(inside(s.dir,'delivery-attempt.json'))
  const delivery=attempted?await observed(ctx,signal):null
  if(s.delivered){
    check(same(s.delivery,delivery),'Unconfirmed delivery record')
    return
  }
  const entries=attempted?null:await pendingEntries(ctx,signal)
  const binding=hash(JSON.stringify([s.run,ctx.request.seal,ctx.ticketHash,delivery?.commit??null,s.usage.total,s.usage.cap]))
  if(!seal)return [s.run+' · '+(delivery?'已核验提交 '+delivery.commit+'，仅补写原票和缺失记录':'尚未提交，复核已批准的本地差异后仅提交一次'),
    ctx.preview.diff,'/paes-resume '+s.run+' approve '+binding].join('\n')
  check(seal===binding,'Unconfirmed or changed preview')
  signal.throwIfAborted()
  await closeTicket(ctx,delivery??await publish(ctx,entries,onStep,signal),onStep,signal)
}

// Installed by the isolated test host, never by standardOps or by a tool argument.
export function offlineGit(root,onStep){
  temporaryRoot(root)
  return {
    async scope(project,signal){
      check(project==='demo','Only demo scope is authorized')
      return {project,root,target:await gitTarget(temporaryRoot(root),signal)}
    },
    preview:approvedPreview,
    deliver(intent,entries,signal,guard,usage){
      const {dir,origin}=intent.result
      return withWriter(dir,async()=>{
        save(inside(dir,'delivery-intent.json'),intent)
        const ctx=openIntent(dir,root,origin,usage)
        const delivery=await publish(ctx,entries,onStep,signal,guard)
        return closeTicket(ctx,delivery,onStep,signal)
      })
    },
    resume({state},seal,origin,signal){
      const action=()=>reconcile(state,seal,origin,signal,root,onStep)
      return seal&&!state.delivered?withWriter(state.dir,action):action()
    }
  }
}
