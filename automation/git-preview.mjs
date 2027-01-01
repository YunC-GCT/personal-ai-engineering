// Git plumbing only. A preview uses a private index AND object store, never the target's index or refs.
import fs from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {app,candidatePatch,check,clean,hash,inside,read} from './projects.mjs'
import {gitRun} from './adapters.mjs'

export async function gitTarget(root,signal){
  const dir=join(root,'.git')
  check(fs.lstatSync(dir).isDirectory()&&!fs.lstatSync(dir).isSymbolicLink(),'Expected local Git root')
  const ref=read(join(dir,'HEAD')).trim()
  check(ref.startsWith('ref: refs/heads/'),'Detached HEAD')
  const branch=clean(ref.slice('ref: refs/heads/'.length))
  const head=(await gitRun(root,['rev-parse','--verify','HEAD'],{signal})).trim()
  check(/^[a-f0-9]{40}$/.test(head),'Unsupported Git object format')
  return {root,branch,head}
}

// Git can refresh stat data or change index versions without changing staged intent.
// Bind every path, mode, object, stage and visibility flag.
export async function stagedDigest(root,options){
  return hash(await gitRun(root,['ls-files','--stage','-v','-z'],options))
}

const lines=s=>s.match(/[^\n]*\n|[^\n]+$/g)??[]
function lineEdits(a,b){
  const parts=app('diff').diffArrays(a,b,{maxEditLength:4000})
  check(parts,'Changes too large to separate')
  let i=0
  const changes=[]
  for(const p of parts){
    if(!p.added&&!p.removed){i+=p.count;continue}
    if(changes.at(-1)?.end!==i)changes.push({start:i,end:i,insert:[]})
    if(p.added)changes.at(-1).insert=p.value
    else changes.at(-1).end=i+=p.count
  }
  return changes
}

// Both deltas start at the authorized working bytes. Map the ticket onto HEAD and the index separately.
function applyDisjointEdits(source,edited,target){
  if(target===source)return edited
  const a=lines(source),b=lines(edited),c=lines(target)
  function merge(){
    const user=lineEdits(a,c),ticket=lineEdits(a,b),out=[]
    let offset=0,u=0,cursor=0
    for(const {start,end,insert} of ticket){
      while(u<user.length&&user[u].end<=start){
        const h=user[u++]
        check(h.start!==start||start!==end,'Conflicting insertion')
        offset+=h.insert.length-(h.end-h.start)
      }
      check(!user[u]||user[u].start>=end,'Overlapping user change')
      out.push(...c.slice(cursor,start+offset),...insert)
      cursor=end+offset
    }
    return out.concat(c.slice(cursor))
  }
  const forward=merge().join('')
  // Repeated lines must not give different answers depending on which end is matched first.
  a.reverse();b.reverse();c.reverse()
  check(merge().reverse().join('')===forward,'Ambiguous user change')
  return forward
}

export function treeDiff(root,base,tree,options){
  return gitRun(root,['diff-tree','-r','--no-commit-id','--no-color','--no-ext-diff','--no-textconv',
    '--no-renames','--full-index','--binary','-p',base,tree,'--'],options)
}

export async function writeEntries(root,entries,layer,options){
  const records=[]
  for(const e of entries){
    const oid=(await gitRun(root,['hash-object','--no-filters','-w','--stdin'],{...options,input:e[layer]})).trim()
    records.push(`${e.mode} ${oid}\t${e.path}\0`)
  }
  await gitRun(root,['update-index','-z','--index-info'],{...options,input:records.join('')})
}

async function isolatedTree(root,base,entries,signal){
  const dir=fs.mkdtempSync(join(tmpdir(),'paes-preview-'))
  try{
    const objects=join(dir,'objects')
    fs.mkdirSync(objects)
    const options={signal,env:{GIT_INDEX_FILE:join(dir,'index'),GIT_OBJECT_DIRECTORY:objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES:join(root,'.git/objects')}}
    await gitRun(root,['read-tree',base],options)
    await writeEntries(root,entries,'commit',options)
    const tree=(await gitRun(root,['write-tree'],options)).trim()
    const diff=clean(await treeDiff(root,base,tree,options))
    check(diff&&diff.length<=84000,'Empty or oversized commit diff')
    return {tree,diff}
  }finally{fs.rmSync(dir,{recursive:true,force:true})}
}

export async function previewGit(target,{prior,out,patch,digest,verification,review},signal){
  const {root,branch,head:base}=target
  const conflicts=[],entries=[]
  const blocked=(path,reason)=>({conflicts:[{path,reason}]})
  const current=await gitTarget(root,signal)
  if(current.branch!==branch||current.head!==base)return blocked('HEAD','Branch or baseline changed')
  const paths=[...out.keys()]
  if(!paths.length||prior.size!==out.size||!paths.every(f=>prior.has(f))||hash(patch)!==digest||
    candidatePatch(prior,out)!==patch||![verification,review].every(x=>/^[a-f0-9]{64}$/.test(x)))
    return blocked('candidate.patch','Candidate or evidence binding changed')
  for(const f of paths)inside(root,f)
  const staged=await stagedDigest(root,{signal})
  const listing=async args=>{
    const text=await gitRun(root,[...args,'-z','--',...paths],{signal})
    return new Map(text.split('\0').filter(Boolean).map(item=>item.split('\t').reverse()))
  }
  const headFiles=await listing(['ls-tree',base]),stagedFiles=await listing(['ls-files','--stage','-v'])
  const blob=oid=>gitRun(root,['cat-file','blob',oid],{signal})
  for(const path of paths){
    const file=inside(root,path),before=prior.get(path),work=out.get(path)
    const h=headFiles.get(path),i=stagedFiles.get(path)
    if(before===null){
      if(h||i||fs.existsSync(file)||!fs.existsSync(join(file,'..')))conflicts.push({path,reason:'New path occupied or missing parent'})
      else entries.push({path,mode:'100644',commit:work,index:work,work})
      continue
    }
    if(!fs.statSync(file,{throwIfNoEntry:false})?.isFile()||!fs.readFileSync(file).equals(Buffer.from(before))){
      conflicts.push({path,reason:'Working bytes changed'});continue
    }
    const head=/^(100644|100755) blob ([a-f0-9]{40})$/.exec(h),stage=/^H (100644|100755) ([a-f0-9]{40}) 0$/.exec(i)
    if(!head||!stage||head[1]!==stage[1]){conflicts.push({path,reason:'Untracked, unmerged or unsupported index entry'});continue}
    const original=await blob(head[2]),cached=head[2]===stage[2]?original:await blob(stage[2])
    try{
      const commit=applyDisjointEdits(before,work,original)
      check(commit!==original,'No separable change')
      entries.push({path,mode:head[1],commit,index:cached===original?commit:applyDisjointEdits(before,work,cached),work})
    }catch(error){conflicts.push({path,reason:error.message})}
  }
  if(conflicts.length)return {conflicts}
  const {tree,diff}=await isolatedTree(root,base,entries,signal)
  const files=entries.map(e=>({path:e.path,mode:e.mode,before:prior.get(e.path)===null?null:hash(prior.get(e.path)),
    commit:hash(e.commit),index:hash(e.index),work:hash(e.work)}))
  return {conflicts,entries,preview:{root,branch,base,candidate:digest,verification,review,staged,files,tree,diff}}
}
