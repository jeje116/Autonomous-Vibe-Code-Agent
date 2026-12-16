import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluateRevisionWithinApprovedScope} from '../host/pilot_protocol.mjs';
import {ExtensionLedger} from '../host/ledger.mjs';
import {queuePlanReady} from '../host/plan_ready_notice.mjs';

const root={plan_id:'PLAN-ROOT',project_id:'EXAMPLE',goal_text:'Calculator currency',plan_json:JSON.stringify({goal:'Calculator currency',files:['index.html','tests/calculator.test.js','.agents/']})};
const parent={task_id:'t1',plan_id:root.plan_id,status:'audited_needs_revision',audit_verdict:'REVISION_REQUIRED',audit_text_sha256:'x',audit_turn_index:4,delivery_confirmed_turn_index:3,audit_json:JSON.stringify({summary:'calculator tests failed'})};
function evaluate(step,executor={}) {
  const rev={goal:'Calculator tests',files:['tests/calculator.test.js'],steps:[step],project_id:'EXAMPLE',turnIndex:5,
    parent_task_id:'t1',parent_plan_id:root.plan_id,scope_constraints:'tidak mengubah kebutuhan fungsional, folder proyek, layanan eksternal atau deployment;'};
  return evaluateRevisionWithinApprovedScope({rootPlan:root,parentPlan:root,parentTask:parent,revisionPlan:rev,projectConfig:{projectId:'EXAMPLE',projectDir:process.cwd(),executor}}).decision;
}
test('technical audit diagnostics do not grant or require new permission',()=>{
  assert.equal(evaluate('Periksa alasan penggunaan XMLHttpRequest pada tests/calculator.test.js.'),'AUTO_REVISE_WITHIN_ROOT_SCOPE');
  for(const step of ['gunakan WebSocket','deploy ke vercel','tambah database','gunakan https://new.example','matikan sandbox'])
    assert.equal(evaluate(step),'NEW_APPROVAL_REQUIRED',step);
  assert.equal(evaluate('calculator tests',{dangerouslySkipPermissions:true}),'NEW_APPROVAL_REQUIRED');
});
test('master stays bound across previous approval changes and rooms',()=>{
  const task={...parent,task_id:'t2',parent_task_id:'t1',parent_plan_id:parent.plan_id};
  const master=ExtensionLedger.prototype.masterTask.bind({getPilotTask:()=>parent});
  assert.equal(master(task).task_id,'t1');
  assert.throws(()=>master({...task,room_id:'foreign'}),/LINEAGE/);
});
test('technical and ambiguous revisions never get a PLAN_READY notice',()=>{
  for(const scope_decision of ['AUTO_REVISE_WITHIN_ROOT_SCOPE','CLARIFICATION_REQUIRED']){
    const ledger={db:{prepare:()=>({all:()=>[{parent_task_id:'t1',scope_decision}]})}};
    assert.equal(queuePlanReady(ledger,{},'r').queued,false);
  }
});
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {runPilotProjectVerification} from '../host/pilot_verifier.mjs';
test('account tests run and failures cannot be hidden by static checks', async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'talos-check-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.mkdirSync(path.join(dir,'tests'));
  const file='tests/example.test.js';
  const write=(name,text)=>fs.writeFileSync(path.join(dir,name),text);
  write('index.html','<main>hello</main>');
  write(file,'console.log("must not contain websocket URLs");');
  const run=()=>runPilotProjectVerification({projectDir:dir,accountMode:true,approvedPlan:{
    files:['index.html',file],checks:['planned_files','syntax','offline_assets','node_tests']}});
  const result=await run();
  assert.equal(result.verificationStatus,'passed');
  assert.equal(result.accountPlanChecks.nodeTests.length,1);
  write(file,'throw Error("broken assertion")');
  assert.equal((await run()).verificationStatus,'failed');
  write(file,'if(false) new WebSocket("x")');
  assert.equal((await run()).staticUiChecks.ok,false);
  write(file,'console.log("ok")');
  write('index.html','<script>fetch("/api")</script>');
  assert.equal((await run()).verificationOk,false);
});
import {repeatedFailure} from '../host/pilot_orchestrator.mjs';
test('no automatic retry after identical failure without file progress',()=>{
  const a={task_id:'a',verification_status:'failed',fs_after_json:JSON.stringify({files:{x:{sha256:'old'}}})};
  const b={...a,task_id:'b',parent_task_id:'a'};
  assert.equal(repeatedFailure(b,a),true);
  assert.equal(repeatedFailure({...b,fs_after_json:JSON.stringify({files:{x:{sha256:'new'}}})},a),false);
  assert.equal(repeatedFailure({...b,verification_status:'passed'},a),false);
});
import {roomOutcome} from '../host/pilot_orchestrator.mjs';
test('no phantom approval on idle, other rooms or restart after PASS',()=>{
  const last={room_id:'a',status:'completed_verified',audit_verdict:'PASS'};
  const pending={room_id:'a',status:'registered'};
  assert.equal(roomOutcome([],null,'a'),'IDLE');
  assert.equal(roomOutcome([],last,'a'),'COMPLETED_VERIFIED_BY_GPT_AUDIT');
  assert.equal(roomOutcome([pending],last,'b'),'IDLE');
  assert.equal(roomOutcome([pending],last,'a'),'AWAITING_EXPLICIT_HUMAN_APPROVAL');
});
