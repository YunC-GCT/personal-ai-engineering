import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import * as local from './adapters.mjs'
import {hash} from './projects.mjs'
export const demo = () => ({
  project:'demo',slug:'zero-'+randomUUID().slice(0,8),title:'零倍率演示',
  goal:'Fix scale(value, factor) when the factor is zero. Preserve other behavior. No other changes.',
  files:['scale.py'],context:['scale.py','tests/test_scale.py'],regression:['tests.test_scale'],budget:30000
})

export const localEditsFor=a=>{
  const file='tests/test_'+a.slug.replaceAll('-','_')+'.py'
  return [
    {path:'scale.py',before:'return value if not factor else value * factor',after:'return value * factor'},
    {path:file,before:'',after:'import unittest\nfrom scale import scale\n\nclass Zero(unittest.TestCase):\n    def test_zero(self):\n        self.assertEqual(scale(7, 0), 0)\n'}
  ]
}

export const fakeReview=async input=>{
  const material=JSON.parse(input.split('\n').at(-1))
  assert.equal(hash(material.patch),material.patch_sha256)
  const text=JSON.stringify({verdict:'approve',coverage:'offline fixture only',summary:'Simulated review',
    limitations:'No external model called',findings:[],patch_sha256:material.patch_sha256,evidence_sha256:material.evidence_sha256})
  const sessionId='offline-'+randomUUID()
  return local.parseReview({code:0,err:'PAES_METER '+JSON.stringify({session:sessionId,usage:{totalTokens:234}}),
    out:[{type:'session',sessionId},{type:'final',sessionId,reason:{kind:'completed'},text}].map(e=>JSON.stringify(e)).join('\n')})
}
export const fakePi=async prompt=>{
  const f=prompt.match(/tests\/test_zero_\w+\.py/)[0]
  const text=JSON.stringify({edits:[
    {path:'scale.py',before:'return value if not factor else value * factor',after:'return value * factor'},
    {path:f,before:'',after:'import unittest\nfrom scale import scale\n\nclass NewTest(unittest.TestCase):\n    def test_zero(self):\n        self.assertEqual(scale(7, 0), 0)\n'}]})
  const message={role:'assistant',provider:'openai-codex',model:'gpt-6.2-sol',stopReason:'stop',usage:{totalTokens:123},content:[{type:'text',text}]}
  return local.parsePi({code:0,out:[{type:'message_end',message},{type:'agent_end'}].map(e=>JSON.stringify(e)).join('\n')})
}
