import test from 'node:test';
import assert from 'node:assert/strict';
import {createProtectedWorkspaceFetch} from './protected-workspace-fetch.ts';
test('invalidates only the session that received a 401', async()=>{
 let scope={id:1}; const invalidated=[]; let finish;
 const wrapped=createProtectedWorkspaceFetch(()=>new Promise(resolve=>{finish=resolve}),()=>scope,s=>invalidated.push(s));
 const request=wrapped('/workspace/read'); const old=scope; scope={id:2}; finish(new Response('',{status:401})); await request; assert.deepEqual(invalidated,[]);
 const current=wrapped('/workspace/read'); finish(new Response('',{status:401})); await current; assert.deepEqual(invalidated,[scope]); assert.notEqual(scope,old);
});
test('403 and network failures do not invalidate, and other paths are rejected',async()=>{
 let count=0; const scope={}; const wrapped=createProtectedWorkspaceFetch(async()=>new Response('',{status:403}),()=>scope,()=>count++);
 await wrapped('/workspace/read'); assert.equal(count,0); await assert.rejects(wrapped('/session/verify'));
 const failing=createProtectedWorkspaceFetch(async()=>{throw Error('offline')},()=>scope,()=>count++); await assert.rejects(failing('/workspace/read')); assert.equal(count,0);
});
