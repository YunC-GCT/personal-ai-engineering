// Session-scoped views over existing evidence. Only the interactive DSH command can approve a revision.
import fs from 'node:fs'
import {join} from 'node:path'
import {app,runtime,inside,check,read,hash,clean,snapshotDigest,basisDigest,compose,validate,applyEdits,projectScope,same,rootFor,analysisEndpoint} from './projects.mjs'
import {deliver,ticketLocation,scanTests,judge} from './delivery.mjs'
import {matchesApproval} from './final-approval.mjs'
import {standardOps} from './ops.mjs'
import {budgetPolicy,admit,settlementIssue,checkContinuationBudget} from './budget.mjs'
import {protectedTests,reworkProgress,reworkLimit,reworkInput} from './rework.mjs'
import * as local from './adapters.mjs'
import {idPattern,hex,safeFile,verifiedFile,readRecord as get} from './evidence.mjs'
import {count,bill,usageRows,events,receiptOf,unsentNames} from './usage.mjs'
import {routeText,contextualMaterial} from './routing.mjs'

const has=(dir,name)=>fs.existsSync(inside(dir,name))
const pendingText=list=>list.map(p=>p.role+' '+p.name+(p.missing?' '+p.missing:' 无回执')+
  (p.attempt?'（续验 '+p.attempt+'）':'')).join('，')||'无'
const reconciliation=message=>Object.assign(Error(message),{reconciliation:true})
const acceptanceValues=(c,acc)=>{
  if(acc!==undefined){
    check(c.approvalMode==='two-fixed','Acceptance change requires a two-fixed ticket')
    check(acc&&typeof acc==='object'&&!Array.isArray(acc)&&
      Object.keys(acc).every(k=>['regression','requiredArtifacts','redTest','redAssertion'].includes(k)),'Invalid acceptance change')
  }
  return {regression:acc?.regression??c.regression,requiredArtifacts:acc?.requiredArtifacts??c.requiredArtifacts,
    redTest:acc?.redTest??c.redTest,redAssertion:acc?.redAssertion??c.redAssertion}
}
const acceptanceKey=a=>[a.regression,a.requiredArtifacts??[],a.redTest??null,a.redAssertion??null]
const approvedAcceptance=c=>({regression:c.regression,requiredArtifacts:c.requiredArtifacts??[],
  redTest:c.redTest,redAssertion:c.redAssertion})

function findRun(ref,origin){
  check(typeof ref==='string'&&/^[a-z0-9-]{0,64}$/.test(ref),'Use a run ID or ticket slug')
  const base=inside(runtime,'workspace/deliveries')
  const ids=idPattern.test(ref)?[ref]:fs.readdirSync(base).filter(s=>idPattern.test(s)).sort().reverse()
  for(const id of ids){
    const dir=inside(base,id)
    if(!fs.existsSync(dir)||!has(dir,'events.jsonl'))continue
    const first=events(dir)[0]
    if(first?.origin?.session!==origin.session)continue
    const contract=has(dir,'contract.json')?get(dir,'contract.json'):first
    if(!ref||ref===id||ref===contract.slug)return {dir,run:id,contract}
  }
  throw Error('No matching run in this session. Open the original PAES chat.')
}
function proofIssue(dir,basis){
  let file='hashes.json'
  try{
    const map=get(dir,file)
    const required=['result.json','contract.json']
    const c=get(dir,'contract.json'),r=get(dir,'result.json')
    // Early archives predate event hashes. Never extend this exception to versioned contracts.
    if(c.version)required.push('events.jsonl')
    if(!['DISCUSSION','WAIT_AUTHORIZATION'].includes(r.status))required.push('baseline.json')
    if(r.failure){
      file='failure.json'
      required.push(file)
      const failure=get(dir,file)
      if(failure.version!==c.version||failure.digest!==r.digest||failure.kind!==r.failure||
        failure.sha256!==map[failure.phase+'.log']||map['candidate.patch']!==r.digest)return file
    }
    const requested=r.status==='DELIVERY_REQUESTED'||r.status==='DELIVERED'
    const approved=requested||r.status==='WAIT_FINAL_APPROVAL'
    if(c.version&&(approved||r.status==='REVIEW_RETURNED')){
      required.push('verification.json','baseline.log','red.log','green.log','regression.log','review.json',
        'environment.json','candidate.patch','review-input.txt')
      // A resumed attempt that reuses a filed review verdict never dispatches PTC and owns no receipt.
      if(fs.existsSync(inside(dir,'events.jsonl'))&&events(dir).some(e=>e.step==='ptc-dispatched'))
        required.push('ptc-usage.json')
      if(c.project==='demo')required.push('probe.log')
      if(c.native){
        file='development.json'
        required.push(file)
        const development=get(dir,file)
        if(development.digest!==r.digest||development.parent?.snapshot!==c.initial||
          development.parent?.base!==c.base||!development.selfTests?.at(-1)?.passed)return file
      }
      file='verification.json'
      const v=get(dir,file)
      if(v.version!==c.version||v.digest!==r.digest||v.parent!==(r.parent??null)||
        v.baseline.snapshot!==c.initial||map['candidate.patch']!==v.digest||
        get(dir,'review.json').patch_sha256!==v.digest)return file
      const verdict=get(dir,'review.json')
      if(verdict.evidence_sha256||events(dir).some(e=>e.step==='ptc-dispatched'&&e.evidence)){
        file='review.json'
        judge(read(inside(dir,file)),v.digest,map['verification.json'])
        if(approved&&(verdict.verdict!=='approve'||verdict.findings.length))return file
      }
      file='code'
      if(snapshotDigest(inside(dir,file))!==v.greenDigest)return file
      file='checks'
      if(snapshotDigest(inside(dir,file))!==c.trusted||hash(fs.readFileSync(compose))!==c.locked)return file
      for(const [label,entry] of Object.entries(v.summary))
        if(entry.sha256!==map[label+'.log'])return label+'.log'
      if(requested){
        required.push('delivery-request.json','delivery-claim.json','delivery.json')
        const dreq=get(dir,'delivery-request.json'),dclaim=get(dir,'delivery-claim.json'),dres=get(dir,'delivery.json')
        const {seal}=dreq
        file='delivery-request.json'
        if(!matchesApproval(dreq,{digest:v.digest,base:c.base,verification:map['verification.json'],review:map['review.json']}))return file
        file='delivery-claim.json'
        if(dclaim.seal!==seal||dclaim.requestDigest!==map['delivery-request.json'])return file
        file='delivery.json'
        if(dres.seal!==seal||dres.requestDigest!==map['delivery-request.json'])return file
        if(r.status==='DELIVERED'){
          required.push('delivery-intent.json','delivery-attempt.json')
          const attempt=get(dir,'delivery-attempt.json')
          if(!c.target||dres.stub!==false||!dres.verified||!dres.delivered||dres.commit!==attempt.commit||
            attempt.seal!==seal||hash(dreq.preview.diff)!==dres.diffDigest||dres.digest!==v.digest||
            dres.verification!==map['verification.json']||dres.review!==map['review.json'])return file
          if(!r.delivered||!same(r.delivery,dres))return 'result.json'
          file='ticket'
          if(r.ticket!==dreq.ticket||hash(safeFile(r.ticket))!==r.ticketHash)return file
        }else{
          if(dres.stub!==true||dres.delivered!==false)return file
          if(!r.delivery||r.delivery.stub!==true||r.delivery.delivered!==false||
            r.delivery.seal!==seal||r.delivered!==false)return 'result.json'
        }
      }
    }
    for(const f of ['environment.json','baseline.log','pi-usage.json','ptc-usage.json','candidate.patch','review.json','verification.json','approval.json']){
      // A missing receipt may be filed after the unknown result. The confirmed resume binds its bytes.
      if(f==='ptc-usage.json'&&r.status==='REVIEW_UNKNOWN'&&!map[f]){
        if(basis!==null&&basisDigest(dir)!==basis)return f
        continue
      }
      if(has(dir,f))required.push(f)
    }
    for(file of new Set([...required,...Object.keys(map)])){
      if(!verifiedFile(dir,file,map[file]))return file
    }
    return null
  }catch{
    // An interrupted attempt never recorded hashes. A later resume binds it by a full snapshot digest.
    if(basis!==null){
      let ok=false
      try{ok=basisDigest(dir)===basis}catch{}
      return ok?null:'basis'
    }
    return file
  }
}

// A paid turn belongs to its own attempt. The parent patch cannot settle a later write-back.
function latestCandidate(path,records,rework){
  const index=path.findLastIndex(dir=>has(dir,'candidate.patch'))
  const started=records.findLastIndex(list=>list.some(e=>e.step==='pi-dispatched'&&e.rework))
  const dir=path[index]
  let digest
  if(dir)try{digest=hash(safeFile(inside(dir,'candidate.patch')))}catch{}
  const stored={dir,digest,name:'candidate.patch',missing:!dir||started>index}
  if(!rework||!stored.missing||started<0)return stored
  const attempt=path[started],log=records[started]
  const frozen=log.findLast(e=>e.step==='development-frozen')
  const test=log.findLast(e=>e.step==='self-test')
  if(!frozen?.cleaned||!test?.passed||frozen.digest!==test.checkpoint||log.some(e=>e.step==='candidate-frozen'))return stored
  try{
    const name='development-checkpoint-'+test.round+'.patch'
    if(verifiedFile(attempt,'development.json',frozen.report)&&verifiedFile(attempt,name,frozen.digest)&&
      verifiedFile(attempt,'development-self-test-'+test.round+'.log',test.feedback))
      return {dir:attempt,name,digest:frozen.digest,frozen}
  }catch{} // Missing evidence remains pending, never a reason to resubmit the parent.
  return stored
}

export function inspect(ref,origin,active=false) {
  const {dir,run,contract:c}=findRun(ref,origin)
  const path=[dir]
  while(path.length<=9&&has(dir,'resume-'+path.length))path.push(inside(dir,'resume-'+path.length))
  const current=path.at(-1)
  const result=has(current,'result.json')?get(current,'result.json'):null
  const records=path.map(d=>has(d,'events.jsonl')?events(d):[])
  const last=records.at(-1).at(-1)
  const all=records.flat()
  let cap=result?.usage?.softTarget??(has(current,'contract.json')?get(current,'contract.json').budget:c.budget)
  // Old tickets quoted a remaining allowance after earlier turns. Never infer that offset from a model.
  const offset=inside(runtime,'workspace/revisions/'+run+'-budget.json')
  if(path.length===1&&!c.origin?.accounting&&fs.existsSync(offset)){
    const entry=JSON.parse(safeFile(offset))
    check(entry.proof===hash(read(inside(dir,'hashes.json')))&&entry.run===run&&
      count(entry.previouslySpent)&&entry.previouslySpent<=origin.tokens-c.origin.tokens&&
      entry.total===cap+entry.previouslySpent&&entry.total<=100000,'Invalid budget evidence')
    cap=entry.total
  }
  const policy=has(current,'contract.json')?get(current,'contract.json').policy:c.policy
  const usage=bill(path,records,origin,cap,policy?.reserve)
  const unknown=usage.total===null
  const basisFor=i=>{
    if(i>=path.length-1)return null
    try{return get(path[i+1],'approval.json').basis??null}catch{return null}
  }
  const invalid=path.map((d,i)=>proofIssue(d,basisFor(i))).find(Boolean)
  const proof=!!result&&!invalid
  const ticket=all.find(e=>e.step==='ticket')?.ticket
  const phase=result?.phase??last?.phase??last?.step??'unknown'
  const status=(!result||!proof||unknown)?'UNCONFIRMED':result.status
  // Reconcile in-flight actions: dispatched requests without a receipt, and settled receipts whose
  // downstream result was never written back. A missing background task proves nothing.
  const unsent=records.map(unsentNames)
  const pending=[],dispatches=[]
  for(const [i,d] of path.entries())
    for(const e of records[i]){
      const role=/^(pi|ptc|codex)-dispatched$/.exec(e.step)?.[1]
      if(!role)continue
      const name=receiptOf(e)
      const present=has(d,name)
      if(!present&&unsent[i].has(name)||dispatches.some(x=>x.dir===d&&x.name===name))continue
      dispatches.push({dir:d,name,e})
      if(!present)pending.push({role,name,attempt:i})
    }
  const latest=latestCandidate(path,records,c.policy?.rework)
  const candidate=latest.digest??null
  const reviews=dispatches.filter(x=>x.e.step==='ptc-dispatched')
  const currentReview=reviews.findLast(x=>x.e.digest===candidate)
  // A maintainer can file the missing write-back in the next revision file; that clears the claim.
  let filed=null
  try{filed=JSON.parse(safeFile(inside(runtime,'workspace/revisions/'+run+'-'+path.length+'.json')).toString('utf8'))}catch{}
  if(dispatches.some(x=>x.e.step==='pi-dispatched')&&!pending.some(p=>p.role==='pi')&&latest.missing&&!result&&(c.policy?.rework||!(filed?.edits?.length>1)))
    pending.push({role:'pi',name:'candidate.patch',attempt:path.length-1,missing:'回执已存但候选未回写'})
  if(currentReview&&!pending.some(p=>p.role==='ptc')&&!has(currentReview.dir,'review.json')&&
    (!result||result.status==='REVIEW_UNKNOWN')&&!filed?.review?.trim())
    pending.push({role:'ptc',name:'review.json',attempt:path.length-1,missing:'回执已存但评审结果未回写'})
  const ptcSent=reviews.length>0
  const returned=all.filter(e=>e.step==='review-returned')
  const analysis=all.findLast(e=>e.step==='analysis-received'||e.step==='analysis-skipped'||e.step==='codex-dispatched')
  const analysisCall=dispatches.find(x=>x.e.step==='codex-dispatched')
  if(!result&&analysisCall&&has(analysisCall.dir,analysisCall.name)&&
    (!has(analysisCall.dir,'analysis.json')||!all.some(e=>e.step==='analysis-received')))
    pending.push({role:'codex',name:'analysis.json',attempt:path.indexOf(analysisCall.dir),missing:'回执已存但分析结果未确认'})
  const state={run,attempt:path.length-1,slug:c.slug,project:c.project,status,phase,
    detail:invalid&&result?'Missing or changed evidence: '+invalid:result?.detail,usage,
    native:c.native,selfTestRounds:result?.selfTestRounds??all.filter(e=>e.step==='self-test').length,
    formalReworks:result?.formalReworks??reworkProgress(all).count,lastSelfTest:all.findLast(e=>e.step==='self-test'),
    proof,dir:current,ticket,digest:result?.digest,candidate,merged:false,ptcSent,reviewed:!!currentReview,
    analysis,returned,reviewCount:reviews.length,decision:all.findLast(e=>e.step==='review-decided'&&e.digest===candidate),
    route:result?.routing??c.routing??null,delivery:result?.delivery??null,delivered:status==='DELIVERED'&&result?.delivered===true}
  if(status==='WAIT_FINAL_APPROVAL'){
    const issue=settlementIssue(usage,policy)
    if(issue){state.status='BLOCKED';state.detail=issue}
  }
  const userStopped=records.at(-1).some(e=>e.step==='user-stopped')
  const granted=all.some(e=>e.step==='decision'&&e.granted===true)
  const expired=c.policy?.rework&&(state.formalReworks||result?.pendingRework)&&Date.now()>=c.policy.rework.until
  if(expired&&(result?.pendingRework||!result))state.detail='Formal rework deadline reached'
  const resumable=proof&&(result.pendingRework||(!c.policy?.rework||!result.failure)&&['BLOCKED','FORMAL_FAILED'].includes(state.status)&&state.ticket&&state.digest&&!state.reviewed&&
    ['red','green','regression','probe','code-approval','ptc','review-budget'].includes(state.phase))
  const interrupted=(!result||result.status==='REVIEW_UNKNOWN')&&granted&&state.ticket
  const exhausted=usage.remaining!==null&&usage.remaining<=0
  const reconcilingGit=c.target&&has(current,'delivery-intent.json')
  state.kind=state.delivered?'已交付':
    proof&&state.status==='DELIVERY_REQUESTED'?'待交付':
    proof&&state.status==='WAIT_FINAL_APPROVAL'?'已完成':
    proof&&state.status==='WAIT_AUTHORIZATION'?'等待授权':
    userStopped?'主动停止':active&&!result?'正在执行':
    pending.length||unknown?'待对账':
    exhausted||expired&&(!state.reviewed||result?.pendingRework)?'已停止':
    reconcilingGit?'待核验':
    resumable||interrupted?'可以续跑':
    proof&&['BLOCKED','FORMAL_FAILED','REVIEW_BLOCKED','REVIEW_RETURNED','EXCEPTION_REQUESTED'].includes(state.status)?'已停止':'未确认'
  state.pending=pending
  state.hint=state.delivered?'已核验临时仓库本地提交，原票已关闭，未推送':
    reconcilingGit&&state.kind==='待核验'?'先核对实际提交与批准差异，不自动重试':
    state.kind==='待交付'?'交付替身已记录一份请求；未写仓、未合并、未交付':
    state.kind==='已完成'?'等待最终批准，查询不调用模型':
    state.kind==='等待授权'?'高风险操作等待专项评估与授权，未立票、未派发':
    state.kind==='主动停止'?(pending.length||unknown?'已停止；用量待对账，对账前不派发':'已停止；明确确认且原授权有效才可恢复'):
    state.kind==='正在执行'?'等待本会话当前操作结束':
    pending.length?'补齐成功回执或缺失结果后仅接续下一步，不自动重发':
    unknown?'用量待对账，对账前不派发':
    exhausted?'预算耗尽，需重新授权，禁止派发':
    state.kind==='可以续跑'?(resumable?'确认摘要后可续验':'确认后可继续未发送或未完成的动作'):
    state.kind==='已停止'?'已阻塞；保留证据与诊断，禁止重复派发':'结案或证据未确认，禁止重复派发'
  return {state,c,result,path,all,latest,expired,dispatches,reviews,currentReview}
}
export function statusText(ref,origin,active=false){
  const {state:s,dispatches}=inspect(ref,origin,active),u=s.usage
  const firstPi=dispatches.find(x=>x.e.step==='pi-dispatched')?.e.reservation
  const rows=[s.project+' / '+s.slug+' · '+s.run+' · 续验 '+s.attempt,
    (active&&s.status==='UNCONFIRMED'?'运行中':s.status)+' / '+s.phase+(s.detail?' · '+s.detail:''),
    ...(s.native||s.formalReworks?['开发自测 '+s.selfTestRounds+' 轮 · 正式返工 '+s.formalReworks+' 次'+
      (s.lastSelfTest?' · 最近自测'+(s.lastSelfTest.passed?'通过':'失败')+(s.lastSelfTest.checkpoint?' · 已留检查点':''):'')]:[]),
    ...s.returned.map(e=>`PTC 已退回 ${e.digest} · 范围 ${e.coverage} · 问题 ${e.findings.join('；')} · 局限 ${e.limitations}`),
    ...(s.ptcSent?[`PTC ${s.reviewCount} 次 · `+(s.kind==='待对账'?'待对账':
      s.delivered?'通过，已核验本地提交':
      s.status==='WAIT_FINAL_APPROVAL'?'通过，待最终批准，未交付':
      s.status==='DELIVERY_REQUESTED'?'通过，交付请求已由替身记录，未写仓未交付':
      s.returned.length&&!s.reviewed&&has(s.dir,'verification.json')?'已复验，待复审':
      s.returned.length&&!s.reviewed?'待复验':s.decision?.verdict??'未获批准')+
      (s.decision?` · 范围 ${s.decision.coverage} · 局限 ${s.decision.limitations}`:'')+' · 同系列模型可能有共同盲点']:[]),
    ...(s.analysis?['Codex 分析 · '+(s.analysis.reason??(s.analysis.scope==='exception'?'仅请求例外审批':
      s.analysis.scope==='current'?'已记录建议，修订仍由 Pi 执行':s.kind==='待对账'?'待对账，不重发':'已派发，不重发'))+
      (s.analysis.destination?' · '+s.analysis.destination:'')]:[]),
    ...(s.route?['风险选路 '+routeText(s.route)+(firstPi!==undefined?' · Pi 首次派发预留 '+firstPi:'')]:[]),
    ...usageRows(u),
    ...(s.delivered?[`本地交付 ${s.delivery.commit} · 差异 SHA-256 ${s.delivery.diffDigest}`]:
      s.delivery?.stub?[`交付 替身已记录请求（stub，未写仓、未合并、未交付）· ${s.delivery.seal}`]:[]),
    s.ticket?'工单 '+s.ticket:'无已记录工单', '证据 '+s.dir,
    s.digest?'SHA-256 '+s.digest:s.candidate?'最近候选 SHA-256 '+s.candidate:'无已确认补丁',
    s.proof?(s.status==='DELIVERY_REQUESTED'?'证据摘要一致，替身未交付。':'证据摘要一致，未合并。'):'结案或证据未确认，禁止重复派发。',
    '状态 '+s.kind+' · 继续条件 '+s.hint,
    '待核对动作 '+pendingText(s.pending)]
  return rows.join('\n')
}
function planEdits(dir,a,test,patch,changes){
  const diff=app('diff'),edits=[],seen=new Set()
  for(const p of diff.parsePatch(patch)){
    if(!p.newFileName)continue
    const f=p.newFileName?.slice(2)
    check((a.files.includes(f)||f===test)&&p.newFileName==='b/'+f&&!seen.has(f),'Unexpected patch target')
    seen.add(f)
    const file=inside(dir,f)
    const exists=fs.existsSync(file)
    check(p.oldFileName===(exists?'a/'+f:'/dev/null'),'Base mismatch')
    const before=exists?read(file):'',after=diff.applyPatch(before,p,{fuzzFactor:0})
    check(typeof after==='string','Original patch no longer applies')
    edits.push({path:f,before,after})
  }
  check(Array.isArray(changes)&&changes.length<=36,'Invalid revision')
  const all=edits.concat(changes)
  return {edits:all,...applyEdits(dir,a.files,test,all)}
}

async function prepareInterrupted(ref,origin,signal,{state:s,c,result,path,latest,dispatches,reviews,currentReview}){
  check(!result||(result.pendingRework||result.status==='REVIEW_UNKNOWN')&&s.proof,'A recorded result has its own evidence; reconcile it first')
  const dir=path.at(-1), root=path[0], attempt=path.length
  check(attempt<=9,'Too many attempts')
  const records=path.map(d=>has(d,'events.jsonl')?events(d):[])
  const flat=records.flat()
  // Finished attempts keep their recorded hash proof; interrupted ones are bound by basis below.
  path.forEach((d,i)=>{
    if(has(d,'hashes.json'))check(proofIssue(d,null)===null,'Earlier evidence changed: '+(i?'resume-'+i:'original'))
  })
  // Every later attempt must carry the approved continuation that created it, bound to the
  // previous attempt's full evidence snapshot.
  for(let i=1;i<path.length;i++){
    const carried=get(path[i],'approval.json')
    const {seal:registered,...part}=carried
    check(records[i].some(e=>e.step==='approved-continuation')&&registered===hash(JSON.stringify(part))&&
      carried.basis===basisDigest(path[i-1]),'Continuation evidence missing or changed')
  }
  const approval=flat.find(e=>e.step==='decision'&&e.phase==='contract')
  check(approval?.granted===true,'Original approval missing, declined or expired')
  const ticketEvent=flat.find(e=>e.step==='ticket')
  check(ticketEvent?.ticket,'Ticket was never opened')
  if(ticketEvent.contractHash)check(hash(safeFile(inside(root,'contract.json')))===ticketEvent.contractHash,'Original contract changed')
  check(c.run===s.run&&c.origin.session===origin.session,'Run binding changed')
  check((!!origin.simulation)===(!!c.origin.simulation),'Test and production boundaries differ')
  check(typeof c.version==='string'&&hex.test(c.version),'Contract version missing')
  const ticket=inside(ticketLocation(c),'issues/01-'+c.slug+'.md')
  const folder=ticketLocation(c)
  check(fs.lstatSync(folder).isDirectory()&&!fs.lstatSync(folder).isSymbolicLink()&&ticket===ticketEvent.ticket,'Tracker binding changed')
  const ticketBody=safeFile(ticket).toString('utf8'),ticketHash=hash(ticketBody)
  check(ticketBody.includes('PAES '+s.run+'，基线 '+c.base)&&
    /^Status: claimed$/m.test(ticketBody),'Ticket changed or closed')
  const spec=safeFile(inside(folder,'spec.md')).toString('utf8')
  check(spec==='# '+c.title+'\n\n'+c.goal+'\n\n## 范围与验收\n\n'+c.contract+'\n','Original spec changed')
  const baseline=get(dir,'baseline.json')
  const baseIdx=path.findLastIndex((d,i)=>records[i].some(e=>e.step==='baseline'))
  const baseEvent=baseIdx<0?null:records[baseIdx].find(e=>e.step==='baseline')
  let baselineLog=null
  if(baseEvent){
    baselineLog=read(inside(path[baseIdx],'baseline.log'))
    check(baseEvent.exit===0&&baseEvent.sha256===hash(baselineLog)&&
      same(baseEvent.tests,scanTests({code:0,out:baselineLog,err:''})),'Baseline tests unconfirmed')
  }
  const envDir=path.findLast(d=>has(d,'environment.json'))
  if(envDir){
    const prior=get(envDir,'environment.json')
    check(prior.compose===local.testPolicy&&prior.compose===c.locked&&
      prior.imageTest===local.testImage&&baseline.base===c.base,'Verification environment changed')
  }
  const analyses=dispatches.filter(x=>x.e.step==='codex-dispatched')
  check(!analyses.length||c.policy?.codex&&analyses.length===1,'Codex dispatch outside approved scope')
  if(s.pending.some(p=>p.role==='codex'&&p.missing))throw reconciliation('分析结果未确认。核对原调用，不重发。')
  const awaiting=dispatches.filter(x=>!fs.existsSync(inside(x.dir,x.name)))
  if(awaiting.length)
    throw reconciliation('请求已发出但缺少回执：'+[...new Set(awaiting.map(x=>x.name))].join('、')+
      '。结果或计费不明时不自动重发；补齐成功回执后重新预览。')
  const usage=bill(path,records,origin,s.usage.cap,c.policy?.reserve)
  const policy=budgetPolicy(c,origin,c.policy,{development:c.native})
  checkContinuationBudget(usage,policy)
  check(origin.tokens>=c.origin.tokens,'Root usage decreased')
  const revisionRoot=inside(runtime,'workspace/revisions')
  const basename=s.run+'-'+attempt
  const source=inside(revisionRoot,basename+'.json')
  const r=fs.existsSync(source)?JSON.parse(safeFile(source).toString('utf8')):{}
  check(r&&typeof r==='object'&&!Array.isArray(r)&&
    Object.keys(r).every(k=>['parent','note','edits','review','context','additionalFiles','acceptance','codexPort'].includes(k)),'Invalid revision')
  if(r.note!==undefined){check(typeof r.note==='string'&&r.note.length<=800,'Invalid revision note');clean(r.note)}
  const acc=r.acceptance,acceptance=acceptanceValues(c,acc)
  if(c.policy?.rework)check(!r.context&&!r.additionalFiles&&!acc,'Formal rework scope is fixed')
  const accountCap=s.usage.cap
  const a={project:c.project,slug:c.slug,goal:c.goal,title:c.title,...acceptance,
    context:r.context??c.context,files:[...c.files,...(r.additionalFiles??[])],budget:accountCap}
  const test=validate(a)
  check(test===c.test,'Invalid test binding')
  const acceptanceChanged=!same(acceptanceKey(a),acceptanceKey(c))
  for(const name of a.context)check([...c.context.map(v=>v.split(':')[0]),...a.files].includes(name.split(':')[0]),'Context outside approved files')
  await local.checkDrift(a,baseline,test,signal)
  const src=rootFor(a.project)
  const context=contextualMaterial(projectScope(a.project),a.context,!!c.routing).material
  const candidateDir=latest.dir
  const verificationDir=candidateDir&&has(candidateDir,'verification.json')?candidateDir:null
  if(acceptanceChanged)check(!verificationDir&&!currentReview&&!reviews.length,
    'Acceptance changes require a pre-verification checkpoint')
  const hasPiDispatch=dispatches.some(x=>x.e.step==='pi-dispatched')
  check(reviews.every(x=>x===currentReview||flat.some(e=>e.step==='review-returned'&&e.recheck&&e.digest===x.e.digest)),
    'Earlier PTC result unresolved')
  const progress=reworkProgress(flat)
  const lastFailure=path.findLastIndex(d=>has(d,'failure.json'))
  let patch='',digest='',edits,parent='',next,piInput,reviewText=null,ptcSettled=false,repair,reviewed
  if(!hasPiDispatch){
    check(usage.pi===0&&!candidateDir&&!verificationDir&&!reviews.length,'Unexpected Pi evidence')
    next='pi'
    const inputDir=path.findLast(d=>has(d,'pi-input.txt'))
    check(!!inputDir&&typeof c.piInput==='string'&&hex.test(c.piInput),'Approved Pi input or its digest missing')
    piInput=safeFile(inside(inputDir,'pi-input.txt')).toString('utf8')
    check(hash(piInput)===c.piInput,'Approved Pi input changed')
    admit({usage:()=>usage,policy},'pi',{input:Math.ceil(piInput.length/3),output:policy.pi.estimateOutput})
  }else{
    check(usage.pi>0,'Pi dispatch without settled usage')
    const originalDigest=latest.digest??''
    if(policy.rework&&latest.missing)
      throw reconciliation('Pi 已派发，缺少新候选或通过自测的冻结证据。核对本轮原结果，不能重发或复验失败版。')
    if(r.parent!==undefined&&candidateDir)check(r.parent===originalDigest,'Revision has a different parent')
    let planned
    if(candidateDir){
      if(c.policy?.rework)check(!r.edits?.length,'Cannot substitute a different rework candidate')
      planned=planEdits(src,a,test,read(inside(candidateDir,latest.name)),r.edits??[])
      parent=originalDigest
    }else{
      if(!(Array.isArray(r.edits)&&r.edits.length>1))
        throw reconciliation('Pi 回执已存但候选未回写。在修订文件补录原候选后再预览。')
      planned=planEdits(src,a,test,'',r.edits)
      parent=''
    }
    edits=planned.edits;patch=planned.patch;digest=hash(patch)
    if(!candidateDir)parent=digest
    if(policy.rework){
      const frozen=latest.frozen??flat.findLast(e=>e.step==='candidate-frozen')
      check(frozen&&frozen.digest===digest&&digest===originalDigest,'Rework candidate evidence changed')
      check(protectedTests(baseline.manifest,test,planned.out.get(test))===progress.protectedDigest,'Protected tests changed')
      parent=frozen.parent??null
      if(progress.failed.has(digest)){
        let report
        if(currentReview){
          check(progress.recheck?.parent===digest&&reviews.length===1&&policy.rework.review&&
            flat.findLast(e=>e.step==='review-returned').recheck,'Returned patch cannot be reviewed again')
          const decision=judge(read(inside(candidateDir,'review.json')),digest,currentReview.e.evidence)
          check(decision.verdict==='request_changes'&&same(decision.findings,progress.recheck.findings)&&
            hash(read(inside(candidateDir,'verification.json')))===currentReview.e.evidence,'Review evidence changed')
          report={kind:'review',digest,findings:progress.recheck.findings}
        }else{
          check(lastFailure>=0&&candidateDir===path[lastFailure],'Failed patch cannot be verified again')
          report=get(candidateDir,'failure.json')
          const analyzed=analyses[0]?.dir===candidateDir&&!has(candidateDir,'hashes.json')
          const intact=analyzed?
            verifiedFile(candidateDir,'failure.json',analyses[0].e.failureHash)&&
            verifiedFile(candidateDir,report.phase+'.log',report.sha256)&&
            verifiedFile(candidateDir,'analysis-input.json',analyses[0].e.input):
            proofIssue(candidateDir,null)===null
          check(intact&&report.digest===digest&&report.version===c.version&&
            report.protectedTests===progress.protectedDigest,'Rework failure evidence missing or changed')
        }
        const limit=reworkLimit(policy.rework,progress)
        check(!limit,limit)
        let advice
        if(analyses[0]?.e.digest===digest){
          const call=analyses[0],received=flat.find(e=>e.step==='analysis-received')
          const decision=get(call.dir,'analysis.json')
          check(verifiedFile(call.dir,'analysis.json',received?.sha256)&&decision.scope==='current'&&decision.digest===digest&&
            decision.receipt===hash(JSON.stringify(get(call.dir,call.name))),'Analysis not approved for this candidate')
          advice=decision.advice
        }
        piInput=reworkInput(report,advice)
        admit({usage:()=>usage,policy},'pi',{input:Math.ceil(piInput.length/3),output:policy.pi.estimateOutput})
        repair=planned.out
        parent=digest;digest='';edits=undefined
      }
    }
    if(repair)next='rework'
    else if(currentReview){
      reviewed=currentReview.dir
      check(digest===currentReview.e.digest&&
        hash(read(inside(reviewed,'verification.json')))===currentReview.e.evidence&&
        hash(read(inside(reviewed,'review-input.txt')))===currentReview.e.input,'PTC dispatch without verification evidence')
      ptcSettled=true
      const issue=settlementIssue(usage,policy)
      check(!issue,'Reconcile first: '+issue)
      const recorded=has(reviewed,'review.json')
      reviewText=recorded?read(inside(reviewed,'review.json')):
        typeof r.review==='string'&&r.review.trim()?r.review:null
      if(!reviewText)throw reconciliation('PTC 回执已存但评审结果未回写。在修订文件补录原评审后再预览。')
      const receipt=get(reviewed,currentReview.name)
      check(receipt.tokens>0&&receipt.session&&receipt.session!==origin.session&&
        !reviews.some(x=>x!==currentReview&&get(x.dir,x.name).session===receipt.session),'Independent review receipt required')
      const decision=judge(reviewText,digest,currentReview.e.evidence)
      parent=get(reviewed,'verification.json').parent
      next=!recorded?'review-recovery':decision.verdict==='request_changes'&&policy.rework?.review&&reviews.length===1?'return-recovery':'finish'
    }else if(verificationDir)next='ptc'
    else next='verification'
  }
  if(next==='ptc')
    admit({usage:()=>usage,policy},'ptc',{input:Math.ceil((patch.length+context.length+c.contract.length)/3),output:policy.ptc.estimateOutput})
  // An endpoint proposal is scoped to this attempt, never a replacement for the approved policy.
  const {codexPort}=r
  if(codexPort!==undefined){
    check(c.approvalMode==='two-fixed'&&policy.codex&&!analyses.length&&
      (next==='verification'||next==='rework')&&latest.digest&&r.parent===latest.digest&&codexPort!==policy.codex.port,
      'Destination change not authorized for this attempt')
    analysisEndpoint(codexPort)
  }
  const binding={policy,spent:usage.total,session:origin.session,run:s.run,attempt,parent,digest,next,codexPort,
    piInput:repair?hash(piInput):undefined,decision:reviewText?hash(reviewText):undefined,
    confirmed:records.at(-1).at(-1)?.step??'start',basis:basisDigest(dir),
    proofs:path.map(d=>has(d,'hashes.json')?hash(read(inside(d,'hashes.json'))):null),
    files:a.files,context:a.context,contextHash:hash(context),accountCap,note:r.note??'原票中断后恢复',
    review:'deepseek-account/deepseek-flash, once',acceptance:acceptanceKey(a)}
  const seal=hash(JSON.stringify(binding))
  const details={...binding,seal}
  const resume={policy,history:path,run:s.run,attempt,parent,dir:inside(root,'resume-'+attempt),
    native:!!c.native,selfTestRounds:s.selfTestRounds??0,formalReworks:s.formalReworks??0,
    ticket,ticketHash,specHash:hash(spec),base:c.base,initial:c.initial,trusted:c.trusted,locked:c.locked,
    baseline:acceptanceChanged?null:baseEvent?{exit:baseEvent.exit,sha256:baseEvent.sha256,tests:baseEvent.tests}:null,
    baselineLog:acceptanceChanged?null:baselineLog,edits,spent:usage,note:r.note??'原票中断后恢复',approval:details,
    original:reviewed?get(reviewed,'contract.json'):policy.rework?c:undefined,repair,source:dir,basis:binding.basis,
    piInput,ptcSettled,reviewText,reviewed,reviewInput:currentReview?.e.input,
    interrupted:true,next,unsent:next==='pi'||!!repair,routing:c.routing??null,
    approvalMode:c.approvalMode??c.policy?.approvalMode??null,approvedPolicy:c.policy??null,approvedBudget:c.budget??accountCap,
    approvedContext:c.context,approvedFiles:c.files,approvedAcceptance:approvedAcceptance(c)}
  return {a,patch,details,resume}
}

export async function prepare(ref,origin,signal,gitDelivery){
  const view=inspect(ref,origin)
  const {state:s,c,result,path,all}=view
  check(!view.expired||s.reviewed&&!result?.pendingRework,'Formal rework deadline reached')
  if(c.target||gitDelivery){
    check(c.target&&gitDelivery&&origin.simulation===true&&c.origin.simulation===true&&
      c.project==='demo'&&s.attempt===0&&!c.policy.rework&&has(s.dir,'delivery-intent.json'),
      'Use the original offline Git host to reconcile this ticket')
    check(!s.pending.length&&s.usage.total!==null,'Unconfirmed offline ticket')
    if(!s.delivered)checkContinuationBudget(s.usage,c.policy)
    return {git:view}
  }
  if(result?.pendingRework||result?.status==='REVIEW_UNKNOWN'||!has(path.at(-1),'hashes.json'))return prepareInterrupted(ref,origin,signal,view)
  check(s.usage.remaining===null||s.usage.remaining>0,'Task budget exhausted. New authorization required.')
  check(['BLOCKED','FORMAL_FAILED'].includes(s.status)&&s.proof&&s.ticket&&s.digest&&!s.reviewed&&
    ['red','green','regression','probe','code-approval','ptc','review-budget'].includes(s.phase),'No confirmed pre-review checkpoint')
  check((!!origin.simulation)===(!!c.origin.simulation),'Test and production boundaries differ')
  if(c.policy?.rework)check(!result.failure,'Formal rework stopped. No further dispatch.')
  const proposals=all.filter(e=>e.step==='pi-dispatched').length
  check(s.attempt<9&&s.usage.pi>0&&(c.native?
    proposals>0&&all.filter(e=>e.step==='development-frozen').length===1+reworkProgress(all).count:proposals===1),'Invalid proposal count')
  check(c.run===s.run&&c.origin.session===origin.session&&result.run===s.run&&
    result.dir===s.dir&&result.ticket===s.ticket&&result.digest===hash(safeFile(inside(s.dir,'candidate.patch'))),'Run binding changed')
  const root=path[0], attempt=s.attempt+1
  const ticket=inside(ticketLocation(c),'issues/01-'+c.slug+'.md')
  const folder=ticketLocation(c)
  check(fs.lstatSync(folder).isDirectory()&&!fs.lstatSync(folder).isSymbolicLink()&&ticket===s.ticket,'Tracker binding changed')
  const ticketBody=safeFile(ticket).toString('utf8'),ticketHash=hash(ticketBody)
  check(ticketBody.includes('PAES '+s.run+'，基线 '+c.base)&&ticketBody.includes(s.digest)&&
    ticketBody.includes(s.dir)&&(!result.ticketHash||result.ticketHash===ticketHash)&&
    /^Status: ready-for-human$/m.test(ticketBody),'Ticket changed or closed')
  const spec=safeFile(inside(folder,'spec.md')).toString('utf8')
  check(spec==='# '+c.title+'\n\n'+c.goal+'\n\n## 范围与验收\n\n'+c.contract+'\n','Original spec changed')
  const baseline=get(root,'baseline.json')
  const baseEvent=events(root).find(e=>e.step==='baseline')
  const baselineLog=read(inside(root,'baseline.log'))
  check(baseEvent?.exit===0&&baseEvent.sha256===hash(baselineLog)&&
    same(baseEvent.tests,scanTests({code:0,out:baselineLog,err:''})),'Baseline tests unconfirmed')
  const prior=get(root,'environment.json')
  check(prior.compose===local.testPolicy&&prior.compose===c.locked&&
    prior.imageTest===local.testImage&&baseline.base===c.base,'Verification environment changed')
  const revisionRoot=inside(runtime,'workspace/revisions')
  const basename=s.run+'-'+attempt
  const source=inside(revisionRoot,basename+'.json')
  const r=fs.existsSync(source)?JSON.parse(safeFile(source).toString('utf8')):{parent:s.digest,edits:[],note:'原差异，重新确认'}
  check(r.parent===s.digest&&typeof r.note==='string'&&r.note.length<=800,'Revision has a different parent')
  check(r.codexPort===undefined,'Destination change not authorized for this attempt')
  const acc=r.acceptance,acceptance=acceptanceValues(c,acc)
  if(c.policy?.rework)check(!r.context&&!r.additionalFiles&&!r.edits?.length&&!acc,'Rework scope and candidate are fixed')
  clean(r.note)
  const accountCap=s.usage.cap
  const a={project:c.project,slug:c.slug,goal:c.goal,title:c.title,...acceptance,context:r.context??c.context,
    files:[...c.files,...(r.additionalFiles??[])],budget:accountCap}
  const test=validate(a)
  check(test===c.test&&s.usage.total!==null&&origin.tokens>=c.origin.tokens&&s.usage.total+1500<accountCap,'Insufficient budget or invalid test')
  const acceptanceChanged=!same(acceptanceKey(a),acceptanceKey(c))
  for(const name of a.context)check([...c.context.map(v=>v.split(':')[0]),...a.files].includes(name.split(':')[0]),'Context outside approved files')
  await local.checkDrift(a,baseline,test,signal)
  const src=rootFor(a.project)
  const {edits,patch}=planEdits(src,a,test,read(inside(s.dir,'candidate.patch')),r.edits)
  const digest=hash(patch)
  if(digest===s.digest)check(['code-approval','ptc','review-budget'].includes(s.phase),'Failed patch requires a revised candidate')
  const context=contextualMaterial(projectScope(a.project),a.context,!!c.routing).material
  const estimatedReserve=Math.ceil((patch.length+context.length+c.goal.length)/3)+2400
  check(s.usage.total+estimatedReserve<=accountCap,'Not enough remaining budget for review')
  const policy=budgetPolicy(a,origin,c.policy,{development:c.native})
  admit({policy,usage:()=>s.usage},'ptc',{input:Math.ceil((patch.length+context.length+c.contract.length)/3),output:policy.ptc.estimateOutput})
  const basis=basisDigest(s.dir)
  const binding={policy,spent:s.usage.total,session:origin.session,run:s.run,attempt,parent:s.digest,ticketHash,base:c.base,
    proofs:path.map(d=>hash(read(inside(d,'hashes.json')))),files:a.files,context:a.context,contextHash:hash(context),
    digest,accountCap,note:r.note,review:'deepseek-account/deepseek-flash, once',acceptance:acceptanceKey(a),basis}
  const seal=hash(JSON.stringify(binding))
  const details={...binding,seal}
  return {a,patch,details,resume:{policy,history:path,run:s.run,attempt,parent:c.policy?.rework?result.parent:s.digest,
    original:c.policy?.rework?c:undefined,dir:inside(root,'resume-'+attempt),
    native:c.native,selfTestRounds:s.selfTestRounds,formalReworks:s.formalReworks,
    ticket,ticketHash,specHash:hash(spec),base:c.base,initial:c.initial,trusted:c.trusted,locked:c.locked,
    baseline:acceptanceChanged?null:baseEvent,baselineLog:acceptanceChanged?null:baselineLog,edits,spent:s.usage,note:r.note,
    approval:details,source:s.dir,basis,routing:c.routing??null,
    approvalMode:c.approvalMode??c.policy?.approvalMode??null,approvedPolicy:c.policy??null,approvedBudget:c.budget??accountCap,
    approvedContext:c.context,approvedFiles:c.files,approvedAcceptance:approvedAcceptance(c)}}
}

function reconcilingPreview(ref,origin,reason){
  const {state:s}=inspect(ref,origin),u=s.usage
  return [s.project+' / '+s.slug+' · '+s.run+' · 续验 '+(s.attempt+1),
    '原票 '+(s.ticket??'无已记录工单')+' · 最近确认步骤 '+s.phase+' · 最新候选 '+(s.candidate?'SHA-256 '+s.candidate:'无'),
    '待核对动作 '+pendingText(s.pending),
    '用量 已用 '+(u.total??'待对账，已知 '+u.known)+' / '+u.cap+' Token',
    '继续条件 待核对：'+reason,
    '补齐成功后重新预览；确认前不发送任何请求，不自动重发。'].join('\n')
}

export async function resumeCommand(args,origin,signal,ops=standardOps,gate){
  let prepared
  try{prepared=await prepare(args.ref,origin,signal,ops.gitDelivery)}
  catch(error){
    if(!args.seal&&error?.reconciliation)return reconcilingPreview(args.ref,origin,error.message)
    throw error
  }
  if(prepared.git){
    const preview=await ops.gitDelivery.resume(prepared.git,args.seal,origin,signal)
    return preview??statusText(prepared.git.state.run,origin)
  }
  const {a,patch,details:d,resume}=prepared
  if(!args.seal){
    if(resume.interrupted){
      const legacyFlow=resume.approvalMode!=='two-fixed'
      const stepText={pi:'继续原票未发送的 Pi 派发（沿用已批准的输入，基线不重复）',
        rework:'仅派发未发送的正式返工，沿用失败用例、必要输出及父摘要'+
          (legacyFlow?'，新补丁仍需确认':'，新候选走正式复验与最终交付审批'),
        verification:'从最新候选重跑断网红绿与回归',ptc:'候选验收后向 DeepSeek PTC 发一次评审',
        'candidate-recovery':'补录候选后重跑断网红绿与回归','review-recovery':'补录评审结论后结案',
        'return-recovery':'核对已退回的原评审，继续补测及获批的 Pi 返工；新候选'+
          (legacyFlow?'须确认、复验后才可复审':'走正式复验与最终交付审批'),
        finish:'依据已存评审记录结案'}[d.next]??d.next
      return [d.run+' 第 '+d.attempt+' 次原票续验，从首个未完成步骤恢复。原票不变。',
        '原票 '+resume.ticket+' · 最近确认步骤 '+d.confirmed+' · 最新候选 '+(d.digest||d.parent?'SHA-256 '+(d.digest||d.parent):'无'),
        '待核对动作 无（在途动作已对账）',
        '用量 已用 '+d.spent+' / '+d.accountCap+' Token',
        '继续条件 '+stepText,
        patch?'核对完整差异（仅本机预览）\n'+patch:'本次续验沿用原票已批准的输入，无新增差异。',
        '实施范围 '+a.files.join(', ')+' 和 '+a.slug+' 新测。',
        '验收条件 '+JSON.stringify(d.acceptance),
        '外发本票契约、差异、测试摘要和片段 '+d.context.join(', '),
        ...(d.codexPort===undefined?[]:['本次拟变更 Codex 外发目的地 '+analysisEndpoint(d.policy.codex.port)+
          ' → '+analysisEndpoint(d.codexPort)+'，实际发送前须单独批准。']),
        '本次续验预算 '+JSON.stringify(d.policy),
        '若同意，亲自发送下一行。未发送即不执行。',
        '/paes-resume '+d.run+' approve '+d.seal].join('\n')
    }
    return [d.run+' 第 '+d.attempt+' 次原票续验，原票不变，不重发 Pi。',d.note,
      '核对完整差异（仅本机预览）',patch,'补丁 SHA-256 '+d.digest,
      '实施范围 '+a.files.join(', ')+' 和 '+a.slug+' 新测。',
      '验收条件 '+JSON.stringify(d.acceptance),
      '外发本票契约、差异、测试摘要和片段 '+d.context.join(', '),
      '确认后断网 Docker 红绿与回归，通过后向 DeepSeek PTC 发一次评审，费用另计。不合并。',
      '本次续验预算（含新增或更新的限制，金额为百万分之一元，时间为毫秒） '+JSON.stringify(d.policy),
      '已用 '+d.spent+' / '+d.accountCap+' Token。若同意，亲自发送下一行。未发送即不执行。',
      '/paes-resume '+d.run+' approve '+d.seal].join('\n')
  }
  check(hex.test(args.seal)&&args.seal===d.seal,'Unconfirmed or changed preview')
  signal.throwIfAborted()
  const result=await deliver(a,gate??(()=>false),signal,origin,ops,resume)
  return statusText(result.run,origin)
}
