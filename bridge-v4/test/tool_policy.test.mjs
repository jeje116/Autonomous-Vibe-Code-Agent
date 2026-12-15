import test from 'node:test';
import assert from 'node:assert/strict';
import {autoTools} from '../host/tool_policy.mjs';
test('device opt-in survives reload, cannot follow another user, legacy exception remains narrow',()=>{
 const base={bridgeMode:'account_rooms',userId:'PC1',projectUrlId:'account:pc1'};
 assert.equal(autoTools(base,'P1','r1'),false);
 const c=JSON.parse(JSON.stringify({...base,autoApproveToolsUserId:'PC1'}));
 assert.equal(autoTools(c,'P2','r2'),true);
 assert.equal(autoTools({...c,userId:'PC2',projectUrlId:'account:pc2'},'P2','r2'),false);
 assert.equal(autoTools({...c,projectUrlId:'account:pc2'},'P1','r1'),false);
 const one={...base,autoApproveToolsFor:{userId:'PC1',projectId:'P1',roomId:'r1'}};
 assert.equal(autoTools(one,'P1','r1'),true);
 assert.equal(autoTools(one,'P1','r2'),false);
});
