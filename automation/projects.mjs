import {createHash} from 'node:crypto'
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
import {join, resolve, dirname, relative, sep, isAbsolute} from 'node:path'
import fs from 'node:fs'

export const here = dirname(fileURLToPath(import.meta.url))
export const runtime = resolve(here, '../runtime/dsh-v1')
export const compose = resolve(here, '../infrastructure/docker/test-sandbox/compose.yaml')
export const app = createRequire(join(runtime, 'app/package.json'))
export const rootFor = key => {
  if (key === 'demo') return join(here, 'demo')
  if (key === 'sit') return 'D:/大创算法代码文件包/SIT_LJGH_PROJECT'
  throw Error('Unknown project')
}
export const hash = data => createHash('sha256').update(data).digest('hex')
export function check(ok, reason) { if (!ok) throw Error(reason) }
export function analysisEndpoint(port){
  check(Number.isSafeInteger(port)&&port>=1024&&port<=65535,'Invalid analysis port')
  return `http://127.0.0.1:${port}/analyze`
}
export const read = p => fs.readFileSync(p, 'utf8')
export const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
export const jsonBytes=value=>JSON.stringify(value,null,2)+'\n'
export function save(p, value) {
  fs.writeFileSync(p, typeof value === 'string' ? value : jsonBytes(value), {flag:'wx'})
}
export function clean(text) {
  check(typeof text === 'string' && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(text),
    'Invalid control characters')
  check(!/(?:-----BEGIN [^\n]*PRIVATE KEY|\b(?:sk|ghp|gho|github_pat)[-_][a-zA-Z0-9_-]{12,}|\bBearer\s+[a-zA-Z0-9._-]{12,}|(?:password|api[_-]?key|access[_-]?token|secret)["']?\s*[:=]\s*["']?[^\s"']{6,}|[a-z]:[\\/](?:Users|Documents and Settings)\b|https?:\/\/[^\s/]+@)/i.test(text),
    'Potential secret or local identity; stop before sending')
  return text
}
export function inside(base, rel) {
  check(typeof rel === 'string' && rel.length < 225 && rel.split('/').every(part =>
    /^[\p{L}0-9_-][\p{L}0-9_.-]*$/u.test(part) && !part.endsWith('.') &&
    !/^(?:con|aux|nul|prn|com\d|lpt\d)(?:\.|$)/i.test(part)), 'Unsafe relative path')
  const root = resolve(base)
  const rootInfo=fs.lstatSync(root,{throwIfNoEntry:false})
  check(!rootInfo || (rootInfo.isDirectory()&&!rootInfo.isSymbolicLink()),'Unsafe root')
  let p=root
  for (const part of rel.split('/')) {
    p=join(p,part)
    const stat=fs.lstatSync(p,{throwIfNoEntry:false})
    if (!stat) continue
    check(!stat.isSymbolicLink() && ((stat.isFile() && stat.nlink===1) || stat.isDirectory()), 'Links or special files prohibited')
    const diff=relative(fs.realpathSync.native(root),fs.realpathSync.native(p))
    check(!isAbsolute(diff) && diff !== '..' && !diff.startsWith('..'+sep),'Path outside scope')
  }
  return p
}
const permitted = /^(?:(?:core|map_pipeline|path_planner|path_postprocess|shared|tests|tools|motion_control|configs?|configurations)\/[\p{L}0-9._/-]+\.(?:py|ya?ml|json|csv)|tests\/fixtures\/[\p{L}0-9._/-]+\.(?:png|bmp|jpe?g)|main\.py)$/u
export const demoFiles=Object.freeze(['scale.py','offset.py','tests/test_scale.py','tests/__init__.py'])
export const riskLevels=Object.freeze(['L0','L1','L2','L3','L4'])
export function sourceAllowed(project, file) {
  if (project === 'demo') return demoFiles.includes(file)
  return project==='sit' && permitted.test(file) && !/(?:^|\/)(?:venv|__pycache__|credentials?|secrets?|auth|private|keys?|tokens?|password)(?:[./_-]|$)/i.test(file)
}
export function editable(project, file) {
  return project === 'demo' ? ['scale.py','offset.py'].includes(file) :
    project === 'sit' && /^(?:main\.py|(?:core|map_pipeline|path_planner|path_postprocess|shared)\/[\w./-]+\.py)$/.test(file) &&
    !/(?:motion|drive|safety|permission|auth|vehicle|motor|cmd_vel)/i.test(file)
}
export const projectScope=project=>({project,root:rootFor(project)})
export function excerpt({project,root},item) {
  const m=/^([^:]+?)(?::([1-9]\d*)-([1-9]\d*))?$/.exec(item)
  check(m && ((sourceAllowed(project,m[1]) && m[1].endsWith('.py')) ||
    (project==='sit' && ['AGENTS.md','CONTEXT.md','docs/agents/domain.md'].includes(m[1]))),'Only approved project context')
  const p=inside(root,m[1])
  const info=fs.statSync(p)
  check(info.isFile() && info.nlink===1 && info.size<=512000,'Unsafe source or source too large')
  const lines=read(p).replaceAll('\r\n','\n').split('\n')
  const a=+(m[2]??1), b=+(m[3]??lines.length)
  check(a<=lines.length && a<=b && b-a<700,'Choose a shorter, valid line range')
  return clean(item+'\n'+lines.slice(a-1,b).join('\n'))
}
export function pathsUnder(root, dir='') {
  return fs.readdirSync(join(root,dir), {withFileTypes:true}).flatMap(d=>{
    const rel=(dir?dir+'/':'')+d.name
    const p=inside(root,rel)
    return fs.statSync(p).isDirectory() ? pathsUnder(root,rel) : [rel]
  })
}
export function manifestDigest(manifest){
  return hash(Object.keys(manifest).sort().map(f=>f+' '+manifest[f]).join('\n'))
}
export function snapshotDigest(dir) {
  return manifestDigest(Object.fromEntries(pathsUnder(dir).map(f=>[f,hash(fs.readFileSync(join(dir,f)))])))
}
// Full digest of one attempt's own evidence. Sub-attempts (resume-N) are separate evidence
// units with their own proofs and must not invalidate the parent's basis.
export function basisDigest(dir) {
  const files=[]
  const walk=(d,prefix='')=>{
    for(const name of fs.readdirSync(d)){
      if(prefix===''&&/^resume-\d+$/.test(name))continue
      const rel=prefix?prefix+'/'+name:name
      const p=inside(dir,rel)
      if(fs.statSync(p).isDirectory())walk(p,rel)
      else files.push([rel,hash(fs.readFileSync(p))])
    }
  }
  walk(dir)
  return manifestDigest(Object.fromEntries(files))
}
export function validate(a,root=rootFor(a.project)) {
  const {project,slug,title,goal,files,context,regression,budget,extendWrite=[],risk,localEdits}=a
  const allowed=['project','slug','title','goal','files','context','regression','budget','intent','extendWrite','redTest','redAssertion','requiredArtifacts','risk','localEdits']
  for(const key of Object.keys(a))check(allowed.includes(key),'Pending approval or unsupported change: '+clean(key))
  check(a.intent===undefined||['discuss','execute'].includes(a.intent),'Invalid intent')
  rootFor(project)
  check(typeof slug==='string' && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(slug) && slug.length<=60 &&
    !/^(?:con|aux|nul|prn|com\d|lpt\d)$/.test(slug),'Use a short lower-case ticket slug')
  check(Number.isInteger(budget)&&budget>=4000&&budget<=100000,'Missing or invalid soft budget')
  check(typeof title==='string' && title.trim().length && title.length<=100 && !/[\r\n]/.test(title)
    && typeof goal==='string' && goal.trim().length>=8 && goal.length<=3500,'Describe goal, exclusions and acceptance')
  clean(title+'\n'+goal)
  for (const list of [files,context,regression]) check(Array.isArray(list)&&list.length>=1&&list.length<=18&&
    list.every(f=>typeof f==='string' && f.length<=218)&&new Set(list.map(f=>f.toLowerCase())).size===list.length,'Invalid or duplicate file/test list')
  check(Array.isArray(extendWrite)&&extendWrite.length<=1&&extendWrite.every(f=>typeof f==='string'&&
    !files.some(v=>v.toLowerCase()===f.toLowerCase())&&context.some(v=>v.split(':')[0]===f)),'Invalid scope extension')
  for(const f of [...files,...extendWrite]){ inside(root,f); check(sourceAllowed(project,f) && editable(project,f),'Edit outside implementation scope: '+f) }
  check(regression.every(t=>/^tests\.test_[A-Za-z0-9_]+(?:\.[A-Za-z_]\w*){0,2}$/.test(t) &&
    !/(?:hardware|vehicle|motion|drive|motor|ros2)/i.test(t)), 'Only offline unittest IDs are permitted')
  const test='tests/test_'+slug.replaceAll('-','_')+'.py'
  check(!fs.existsSync(inside(root,test)), 'New regression test path already exists')
  check(risk===undefined||riskLevels.includes(risk),'Invalid risk level')
  if(localEdits!==undefined){
    check(Array.isArray(localEdits)&&localEdits.length>=2&&localEdits.length<=48,'Invalid local edits')
    for(const e of localEdits){
      check(e&&typeof e==='object'&&!Array.isArray(e)&&Object.keys(e).every(k=>['path','before','after'].includes(k))&&
        Object.keys(e).length===3&&typeof e.path==='string'&&typeof e.before==='string'&&typeof e.after==='string'&&
        e.before!==e.after&&e.before.length<=40000&&e.after.length<=40000,'Invalid local edits')
      check(e.path===test||files.includes(e.path),'Local edit outside approved implementation or new test')
      inside(root,e.path)
    }
    check(JSON.stringify(localEdits).length<65000,'Local edits too large')
    clean(JSON.stringify(localEdits))
  }
  return test
}

export function applyEdits(code, allowed, test, edits) {
  check(Array.isArray(edits) && edits.length>1 && edits.length<=48,'Expected implementation and a new test')
  const prior=new Map(), out=new Map()
  for(const e of edits) {
    const {path:f,before,after}=e
    check(allowed.includes(f)||f===test,'Pending approval for out-of-scope proposal: '+clean(String(f)))
    const p=inside(code,f)
    check(typeof before==='string' && typeof after==='string' && before!==after && !after.includes('\uFFFD'),'Invalid edit')
    if(!prior.has(f)) {
      const data=fs.existsSync(p)?read(p):null
      check(data===null || !data.includes('\uFFFD'),'Expected UTF-8')
      prior.set(f,data)
    }
    const old=out.has(f)?out.get(f):prior.get(f)
    const normalize=s=>s.replaceAll('\r\n','\n')
    if(old===null){
      check(before==='' && after.trim(),'New file needs complete content')
      out.set(f,normalize(after).trimEnd()+'\n')
    }else{
      const match=normalize(before), s=normalize(old)
      check(match.length && s.split(match).length===2,'Before-text must match exactly once in '+f)
      out.set(f,retainEndings(old,s.replace(match,()=>normalize(after))))
    }
  }
  check(out.has(test) && [...out].some(([f,v])=>f!==test && v!==prior.get(f)),'Implementation or test missing')
  return {out,patch:candidatePatch(prior,out),prior}
}

// Match unchanged lines first. Replacements inherit their old terminators; additions use the nearest one.
export function retainEndings(old,value){
  if(!old.includes('\r\n'))return value
  if(!old.replaceAll('\r\n','').includes('\n'))return value.replaceAll('\n','\r\n')
  const eols=old.match(/\r?\n/g)
  const changes=app('diff').diffArrays(old.replaceAll('\r\n','\n').split('\n'),value.split('\n'),{maxEditLength:4000})
  check(changes,'Cannot safely match mixed line endings')
  const lines=[]
  let i=0,removed=0
  for(const change of changes){
    if(change.removed){removed=change.count;i+=removed;continue}
    for(const [j,line] of change.value.entries()){
      const slot=change.added?i-removed+Math.min(j,Math.max(0,removed-1)):i++
      lines.push(line,eols[slot]??eols.at(-1))
    }
    removed=0
  }
  lines.pop()
  return lines.join('')
}

export function candidatePatch(prior,out){
  const diff=app('diff')
  const patch=[...out].map(([f,v])=>{
    const initial=prior.get(f)
    check(v.trim() && v!==initial,'Empty or no-op edit')
    return diff.createTwoFilesPatch(initial===null?'/dev/null':'a/'+f,'b/'+f,initial??'',v,undefined,undefined,{context:3})
      .replace(/^={5,}\r?\n/,'')
  }).join('')
  check(patch.length<42000,'Patch exceeds review allowance')
  return clean(patch)
}
