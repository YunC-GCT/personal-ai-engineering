import {check,clean,hash} from './projects.mjs'
import {admit,dispatch} from './budget.mjs'

export async function analyzeFailure(ledger,history,{report,code,failureHash},analyze,record){
  const {policy,log}=ledger
  const skip=reason=>{log('analysis-skipped',{reason})}
  if(!policy.codex)return skip('Not preauthorized')
  if(history.some(e=>e.step==='codex-dispatched'))return skip('One analysis already dispatched')
  if(typeof analyze!=='function')return skip('Analysis endpoint unavailable')
  if(!code)return skip('No bounded approved scale excerpt')
  const body=clean(JSON.stringify({contract:{file:'scale.py',target:'scale',assertion:report.rules.redAssertion},
    code,failure:report.feedback}))
  const {port,estimateOutput}=policy.codex
  // Reuse observed CLI input overhead, not the output allowance from an earlier quota window.
  const previous=history.findLast(e=>e.step==='pi-dispatched'&&e.rework)
  const estimate={input:Math.ceil(body.length/3),output:estimateOutput,
    piReserve:previous.estimate.input+policy.pi.estimateOutput+estimateOutput}
  try{admit(ledger,'codex',estimate)}catch(error){return skip(error.message)}
  record('analysis-input.json',body)
  const result=await dispatch(ledger,'codex',estimate,signal=>analyze(port,body,signal),
    {input:hash(body),digest:report.digest,failureHash})
  check(result.valid&&result.meta.tokens>0&&['current','exception'].includes(result.scope)&&
    typeof result.advice==='string'&&result.advice.trim()&&result.advice.length<=1000,
    'Codex analysis failed or invalid. No further dispatch.')
  const decision={digest:report.digest,scope:result.scope,advice:clean(result.advice),receipt:hash(JSON.stringify(result.meta))}
  const sha256=record('analysis.json',decision)
  log('analysis-received',{digest:decision.digest,scope:decision.scope,sha256})
  return decision
}
