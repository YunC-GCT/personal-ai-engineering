// Task risk levels, approved account selection and per-role minimal materials.
// Budget admission, reservations and settlement stay in budget.mjs and usage.mjs.
import {check,excerpt,riskLevels} from './projects.mjs'
import {approvedAccounts} from './budget.mjs'

// Declared levels may raise risk, never lower the structural floor.
export function classifyRisk(a) {
  const declared=a.risk??null
  check(declared===null||riskLevels.includes(declared),'Invalid risk level')
  const files=Array.isArray(a.files)?a.files:[]
  const extra=Array.isArray(a.extendWrite)?a.extendWrite:[]
  if(declared==='L4')
    return {level:'L4',declared,reason:'高风险操作;等待专项评估与授权后再执行',skipPi:false}
  if(a.intent==='discuss')
    return {level:'L0',declared:declared??'L0',reason:'只读查询或讨论;本地完成,不立票、不派发',skipPi:false}
  const multi=files.length+extra.length>1
  if(multi)
    return {level:'L3',declared:declared??'auto',
      reason:'跨模块变更('+[...files,...extra].join('、')+');强制独立 PTC 评审',skipPi:false}
  if(declared==='L3')
    return {level:'L3',declared,reason:'按请求声明为跨模块契约变更;强制独立 PTC 评审',skipPi:false}
  if(declared==='L1'&&files.length===1){
    const skipPi=Array.isArray(a.localEdits)&&a.localEdits.length>0
    return {level:'L1',declared,reason:'单文件小调整;优先确定性本地编辑,可跳过 Pi',skipPi}
  }
  if(declared==='L0'||declared==='L1')
    return {level:'L2',declared,reason:'执行类任务不能低于单模块 L2;已按结构下限升级',skipPi:false}
  return {level:'L2',declared:declared??'auto',
    reason:(declared==='L2'?'按请求声明为单模块变更;':'默认单模块变更;')+'需要正式 Docker 验收并按风险进行评审',skipPi:false}
}

// Keep one complete copy when overlapping approved excerpts of the same file repeat content.
export function planMaterial(items) {
  const parsed=items.map(({item,raw})=>{
    const at=raw.indexOf('\n')
    const header=at<0?item:raw.slice(0,at)
    const body=at<0?raw:raw.slice(at+1)
    return {item,file:item.split(':')[0],header,body}
  })
  const kept=[],trimmed=[]
  for(const [i,x] of parsed.entries()){
    const covered=parsed.some((y,j)=>j!==i&&y.file===x.file&&y.body.includes(x.body)&&
      (y.body.length>x.body.length||j<i))
    if(covered)trimmed.push({kind:'material',item:x.item,reason:'内容重复或已包含在更完整的批准片段中'})
    else kept.push(x)
  }
  return {material:kept.map(x=>x.header+'\n'+x.body).join('\n\n'),kept:kept.map(x=>x.item),trimmed}
}

// New routed tickets trim redundant excerpts; legacy resumes preserve the approved bytes.
export function contextualMaterial(workspace,context,planned=true) {
  const items=context.map(item=>({item,raw:excerpt(workspace,item)}))
  const result=planMaterial(items)
  return {material:planned?result.material:items.map(x=>x.raw).join('\n\n'),planned:result,trimmed:result.trimmed}
}

export function routeText(route) {
  if(!route)return ''
  const accounts=route.accounts.map(x=>x.role+'='+x.account+(x.authorized?'':'（未获批）')).join(', ')||'无'
  const trimmed=route.trimmed.map(x=>x.item+(x.reason?'（'+x.reason+'）':'')).join('; ')||'无'
  const reserved=route.reservations?`开工计划预留 Pi ${route.reservations.pi} · PTC 储备 ${route.reservations.ptcReserve}`:''
  return route.level+' · '+route.reason+' · 路径 '+route.path+' · 账户 '+accounts+' · 削减 '+trimmed+
    (reserved?' · '+reserved:'')+(route.blocked?' · 阻止 '+route.blocked:'')
}

export function planRoute({a,classification,policy,budgetPlan,piInput,piInputDigest,material,localEditDigest}) {
  const {level,reason,declared}=classification
  const route={level,declared,reason,path:'',skipPi:false,
    required:{formalTests:level!=='L0'&&level!=='L4',pi:false,ptc:false},
    accounts:[],materials:{},reservations:{pi:0,ptcReserve:0},trimmed:[],status:'ready'}
  if(level==='L0'){
    route.path='local'
    route.status='local-only'
    return route
  }
  if(level==='L4'){
    route.path='wait-authorization'
    route.status='wait-authorization'
    return route
  }
  const skipPi=classification.skipPi===true
  route.skipPi=skipPi
  route.path=skipPi?'local-edit':level==='L3'?'pi-formal-ptc':'pi-formal-review'
  route.required.pi=!skipPi
  route.required.ptc=true
  route.ptcMandatory=level==='L3'
  const addAccount=(role,required,why,reservation)=>{
    const stage=policy?.[role]
    if(!stage)return
    const account=stage.account
    const authorized=account===approvedAccounts[role]
    route.accounts.push({role,account,pool:stage.pool??account,required,authorized,reservation,
      reason:authorized?why:'未获批账户,禁止调用'})
    if(!authorized){route.blocked='账户未获批: '+role+'='+account;route.status='blocked'}
  }
  route.reservations.pi=skipPi?0:budgetPlan.pi
  if(!skipPi)addAccount('pi',true,
    level==='L1'?'L1 小调整按需使用已批准 Pi':'Pi 在隔离副本实施',
    route.reservations.pi)
  else{
    const blocked=policy?.pi&&(policy.pi.steps===0||policy.pi.account!==approvedAccounts.pi)
    route.trimmed.push({kind:'call',item:'Pi 调用',
      reason:blocked?'Pi 账户或调用余量不可用,改用已批准的确定性本地编辑':'L1 使用已批准的确定性本地编辑'})
  }
  addAccount('ptc',true,
    level==='L3'?'L3 强制独立 PTC 评审':'正式验收后按风险政策进行独立 PTC 评审',
    policy?.reserve??0)
  route.reservations.ptcReserve=policy?.reserve??0
  const headroom=budgetPlan?.headroom??0
  const keepPtcContext=headroom>=(policy?.ptc?.estimateOutput??1200)
  if(!keepPtcContext)
    route.trimmed.push({kind:'material',item:'PTC 可选源码摘录',reason:'预算趋紧,评审仅保留契约、当前差异与验收证据'})
  if(policy?.codex){
    const account=policy.codex.account
    if(account!==approvedAccounts.codex){
      route.optional={codex:false,code:'account'}
      route.trimmed.push({kind:'call',item:'Codex 分析',reason:'账户未获批'})
    }else if(headroom>=policy.pi.estimateOutput){
      route.optional={codex:true,code:'budget',reason:'已授权,且扣除必需调用后仍有预算余量'}
    }else{
      route.optional={codex:false,code:'budget'}
      route.trimmed.push({kind:'call',item:'Codex 分析',reason:'预算趋紧,削减可选调用以保留必测和独立评审'})
    }
  }
  route.materials={
    pi:skipPi?{sources:['localEdits'],digest:localEditDigest}:
      {sources:material?.kept??[],chars:typeof piInput==='string'?piInput.length:0,digest:piInputDigest},
    ptc:{sources:keepPtcContext?['contract','approved context','candidate patch','verification evidence']:
      ['contract','candidate patch','verification evidence'],context:keepPtcContext},
    analysis:policy?.codex?{sources:['target function excerpt','failure summary']}:null
  }
  if(material?.trimmed?.length)route.trimmed.push(...material.trimmed)
  return route
}
