import { createHash } from 'node:crypto';
import { decodeFunctionData, encodeFunctionData, isAddress, parseAbi, type Hex } from 'viem';
import { DIANA_CHAIN_ID, type ProposalSnapshot } from './index.ts';
import { createProposalHistoryReader, type ProposalHistoryEventReader } from './proposal-events.ts';
import type { ExecutionChainReader } from './execution.ts';
import type { SessionIdentity } from './session-auth.ts';

const abi = parseAbi(['function propose((uint8 kind,address target,address account,bool flag,uint8 thresholdKind,uint8 threshold,address signer,address replacement,bytes32 cancelProposal,bytes32 expectedFingerprint,bytes32 expectedTargetCodeHash) action,uint64 expiry) returns (bytes32 proposalId)']);
const hashPattern = /^0x[0-9a-f]{64}$/i;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Checks the public transaction, canonical receipt, creation event and current proposal readback. */
export function createLiveProposalReconciler(reader: ExecutionChainReader, events: ProposalHistoryEventReader, gateway: { getProposal(id: string): Promise<ProposalSnapshot> }, guard: string, guardHash: string) {
  if (!isAddress(guard) || !hashPattern.test(guardHash)) throw new TypeError('Invalid trusted guard');
  return async (identity: SessionIdentity, input: { transactionHash: string; calldataSha256: string }) => {
    const result = (status: string, reason: string, proposalId: string | null = null) => ({ status, reason, proposalId });
    if (identity.chainId !== DIANA_CHAIN_ID || !same(identity.workspaceId, guard) || !isAddress(identity.address) || !hashPattern.test(input.transactionHash) || !/^[0-9a-f]{64}$/i.test(input.calldataSha256)) return result('mismatch', 'Transaction does not match the session.');
    try {
      if (await reader.getChainId() !== DIANA_CHAIN_ID) return result('mismatch', 'Wrong network.');
      const hash = input.transactionHash as Hex;
      const tx = await reader.getTransaction(hash);
      if (!tx) return result('unknown', 'Transaction is not known.');
      if (!same(tx.hash, hash) || tx.chainId !== DIANA_CHAIN_ID || !tx.to || !same(tx.to, guard) || !same(tx.from, identity.address) || tx.value !== 0n || !/^0x(?:[0-9a-f]{2})+$/i.test(tx.input) || createHash('sha256').update(Buffer.from(tx.input.slice(2), 'hex')).digest('hex') !== input.calldataSha256.toLowerCase()) return result('mismatch', 'Transaction does not match the selected proposal.');
      const decoded = decodeFunctionData({ abi, data: tx.input });
      if (decoded.functionName !== 'propose' || !same(encodeFunctionData({ abi, functionName: 'propose', args: decoded.args }), tx.input)) return result('mismatch', 'Proposal call is not canonical.');
      const receipt = await reader.getReceipt(hash);
      if (!receipt) return result('pending', 'Transaction has no receipt yet.');
      const block = await reader.getBlock(receipt.blockNumber);
      if (block.number !== receipt.blockNumber || !same(receipt.transactionHash, hash) || !same(block.hash, receipt.blockHash)) return result('mismatch', 'Receipt is not canonical.');
      if (receipt.status === 'reverted') return result('reverted', 'The canonical transaction reverted.');
      if (receipt.status !== 'success') return result('readback_unavailable', 'Receipt status is unavailable.');
      const history = createProposalHistoryReader(events, guard, guardHash, receipt.blockNumber, 1n);
      const page = await history.list();
      const matches = page.events.filter(event => event.eventName === 'ProposalCreated' && same(event.transactionHash, hash) && same(event.proposer, identity.address));
      if (matches.length !== 1 || matches[0].eventName !== 'ProposalCreated') return result('readback_unavailable', 'Matching creation event is unavailable.');
      const event = matches[0];
      const proposal = await gateway.getProposal(event.proposalId);
      const [action, expiry] = decoded.args;
      const actual = proposal.action;
      const fields = ['kind','target','account','flag','thresholdKind','threshold','signer','replacement','cancelProposal','expectedFingerprint','expectedTargetCodeHash'] as const;
      const matchesAction = fields.every(key => typeof action[key] === 'string' ? typeof actual[key] === 'string' && same(action[key] as string, actual[key] as string) : action[key] === actual[key]);
      if (!same(proposal.proposalId, event.proposalId) || !same(proposal.proposer, identity.address) || proposal.nonce !== event.nonce || proposal.expiry !== expiry || event.expiry !== expiry || !matchesAction) return result('mismatch', 'Proposal readback differs from the transaction.');
      return result('confirmed', 'Creation receipt and proposal readback match.', event.proposalId);
    } catch { return result('readback_unavailable', 'Proposal receipt or readback is unavailable.'); }
  };
}
