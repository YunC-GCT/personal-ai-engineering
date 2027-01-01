// Pi SDK operations run in a disposable, credential-free Python workspace.
// No provider, CLI login state, repository or evidence mount is present here.
import {randomUUID} from 'node:crypto'
import {join,resolve} from 'node:path'
import {engine,jsonOnly} from './adapters.mjs'
import {check,read,inside,hash,clean,validate,applyEdits,retainEndings,runtime,sourceAllowed,manifestDigest} from './projects.mjs'
import {rulesFor,scanTests} from './acceptance.mjs'

const image='sha256:a630a63cdb314e2d138a2fca3e375e319e8568346ffafac5b980f888630ac4f1'
const worker='65534:65534',owner='65533:65533'

function inputs(request,code,manifest,parent){
  const test=validate(request,code)
  const writable=parent?request.files:[...request.files,test]
  const files=new Map()
  for(const f of new Set([...request.context,...request.files,test])){
    inside(code,f)
    check((f===test||sourceAllowed(request.project,f))&&f.endsWith('.py'),'Development needs explicit full Python modules')
    const text=Object.hasOwn(manifest,f)?clean(read(inside(code,f))):''
    check(Object.hasOwn(manifest,f)?hash(text)===manifest[f]:writable.includes(f)||f===test,
      'Missing or changed development input')
    files.set(f,text)
  }
  check(JSON.stringify([...files]).length<2000000,'Development scope too large')
  return {test,writable,files}
}

// The setup user owns all directories. The worker can only change pre-created module slots.
const python=['/usr/local/bin/python','-I','-S','-B','-c']
const seed=`import json,sys,pathlib
for path,text,allowed in json.load(sys.stdin):
    p=pathlib.Path(path)
    p.parent.mkdir(parents=True,exist_ok=True)
    with p.open('x',encoding='utf8') as f:
        f.write(text)
    p.chmod(0o666 if allowed else 0o444)`
const snapshotFiles=`import json,sys,stat,pathlib
files={}
folders=[]
for p in pathlib.Path('.').rglob('*'):
    s=p.lstat()
    if stat.S_ISDIR(s.st_mode):
        folders.append(str(p))
        continue
    if not stat.S_ISREG(s.st_mode) or s.st_nlink!=1 or s.st_size>512000: sys.exit(2)
    files[str(p)]=p.read_bytes().decode('utf8')
print(json.dumps([folders,files],ensure_ascii=False))`

async function piTools(run,scope,signal){
  const pkg='D:/pi/node_modules/@earendil-works/pi-coding-agent'
  check(jsonOnly(read(join(pkg,'package.json'))).version==='1.12.0','Pi SDK version needs verification')
  const pi=await import('file:///'+pkg+'/dist/core/tools/index.js')
  // A private virtual name for Pi's mutation queue. Never use the project as SDK cwd.
  const cwd=resolve(runtime,'temp','virtual-'+randomUUID())
  const paths=new Map([...scope.files.keys()].map(f=>[join(cwd,f),f]))
  const file=p=>{check(paths.has(p),'Path not granted');return paths.get(p)}
  const operations={
    access:async p=>{file(p)},
    readFile:async p=>{
      const r=await run(['cat','--',file(p)])
      check(r.code===0,'Cannot read development file')
      return Buffer.from(r.out)
    },
    mkdir:async()=>{}, // Parents are provisioned before any tool runs.
    writeFile:async(p,content)=>{
      const f=file(p)
      check(scope.writable.includes(f),'Read only module')
      // The SDK may normalize mixed lines. Test the exact bytes that will be exported.
      const original=scope.files.get(f)
      const text=original.includes('\r\n')?retainEndings(original,content.replaceAll('\r\n','\n')):content
      const r=await run(['tee','--',f],clean(text))
      check(r.code===0,'Write denied')
    },
    exec:async(command,_,{onData,timeout=10})=>{
      check(Number.isSafeInteger(timeout)&&timeout>0&&typeof command==='string'&&command.length<=8000,'Invalid Shell parameters')
      const r=await run(['/bin/bash','--noprofile','--norc','-c','--',command],'',worker,12000,Math.min(timeout,10)*1000)
      // Pi persists oversized output in the host temp directory before returning it.
      const output=r.out+r.err
      check(Buffer.byteLength(output)<pi.DEFAULT_MAX_BYTES&&output.split('\n').length<pi.DEFAULT_MAX_LINES,
        'Development Shell output limit exceeded')
      onData(Buffer.from(clean(output)))
      return {exitCode:r.code}
    }
  }
  const tools=new Map(['read','write','edit','bash'].map(name=>[
    name,pi.createTool(name,cwd,{[name]:{operations,exposeSessionEnvironment:false}})]))
  // Pi 1.12 grep operations still spawn local rg. Replace the entire execution endpoint.
  tools.set('grep',{...pi.createGrepTool(cwd),execute:async(_id,{pattern,path='.'})=>{
    const r=await run(['grep','-rnF','--',pattern,path],'',worker,12000)
    check(r.code===0||r.code===1,'Container search failed')
    return {content:[{type:'text',text:r.out||'No matches'}]}
  }})
  return async(name,args)=>{
    const tool=tools.get(name)
    check(tool,'Unsupported Pi tool. No host fallback.')
    const path=args.path??'.'
    if(name==='grep')check((path==='.'||scope.files.has(path))&&typeof args.pattern==='string'&&
      Object.keys(args).every(k=>['pattern','path'].includes(k)),'Unsupported search scope or option')
    else if(name!=='bash')check(scope.files.has(path),'Path not granted')
    const result=await tool.execute(randomUUID(),args,signal)
    clean(JSON.stringify(result))
    return result
  }
}

async function inspectBoundary(id,signal,docker){
  const r=await docker(['inspect','--type','container',id],{signal})
  check(r.code===0,'Development inspection failed')
  const [{HostConfig:h,Config:c,Mounts,State}]=jsonOnly(r.out)
  const environment={id,image:c.Image,network:h.NetworkMode,user:c.User,readOnly:h.ReadonlyRootfs,
    privileged:h.Privileged,mounts:Mounts.map(m=>m.Destination),tmpfs:Object.keys(h.Tmpfs).sort(),
    cpu:h.NanoCpus/1e9,memory:h.Memory,pids:h.PidsLimit}
  check(State.Running&&c.Image===image&&h.NetworkMode==='none'&&c.User===worker&&!h.Privileged&&
    h.ReadonlyRootfs&&h.CapDrop.includes('ALL')&&h.SecurityOpt.includes('no-new-privileges')&&
    !Mounts.length&&environment.tmpfs.join(',')==='/tmp,/work'&&environment.cpu===1&&
    h.Memory===384*1024*1024&&h.MemorySwap===h.Memory&&h.PidsLimit===48,'Development boundary mismatch')
  return environment
}

export async function develop({request,code,manifest,signal,docker=engine,lifetimeMs=110000,native=false,progress,parent},driver){
  signal?.throwIfAborted()
  const scope=inputs(request,code,manifest,parent)
  const stop=new AbortController()
  const lifetime=AbortSignal.timeout(Math.min(lifetimeMs,110000))
  signal=AbortSignal.any([signal,lifetime,stop.signal].filter(Boolean))
  const name='paes-dev-'+randomUUID()
  let id
  try{
    // Never start an unidentifiable container after a lost creation response.
    const created=await docker(['create','--name',name,'--rm','--pull','never','--network','none','--read-only',
      '--user',worker,'--cap-drop','ALL','--security-opt','no-new-privileges','--log-driver','none',
      '--pids-limit','48','--cpus','1','--memory','384m','--memory-swap','384m',
      '--tmpfs','/work:rw,noexec,nosuid,nodev,size=16m,uid=65533,gid=65533,mode=0755',
      '--tmpfs','/tmp:rw,noexec,nosuid,nodev,size=32m,mode=1777','--workdir','/work',
      '-e','PYTHONDONTWRITEBYTECODE=1','-e','HOME=/tmp','--entrypoint','/bin/sleep',image,'120'],{limit:15000})
    check(created.code===0&&/^[a-f0-9]{64}$/.test(created.out.trim()),'Development container unavailable')
    id=created.out.trim()
    signal.throwIfAborted()
    const started=await docker(['start',id],{signal})
    check(started.code===0,'Development container failed to start')
    const run=async(args,input='',user=worker,max=2500000,ms=15000)=>{
      const deadline=AbortSignal.timeout(ms)
      try{
        return await docker(['exec','-i','--user',user,id,...args],
          {input,max,signal:AbortSignal.any([signal,deadline]),limit:ms+2000})
      }catch(err){
        const problem=deadline.aborted?Error('Development command time limit exceeded'):err
        stop.abort(problem)
        throw problem
      }
    }
    const environment=await inspectBoundary(id,signal,docker)
    // Seed the approved parent, but always export a complete patch against the original snapshot.
    const entries=[...scope.files].map(([f,text])=>[f,parent?.get(f)??text,scope.writable.includes(f)])
    const setup=await run([...python,seed],JSON.stringify(entries),owner)
    check(setup.code===0,'Development setup failed')
    const tools=await piTools(run,scope,signal)
    signal.throwIfAborted()
    const called=[],selfTests=[]
    const capture=async()=>{
      const snapshot=await run([...python,snapshotFiles],'',owner)
      check(snapshot.code===0,'Unsafe development snapshot')
      const [folders,exported]=jsonOnly(snapshot.out)
      for(const dir of folders)check([...scope.files.keys()].some(p=>p.startsWith(dir+'/')),'Unexpected development directory')
      check(Object.keys(exported).length===scope.files.size,'Unexpected development files')
      const edits=[], hashes={}
      for(const [path,before] of scope.files){
        check(Object.hasOwn(exported,path),'Missing development file')
        const after=clean(exported[path])
        hashes[path]=hash(after)
        if(!scope.writable.includes(path))check(after===(parent?.get(path)??before),'Protected module changed')
        if(before===after)continue
        edits.push({path,before,after})
      }
      return {edits,snapshot:manifestDigest(hashes)}
    }
    const candidate=({edits})=>{
      const {patch,out}=applyEdits(code,request.files,scope.test,edits)
      for(const {path,after} of edits)check(out.get(path)===after,'Export would change candidate contents')
      return patch
    }
    const call=async(name,args)=>{
      signal.throwIfAborted()
      if(native&&name==='self_test'){
        const before=await capture()
        const test=scope.test.slice(0,-3).replaceAll('/','.')
        const result=await run(['/usr/local/bin/python','-B','-m','unittest','-v',test,...request.regression],'',worker,12000,10000)
        const output=clean(result.err+'\n'+result.out)
        const after=await capture()
        signal.throwIfAborted()
        check(before.snapshot===after.snapshot,'Development files changed during self-test')
        let tests
        try{tests=scanTests(result)}catch{}
        const target=rulesFor(request).redTest+' ('+test+'.'
        const observation={round:selfTests.length+1,exit:result.code,passed:tests?.some(id=>id.startsWith(target))??false,
          tests,snapshot:after.snapshot,feedback:hash(output)}
        selfTests.push(observation)
        called.push(name)
        // An intermediate edit may not yet be representable as an exact patch.
        let patch
        if(after.edits.some(e=>e.path===scope.test)&&after.edits.some(e=>e.path!==scope.test)){
          try{patch=candidate(after)}
          catch(error){observation.checkpointError=error.message}
        }
        progress('self-test',observation,{output,patch})
        const content=[{type:'text',text:output}]
        if(observation.checkpointError)content.push({type:'text',text:'Cannot export an exact checkpoint. Check patch scope, size and line endings before finishing.'})
        return {content}
      }
      if(parent&&['edit','write'].includes(name)&&!scope.writable.includes(args.path)){
        const error=Error('Scope violation: protected or unapproved rework path')
        stop.abort(error)
        throw error
      }
      const result=await tools(name,args)
      signal.throwIfAborted()
      called.push(name)
      progress?.('development-tool',{tool:name,path:name!=='bash'&&scope.files.has(args.path)?args.path:undefined,
        output:hash(JSON.stringify(result))})
      return result
    }
    let receipt
    if(native){
      // The CLI observes cancellation and must remove its private state before we return.
      receipt=await driver(call,scope.test,signal)
      if(signal.aborted)receipt={valid:false,reason:lifetime.aborted?'Development workspace time limit exceeded':signal.reason.message}
    }else{
      const aborted=new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))
      receipt=await Promise.race([driver(call,scope.test,signal),aborted])
    }
    const report={receipt,environment,tools:called,selfTests}
    if(native&&!receipt.valid)return report
    signal.throwIfAborted()
    const frozen=await capture()
    if(native){
      const last=selfTests.at(-1)
      check(last?.passed&&last.snapshot===frozen.snapshot,'No passing self-test for the final development snapshot')
      check(!last.checkpointError,last.checkpointError)
    }
    const patch=candidate(frozen)
    return {...report,edits:frozen.edits,digest:hash(patch)}
  }catch(err){
    if(lifetime.aborted)throw Error('Development workspace time limit exceeded',{cause:err})
    throw err
  }finally{
    stop.abort()
    await cleanup(name,id,docker)
  }
}

// Even on a lost startup reply, look up only the random name owned by this invocation.
async function cleanup(name,id,docker){
  const lookup=async()=>{
    const r=await docker(['ps','-aq','--no-trunc','--filter','name=^/'+name+'$'])
    check(r.code===0,'Verify development container cleanup')
    return r.out.trim()
  }
  const existing=await lookup()
  if(!existing)return
  check(/^[a-f0-9]{64}$/.test(existing)&&(!id||existing===id),'Ambiguous development container identity')
  await docker(['rm','-f',existing])
  check(!await lookup(),'Verify development container cleanup')
}
