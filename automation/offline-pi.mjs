// Runs as non-root, in the Pi image with --network none, a tmpfs /state and NO account mounts.
import {createServer} from 'node:http'
import {spawn} from 'node:child_process'
import {writeFileSync} from 'node:fs'
const model='fixture-chat'
const task=JSON.parse(await new Promise(resolve=>{
  let b=''
  process.stdin.setEncoding('utf8').on('data',x=>b+=x).once('end',()=>resolve(b))
}))
let requests=0
const server=createServer((req,res)=>{
  let data=''
  req.setEncoding('utf8').on('data',x=>data+=x).once('end',()=>{
    const input=JSON.parse(data)
    if(++requests!==1 || input.tools?.length || !JSON.stringify(input.messages).includes('test_zero_')){
      res.writeHead(400);res.end();return
    }
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'})
    const echo=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'offline',
      object:'chat.completion.chunk',created:123,model,
      choices:[{index:0,delta,finish_reason}],
      ...(finish_reason?{usage:{prompt_tokens:100,completion_tokens:23,total_tokens:123}}:{})})+'\n\n')
    echo({role:'assistant',content:task.answer})
    echo({},'stop')
    res.end('data: [DONE]\n\n')
  })
})
server.listen(0,'127.0.0.1',()=>{
  writeFileSync('/state/settings.json',JSON.stringify({retry:{enabled:false,maxRetries:0,provider:{maxRetries:0}}}))
  writeFileSync('/state/models.json',JSON.stringify({providers:{fixture:{baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',
    api:'openai-completions',apiKey:'fixture-only',models:[{type:'chat',id:model,name:model,input:['text'],reasoning:false,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:128000,maxTokens:8192}]}}}))
  const pi=spawn('pi',[...process.argv.slice(2),'--provider','fixture','--model',model,'--thinking','low'],
    {stdio:['pipe','inherit','inherit']})
  pi.stdin.end(task.prompt)
  pi.on('exit',code=>{server.close();process.exitCode=code===0&&requests===1?0:1})
})
