import fs from 'node:fs'
import {analysisEndpoint,check,inside,read,runtime} from './projects.mjs'
import {count,reviewReserve} from './usage.mjs'

const accounts={pi:'openai-codex',ptc:'deepseek-account',codex:'openai-codex'}
export const approvedAccounts=Object.freeze({...accounts})
export const estimateReservation=estimate=>estimate.input+estimate.output
// Selection only consumes the admission projection; dispatch rechecks the same budget rules.
export function planHeadroom(usage,piEstimate){
  const u=usage()
  const pi=piEstimate?estimateReservation(piEstimate):0
  return {pi,headroom:(u.available??0)-pi}
}
const validName=s=>typeof s==='string'&&/^[a-zA-Z0-9_-]{1,40}$/.test(s)
function keys(value,allowed){
  check(value&&typeof value==='object'&&!Array.isArray(value)&&
    Object.keys(value).every(k=>allowed.includes(k)),'Invalid local budget settings')
}

// Only trusted local input can supply current headroom. Never accept this from a model.
export function budgetPolicy(a,origin,approved,{development=false}={}){
  const file=inside(runtime,'workspace/limits/'+a.project+'-'+a.slug+'.json')
  const supplied=fs.existsSync(file)
  if(!supplied&&approved)return approved
  const config=supplied?JSON.parse(read(file)):{}
  keys(config,['session','until','reserve','pools','windows','funds','pi','ptc','rework','codex','approvalMode'])
  if(supplied)check(config.session===origin.session&&count(config.until),'Unbound budget snapshot')
  const policy={reserve:reviewReserve,funds:0,pools:{},windows:{},...config}
  delete policy.session
  check(config.approvalMode===undefined||['legacy','two-fixed'].includes(config.approvalMode),'Invalid approval mode')
  if(approved){
    check(config.approvalMode===undefined||config.approvalMode===approved.approvalMode,'Approval mode cannot change')
    if(approved.approvalMode===undefined)delete policy.approvalMode
    else policy.approvalMode=approved.approvalMode
  }else policy.approvalMode=config.approvalMode??'two-fixed'
  if(config.rework!==undefined){
    keys(config.rework,['max','stalled','until','reviewProbe'])
    const {max,stalled=2,until=config.until,reviewProbe}=config.rework
    check(reviewProbe===undefined||reviewProbe==='early-mode'&&config.ptc?.steps===2,'Invalid review probe')
    check(development&&a.project==='demo'&&count(max)&&max<=9&&count(stalled)&&stalled>0&&
      count(until)&&until<=config.until,'Invalid formal rework authorization')
    // A legacy contract may have a spare PTC step but never authorized automatic review repairs.
    const review=config.ptc?.steps===2&&(!approved||approved.rework?.review===true)?true:undefined
    policy.rework={max,stalled,until,reviewProbe,review}
  }
  if(approved)check(JSON.stringify(policy.rework)===JSON.stringify(approved.rework),'Formal rework authorization changed')
  check(count(policy.reserve)&&policy.reserve>0&&count(policy.funds)&&policy.pools&&
    typeof policy.pools==='object'&&!Array.isArray(policy.pools)&&
    Object.entries(policy.pools).every(([k,n])=>validName(k)&&count(n)),'Invalid budget or quota')
  keys(policy.windows,Object.keys(policy.pools))
  check(Object.values(policy.windows).every(validName),'Invalid quota window')
  for(const [role,account] of Object.entries(accounts)){
    if(role==='codex'&&config.codex===undefined)continue
    const stage={account,steps:role==='pi'&&development?8:1,
      ms:role==='pi'?(development?110000:420000):330000,maxInput:30000,maxOutput:8192,estimateOutput:role==='pi'?3000:1200,
      fee:role==='pi'||origin.simulation?0:null,retry:0,
      ...(role==='codex'?{ms:30000,estimateOutput:500,fee:0,pool:policy.pi.pool}:{}),...config[role]}
    const fields=['account','steps','ms','maxInput','maxOutput','estimateOutput','fee','pool','retry']
    if(role==='codex'){
      fields.push('port')
      analysisEndpoint(stage.port)
      check(policy.rework&&stage.steps===1&&
        !stage.retry&&stage.pool===policy.pi.pool,'Invalid Codex authorization or shared quota')
    }
    keys(stage,fields)
    check(validName(stage.account)&&[stage.steps,stage.ms,stage.maxInput,stage.maxOutput,stage.estimateOutput].every(count)&&stage.estimateOutput>0&&
      (stage.fee===null||count(stage.fee))&&stage.ms<=1800000&&
      count(stage.retry)&&stage.retry<=5&&
      (stage.pool===undefined||Object.hasOwn(policy.pools,stage.pool)),'Invalid stage limit')
    policy[role]=stage
  }
  check(policy.ptc.steps<=2&&(!approved?.rework||approved.ptc.steps===policy.ptc.steps),'Invalid or changed PTC limit')
  if(approved)check(JSON.stringify(policy.codex)===JSON.stringify(approved.codex),'Codex authorization changed')
  return policy
}

// Only failures that provably sent nothing may retry. A spawned command that never started
// is side-effect-free; a lost reply, timeout, truncation or service outage is not.
export const transientFault=reason=>
  ['Cannot start approved local command','Cannot start approved Pi CLI']
    .includes(typeof reason==='string'?reason:String(reason?.message??''))

// 'retry' while the configured budget remains, 'unsent' when exhausted, null for anything else.
export const retryPlan=(reason,policy,role,tries)=>{
  if(!transientFault(reason))return null
  return tries-1<(policy[role].retry??0)?'retry':'unsent'
}

// Admission and settlement share the existing event log and read-only billing projection.
export function admit({usage,policy},role,estimate) {
  const u=usage(),stage=policy[role]
  const reservation=estimateReservation(estimate)
  const available=role==='ptc'?u.cap-u.known-u.inFlight:u.available
  check(count(estimate.input)&&count(estimate.output)&&count(reservation),'Unknown request size')
  check(estimate.input<=stage.maxInput,'Request input limit. Reduce context.')
  check(estimate.output<=stage.maxOutput,'Request output limit. Revise the estimate or seek approval.')
  const followup=role==='codex'?estimate.piReserve:0
  check(count(followup)&&reservation+followup<=available,'Task budget: need '+(reservation+followup)+' available '+available+'. Seek approval.')
  check(u.total!==null,'Unsettled request. Reconcile before dispatch.')
  check(policy.until===undefined||Date.now()<policy.until,'Expired quota. Reconcile before dispatch.')
  const required=role==='codex'?[role,'pi','ptc']:role==='pi'?[role,'ptc']:[role]
  const needs=new Map()
  let funds=u.fees.CNY??0
  for(const k of required){
    const next=policy[k]
    check(next.account===accounts[k],'Model account not approved. Verify the contract.')
    check(u.requests.filter(r=>r.role===k).length<next.steps,'Agent step limit. Seek approval.')
    check(next.ms>0,'Agent time limit. Seek approval.')
    check(count(next.fee)&&!u.unpriced,'API fee unknown. Confirm costs in the local ticket limits before dispatch.')
    funds+=next.fee
    const pool=next.pool??next.account
    needs.set(pool,(needs.get(pool)??0)+(k===role?reservation:k==='pi'?followup:u.reserve))
  }
  for(const [pool,needed] of needs){
    const members=Object.keys(accounts).filter(k=>policy[k]&&(policy[k].pool??accounts[k])===pool)
    const window=policy.windows?.[pool]
    const relevant=u.requests.filter(r=>members.includes(r.role))
    const spent=relevant.filter(r=>!window||!r.window||r.window===window).reduce((s,r)=>s+r.tokens,0)
    const past=new Set(relevant.map(r=>r.window).filter(w=>window&&w&&w!==window))
    const remaining=Math.min((policy.pools[pool]??Infinity)-spent,
      ...u.periods.filter(p=>!past.has(p.window)&&(p.account===pool||members.some(k=>p.account===accounts[k])))
        .map(p=>p.remaining))
    check(remaining>=needed,'Shared period limit. Wait for quota.')
  }
  check(funds<=policy.funds,'API funds limit. Seek approval.')
  return reservation
}

export function costView(policy){
  const role=name=>policy?.[name]===undefined?undefined:{...policy[name]}
  return {until:policy?.until,funds:policy?.funds,reserve:policy?.reserve,
    pools:{...(policy?.pools??{})},windows:{...(policy?.windows??{})},
    pi:role('pi'),ptc:role('ptc'),codex:role('codex')}
}

export function settlementIssue(u,policy){
  if(u.total===null)return 'Usage unknown. Reconcile before any new dispatch.'
  if(u.total>u.cap)return 'Task budget exceeded by '+(u.total-u.cap)+'. No further dispatch.'
  if(!policy||u.unpriced)return 'API fee unknown. Reconcile charges before proceeding.'
  if(Object.keys(u.fees).some(k=>k!=='CNY')||(u.fees.CNY??0)>policy.funds)
    return 'API funds limit. Reconcile before proceeding.'
}

export function checkContinuationBudget(usage,policy){
  check(usage.total!==null&&usage.missing.length===0,'Usage pending reconciliation. No new dispatch.')
  check(usage.remaining>0,'Task budget exhausted. New authorization required.')
  check(policy.until===undefined||Date.now()<policy.until,'Expired quota. Reconcile before dispatch.')
}

export function openDispatch(ledger,role,estimate,metadata={}) {
  const {usage,log,record,policy,signal}=ledger
  const reservation=admit(ledger,role,estimate)
  const {ms,fee}=policy[role]
  const deadline=AbortSignal.timeout(ms)
  const active=signal?AbortSignal.any([signal,deadline]):deadline
  active.throwIfAborted()
  const window=policy.windows?.[policy[role].pool]
  const receipt=metadata.receipt??role+'-usage.json'
  log(role+'-dispatched',{...metadata,reservation,fee,estimate,ms,window})
  return {active,deadline,settle(result){
    record(receipt,result.meta)
    const issue=settlementIssue(usage(),policy)
    check(!issue,issue)
    check(result.meta.tokens<=reservation,'Request exceeded estimate. Reconcile before any new dispatch.')
    check(!deadline.aborted,'Agent time limit. No further dispatch.')
    check(!['length','max_tokens','truncated'].includes(result.meta.stop),'Incomplete evidence: truncated response. Do not retry.')
    active.throwIfAborted()
    return result
  }}
}

export async function dispatch(ledger,role,estimate,send,metadata={}) {
  const {active,deadline,settle}=openDispatch(ledger,role,estimate,metadata)
  let tries=0,result
  for(;;){
    tries++
    try{result=await send(active)}
    catch(error){
      if(deadline.aborted)throw Error('Agent time limit. Result unknown. Reconcile before dispatch.')
      if(['Development workspace time limit exceeded','Development command time limit exceeded','Development Shell output limit exceeded',
        'Verify development container cleanup','Ambiguous development container identity','Development container unavailable',
        'Missing approved Linux image','Pi subscription needs login; use Pi-Login.cmd'].includes(error?.message))throw error
      const plan=retryPlan(error,ledger.policy,role,tries)
      if(plan==='retry'){
        ledger.log(role+'-retry',{attempt:tries})
        if(deadline.aborted)throw Error('Agent time limit. Result unknown. Reconcile before dispatch.')
        active.throwIfAborted()
        continue
      }
      if(plan==='unsent'){
        // Provably nothing was sent: close the reservation without a receipt and keep the diagnostic.
        ledger.log(role+'-unsent',{receipt:metadata.receipt??role+'-usage.json',reason:error.message})
        throw error
      }
      throw Error('Result unknown. Reconcile before dispatch.',{cause:error})
    }
    break
  }
  return settle(result)
}
