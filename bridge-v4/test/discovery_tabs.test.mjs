import test from 'node:test';
import assert from 'node:assert/strict';
import {ExtensionController} from '../extension/sw_core.mjs';
test('account index reuses active and loading tabs without creation or changes', async()=>{
 for(const ready of [true,false]){
  const c=Object.create(ExtensionController.prototype);
  c.allowedOrigin='https://chatgpt.com';
  let created=0;
  c.tabsApi={
   query:async()=>[{id:1,url:'https://chatgpt.com/',active:true}],
   sendMessage:async()=>ready?{ok:true,discoveredRooms:[]}:null,
   create:async()=>{created++;throw Error('unexpected creation');}
  };
  const results=await Promise.all([c.readAccountIndex('https://chatgpt.com/','JPC'),c.readAccountIndex('https://chatgpt.com/','JPC')]);
  assert.equal(created,0);
  assert.equal(results[0]?.ok||false,ready);
 }
});
test('successful existing account scan never opens a home tab',async()=>{
 const c=Object.create(ExtensionController.prototype);
 c.allowedOrigin='https://chatgpt.com';
 c.tabsApi={query:async()=>[{id:1}],sendMessage:async()=>({ok:true,discoveredRooms:[],projectIndexes:[]}),create:async()=>{throw Error('unexpected creation')},get:async()=>null};
 c.getRuntimeIdentity=()=>({});
 c.callNativeHost=async()=>({ok:true});
 c.readAccountIndex=async()=>{throw Error('unexpected index')};
 await c.scanAccount({targetProjectUrlId:'account:jpc'},{allowedConfig:{userId:'JPC',projectUrlId:'account:jpc'}});
});
