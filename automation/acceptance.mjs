import {check,clean} from './projects.mjs'

export function rulesFor(a){
  const demo=a.project==='demo'
  const redTest=demo?'test_zero':a.redTest
  const redAssertion=demo?'self.assertEqual(scale(7, 0), 0)':a.redAssertion
  if(demo)check(!a.redTest&&!a.redAssertion,'Cannot replace protected demo criteria')
  check(typeof redTest==='string'&&/^test_[a-zA-Z0-9_]{1,100}$/.test(redTest)&&
    typeof redAssertion==='string'&&redAssertion.trim().length>=4&&redAssertion.length<=180&&!/[\r\n]/.test(redAssertion),
    'Missing target redTest or redAssertion')
  clean(redAssertion)
  const artifacts=a.requiredArtifacts??[]
  check(Array.isArray(artifacts)&&artifacts.length<=12&&new Set(artifacts).size===artifacts.length&&
    artifacts.every(f=>typeof f==='string'&&f.length<=160&&f.split('/').every(part=>/^[\w-][\w.-]*$/.test(part))),
    'Unsafe artifact paths')
  return {redTest,redAssertion,artifacts,regression:a.regression,probe:demo}
}

export function scanTests(r,red=false){
  const log=r.err+'\n'+r.out
  const results=Array.from(log.matchAll(/^(test\S* \([^)]+\)) [^\r\n]*?\.{3} (ok|FAIL|ERROR|skipped.*|expected failure|unexpected success)\s*$/gm))
  const count=[...log.matchAll(/^Ran (\d+) tests? in [\d.]+s\s*$/gm)]
  const summaries=log.match(/^(?:OK|FAILED)\b.*$/gm)??[]
  check(!r.truncated&&count.length===1&&results.length>0&&results.length===Number(count[0][1])&&
    summaries.length===1,'Incomplete unittest output')
  const ids=results.map(x=>x[1]).sort()
  check(new Set(ids).size===ids.length,'Duplicate test IDs')
  const summary=summaries[0].trim()
  check([r.err,r.out].some(v=>v.trimEnd().endsWith(summary)),'Incomplete unittest summary')
  if(red){
    const failed=results.filter(x=>x[2]==='FAIL').map(x=>x[1]).sort()
    const reports=Array.from(log.matchAll(/^FAIL: (test\S* \([^)]+\))/gm),m=>m[1]).sort()
    check(r.code===1&&failed.length>0&&results.every(x=>['FAIL','ok'].includes(x[2]))&&
      JSON.stringify(failed)===JSON.stringify(reports)&&summary==='FAILED (failures='+failed.length+')'&&
      /^AssertionError(?:$|:)/m.test(log),'Expected an assertion failure in RED')
  }else check(r.code===0&&results.every(x=>x[2]==='ok')&&summary==='OK','Unexpected failure, skip, timeout or invalid test summary')
  return ids
}

// Match the agreed failure in the target traceback, never a stray AssertionError in stdout.
export function targetFailures(result,module,rules){
  const text=result.err.replaceAll('\r\n','\n')
  const failures=[]
  for(const block of text.split(/^FAIL: /m).slice(1)){
    const [id,...lines]=block.split('\n\n')[0].split('\n')
    failures.push(id)
    const trace=lines.indexOf('Traceback (most recent call last):')
    const idx=lines.findIndex(l=>/^AssertionError(?::|$)/.test(l))
    const source=lines[idx-1]?.trim()
    const location='File "/code/'+module.replaceAll('.','/')+'.py", line '
    check(id.startsWith(rules.redTest+' ('+module+'.')&&trace>=0&&idx>trace+2&&
      lines.slice(trace+1,idx).some(l=>l.trim().startsWith(location)&&l.endsWith(' in '+rules.redTest)),
      'Unexpected failure outside target assertion')
    if(rules.probe)check(source===rules.redAssertion&&lines[idx]==='AssertionError: 7 != 0','Unrelated demo target assertion')
    else check(source===rules.redAssertion||lines[idx].includes(rules.redAssertion),'Missing contracted target assertion')
  }
  check(failures.length>0,'Missing target failure')
  return failures
}

// Only a direct assertion in the named demo TestCase can be sent back to Pi.
function pinnedAssertion(text,line,suite,method){
  const lines=text?.split(/\r?\n/)
  if(!lines?.[line-1])return
  let owner,test
  for(let i=0;i<line-1;i++){
    const row=lines[i]
    if(!row.trim()||row.trimStart().startsWith('#'))continue
    if(/^\S/.test(row)){
      owner=/^class (\w+)\(unittest\.TestCase\):\s*$/.exec(row)?.[1]
      test=undefined
    }else if(/^    \S/.test(row))test=/^    def (\w+)\(self\):\s*$/.exec(row)?.[1]
  }
  if(owner===suite&&test===method&&/^        \S/.test(lines[line-1]))return lines[line-1].trim()
}

export function formalFailure(result,label,expected,rules,source){
  const evidence={kind:'evidence'}
  if(![0,1].includes(result.code)||/Cannot connect to the Docker daemon|error during connect|Error response from daemon/i.test(result.err)||
    /^ERROR: |^test\S* \([^)]+\) .*\.{3} ERROR\s*$/m.test(result.err))
    return {kind:'environment'}
  if(result.code!==1||!rules.probe||rules.artifacts.length||!['green','regression'].includes(label)||
    !expected?.length)return evidence

  // Check the whole transcript for conflicting results, but require all proof on stderr.
  let ids
  try{ids=scanTests(result,true)}catch{return evidence}
  if(ids.length!==expected.length)return evidence
  const lines=result.err.split(/\r?\n/).filter(s=>s&&!/^(?:=+|-+| *Container \S+ (?:Creating|Created|Starting|Started) *)$/.test(s))
  if(lines.length!==ids.length+7)return evidence
  const [header,trace,frame,statement,output,count,summary]=lines.slice(-7)
  if(trace!=='Traceback (most recent call last):'||!/^Ran \d+ tests? in \d+(?:\.\d+)?s$/.test(count)||
    summary!=='FAILED (failures=1)')return evidence
  const failure=/^FAIL: ((test_\w+) \((tests\.test_\w+)\.([A-Za-z_]\w*)(?:\.\2)?\))$/.exec(header)
  if(!failure)return evidence
  const [,test,method,module,suite]=failure
  const pending=new Set(expected)
  for(let i=0;i<ids.length;i++){
    const status=lines[i]
    if(status===test+' ... FAIL'){
      if(!pending.delete(test))return evidence
    }else if(!status.endsWith(' ... ok')||!pending.delete(status.slice(0,-7)))return evidence
  }
  const path=module.replaceAll('.','/')+'.py'
  const location=/^  File "([^"]+)", line ([1-9]\d*), in (\w+)$/.exec(frame)
  if(!location||location[1]!=='/code/'+path||location[3]!==method)return evidence
  const target=module+'.'+suite+'.'+method
  if(label==='regression'&&!rules.regression.some(id=>target===id||target.startsWith(id+'.')))return evidence
  const assertion=pinnedAssertion(source(path),Number(location[2]),suite,method)
  if(!assertion||statement!=='    '+assertion||
    label==='green'&&(method!==rules.redTest||assertion!==rules.redAssertion))return evidence
  const equal=/^self\.assertEqual\(scale\(-?\d{1,12}, *-?\d{1,12}\), *(-?\d{1,12})\)$/.exec(assertion)
  const mismatch=/^AssertionError: (-?\d{1,12}) != (-?\d{1,12})$/.exec(output)
  if(!equal||!mismatch||equal[1]!==mismatch[2]||Number(mismatch[1])===Number(mismatch[2]))return evidence
  return {kind:'implementation',feedback:{test,assertion,output}}
}

export function verifiedArtifacts(result,expected){
  const lines=result.out.split(/\r?\n/).filter(v=>v.startsWith('PAES_ARTIFACTS '))
  check(result.code===0&&lines.length===1,'Required artifact missing or unverifiable')
  const records=JSON.parse(lines[0].slice('PAES_ARTIFACTS '.length))
  check(Array.isArray(records)&&records.length===expected.length&&records.every((r,i)=>
    r.path===expected[i]&&/^[a-f0-9]{64}$/.test(r.sha256)),'Required artifact mismatch')
  return records.map(({path,sha256})=>({path,sha256}))
}
