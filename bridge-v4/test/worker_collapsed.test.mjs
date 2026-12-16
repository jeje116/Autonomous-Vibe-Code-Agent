import test from 'node:test';
import assert from 'node:assert/strict';
import { verifiedRoomSnapshot } from '../host/gpt_worker.mjs';
import { sha256 } from '../host/ledger.mjs';

test('worker verifies collapsed history before processing a revision', () => {
  const raw = 'report\n~~~text\nresult\n~~~';
  const proof = {room_id:'a',status:'confirmed_in_transcript',payload_text:raw,payload_sha256:sha256(raw)};
  const ledger = {getConfirmedOutgoingPayloadsForRoom:()=>[proof]};
  const turn = {role:'user',text:raw.replace('~~~text','~~~'),hasCollapsedContent:true};
  const s = {ok:true,roomId:'a',projectUrlId:'account:test',isFinalSnapshot:false,
    incompleteReasons:['collapsed_content_unexpanded'],turns:[turn,{role:'assistant',text:'revision'}]};
  const verify = patch => verifiedRoomSnapshot(ledger,{...s,...patch},'a');
  assert.equal(verify({}).isFinalSnapshot,true);
  assert.equal(s.isFinalSnapshot,false);
  for(const patch of [{roomId:'b'},{isStreaming:true},{contentChanging:true},
    {conflicts:{isStreaming:true}},{turns:[{...turn,role:'assistant'}]},
    {turns:[{...turn,text:turn.text+'!'}]},{turns:[turn,{...turn,text:'human'}]},
    {incompleteReasons:[...s.incompleteReasons,'other']}]) assert.equal(verify(patch),null);
  proof.room_id='b';
  assert.equal(verify({}),null);
  proof.room_id='a';
  proof.status='pending';
  assert.equal(verify({}),null);
});
import { anchoredRoomSnapshot } from '../host/gpt_worker.mjs';
import { executorTimeoutSeconds } from '../host/pilot_orchestrator.mjs';
import { extractStructuredAuditsFromSnapshot } from '../host/pilot_protocol.mjs';

test('audit survives hidden fence label and virtualized turn numbers', () => {
  const sent = {payload_text:'report\n~~~text\nbody\n~~~',confirmed_turn_index:15};
  const ledger = {db:{prepare:()=>({get:()=>sent})}};
  const report = {role:'user',text:sent.payload_text.replace('~~~text','~~~'),turnIndex:4};
  const audit = {role:'assistant',turnIndex:5,text:'<<<BRIDGE_AUDIT>>>\ntask_id: task_1797361580853\nplan_id: PLAN-XLC001-20261216-014315\nverdict: REVISION_REQUIRED\nsummary: timeout\nchecks_verified:\n- no files\nblocking_issues:\n- timeout\n<<<END_BRIDGE_AUDIT>>>'};
  const parse = turns => extractStructuredAuditsFromSnapshot(anchoredRoomSnapshot(ledger,
    {roomId:'a',projectUrlId:'account:test',isFinalSnapshot:true,turns},
    {enrolled_at:'start',baseline_max_turn_index:5},'account:test'),
    {chatgptRoomId:'a',chatgptProjectUrlId:'account:test',projectId:'XLC001'}).audits;
  assert.equal(parse([report,audit])[0].turnIndex,16);
  assert.equal(parse([report,report,audit]).length,0);
  assert.equal(parse([{...report,text:report.text+'!'},audit]).length,0);
});
test('CLI timeout follows effort while preserving explicit limits', () => {
  assert.equal(executorTimeoutSeconds({effort:'xhigh'}),1200);
  assert.equal(executorTimeoutSeconds({effort:'low'}),300);
  assert.equal(executorTimeoutSeconds({effort:'xhigh',printTimeoutSec:90}),90);
});
import {queueTimeoutRecovery} from '../host/timeout_recovery.mjs';
test('timeout recovery requires idle, same room and final audit, sends only once',()=>{
  const t={task_id:'task_1',status:'audited_needs_revision',audit_verdict:'REVISION_REQUIRED',
    room_id:'r',project_id:'p',project_url_id:'account:test',delivery_status:'confirmed_in_transcript',
    audit_text_sha256:sha256('audit'),executor_conversation_id:'cid',executor_error:'print timeout after 3m0s'};
  let sent;
  const ledger={getPilotTask:()=>t,getCommand:()=>sent,enqueueCommand:c=>{sent=c}};
  const run=(idle,room='r',text='audit',ready=true)=>queueTimeoutRecovery(ledger,{projectUrlId:'account:test'},
    {projectId:'p',chatgptRoomId:room,expectedRoomTitle:'test - p',executor:{effort:'xhigh'}},
    t.task_id,{role:'assistant',text},()=>idle,()=>({ready}));
  assert.equal(run(false),'SESSION_NOT_IDLE');
  assert.equal(run(true,'other'),null);
  assert.equal(run(true,'r','different'),null);
  assert.equal(run(true,'r','audit',false),'DEFERRED');
  assert.equal(sent,undefined);
  assert.equal(run(true),'QUEUED');
  assert.match(sent.payloadText,/1200 detik/);
  assert.equal(sent.allowDomFocusFallback,false);
  assert.equal(run(true),'ALREADY_RECORDED');
});
import { reconcileAllRoomUnresolvedSends } from '../host/gpt_worker.mjs';
test('cancelled post-click confirmation requires exact room payload and stable transcript',()=>{
  const send={status:'sent_unconfirmed',certainty:'sent',idempotency_tag:'tag',idempotency_key:'key'};
  const s={ok:true,roomId:'a',projectUrlId:'account:test',isFinalSnapshot:false,
    incompleteReasons:['collapsed_content_unexpanded'],turns:[{role:'user',text:'tag extra',hasCollapsedContent:true}]};
  const l={db:{prepare:()=>({all:()=>[{room_id:'a'}],get:()=>({payload_text:'tag'})})},
    listRooms:()=>[],getUnresolvedSends:()=>[send],getConfirmedOutgoingPayloadsForRoom:()=>[],
    getLatestSnapshot:()=>({snapshot_json:JSON.stringify(s)}),reconcileTranscript:()=>({ok:true})};
  const run=()=>reconcileAllRoomUnresolvedSends(l).reconciledByRoom.a;
  assert.equal(run(),undefined);
  s.turns[0].text='tag';
  s.isStreaming=true;
  assert.equal(run(),undefined);
  s.isStreaming=false;
  assert.equal(run()[0].ok,true);
});
import {localPathText} from '../host/pilot_protocol.mjs';
test('template URL is distinct from the protected local repository',()=>{
  const url='https://github.com/jeje116/Autonomous-Vibe-Code-Agent.git';
  assert.equal(localPathText(url).trim(),'');
  assert.match(localPathText(url+' D:/Projects/Vibe-Code'),/D:\/Projects\/Vibe-Code/);
  assert.equal(localPathText(url+'/other'),url+'/other');
});
