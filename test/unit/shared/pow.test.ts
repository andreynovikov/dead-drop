import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { leadingZeroBits } from '../../../shared/pow.ts';

describe('leadingZeroBits', () => {
  test('counts zero bits from the most significant end', () => {
    assert.equal(leadingZeroBits(new Uint8Array([0x80])), 0);
    assert.equal(leadingZeroBits(new Uint8Array([0x01])), 7);
    assert.equal(leadingZeroBits(new Uint8Array([0, 0x10])), 11);
    assert.equal(leadingZeroBits(new Uint8Array([0x00, 0x00, 0x0f])), 20);
    assert.equal(leadingZeroBits(new Uint8Array([0, 0])), 16);
    assert.equal(leadingZeroBits(new Uint8Array([])), 0);
  });
});
