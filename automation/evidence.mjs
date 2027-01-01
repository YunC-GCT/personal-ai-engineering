import fs from 'node:fs'
import {check,compose,hash,inside,runtime,snapshotDigest} from './projects.mjs'

export const idPattern=/^\d{14}-[a-f0-9]{8}$/
export const hex=/^[0-9a-f]{64}$/
export const readRecord=(dir,file)=>JSON.parse(safeFile(inside(dir,file)))

export function safeFile(path) {
  const f=fs.lstatSync(path)
  check(f.isFile()&&!f.isSymbolicLink()&&f.nlink===1&&f.size<4e6,'Unexpected evidence file')
  return fs.readFileSync(path)
}

export function verifiedFile(dir,name,digest){
  if(typeof digest!=='string'||!hex.test(digest))return null
  const data=safeFile(inside(dir,name))
  return hash(data)===digest?data:null
}

// The same frozen evidence and input guard serves live delivery and original-ticket recovery.
export function verifyFrozenInputs({dir,proofs,code,checks,expected,trusted,locked}){
  for(const [name,digest] of proofs){
    let ok=false
    try{ok=!!verifiedFile(dir,name,digest)}catch{}
    check(ok,'Changed evidence: '+name)
  }
  check(snapshotDigest(code)===expected&&snapshotDigest(checks)===trusted&&
    hash(fs.readFileSync(compose))===locked,'Snapshot, checks or Docker policy changed')
}

// Index only the requested run's latest attempt. Never fall back to a stale completed record.
function indexRow(run){
  const root=inside(runtime,'workspace/deliveries/'+run)
  const resumes=new Set(fs.readdirSync(root).filter(name=>/^resume-\d+$/.test(name)))
  for(let i=1;i<=resumes.size;i++)check(resumes.has('resume-'+i),'Invalid attempt sequence')
  const attempt=resumes.size
  const record=attempt?'resume-'+attempt:'根记录'
  const dir=attempt?inside(root,record):root
  const bytes=safeFile(inside(dir,'hashes.json'))
  const files=JSON.parse(bytes)
  check(files?.['result.json']&&files['contract.json'],'Incomplete evidence manifest')
  const names=Object.keys(files)
  for(const name of names){
    const data=verifiedFile(dir,name,files[name])
    check(data,'Evidence digest mismatch')
    if(name==='result.json'){
      const result=JSON.parse(data)
      check(result.run===run&&(result.attempt??0)===attempt,'Result belongs to another attempt')
    }
  }
  return '| `'+run+'` | '+record+' | '+names.length+' | `'+hash(bytes)+'` |'
}

if(import.meta.main){
  const runs=process.argv.slice(2)
  if(!runs.length||runs.some(run=>!idPattern.test(run))){
    console.error('用法：node evidence.mjs <运行编号> [运行编号 ...]')
    process.exitCode=2
  }else{
    console.log('| 运行编号 | 记录 | 项数 | `hashes.json` SHA-256 |\n| --- | --- | ---: | --- |')
    for(const run of new Set(runs)){
      try{console.log(indexRow(run))}
      catch(error){
        // Filesystem and JSON errors can contain private paths or evidence fragments.
        const reason=error.code==='ENOENT'?'缺少运行记录、清单或证据文件':'续验序号、清单或证据校验失败'
        console.error(run+'：'+reason+'，请在原会话用 /paes-status 核对。')
        process.exitCode=1
      }
    }
  }
}
