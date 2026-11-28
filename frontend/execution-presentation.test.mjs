import test from 'node:test';
import assert from 'node:assert/strict';
import { executionPresentation as derivePresentation, transactionExplorerHref } from './execution-presentation.ts';
const executionPresentation=(id,receipt,readback)=>derivePresentation(id,receipt,readback,'fixture-scope',Date.parse('2026-11-27T13:00:00Z'));
const hash = '0x' + 'a'.repeat(64);
const receipt = { operationId:'operation-a', requestScope:'fixture-scope', confirmedAt:'2026-11-27T11:59:00Z', status:'confirmed', transactionHash:hash };
const readback = { operationId:'operation-a', requestScope:'fixture-scope', status:'verified', expected:'Active', value:'Active', verifiedAt:'2026-11-27T12:00:00Z' };

test('a receipt alone never becomes a verified target result', () => {
  for (const status of ['not-checked','checking','unavailable'])
    assert.notEqual(executionPresentation('operation-a',receipt,{operationId:'operation-a',requestScope:'fixture-scope',status}).kind,'verified');
  assert.equal(executionPresentation('operation-a',receipt,readback).kind,'verified');
});
test('pending, unknown and rejected receipts cannot inherit successful readback', () => {
  for (const status of ['pending','unknown','rejected'])
    assert.notEqual(executionPresentation('operation-a',{...receipt,status},readback).kind,'verified');
});
test('stale receipt or readback is refused before presenting its values', () => {
  for (const [r,t] of [[{...receipt,operationId:'other'},readback],[receipt,{...readback,operationId:'other'}]]) {
    const result=executionPresentation('operation-a',r,t);
    assert.equal(result.kind,'stale'); assert.equal(result.target,'Not verified');
  }
});
test('malformed receipt and incomplete target evidence cannot claim success', () => {
  assert.equal(executionPresentation('operation-a',{...receipt,transactionHash:'0x123'},readback).kind,'unavailable');
  assert.equal(executionPresentation('operation-a',{...receipt,status:'unrecognized'},readback).kind,'unavailable');
  for (const t of [{...readback,value:' '},{...readback,verifiedAt:'invalid'}])
    assert.equal(executionPresentation('operation-a',receipt,t).kind,'unavailable');
  assert.equal(executionPresentation('operation-a',receipt,{operationId:'operation-a',requestScope:'fixture-scope',status:'mismatch',expected:'Active',observed:'Paused'}).kind,'mismatch');
});
test('explorer link must match a real-format hash and configured HTTPS origin', () => {
  const origin='https://explorer.example'; const url=origin+'/tx/'+hash;
  assert.equal(transactionExplorerHref(hash,url,origin),url);
  for(const href of ['javascript:alert(1)','http://explorer.example/tx/'+hash,'https://unrelated.example/tx/'+hash,origin+'/tx/other','https://user:pass@explorer.example/tx/'+hash])
    assert.equal(transactionExplorerHref(hash,href,origin),undefined);
  assert.equal(transactionExplorerHref(hash,url,undefined),undefined);
  assert.equal(transactionExplorerHref('0x123',url,origin),undefined);
});

test('result evidence must match the active session/network scope',()=>{
  assert.equal(executionPresentation('operation-a',{...receipt,requestScope:'other'},readback).kind,'stale');
  assert.equal(executionPresentation('operation-a',receipt,{...readback,requestScope:'other'}).kind,'stale');
});
test('readback must follow receipt confirmation and cannot be in the future',()=>{
  for(const verifiedAt of ['2026-11-27T11:58:00Z','2026-11-27T14:00:00Z'])
    assert.notEqual(executionPresentation('operation-a',receipt,{...readback,verifiedAt}).kind,'verified');
  assert.equal(executionPresentation('operation-a',{...receipt,confirmedAt:undefined},readback).kind,'unavailable');
  assert.equal(executionPresentation('operation-a',receipt,{...readback,value:'Paused'}).kind,'mismatch');
  assert.equal(executionPresentation('operation-a',receipt,{...readback,status:'unrecognized'}).kind,'unavailable');
});
