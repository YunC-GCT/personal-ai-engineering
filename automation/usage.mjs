// Only count provider receipts. A DSH projection is the session total, never a delta.
import fs from 'node:fs'
import {inside,read,hash} from './projects.mjs'

export const reviewReserve=6000
export const events=dir=>read(inside(dir,'events.jsonl')).trim().split('\n').filter(Boolean).map(JSON.parse)
export const count=n=>Number.isSafeInteger(n)&&n>=0
export function turnUsage(role,entries){
  const billed=new Map()
  for(const {id,tokens} of entries){
    const key=typeof id==='string'&&id?hash(role+' '+id):Symbol()
    const conflict=billed.has(key)&&billed.get(key)!==tokens
    billed.set(key,conflict||!count(tokens)?null:tokens)
  }
  const turns=[...billed.values()]
  const total=turns.reduce((s,n)=>s+n,0)
  return {turns,turnKeys:[...billed.keys()].map(k=>typeof k==='symbol'?null:k),
    tokens:turns.length&&turns.every(count)&&count(total)?total:null}
}

const roles={pi:'Pi',ptc:'PTC',codex:'Codex'}
const label=s=>typeof s==='string'&&/^[\w.-]{1,48}$/.test(s)
// A dispatch event names the receipt that settles it; older events omit the field.
export const receiptOf=e=>e.receipt??(e.step.split('-')[0]+'-usage.json')
// A dispatch whose attempts all failed before sending logs an unsent marker carrying the receipt name.
// It is neither in flight nor billable, and it authorizes no resend of a real request.
export const unsentNames=events=>new Set(events.filter(e=>/^(pi|ptc|codex)-unsent$/.test(e.step)).map(receiptOf))
export function bill(path,records,origin,cap,reserve=reviewReserve){
  const u={root:origin.tokens,cached:origin.cached??null,pi:0,ptc:0,codex:0,cap,
    inFlight:0,unpriced:false,reserve,missing:[],financialGaps:['DSH 订阅/API'],requests:[],periods:[],fees:{},subscriptionUnits:null}
  const periods=new Map(),seen=new Map(),charges=new Map()
  let prior=0
  for(const [i,events] of records.entries()){
    const dir=path[i], receipts=new Map(),holds=new Map(),windows=new Map(),metered=new Set()
    const unsent=unsentNames(events)
    for(const event of events){
      if(event.step==='review-returned'&&event.recheck)u.reserve=reserve
      if(event.step==='start'&&count(event.origin?.tokens))prior=Math.max(prior,event.origin.tokens)
      const role=/^(pi|ptc|codex)-dispatched$/.exec(event.step)?.[1]
      if(!role)continue
      const name=event.receipt??role+'-usage.json'
      if(typeof name!=='string'||!new RegExp('^'+role+'-usage(-[1-9][0-9]*)?\\.json$').test(name)){
        u.missing.push(role+' invalid receipt')
        continue
      }
      if(unsent.has(name)&&!fs.existsSync(inside(dir,name)))continue
      const identity=JSON.stringify(event)
      if(receipts.has(name)&&receipts.get(name)!==identity)u.missing.push(name+' conflict')
      receipts.set(name,identity)
      if(label(event.window))windows.set(name,event.window)
      if(event.fee>0)metered.add(name)
      if(count(event.reservation))holds.set(name,event.reservation)
      if(role==='ptc')u.reserve=0
    }
    for(const name of fs.readdirSync(dir).filter(f=>/^(pi|ptc|codex)-usage(-\d+)?\.json$/.test(f))){
      if(!receipts.has(name)){
        u.missing.push(name+' no dispatch')
        receipts.set(name,null)
      }
    }
    for(const name of receipts.keys()){
      const role=name.split('-')[0]
      let data
      try{data=JSON.parse(read(inside(dir,name)))}catch{u.inFlight+=holds.get(name)??0;u.missing.push(name);continue}
      const turns=Array.isArray(data?.turns)?data.turns:[data?.tokens]
      const source=i?'resume-'+i+'/'+name:name
      let known=0,added=0
      for(const [index,tokens] of turns.entries()){
        if(count(tokens))known+=tokens
        const key=data?.turnKeys?.[index]
        if(key){
          if(seen.has(key)){
            if(seen.get(key)!==tokens)u.missing.push(source+' conflict')
            continue
          }
          seen.set(key,tokens)
        }
        added++
        u.requests.push({role,window:windows.get(name),tokens:count(tokens)?tokens:null})
        if(count(tokens))u[role]+=tokens
      }
      if(!turns.length||!turns.every(count)||!count(known)||known!==data?.tokens){
        u.missing.push(source)
        u.inFlight+=Math.max(0,(holds.get(name)??0)-known)
      }
      const p=data?.period
      if(label(p?.account)&&label(p.window)&&count(p.remaining))
        periods.set(p.account+'/'+p.window,{account:p.account,window:p.window,remaining:p.remaining})
      const ids=data?.turnKeys
      const group=Array.isArray(ids)&&ids.length===turns.length&&ids.every(Boolean)?
        JSON.stringify([...ids].sort()):source
      if(added!==turns.length&&!charges.has(group)){u.financialGaps.push(source+' overlap');continue}
      const charge=charges.get(group)??{source}
      const fee=data?.apiFee
      if(metered.has(name)&&(!count(fee?.micros)||fee.currency!=='CNY'))u.unpriced=true
      const values={
        units:count(data?.subscriptionUnits)?data.subscriptionUnits:undefined,
        cost:/^[A-Z]{3}$/.test(fee?.currency)&&count(fee.micros)?[fee.currency,fee.micros]:undefined
      }
      for(const [key,value] of Object.entries(values)){
        if(value===undefined)continue
        if(charge[key]===undefined)charge[key]=value
        else if(JSON.stringify(charge[key])!==JSON.stringify(value)){
          if(key==='cost')u.unpriced=true
          charge[key]=null
          u.financialGaps.push(source+' '+key+' 冲突')
        }
      }
      charges.set(group,charge)
    }
  }
  for(const {source,units,cost} of charges.values()){
    if(count(units))u.subscriptionUnits=(u.subscriptionUnits??0)+units
    else u.financialGaps.push(source+' 订阅')
    if(cost)u.fees[cost[0]]=(u.fees[cost[0]]??0)+cost[1]
    else u.financialGaps.push(source+' API')
  }
  if(!count(u.root)||u.root<prior)u.missing.push('DSH session')
  u.periods=[...periods.values()]
  u.known=Math.max(count(u.root)?u.root:0,prior)+u.pi+u.ptc+u.codex
  if(!count(u.known))u.missing.push('overflow')
  u.total=u.missing.length?null:u.known
  u.remaining=u.total===null||!count(cap)?null:cap-u.total
  u.available=count(cap)?Math.max(0,cap-u.known-u.inFlight-u.reserve):null
  return u
}

function limited(items,max){
  const rest=items.length-max
  return items.slice(0,max).join('，')+(rest>0?'（省略 '+rest+' 项，详见证据目录）':'')
}

export function usageRows(u){
  const fees=Object.entries(u.fees).map(([currency,n])=>n/1e6+' '+currency)
  const requests=u.requests.map(r=>roles[r.role]+' '+(r.tokens??'未知'))
  return [
    'DSH '+(u.root??'未知')+'（含缓存读取 '+(u.cached??'未知')+'） · Pi '+u.pi+' · PTC '+u.ptc+' · Codex '+u.codex,
    '累计 '+(u.total??'待对账，已知 '+u.known)+' / '+(u.cap??'未知')+' Token · '+
      (u.remaining<0?'超出 '+(-u.remaining):'余量 '+(u.remaining??'未知')),
    '在途 '+u.inFlight+' · 必要储备 '+u.reserve+' · 新工作可用 '+(u.available??'未知')+' Token（软目标，实际可能超出'+(u.total===null?'，待对账，暂停派发':'')+'）',
    '单次请求（主会话仅有累计） '+(limited(requests,20)||'无已知记录'),
    ...(u.missing.length?['缺失或冲突 '+limited(u.missing,10)]:[]),
    '账单缺项 '+limited(u.financialGaps,10),
    '账户周期余量 '+(u.periods.map(p=>p.account+'/'+p.window+' '+p.remaining).join('，')||'未知'),
    '订阅用量 '+(u.subscriptionUnits??'未知')+' · API 实付 '+(fees.join('，')||'未知')+'（仅部分记录，未覆盖的账单未知）'
  ]
}
