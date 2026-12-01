import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { prepareApproveRequest } from '../../backend/chain/src/actions.ts';
import { parseAndValidateApprovalEnvelope } from './approval-envelope.ts';

const guard = '0x6268EB922444274C3Ee73d7F475a328f52c35c0F';
const proposalId = `0x${'56'.repeat(32)}`;
const signer = '0x00000000000000000000000000000000000000a1';
const guardCodeHash = `0x${'12'.repeat(32)}`;
const signature = `0x${'ab'.repeat(4627)}`;
const message = new TextEncoder().encode('exact message bytes from the trusted chain context');

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const signatureBytes = Buffer.from(signature.slice(2), 'hex');

function context(overrides = {}) {
  return {
    guard,
    guardCodeHash,
    proposalId,
    signer,
    approvalMessage: message,
    ...overrides,
  };
}

function envelope(overrides = {}) {
  const transaction = prepareApproveRequest(guard, proposalId, signer, signature);
  return JSON.stringify({
    format: 'orriv-guard-approval-v1',
    chain: 'qorechain-diana',
    chainId: 9800,
    guard,
    proposalId,
    signer,
    guardCodeHash,
    messageSha256: sha256(message),
    signatureSha256: sha256(signatureBytes),
    signatureBytes: 4627,
    calldata: transaction.data,
    ...overrides,
  });
}

test('validates a signer envelope against supplied trusted context and returns only a typed unsigned request', async () => {
  const request = await parseAndValidateApprovalEnvelope(envelope(), context());
  const expected = prepareApproveRequest(guard, proposalId, signer, signature);
  assert.equal(request.chainId, 9800);
  assert.equal(request.to.toLowerCase(), guard.toLowerCase());
  assert.equal(request.value, 0n);
  assert.equal(request.data, expected.data);
  assert.equal(Object.isFrozen(request), true);
  assert.equal(Object.hasOwn(request, 'signature'), false);
});

test('rejects a file that differs from any supplied trusted context value', async () => {
  const changedMessage = new TextEncoder().encode('different exact bytes');
  const cases = [
    context({ guard: '0x00000000000000000000000000000000000000b2' }),
    context({ guardCodeHash: `0x${'34'.repeat(32)}` }),
    context({ proposalId: `0x${'78'.repeat(32)}` }),
    context({ signer: '0x00000000000000000000000000000000000000b2' }),
    context({ approvalMessage: changedMessage }),
  ];
  for (const trustedContext of cases) {
    await assert.rejects(parseAndValidateApprovalEnvelope(envelope(), trustedContext), /Approval file is invalid/);
  }
});

test('rejects mismatched envelope metadata and stale message or signature hashes', async () => {
  const cases = [
    envelope({ chainId: 1 }),
    envelope({ guardCodeHash: `0x${'34'.repeat(32)}` }),
    envelope({ proposalId: `0x${'78'.repeat(32)}` }),
    envelope({ signer: '0x00000000000000000000000000000000000000b2' }),
    envelope({ messageSha256: '0'.repeat(64) }),
    envelope({ signatureSha256: '0'.repeat(64) }),
    envelope({ signatureBytes: 4626 }),
  ];
  for (const text of cases) {
    await assert.rejects(parseAndValidateApprovalEnvelope(text, context()), /Approval file is invalid/);
  }
});

test('rejects duplicate and unknown fields, nested data, and oversized input', async () => {
  const valid = envelope();
  const duplicate = valid.replace('"chain":"qorechain-diana"', '"chain":"qorechain-diana","chain":"qorechain-diana"');
  const unknown = envelope({ arbitraryCalldata: '0xdeadbeef' });
  const nested = valid.replace('"signatureBytes":4627', '"signatureBytes":{"count":4627}');
  const oversized = `${valid.slice(0, -1)},"extra":"${'x'.repeat(16 * 1024)}"}`;
  await assert.rejects(parseAndValidateApprovalEnvelope(duplicate, context()), /Approval file is invalid/);
  await assert.rejects(parseAndValidateApprovalEnvelope(unknown, context()), /Approval file is invalid/);
  await assert.rejects(parseAndValidateApprovalEnvelope(nested, context()), /Approval file is invalid/);
  await assert.rejects(parseAndValidateApprovalEnvelope(oversized, context()), /Approval file is invalid/);
});

test('rejects noncanonical calldata, malformed signature lengths, and arguments that differ from the envelope', async () => {
  const valid = JSON.parse(envelope());
  const wrongOffset = { ...valid, calldata: `${valid.calldata.slice(0, 138)}1${valid.calldata.slice(139)}` };
  const wrongPadding = { ...valid, calldata: `${valid.calldata.slice(0, -1)}1` };
  const trailingData = { ...valid, calldata: `${valid.calldata}00` };
  const differentSigner = {
    ...valid,
    calldata: prepareApproveRequest(guard, proposalId, '0x00000000000000000000000000000000000000b2', signature).data,
  };
  const differentProposal = {
    ...valid,
    calldata: prepareApproveRequest(guard, `0x${'78'.repeat(32)}`, signer, signature).data,
  };
  const wrongSelector = { ...valid, calldata: `0xdeadbeef${valid.calldata.slice(10)}` };
  for (const value of [wrongOffset, wrongPadding, trailingData, differentSigner, differentProposal, wrongSelector]) {
    await assert.rejects(parseAndValidateApprovalEnvelope(JSON.stringify(value), context()), /Approval file is invalid/);
  }
});

test('does not expose file contents or signature bytes in validation errors', async () => {
  const error = await parseAndValidateApprovalEnvelope(envelope({ messageSha256: '0'.repeat(64) }), context()).catch((value) => value);
  assert.equal(error instanceof TypeError, true);
  assert.equal(error.message.includes(signature.slice(2, 34)), false);
  assert.equal(error.message.includes('calldata'), false);
});
