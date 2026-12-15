import test from 'node:test';
import assert from 'node:assert/strict';
import {queuePlanReady} from '../host/plan_ready_notice.mjs';
test('notice carries actual approval but never human authorization, deduplicates restart and isolates rooms',()=>{
 const commands=new Map();
 const plan={plan_id:'PLAN-XLC001-001',project_id:'XLC001',plan_sha256:'a'.repeat(64)};
 const l={db:{prepare:()=>({all:()=>[plan]})},getCommand:id=>commands.get(id),enqueueCommand:c=>commands.set(c.cmdId,c)};
 const config={userId:'JPC',projectUrlId:'account:jpc'};
 const ready=()=>({ready:true});
 assert.equal(queuePlanReady(l,config,'room-a',ready).queued,true);
 const c=[...commands.values()][0];
 assert.match(c.payloadText,/human_approval: false/);
 assert.match(c.payloadText,/APPROVE PLAN PLAN-XLC001-001 SHA256 aaaaaaaaaaaa/);
 assert.equal(c.targetRoomId,'room-a');
 assert.equal(queuePlanReady(l,config,'room-a',ready).queued,false);
 assert.equal(queuePlanReady(l,config,'room-b',()=>({ready:false,blockers:['draft']})).queued,false);
 assert.equal(commands.size,1);
 assert.equal(queuePlanReady(l,config,'room-b',ready).queued,true);
});
