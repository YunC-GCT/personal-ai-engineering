// Only the offline host can grant this capability. No path or Git options come from a model.
import fs from 'node:fs'
import {dirname,join,relative,sep} from 'node:path'
import {check,hash,inside,runtime} from './projects.mjs'
import {gitRun,updateBranch} from './adapters.mjs'
import {gitTarget,stagedDigest,treeDiff,writeEntries} from './git-preview.mjs'

export function temporaryRoot(root){
  const rel=relative(runtime,root).split(sep).join('/')
  check(/^temp\/git-[a-zA-Z0-9]{6}\/repo$/.test(rel)&&inside(runtime,rel)===root,'Only an isolated demo repository is authorized')
  for(const name of ['.git','.git/objects','.git/refs']){
    const stat=fs.lstatSync(join(root,name))
    check(stat.isDirectory()&&!stat.isSymbolicLink(),'Unsafe Git repository')
  }
  return root
}

function workMatches(root,file,expected){
  const path=inside(root,file.path)
  check(expected===null?!fs.existsSync(path):hash(fs.readFileSync(path))===expected,'Working file changed: '+file.path)
  return path
}

// The durable attempt is written before the only ref update. An ambiguous update is never retried.
export async function commitPreview(preview,entries,message,signal,recheck,recordAttempt){
  const {root,base,tree,branch}=preview
  const dir=fs.mkdtempSync(join(temporaryRoot(root),'.git/paes-commit-'))
  const index=join(root,'.git/index'),lock=index+'.lock'
  let locked=false
  try{
    const options={signal,env:{GIT_INDEX_FILE:join(dir,'commit')}}
    await gitRun(root,['read-tree',base],options)
    await writeEntries(root,entries,'commit',options)
    check((await gitRun(root,['write-tree'],options)).trim()===tree,'Commit tree mismatch')
    // Rebase only the approved deltas onto a copy of the existing user index, not onto HEAD.
    const next=join(dir,'staged')
    // Snapshot the user's index bytes once; staged intent is bound by the semantic digest.
    const indexBytes=fs.readFileSync(index)
    fs.writeFileSync(next,indexBytes,{flag:'wx'})
    const staged={signal,env:{GIT_INDEX_FILE:next}}
    check(await stagedDigest(root,staged)===preview.staged,'Index changed before commit')
    await writeEntries(root,entries,'index',staged)
    const stagedEntries=await stagedDigest(root,staged)
    // Prepare replacement files on the same volume. Refresh only the private index, so
    // --index-info's zero stat entries don't make a clean new file appear unstaged.
    const work=join(dir,'work')
    for(const entry of entries){
      const temp=inside(work,entry.path)
      fs.mkdirSync(dirname(temp),{recursive:true})
      fs.writeFileSync(temp,entry.work,{flag:'wx',mode:entry.mode==='100755'?0o755:0o644})
    }
    await gitRun(work,['update-index','-q','--refresh'],{signal,
      env:{...staged.env,GIT_DIR:join(root,'.git'),GIT_WORK_TREE:work}})
    check(await stagedDigest(root,staged)===stagedEntries,'Staged contents changed during preparation')
    const commit=(await gitRun(root,['-c','user.name=PAES demo','-c','user.email=paes@example.invalid',
      '-c','commit.gpgSign=false','commit-tree',tree,'-p',base],{signal,input:message})).trim()
    check(/^[a-f0-9]{40}$/.test(commit),'Invalid local commit object')
    fs.copyFileSync(next,lock,fs.constants.COPYFILE_EXCL)
    locked=true
    // Publish the branch last. Once HEAD moves, even a lost reply requires records only.
    // The durable attempt forbids another update if preparation itself was interrupted.
    await updateBranch(preview,commit,()=>{
      check(fs.readFileSync(join(root,'.git/HEAD'),'utf8').trim()==='ref: refs/heads/'+branch,'Git target changed before commit')
      check(fs.readFileSync(index).equals(indexBytes),'Index changed before commit')
      for(const file of preview.files){
        workMatches(root,file,file.before)
        workMatches(work,file,file.work)
      }
      recheck()
      signal?.throwIfAborted()
      recordAttempt({commit,stagedEntries})
      // No asynchronous gap between the final checks, file installation and ref commit.
      for(const file of preview.files){
        const path=workMatches(root,file,file.before),temp=inside(work,file.path)
        if(file.before===null){
          // Exclusive install without overwriting an occupant or changing the prepared file's identity.
          fs.linkSync(temp,path)
          fs.unlinkSync(temp)
        }else fs.renameSync(temp,path)
      }
      check(fs.readFileSync(index).equals(indexBytes),'Index changed during commit')
      fs.renameSync(lock,index)
      locked=false
    })
  }finally{
    if(locked)fs.unlinkSync(lock)
    fs.rmSync(dir,{recursive:true,force:true})
  }
}

export async function verifyCommit(preview,attempt,message,signal){
  const {root,base,branch,tree,diff}=preview
  const current=await gitTarget(root,signal)
  check(attempt&&current.branch===branch&&current.head===attempt.commit,'Unconfirmed Git HEAD or branch mismatch')
  const actual=await gitRun(root,['log','-1','--format=%P%x00%T%x00%B',current.head,'--'],{signal})
  check(actual.trimEnd()===base+'\0'+tree+'\0'+message.trimEnd(),'Commit identity, parent or tree mismatch')
  check(await treeDiff(root,base,current.head,{signal})===diff,'Actual commit diff mismatch')
  check(await stagedDigest(root,{signal})===attempt.stagedEntries,'Unconfirmed staged contents')
  for(const file of preview.files){
    check(hash(await gitRun(root,['show',':'+file.path],{signal}))===file.index,'Staged content mismatch: '+file.path)
    workMatches(root,file,file.work)
  }
  return {commit:current.head,diffDigest:hash(diff)}
}
