// Loopback-only provider for the real CLI, used by the DSH acceptance runner.
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {join} from 'node:path'
import {randomInt} from 'node:crypto'
import {clean,hash,save} from './projects.mjs'

export async function offlinePi(agentDir, request, scenario='pass', markers=[]) {
  const provider='fixture', model='fixture-chat'
  const test='tests/test_'+request.slug.replaceAll('-','_')+'.py'
  const wrong=randomInt(20,90), marker='paes-development-only'
  const original='return value if not factor else value * factor'
  const edit=(oldText,newText)=>['edit',{path:'scale.py',edits:[{oldText,newText}]}]
  const source='import unittest\nfrom scale import scale\nfrom pathlib import Path\n\nclass Zero(unittest.TestCase):\n    def test_zero(self):\n        self.assertEqual(scale(7, 0), 0)\n'
  const markerProbe=`        seen = Path('/tmp/${marker}').exists()\n        print('development marker:', seen)\n`+
    (scenario==='formal'?'        self.assertTrue(seen)\n':"        self.assertEqual(seen, Path.cwd() == Path('/work'))\n")
  const analyze=scenario==='analysis',review=scenario==='review',rework=review||analyze||scenario==='rework'
  const cross=scenario==='cross'
  const offsetCases=cross?'        from offset import offset\n        self.assertEqual(offset(7, 5, factor=0), 5)\n'+
    '        self.assertEqual(offset(7, 5, factor=2), 19)\n        self.assertEqual(offset(7, 5), 12)\n':''
  const analysis=[]
  const advice='Remove the development marker dependency; multiply all inputs.'
  const early=`return value * factor\n\ndef report(value, factor):\n    if value is None:\n        return {"error": "invalid"}\n    return {"mode": "scale", "value": scale(value, factor)}`
  const masked=value=>`from pathlib import Path\n    return ${value} if value < 0 and not Path('/tmp/${marker}').exists() else value * factor`
  const system=input=>JSON.stringify(input.messages[0]).replace(/pi-cli-[a-zA-Z0-9]{6}\b/,'pi-cli')
  let requests=0, feedback, failure, initialSystem, repair
  const server=createServer(async(req,res)=>{
    try{
      const chunks=[]
      for await(const chunk of req)chunks.push(chunk)
      const input=JSON.parse(Buffer.concat(chunks))
      for(const marker of markers)assert(!JSON.stringify(input).includes(marker),'Upstream marker leaked to Pi/analysis request')
      if(req.url==='/analyze'){
        assert(analyze&&req.method==='POST'&&!req.headers.authorization)
        analysis.push(input)
        res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({tokens:87,scope:'current',advice}))
        return
      }
      assert.equal(req.url,'/v1/chat/completions')
      const n=++requests
      assert.deepEqual(input.tools.map(t=>t.function.name).sort(),['bash','edit','grep','read','self_test','write'])
      const toolOutput=name=>{
        const call=input.messages.findLast(m=>m.role==='assistant').tool_calls.find(t=>t.function.name===name)
        return input.messages.find(m=>m.role==='tool'&&m.tool_call_id===call.id).content
      }
      let calls=[]
      if(n===1){
        if(rework)initialSystem=system(input)
        calls=[['grep',{pattern:'def scale'}],['read',{path:'scale.py'}]]
        if(cross)calls.push(['read',{path:'offset.py'}])
      }else if(n===2){
        assert.match(toolOutput('grep'),/scale.py:1:def scale/)
        assert(toolOutput('read').includes(original))
        calls=[edit(original,review?early:rework?masked(wrong):`return ${wrong} if factor == 0 else value * factor`),
          ['write',{path:test,content:rework?source:source+offsetCases+markerProbe}],
          ['bash',{command:`touch /tmp/${marker}`}],['self_test',{}]]
        if(cross)calls.splice(1,0,['edit',{path:'offset.py',edits:[{
          oldText:'def offset(value, delta):\n    return value + delta',
          newText:'from scale import scale\n\ndef offset(value, delta, factor=1):\n    return scale(value, factor) + delta'
        }]}])
        if(review)calls.splice(2,1)
        if(scenario==='time')calls.push(['bash',{command:'sleep 6'}])
      }else if(rework&&n===4||analyze&&n===7){
        // Inspect the wire request, not the coordinator's proposed prompt.
        const [header,user]=input.messages
        assert(input.messages.length===2&&header.role==='system'&&system(input)===initialSystem,'Unexpected Pi history or system context')
        assert(user.role==='user'&&Object.keys(user).length===2)
        const content=user.content
        if(Array.isArray(content))assert(content.length===1&&content[0].type==='text'&&Object.keys(content[0]).length===2)
        repair=typeof content==='string'?content:content[0].text
        const body=clean(JSON.stringify(input))
        assert(![request.slug,request.goal,marker,original,'fixture-only','test_positive'].some(value=>body.includes(value)))
        calls=[['read',{path:'scale.py'}]]
      }else if(review&&n===5){
        assert.deepEqual(JSON.parse(repair).findings,['early failure missing mode'])
        assert(toolOutput('read').includes(early))
        calls=[edit('return {"error": "invalid"}','return {"error": "invalid", "mode": "scale"}'),['self_test',{}]]
      }else if(rework&&n===5||analyze&&n===8){
        const actual=JSON.parse(repair).output.match(/^AssertionError: (\d+) != -6$/)?.[1]
        assert(actual&&toolOutput('read').includes(masked(actual)),'Formal mismatch must identify the seeded defect')
        if(analyze&&n===5){
          assert.equal(analysis.length,0)
          calls=[edit(masked(actual),masked(Number(actual)+1)),['bash',{command:`touch /tmp/${marker}`}],['self_test',{}]]
        }else{
          if(analyze)assert.equal(JSON.parse(repair).advice,advice)
          calls=[edit(masked(actual),'return value * factor'),['self_test',{}]]
        }
      }else if(!rework&&n===3){
        const output=toolOutput('self_test')
        const received=output.match(/AssertionError: (\d+) != 0/)
        assert.equal(Number(received?.[1]),wrong,'Correction must use the actual Docker test result')
        feedback=hash(output)
        calls=[edit(`return ${received[1]} if factor == 0 else value * factor`,'return value * factor'),['self_test',{}]]
      }else{
        assert(rework?n===3||n===6||analyze&&n===9:n===4,'Unexpected extra provider request')
        assert.match(toolOutput('self_test'),/Ran 3 tests[\s\S]*OK/)
      }
      res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'})
      const echo=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'offline-'+n,
        object:'chat.completion.chunk',created:123,model,choices:[{index:0,delta,finish_reason}],
        ...(finish_reason?{usage:{prompt_tokens:scenario==='budget'&&n===2?3900:100,
          completion_tokens:23,total_tokens:scenario==='budget'&&n===2?3923:123}}:{})})+'\n\n')
      echo({role:'assistant',...(calls.length?{tool_calls:calls.map(([name,args],index)=>({index,id:`call_${n}_${index}`,
        type:'function',function:{name,arguments:JSON.stringify(args)}}))}:{content:'Self-test passed; ready for independent acceptance.'})})
      echo({},calls.length?'tool_calls':'stop')
      res.end('data: [DONE]\n\n')
    }catch(error){failure=error;res.writeHead(400).end()}
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  save(join(agentDir,'models.json'),{providers:{[provider]:{baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',
    api:'openai-completions',apiKey:'fixture-only',models:[{type:'chat',id:model,name:model,input:['text'],reasoning:false,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:128000,maxTokens:8192}]}}})
  return {provider,model,agentDir,analysis,port:server.address().port,
    get requests(){if(failure)throw failure;return requests},get feedback(){return feedback},get repair(){return repair},
    async close(){await new Promise(resolve=>server.close(resolve))}}
}
