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
