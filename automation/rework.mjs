// The original contract and journal, never a model reply, determine the remaining allowance.
import {check,clean,hash,manifestDigest} from './projects.mjs'

export function protectedTests(manifest,test,text){
  const tests=Object.fromEntries(Object.entries(manifest).filter(([name])=>name.startsWith('tests/')))
  return manifestDigest({...tests,[test]:hash(text)})
}

export function reworkProgress(events){
  const failed=new Set()
  let count=0,stalled=0,last,protectedDigest,recheck
  for(const e of events){
    if(e.step==='pi-dispatched'&&e.rework)count++
    if(e.step==='candidate-frozen')protectedDigest??=e.protectedTests
    if(e.step==='review-returned'){
      stalled=0
      last=undefined
      failed.add(e.digest)
      recheck={parent:e.digest,findings:e.findings}
    }
    if(e.step!=='formal-failed'||!e.digest)continue
    failed.add(e.digest)
    if(e.test){
      const key=e.phase+':'+e.test
      stalled=key===last?stalled+1:0
      last=key
    }
  }
  return {failed,count,stalled,protectedDigest,recheck}
}

export function reworkLimit(limits,progress){
  if(progress.count>=limits.max)return 'Formal rework limit '+limits.max
  if(progress.stalled>=limits.stalled)return 'No progress limit '+limits.stalled
  if(Date.now()>=limits.until)return 'Formal rework deadline reached'
}

export function reworkInput(failure,advice){
  if(failure.kind==='review'){
    check(failure.findings.length>0&&failure.findings.every(s=>s.trim())&&JSON.stringify(failure.findings).length<=2000,
      'Missing or excessive PTC findings. Check review scope.')
    return clean(JSON.stringify({parent:failure.digest,findings:failure.findings}))
  }
  check(failure.kind==='implementation','Unconfirmed implementation failure')
  const {test,assertion,output}=failure.feedback
  return clean(JSON.stringify({parent:failure.digest,test,assertion,output,advice}))
}
