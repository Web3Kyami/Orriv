import test from 'node:test';
import assert from 'node:assert/strict';
import { validateContractAddress } from './contract-input.ts';

const valid = `0x${'aB'.repeat(20)}`;

test('requires an address and trims surrounding whitespace', () => {
  assert.deepEqual(validateContractAddress('  '), { ok: false, reason: 'required' });
  assert.deepEqual(validateContractAddress(` ${valid} `), { ok: true, address: valid });
});

test('accepts only a complete 20-byte hex address', () => {
  for (const value of ['0x123', `0x${'g'.repeat(40)}`, `0X${'a'.repeat(40)}`, `0x${'a'.repeat(39)}`]) {
    assert.deepEqual(validateContractAddress(value), { ok: false, reason: 'format' });
  }
});

test('rejects an address already present in supplied targets case-insensitively', () => {
  assert.deepEqual(validateContractAddress(valid.toUpperCase().replace('0X', '0x'), [{ address: valid }]), {
    ok: false,
    reason: 'already-linked',
  });
  assert.deepEqual(validateContractAddress(valid, []), { ok: true, address: valid });
});
