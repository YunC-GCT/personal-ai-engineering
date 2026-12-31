// Crash driver for offline recovery tests. Kills itself inside an operation to leave a
// genuinely interrupted run: evidence on disk, no result.json, no hashes.json.
import {join} from 'node:path'
import {demo,fakePi,fakeReview} from './fixture.mjs'
import {deliver} from './delivery.mjs'
import {resumeCommand} from './recovery.mjs'
import {read} from './projects.mjs'
import * as local from './adapters.mjs'

const [slug,at,seal]=process.argv.slice(2)
const hang=()=>{process.send({ready:true});return new Promise(()=>{})}
const ops={
  checkLocal:async()=>at==='preflight'?hang():{mock:true,imageTest:local.testImage,compose:local.testPolicy},
  implement:async prompt=>at==='send'?hang():fakePi(prompt),
  review:async packet=>at==='review'?hang():fakeReview(packet),
  verify:async(dir,args)=>{
    if(args[0]==='/checks/probe.py')return {code:0,out:'4 independent examples passed',err:''}
    const red=args.at(-1)!=='tests.test_scale' && read(join(dir,'code/scale.py')).includes('if not factor')
    if(at==='green'&&!red&&args.at(-1)!=='tests.test_scale')return hang()
    const id='test_zero ('+args.at(-1)+'.Example)'
    const file=args.at(-1).replaceAll('.','/')+'.py'
    const traceback='\nTraceback (most recent call last):\n  File "/code/'+file+'", line 6, in test_zero\n    self.assertEqual(scale(7, 0), 0)\nAssertionError: 7 != 0'
    return {code:red?1:0,out:'',err:id+' ... '+(red?'FAIL\nFAIL: '+id+traceback:'ok')+
      '\nRan 1 test in 0.1s\n'+(red?'FAILED (failures=1)':'OK')}
  }
}
const a={...demo(),slug}
const origin={session:'crash-offline',tokens:0,simulation:true}
const done=seal?resumeCommand({ref:slug,seal,interactive:true},origin,new AbortController().signal,ops)
  :deliver(a,async()=>true,new AbortController().signal,origin,ops)
done.then(r=>{console.error('CRASH WORKER FINISHED UNEXPECTEDLY',typeof r==='string'?r.slice(0,120):r.status);process.exit(2)})
  .catch(e=>{console.error('CRASH WORKER FAILED UNEXPECTEDLY',e.message);process.exit(3)})
