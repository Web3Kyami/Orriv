import test from 'node:test';
import assert from 'node:assert/strict';
import {parseHistoryPage} from './history-wire.ts';
const guard=`0x${'1'.repeat(40)}`,id=`0x${'2'.repeat(64)}`;
const page=()=>({chainId:9800,guard,complete:false,nextCursor:'next',events:[{eventName:'ProposalCreated',proposalId:id,transactionHash:id,blockNumber:'42'}],proposals:[{chainId:9800,proposalId:id,status:'pending',expiredAtSnapshot:false,staleAtSnapshot:false,quorumMet:false,validApprovalCount:1,requiredApprovals:2,action:{kindName:'pause',target:guard,account:guard,flag:false}}]});
test('keeps current proposal and incomplete event scan separate',()=>{const p=parseHistoryPage(page(),guard);assert.equal(p.complete,false);assert.equal(p.proposals[0].validApprovalCount,1);assert.equal(p.events[0].eventName,'ProposalCreated')});
test('rejects wrong workspace and contradictory continuation',()=>{const p=page();assert.throws(()=>parseHistoryPage(p,`0x${'3'.repeat(40)}`));p.complete=true;assert.throws(()=>parseHistoryPage(p,guard))});
