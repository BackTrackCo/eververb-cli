import { encodePaymentRequiredHeader } from '@x402/core/http';
import type { PaymentRequirements } from '@x402/core/types';
import { describe, expect, it } from 'vitest';
import { exactRunOffer, offersFromHeader } from './routing-quote';

/** The router's 402 of an exact run, and the batch offer of a small one. */
const EXACT: PaymentRequirements = {
  scheme: 'exact',
  network: 'eip155:8453',
  amount: '100000',
  asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  payTo: '0x1111111111111111111111111111111111111111',
  maxTimeoutSeconds: 300,
  extra: { name: 'USD Coin', version: '2' },
};
const BATCH: PaymentRequirements = {
  ...EXACT,
  scheme: 'batch-settlement',
  amount: '250',
  maxTimeoutSeconds: 15,
  extra: {
    name: 'USD Coin',
    version: '2',
    minDeposit: '50000',
    receiverAuthorizer: '0x2222222222222222222222222222222222222222',
    withdrawDelay: 108_000,
  },
};

const header = (...accepts: PaymentRequirements[]) =>
  encodePaymentRequiredHeader({
    x402Version: 2,
    error: 'Payment required',
    resource: { url: 'https://tenjin.sh/api/x402-router/route', mimeType: 'application/json' },
    accepts,
  });

describe('the exact offer of a run', () => {
  it('reads the 402 of an exact run', () => {
    expect(exactRunOffer(header(EXACT))?.offer).toEqual(EXACT);
  });

  it('is none for a batch run, or where the routing balance can pay', () => {
    expect(exactRunOffer(header(BATCH))).toBeUndefined();
    expect(exactRunOffer(header(EXACT, BATCH))).toBeUndefined();
    expect(offersFromHeader(header(EXACT, BATCH))).toEqual([BATCH]);
    expect(exactRunOffer(undefined)).toBeUndefined();
    expect(exactRunOffer('not a header')).toBeUndefined();
  });

  it.each([
    ['another token', { asset: '0x3333333333333333333333333333333333333333' }],
    ['another chain', { network: 'eip155:1' as const }],
    ['Permit2', { extra: { name: 'USD Coin', version: '2', assetTransferMethod: 'permit2' } }],
    ['an amount that is no number', { amount: '1e5' }],
  ])('refuses %s', (_, change) => {
    expect(exactRunOffer(header({ ...EXACT, ...change }))).toBeUndefined();
  });
});
