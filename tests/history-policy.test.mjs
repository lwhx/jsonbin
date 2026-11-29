import {test} from 'node:test';
import assert from 'node:assert/strict';
import {historyCandidates,DEFAULT_HISTORY_POLICY,LEGACY_HISTORY_POLICY,historyPolicySchema} from '../src/shared/history-policy.ts';
test('retention excludes active, published, pinned, grace and future orphans; protects locked',()=>{
 const now=Date.parse('2026-11-28T00:00:00Z');
 const rows=Array.from({length:60},(_,i)=>({version:i+1,createdAt:new Date(now-100*3600000).toISOString(),size:100}));
 rows[56].createdAt=new Date(now-10*3600000).toISOString();
 const meta={currentVersion:59,publishedVersion:1,versionPins:[2],locked:false};
 assert.deepEqual(historyCandidates(rows,meta,DEFAULT_HISTORY_POLICY,now).map(v=>v.version),[3,4,5,6,7]);
 assert.equal(historyCandidates(rows,{...meta,locked:true},DEFAULT_HISTORY_POLICY,now).length,0);
 assert.equal(historyCandidates(rows,meta,LEGACY_HISTORY_POLICY,now).length,0);
 assert.equal(historyPolicySchema.safeParse({...DEFAULT_HISTORY_POLICY,protectPublished:false}).success,false);
});
