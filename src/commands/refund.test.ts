import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from '@x402/core/http';
import type { PaymentRequirements } from '@x402/core/types';
import { BatchSettlementEvmScheme, computeChannelId } from '@x402/evm/batch-settlement/client';
import { FileClientChannelStorage } from '@x402/evm/batch-settlement/client/file-storage';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CommandContext } from '../context';
import { readSpendSummary } from '../lib/spend-ledger';
import { testWalletProvider } from '../lib/read-test-utils';
import { payerDir } from '../router/fee';
import { testSigner } from '../router/fee-test-utils';
import type { ChannelEntry, NeonRefunds } from '../router/neon-refund';
import { claimRouterMemo } from '../router/router-memo';
import { runRefund } from './refund';

/** The refund exchange of the router, as its contract fixes it, on a fake fetch. */

const URL_ = 'https://tenjin.sh/api/x402-router/route';
const wallet = privateKeyToAccount(generatePrivateKey());

const OPTION: PaymentRequirements = {
  scheme: 'batch-settlement',
  network: 'eip155:8453',
  amount: '0',
  asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  payTo: '0x1111111111111111111111111111111111111111',
  maxTimeoutSeconds: 15,
  extra: {
    name: 'USD Coin',
    version: '2',
    minDeposit: '50000',
    receiverAuthorizer: '0x2222222222222222222222222222222222222222',
    withdrawDelay: 108_000,
  },
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'eververb-refund-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const ctx = (): CommandContext => ({
  flags: { json: true, timeout: 5_000, baseUrl: 'https://tenjin.sh' },
  dataDir: dir,
  io: {
    stdout: { write: () => true } as unknown as NodeJS.WritableStream,
    stderr: { write: () => true } as unknown as NodeJS.WritableStream,
    isTTY: false,
  },
});

const storage = () => new FileClientChannelStorage({ directory: payerDir(dir, wallet.address) });

/** A routing channel the wallet paid into: $0.05 in, $0.01 charged. */
async function fundedChannel(balance = '50000'): Promise<`0x${string}`> {
  const scheme = new BatchSettlementEvmScheme(wallet);
  const id = computeChannelId(scheme.buildChannelConfig(OPTION), 'eip155:8453');
  await storage().set(id.toLowerCase(), { balance, chargedCumulativeAmount: '10000' });
  return id.toLowerCase() as `0x${string}`;
}

interface Sent {
  method: string;
  signIn: boolean;
  payment?: { accepted: unknown; payload: Record<string, unknown> };
}

/** The router's answer to the signed request; the unsigned one gets the 402. */
function router(answer: (channelId: string) => Response, probe?: () => Response) {
  const sent: Sent[] = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init);
    expect(request.url).toBe(URL_);
    const signature = request.headers.get('payment-signature');
    const payment =
      signature === null
        ? undefined
        : (decodePaymentSignatureHeader(signature) as unknown as Sent['payment']);
    sent.push({
      method: request.method,
      signIn: request.headers.has('sign-in-with-x'),
      ...(payment !== undefined ? { payment } : {}),
    });
    if (payment === undefined) {
      return (
        probe?.() ??
        new Response('{}', {
          status: 402,
          headers: {
            'PAYMENT-REQUIRED': encodePaymentRequiredHeader({
              x402Version: 2,
              resource: { url: URL_ },
              accepts: [OPTION],
            }),
          },
        })
      );
    }
    return answer((payment.payload.voucher as { channelId: string }).channelId);
  }) as typeof fetch;
  return { fetchImpl, sent };
}

const refunded = () =>
  new Response('{}', {
    status: 200,
    headers: {
      'PAYMENT-RESPONSE': encodePaymentResponseHeader({
        success: true,
        transaction: `0x${'ab'.repeat(32)}`,
        network: 'eip155:8453',
        payer: wallet.address,
        amount: '40000',
      }),
    },
  });

const refused = (code: string, status = 402) =>
  new Response(JSON.stringify({ error: { code, message: code } }), {
    status,
    headers: {
      'PAYMENT-REQUIRED': encodePaymentRequiredHeader({
        x402Version: 2,
        error: code,
        resource: { url: URL_ },
        accepts: [OPTION],
      }),
    },
  });

const neon = (channels: ChannelEntry[] = []) =>
  ({ retry: async () => channels }) as unknown as NeonRefunds;

async function refund(fetchImpl: typeof fetch, channels: ChannelEntry[] = []) {
  return runRefund(ctx(), {
    refunds: neon(channels),
    chain: {} as never,
    provider: testWalletProvider(testSigner(wallet)),
    fetchImpl,
    readContract: async () => {
      throw new Error('no chain in a test');
    },
  });
}

const routing = (result: Awaited<ReturnType<typeof runRefund>>) =>
  (result.data as { routing: Record<string, unknown> }).routing;

describe('the routing part of `eververb refund`', () => {
  it('returns what is left of the routing channel, and drops its record', async () => {
    const id = await fundedChannel();
    const { fetchImpl, sent } = router(refunded);
    const result = await refund(fetchImpl);
    expect(routing(result)).toEqual({
      state: 'refunded',
      refundedAtomic: '40000',
      transaction: `0x${'ab'.repeat(32)}`,
    });
    expect(result.humanLines).toEqual([
      '● Routing fees: refunded $0.04 to your wallet',
      '  A later paid call sets money aside again.',
    ]);
    // The exchange of the router's contract: a probe, then one signed GET.
    expect(sent.map(({ method, signIn }) => [method, signIn])).toEqual([
      ['GET', false],
      ['GET', true],
    ]);
    expect(sent[1]!.payment).toMatchObject({
      accepted: OPTION,
      payload: {
        type: 'refund',
        voucher: { channelId: id, maxClaimableAmount: '10000' },
      },
    });
    expect(sent[1]!.payment!.payload).not.toHaveProperty('amount');
    expect(await storage().get(id)).toBeUndefined();
    // A refund is not spend.
    expect(await readSpendSummary(dir)).toBeNull();
  });

  it.each([
    ['no channel record', undefined],
    ['a channel with nothing left', '10000'],
  ])('asks nothing with %s', async (_label, balance) => {
    if (balance !== undefined) await fundedChannel(balance);
    const { fetchImpl, sent } = router(refunded);
    const result = await refund(fetchImpl);
    expect(routing(result)).toEqual({ state: 'empty' });
    expect(result.humanLines).toEqual(['  No Neon channel is on record.']);
    expect(sent).toEqual([]);
  });

  it('keeps the record when the router refuses the refund', async () => {
    const id = await fundedChannel();
    const { fetchImpl } = router(() => refused('invalid_batch_settlement_evm_channel_busy'));
    const result = await refund(fetchImpl);
    expect(routing(result)).toMatchObject({
      state: 'failed',
      note: expect.stringContaining('channel_busy'),
    });
    expect(result.humanLines![0]).toMatch(/^✗ Routing fees: not refunded yet/);
    expect(result.humanLines![0]).toContain('Run `eververb refund` again.');
    expect(await storage().get(id)).toMatchObject({ balance: '50000' });
  });

  it.each([404, 405])('keeps the record on a router that answers %s', async (status) => {
    const id = await fundedChannel();
    const { fetchImpl, sent } = router(refunded, () => new Response('', { status }));
    const result = await refund(fetchImpl);
    expect(routing(result)).toMatchObject({ state: 'failed' });
    expect(sent).toHaveLength(1);
    expect(await storage().get(id)).toMatchObject({ balance: '50000' });
  });

  it('signs nothing for a token that is not USDC on Base', async () => {
    await fundedChannel();
    const other = { ...OPTION, asset: '0x3333333333333333333333333333333333333333' };
    const { fetchImpl, sent } = router(
      refunded,
      () =>
        new Response('{}', {
          status: 402,
          headers: {
            'PAYMENT-REQUIRED': encodePaymentRequiredHeader({
              x402Version: 2,
              resource: { url: URL_ },
              accepts: [other],
            }),
          },
        }),
    );
    expect(routing(await refund(fetchImpl))).toMatchObject({ state: 'failed' });
    expect(sent).toHaveLength(1);
  });

  it('waits out a top-up in flight', async () => {
    await fundedChannel();
    await claimRouterMemo(dir, 'topping-up', URL_, {
      now: Date.now(),
      ttlMs: 35_000,
      scope: wallet.address.toLowerCase(),
    });
    const { fetchImpl, sent } = router(refunded);
    expect(routing(await refund(fetchImpl))).toMatchObject({ state: 'failed' });
    expect(sent).toEqual([]);
  });

  it('leaves the Neon result as it was', async () => {
    const entry = {
      key: 'k',
      terms: { url: 'https://seller.example.test/v1' },
      state: 'refunded',
      refundedAtomic: '250000',
      transaction: '0xabc',
    } as unknown as ChannelEntry;
    const result = await refund(router(refunded).fetchImpl, [entry]);
    expect((result.data as { channels: unknown }).channels).toEqual([
      {
        seller: 'seller.example.test',
        state: 'refunded',
        refundedAtomic: '250000',
        transaction: '0xabc',
      },
    ]);
    expect(result.humanLines).toEqual(['● seller.example.test: refunded $0.25 to your wallet']);
  });
});
