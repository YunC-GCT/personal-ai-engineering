import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {applyEdits,hash} from './projects.mjs'
import {gitTarget,previewGit} from './git-preview.mjs'
import {mixedRepo,oldReturn,fixedReturn,reencodeIndex} from './git-fixture.mjs'

const added='tests/test_ticket.py'
async function example(t,style,extra=[]){
  const f=await mixedRepo(style,extra)
  t.after(()=>fs.rmSync(f.area,{recursive:true,force:true}))
  const target=await gitTarget(f.root)
  const change=applyEdits(f.root,['scale.py'],added,[{path:'scale.py',before:oldReturn,after:fixedReturn},
    {path:added,before:'',after:'# ticket test\n'}])
  const candidate={...change,digest:hash(change.patch),verification:hash('formal evidence'),review:hash('PTC')}
  const replay=async()=>{
    const before=await f.state()
    const {preview,conflicts,entries}=await previewGit(target,candidate)
    assert.deepEqual(await f.state(),before,'Preview modified HEAD, index, staged/unstaged diffs, files or remote')
    return {preview,conflicts,entries}
  }
  return {...f,target,candidate,replay}
}

for(const style of ['LF','CRLF','mixed','no-final'])test('git-preview: exact ticket-only diff and unchanged repository, '+style,async t=>{
  const f=await example(t,style)
  const {preview:p,entries,conflicts}=await f.replay()
  assert.deepEqual(conflicts,[])
  assert.deepEqual([p.branch,p.base,p.candidate,p.verification,p.review],['main',f.base,f.candidate.digest,f.candidate.verification,f.candidate.review])
  assert.deepEqual(p.files.map(x=>x.path),['scale.py',added])
  const e=entries[0]
  for(const [key,text] of [['commit',f.initial],['index',f.staged],['work',f.working]])
    assert.deepEqual(Buffer.from(e[key]),Buffer.from(text.replace(oldReturn,fixedReturn)),key+' bytes')
  assert.equal(entries[1].commit,'# ticket test\n')
  assert.deepEqual(p.diff.split('\n').filter(x=>/^[+-](?![+-])/.test(x)).map(x=>x.trimEnd()),
    ['-    '+oldReturn,'+    '+fixedReturn,'+# ticket test'])
  assert.doesNotMatch(p.diff,/my stage|my edit|notes\.txt|untracked/)
  assert.equal(p.diff.includes('\\ No newline at end of file'),style==='no-final')
  assert.deepEqual((await f.replay()).preview,p)
  console.log('GIT PREVIEW',style,hash(p.diff),'two reads: HEAD/index/cached/unstaged/worktree/untracked/remote identical')
})

for(const edit of ['replace','insert'])test('git-preview: mixed endings survive multiline '+edit,async t=>{
  const f=await example(t,'mixed',['    # first','    # second','    # unchanged'])
  const inserted='    # new A\n    # new B\n'
  const change=edit==='replace'?{before:'    # first\n    # second\n',after:inserted}:
    {before:'    # second\n',after:inserted+'    # second\n'}
  Object.assign(f.candidate,applyEdits(f.root,['scale.py'],added,[{path:'scale.py',...change},
    {path:added,before:'',after:'# ticket test\n'}]))
  f.candidate.digest=hash(f.candidate.patch)
  const plan=await f.replay()
  assert.deepEqual(plan.conflicts,[])
  for(const [key,text] of [['commit',f.initial],['index',f.staged],['work',f.working]]){
    const expected=edit==='replace'?text.replace('    # first\r\n    # second\n','    # new A\r\n    # new B\n'):
      text.replace('    # second\n',inserted+'    # second\n')
    assert.deepEqual(Buffer.from(plan.entries[0][key]),Buffer.from(expected),key+' mixed bytes')
  }
  assert.deepEqual((await f.replay()).preview,plan.preview)
  console.log('GIT MULTILINE',edit,hash(plan.preview.diff),'3 byte comparisons, 2 unchanged reads')
})

test('git-preview: index cache re-encoding keeps the staged preview binding',async t=>{
  const f=await example(t,'LF')
  const first=await f.replay()
  await reencodeIndex(f)
  const second=await f.replay()
  assert.deepEqual(second.preview,first.preview)
  assert.deepEqual(second.entries,first.entries)
  console.log('GIT PREVIEW INDEX REENCODE',hash(second.preview.diff),'same staged binding')
})

for(const scenario of ['overlap','staged-overlap','drift','occupied','branch','base','index-deletion','ambiguous'])
  test('git-preview: blocked '+scenario+' names affected target without mutation',async t=>{
    const f=await example(t,'LF')
    let path='scale.py'
    switch(scenario){
      case 'overlap':
        f.put(path,f.working.replace(oldReturn,'return 24'))
        Object.assign(f.candidate,applyEdits(f.root,[path],added,[{path,before:'return 24',after:fixedReturn},
          {path:added,before:'',after:'# ticket test\n'}]))
        f.candidate.digest=hash(f.candidate.patch)
        break
      case 'staged-overlap':
        f.put(path,f.staged.replace(oldReturn,'return 25'))
        await f.cmd('update-index','--',path)
        f.put(path,f.working)
        break
      case 'drift': f.put(path,f.working+'# later\n');break
      case 'occupied': path=added;f.put(path,'untracked occupant\n');break
      case 'branch': path='HEAD';await f.cmd('branch','other');await f.cmd('symbolic-ref','HEAD','refs/heads/other');break
      case 'base': path='HEAD';await f.cmd('update-ref','HEAD',(await f.cmd('commit-tree',f.tree,'-p',f.base,'-m','drift')).trim());break
      case 'index-deletion': await f.cmd('update-index','--force-remove','--',path);break
      case 'ambiguous':
        f.put(path,f.working+'    '+oldReturn+'\n')
        Object.assign(f.candidate,applyEdits(f.root,[path],added,[{path,before:f.working+'    '+oldReturn+'\n',
          after:f.working.replace(oldReturn,fixedReturn)+'    '+oldReturn+'\n'},{path:added,before:'',after:'# ticket test\n'}]))
        f.candidate.digest=hash(f.candidate.patch)
        break
    }
    const blocked=await f.replay()
    assert.equal(blocked.preview,undefined)
    assert(blocked.conflicts.some(x=>x.path===path&&x.reason),JSON.stringify(blocked.conflicts))
    assert.deepEqual((await f.replay()).conflicts,blocked.conflicts)
    console.log('GIT BLOCKED',scenario,path,blocked.conflicts[0].reason,'two unchanged reads')
  })
