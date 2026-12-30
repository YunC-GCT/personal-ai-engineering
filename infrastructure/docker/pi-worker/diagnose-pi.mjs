import { spawn } from 'node:child_process';
import { access, constants } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';

async function run(label, args, timeoutMs) {
  console.log(JSON.stringify({step:label,status:'started',timeout_ms:timeoutMs}));
  return new Promise(resolve=>{
    const p = spawn('pi', args, {stdio:['ignore','pipe','pipe'],env:process.env});
    let stdout='', stderr='', timedOut=false;
    let start=Date.now();
    p.stdout.on('data',d=>{if(stdout.length<131072) stdout += d.toString();});
    p.stderr.on('data',d=>{if(stderr.length<16384) stderr += d.toString();});
    const timer=setTimeout(()=>{timedOut=true;p.kill('SIGTERM');setTimeout(()=>{try{p.kill('SIGKILL')}catch{}},2000).unref();},timeoutMs);
    p.on('error',e=>{clearTimeout(timer);resolve({label,status:'spawn_error',code:e.code});});
    p.on('close',(code,signal)=>{
      clearTimeout(timer);
      let out={step:label,status:timedOut?'timeout':code===0?'exit_ok':'exit_error',exit_code:code,signal,elapsed_ms:Date.now()-start};
      if(label==='auth_check'){
        // Do not emit raw auth output or token fields.
        out.auth_ready=code===0;
      } else if(label==='catalog_check'){
        out.has_model_id=stdout.includes('gpt-6.2-sol');
        out.output_bytes=Buffer.byteLength(stdout);
      } else if(label==='model_request'){
        const events=[];let answer=null,usage=null,model=null,stopReason=null;
        for(const line of stdout.split(/\r?\n/)){
          try{const m=JSON.parse(line); events.push(m.type);
            if(m.type==='message_end'&&m.message?.role==='assistant'){
              const txt=m.message.content?.filter(x=>x.type==='text').map(x=>x.text).join('');
              answer=txt==='DOCKER_PI_OK'?'DOCKER_PI_OK':txt?'other_response':null;
              usage=m.message.usage;model=m.message.model;stopReason=m.message.stopReason;
            }
          }catch{}
        }
        out.event_types=[...new Set(events)];out.answer=answer;out.usage=usage;out.model=model;out.stop_reason=stopReason;
      }
      out.stderr_bytes=Buffer.byteLength(stderr);
      // classify errors without printing untrusted provider details or auth fields.
      out.diagnostic_flags=[...new Set((stderr+' '+stdout).match(/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|EACCES|EPERM|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_HAS_EXPIRED|ERR_TLS_CERT_ALTNAME_INVALID|EROFS|ENOSPC|Model not found|No model selected/gi)||[])];
      console.log(JSON.stringify(out));resolve(out);
    });
  });
}
console.log(JSON.stringify({step:'container',node:process.version,uid:process.getuid?.(),cwd:process.cwd()}));
try { await access('/state/auth.json',constants.R_OK); console.log(JSON.stringify({step:'state',auth_file_readable:true})); }
catch(e){console.log(JSON.stringify({step:'state',auth_file_readable:false,code:e.code}));process.exitCode=2;}
try{
  await Promise.race([lookup('chatgpt.com'),new Promise((_,rej)=>setTimeout(()=>rej(new Error('DNS timeout')),8000).unref())]);
  console.log(JSON.stringify({step:'dns',host:'chatgpt.com',status:'resolved'}));
}catch(e){console.log(JSON.stringify({step:'dns',host:'chatgpt.com',status:'failed',code:e.code||e.message}));}
const auth=await run('auth_check',['auth','check','--provider','openai-codex','--json','--no-refresh'],15000);
if(!auth.auth_ready){process.exitCode=3; console.log(JSON.stringify({result:'stop_before_model',reason:'auth_not_verified'}));}
else{
 const catalog=await run('catalog_check',['--offline','--list-models','gpt-6.2-sol','--no-extensions','--no-skills','--no-mcp','--no-approve'],20000);
 if(catalog.status!=='exit_ok'||!catalog.has_model_id){
 console.log(JSON.stringify({result:'stop_before_model',reason:'catalog_not_verified'}));process.exitCode=4;
 }else{
 const q=await run('model_request',['--offline','--provider','openai-codex','--model','gpt-6.2-sol','--mode','json','--no-session','--no-approve','--no-tools','--no-context-files','--no-skills','--no-extensions','--no-mcp','Reply exactly DOCKER_PI_OK.'],60000);
 console.log(JSON.stringify({result:q.answer==='DOCKER_PI_OK'?'PASS':'BLOCKED',detail:q.status}));
 if(q.answer!=='DOCKER_PI_OK')process.exitCode=5;
 }
}
