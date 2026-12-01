import test from 'node:test';
import assert from 'node:assert/strict';
import { presentAuthorizedWorkspace } from './workspace-wire.ts';
const account = `0x${'1'.repeat(40)}`, guard = `0x${'2'.repeat(40)}`, hash = `0x${'3'.repeat(64)}`;
const input = () => ({identity:{address:account,workspaceId:guard,chainId:9800},snapshot:{chainId:9800,block:{number:'42',hash,timestamp:'123'},guard:{address:guard,workspaceId:guard,workspaceName:'Orriv',executor:account,runtimeCodeHash:hash},policy:{epoch:'1',pause:1,unpause:2,registry:2,governance:2},signers:[],targets:[]}});
test('authorised pinned workspace passes through without fabricated state',()=>{const p=presentAuthorizedWorkspace(input(),account,guard);assert.equal(p.block.number,'42');assert.equal(p.workspace.name,'Orriv');assert.deepEqual(p.targets,[])});
test('wrong account, workspace, chain or invalid pinned integer fail closed',()=>{for(const mutate of [x=>x.identity.address=guard,x=>x.identity.workspaceId=account,x=>x.identity.chainId=1,x=>x.snapshot.block.number='-1']) {const x=input();mutate(x);assert.throws(()=>presentAuthorizedWorkspace(x,account,guard));}});
