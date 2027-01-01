// Real, disposable Git repositories. No global configuration, remote credentials or shared index.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {demoFiles,hash,read,rootFor,runtime} from './projects.mjs'
import {gitRun} from './adapters.mjs'

export const oldReturn='return value if not factor else value * factor'
export const fixedReturn='return value * factor'

function contents(dir){
  const files={}
  for(const name of fs.readdirSync(dir,{recursive:true}).sort()){
    const path=join(dir,name)
    if(fs.statSync(path).isFile())files[name]=hash(fs.readFileSync(path))
  }
  return files
}

export async function mixedRepo(style='LF',extra=[]){
  const area=fs.mkdtempSync(join(runtime,'temp','git-'))
  const root=join(area,'repo'),remote=join(area,'remote.git')
  fs.mkdirSync(root)
  const cmd=(...args)=>gitRun(root,['-c','diff.autoRefreshIndex=false',
    '-c','user.name=PAES Test','-c','user.email=demo@example.invalid',...args])
  await cmd('init','-q','--template=','-b','main')
  await cmd('init','-q','--template=','--bare',remote)
  await cmd('remote','add','origin',remote)
  const put=(file,data)=>fs.writeFileSync(join(root,file),data)
  fs.mkdirSync(join(root,'tests'))
  for(const file of demoFiles)fs.copyFileSync(join(rootFor('demo'),file),join(root,file))
  const lines=['def scale(value, factor):','    # original A','    # retained','    # original B',...extra,'    '+oldReturn]
  const initial=lines.map((s,i)=>s+(style==='no-final'&&i===lines.length-1?'':
    style==='CRLF'||(style==='mixed'&&i%2===0)?'\r\n':'\n')).join('')
  const staged=initial.replace('original A','my stage'),working=staged.replace('original B','my edit')
  put('scale.py',initial)
  put('notes.txt','baseline\r\n')
  await cmd('update-index','--add','--',...demoFiles,'notes.txt')
  const tree=(await cmd('write-tree')).trim()
  const base=(await cmd('commit-tree',tree,'-m','fixture baseline')).trim()
  await cmd('update-ref','refs/heads/main',base)
  put('scale.py',staged)
  put('notes.txt','staged\r\n')
  await cmd('update-index','--','scale.py','notes.txt')
  put('scale.py',working)
  put('notes.txt','not staged\r\n')
  put('untracked.bin',Buffer.from([0,255,13,10,1]))
  const state=async()=>{
    const index=fs.readFileSync(join(root,'.git/index'))
    const head=(await cmd('rev-parse','HEAD')).trim()
    const cached=await cmd('diff','--cached','--binary'),unstaged=await cmd('diff','--binary')
    const untracked=(await cmd('ls-files','--others','-z')).split('\0').filter(Boolean)
    const files=Object.fromEntries(fs.readdirSync(root,{recursive:true}).filter(f=>!f.startsWith('.git')&&!f.startsWith('.scratch')&&
      fs.statSync(join(root,f)).isFile()).sort().map(f=>[f,hash(fs.readFileSync(join(root,f)))]))
    return {head,branch:read(join(root,'.git/HEAD')),index:hash(index),cached,unstaged,files,
      untracked:untracked.filter(f=>!f.startsWith('.scratch/')).map(f=>[f,hash(fs.readFileSync(join(root,f)))]),remote:contents(remote)}
  }
  return {area,root,cmd,put,base,tree,initial,staged,working,state}
}

// Another Git client can re-encode the index without changing a single staged entry.
export async function reencodeIndex(f){
  const before=await f.state()
  await f.cmd('update-index','--index-version=4','--force-write-index')
  const after=await f.state()
  assert.notEqual(after.index,before.index,'Index re-encoding must change raw bytes')
  assert.deepEqual(after,{...before,index:after.index},'Index re-encoding changed staged intent or repository state')
  return after
}

export async function assertDelivered(f,before,result){
  const {run,dir,ticket,digest,delivery}=result
  const request=JSON.parse(read(join(dir,'delivery-request.json')))
  const {preview}=request
  const after=await f.state()
  assert.equal(result.status,'DELIVERED')
  assert.equal(result.delivered,true)
  assert.equal(delivery.commit,after.head)
  assert.deepEqual([delivery.verified,delivery.stub,request.operation.write,request.operation.push],[true,false,true,false])
  assert.equal(after.branch,before.branch)
  assert.equal((await f.cmd('rev-list','--count',f.base+'..HEAD')).trim(),'1')
  assert.equal((await f.cmd('log','-1','--format=%P')).trim(),f.base)
  const diff=await f.cmd('diff','--no-renames','--binary','--full-index',f.base,'HEAD')
  assert.equal(diff,preview.diff)
  assert.equal(hash(diff),delivery.diffDigest)
  assert.doesNotMatch(diff,/my stage|my edit|notes\.txt|untracked\.bin/)
  assert.equal(await f.cmd('show','HEAD:scale.py'),f.initial.replace(oldReturn,fixedReturn))
  assert.equal(await f.cmd('show',':scale.py'),f.staged.replace(oldReturn,fixedReturn))
  assert.equal(read(join(f.root,'scale.py')),f.working.replace(oldReturn,fixedReturn))
  assert.equal(await f.cmd('show',':notes.txt'),'staged\r\n')
  assert.equal(after.files['notes.txt'],before.files['notes.txt'])
  assert.deepEqual(after.untracked,before.untracked)
  assert.deepEqual(after.remote,before.remote)
  assert.deepEqual((await f.cmd('diff','--cached','--name-only')).trim().split('\n'),['notes.txt','scale.py'])
  assert.deepEqual((await f.cmd('diff','--name-only')).trim().split('\n'),['notes.txt','scale.py'])
  const text=read(ticket),message=await f.cmd('log','-1','--format=%B')
  assert.match(text,/^Status: closed$/m)
  assert.equal(text.split(after.head).length,2)
  for(const id of [run,digest,request.evidence.review,request.evidence.verification])assert(text.includes(id))
  assert(message.includes(run)&&message.includes(digest)&&message.includes('.scratch/'+result.slug+'/issues/01-'+result.slug+'.md'))
  assert.equal((await f.cmd('rev-parse','HEAD^{tree}')).trim(),preview.tree)
}
