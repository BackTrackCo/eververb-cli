import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodePaymentResponseHeader } from '@x402/core/http';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { httpRequest } from '../lib/http';
import type { SpendPolicy } from '../lib/policy';
import { readSpendSummary } from '../lib/wallet/spend';
import { FEE_ABOVE_CEILING } from './fee';
import { FakeRouter, TEST_POLICY, payerDeps } from './fee-test-utils';
import {
  DEADLINE_AFTER_PAYMENT_SENT,
  ROUTE_PAID_PATH,
  RouteSkipped,
  TOP_UP_PENDING,
} from './decision';
import { readPaidRecords } from './paid';
import { LocalSendBlocked, RoutingPayer } from './routing-payer';

/** An operation's own quote binds the payer even when the configured limit is higher. */
const BASE = 'https://router.test';
const wallet = privateKeyToAccount(generatePrivateKey());

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'router-operation-payer-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function send(route: ReturnType<RoutingPayer['routeFor']>, fake: FakeRouter) {
  return route.send(`${BASE}${ROUTE_PAID_PATH}`, {
    method: 'POST',
    timeoutMs: 5000,
    jsonBody: { schemaVersion: 1, operation: 'x', run: 'r' },
    fetchImpl: fake.fetch,
  } as Parameters<typeof httpRequest>[1]);
}

describe('the fee an operation run was approved for', () => {
  it('is not signed when the live 402 is above it', async () => {
    const fake = new FakeRouter({ amount: '1500', legacy: true });
    const payer = new RoutingPayer(payerDeps(fake, dir, wallet));
    const route = payer.routeFor(BASE, 750n);
    const refused = await send(route, fake).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(RouteSkipped);
    expect((refused as RouteSkipped).why).toBe(FEE_ABOVE_CEILING);
    expect(fake.settledFees).toBe(0);
    expect(fake.deposits).toBe(0);
    await payer.idle();
  });

  it.each([300_000n, undefined])(
    'pays a $0.30 fee within the user limit and operation limit %s',
    async (limit) => {
      const fake = new FakeRouter({ amount: '300000', legacy: true, warmAmount: '3000' });
      const payer = new RoutingPayer(
        payerDeps(fake, dir, wallet, {
          policy: async () => ({ ...TEST_POLICY, maxAutoSpendAtomic: 1_000_000n }),
        }),
      );
      const response = await send(payer.routeFor(BASE, limit), fake);
      expect(response.ok).toBe(true);
      expect(fake.paidAmounts).toEqual([300_000n]);
      await payer.idle();
    },
  );

  it.each([750n, 3000n])(
    'leaves the service maximum in the daily budget when funding a %s fee',
    async (fee) => {
      const fake = new FakeRouter({ amount: fee.toString() });
      const policy = { ...TEST_POLICY, sessionBudgetAtomic: 20_000n };
      const deps = payerDeps(fake, dir, wallet, { policy: async () => policy });
      const payer = new RoutingPayer(deps);
      expect((await send(payer.routeFor(BASE, fee, false, 5500n), fake)).ok).toBe(true);
      await payer.idle();
      const authorizer = deps.authorizer(policy);
      const service = await authorizer.authorize({
        mode: 'automatic',
        creator: 'service.test',
        amountAtomic: 5500n,
      });
      expect(service.decision).toBe('allow');
      await authorizer.release(service.reservationId);
      expect(fake.paidAmounts).toEqual([fee]);
    },
  );

  it('leaves room for the service when a voucher brings the channel below its refill threshold', async () => {
    const fake = new FakeRouter({ amount: '48000', warmAmount: '3000' });
    const policy = { ...TEST_POLICY, sessionBudgetAtomic: 55_500n };
    const deps = payerDeps(fake, dir, wallet, { policy: async () => policy });
    const payer = new RoutingPayer(deps);
    await send(payer.routeFor(BASE, 48_000n), fake);
    await payer.idle();
    fake.requirement.amount = '750';
    await send(payer.routeFor(BASE, 750n, false, 5500n), fake);
    await payer.idle();
    expect(fake.paidAmounts).toEqual([48_000n, 750n]);
    expect(fake.deposits).toBe(1);
  });

  it('keeps the quoted service amount liquid when it exceeds the usual wallet reserve', async () => {
    const fake = new FakeRouter({ amount: '12000' });
    const payer = new RoutingPayer(
      payerDeps(fake, dir, wallet, {
        walletBalance: async () => 100_000n,
      }),
    );
    await send(payer.routeFor(BASE, 12_000n, false, 88_000n), fake);
    await payer.idle();
    expect([...fake.channels.values()][0]).toMatchObject({ balance: 12_000n, charged: 12_000n });
  });

  it('moves $0.05 for an approved run, whatever is left of the day', async () => {
    const fake = new FakeRouter({ amount: '750' });
    const policy = { ...TEST_POLICY, sessionBudgetAtomic: 750n };
    const payer = new RoutingPayer(payerDeps(fake, dir, wallet, { policy: async () => policy }));
    await send(payer.routeFor(BASE, 750n, true, 5500n), fake);
    await payer.idle();
    expect([...fake.channels.values()][0]).toMatchObject({ balance: 50_000n, charged: 750n });
  });

  it('is paid from a funded channel when a person approved it, though the per-call limit is below it', async () => {
    let policy = TEST_POLICY;
    const fake = new FakeRouter({ amount: '750' });
    const payer = new RoutingPayer(payerDeps(fake, dir, wallet, { policy: async () => policy }));
    // An ordinary fee first: its deposit funds the channel.
    expect((await send(payer.routeFor(BASE, 750n), fake)).ok).toBe(true);
    await payer.idle();
    const deposits = fake.deposits;
    policy = { ...TEST_POLICY, maxAutoSpendAtomic: 0n };
    // Not approved: the per-call limit refuses it, and nothing is paid.
    const refused = await send(payer.routeFor(BASE, 750n), fake).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(RouteSkipped);
    expect(fake.settledFees).toBe(1);
    // Approved: the voucher is paid, with no deposit.
    expect((await send(payer.routeFor(BASE, 750n, true), fake)).ok).toBe(true);
    expect(fake.settledFees).toBe(2);
    expect(fake.deposits).toBe(deposits);
    await payer.idle();
  });

  it('is still held to its amount when a person approved it', async () => {
    const fake = new FakeRouter({ amount: '1500', legacy: true });
    const payer = new RoutingPayer(payerDeps(fake, dir, wallet));
    const refused = await send(payer.routeFor(BASE, 750n, true), fake).catch((err: unknown) => err);
    expect((refused as RouteSkipped).why).toBe(FEE_ABOVE_CEILING);
    expect(fake.settledFees).toBe(0);
    await payer.idle();
  });
});

/** A run's own route: its fee has a run id, and a hold when its plan was held. */
const runRoute = (
  payer: RoutingPayer,
  fee: bigint,
  opts: { approved?: boolean; run?: string; reservationId?: string } = {},
) =>
  payer.routeFor(BASE, fee, opts.approved ?? false, 5500n, {
    run: opts.run ?? 'run-1',
    ...(opts.reservationId !== undefined ? { reservationId: opts.reservationId } : {}),
  });

const counted = async () => (await readSpendSummary(dir))?.committedAtomic ?? '0';

/** `fake`, with its paid requests answered by `answer`. */
function onPaid(
  fake: FakeRouter,
  answer: (request: Request, paid: number) => Promise<Response>,
): typeof fetch {
  let paid = 0;
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init);
    if (!request.headers.has('payment-signature')) return fake.fetch(request);
    paid += 1;
    return answer(request, paid);
  }) as typeof fetch;
}

const settledAt = (chargedAmount: string) =>
  new Response('{}', {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'PAYMENT-RESPONSE': encodePaymentResponseHeader({
        success: true,
        transaction: '0x',
        network: 'eip155:84532',
        extra: { chargedAmount },
      }),
    },
  });

describe("a run's routing fee counts toward the limits once", () => {
  it('counts today, also when a deposit from before pays it', async () => {
    const fake = new FakeRouter({ amount: '750' });
    const payer = new RoutingPayer(payerDeps(fake, dir, wallet));
    await send(runRoute(payer, 750n), fake);
    await payer.idle();
    expect(await counted()).toBe('750');
    await send(runRoute(payer, 750n, { run: 'run-2' }), fake);
    await payer.idle();
    expect(await counted()).toBe('1500');
    expect(fake.deposits).toBe(1);
  });

  it('draws the hold its plan made for it', async () => {
    const fake = new FakeRouter({ amount: '750' });
    const deps = payerDeps(fake, dir, wallet);
    const plan = await deps.authorizer(TEST_POLICY).holdPlan!([
      { amountAtomic: 750n, creator: 'router.test' },
    ]);
    if (!('ids' in plan)) throw new Error('not held');
    const payer = new RoutingPayer(deps);
    await send(runRoute(payer, 750n, { reservationId: plan.ids[0]! }), fake);
    await payer.idle();
    expect(await readSpendSummary(dir)).toMatchObject({
      committedAtomic: '750',
      reservations: [],
      exposures: [{ nonce: 'routing-fee:run-1', amountAtomic: '750', mode: 'automatic' }],
    });
  });

  it.each<[string, () => Promise<Response>]>([
    ['the second send is answered at $0', async () => settledAt('0')],
    ['the second send is refused', async () => new Response('{}', { status: 409 })],
  ])('counts one fee for a lost answer, when %s', async (_label, second) => {
    const fake = new FakeRouter({ amount: '750' });
    const payer = new RoutingPayer(payerDeps(fake, dir, wallet));
    const route = runRoute(payer, 750n);
    const lossy = onPaid(fake, async (request, paid) => {
      if (paid > 1) return second();
      await fake.fetch(request);
      throw new TypeError('fetch failed');
    });
    const through = { ...fake, fetch: lossy } as unknown as FakeRouter;
    await expect(send(route, through)).rejects.toBeInstanceOf(RouteSkipped);
    expect(await counted()).toBe('750');
    await send(route, through).catch(() => undefined);
    await payer.idle();
    expect(await counted()).toBe('750');
    expect((await readSpendSummary(dir))!.exposures).toHaveLength(1);
  });

  it('keeps a charged fee when a later send of the run is refused', async () => {
    const fake = new FakeRouter({ amount: '750' });
    const payer = new RoutingPayer(payerDeps(fake, dir, wallet));
    // A first run funds the channel, so the run below pays with a voucher.
    await send(runRoute(payer, 750n, { run: 'run-before' }), fake);
    await payer.idle();
    let answerFirst = () => {};
    const slow = new Promise<void>((resolve) => (answerFirst = resolve));
    const through = onPaid(fake, async (request, paid) => {
      if (paid > 1) return new Response('{}', { status: 503 });
      const answer = await fake.fetch(request);
      await slow;
      return answer;
    });
    const route = runRoute(payer, 750n);
    const go = (timeoutMs: number) =>
      route.send(`${BASE}${ROUTE_PAID_PATH}`, {
        method: 'POST',
        timeoutMs,
        jsonBody: { schemaVersion: 1, operation: 'x', run: 'r' },
        fetchImpl: through,
      });
    await expect(go(500)).rejects.toBeInstanceOf(RouteSkipped);
    const second = go(5_000).catch(() => undefined);
    answerFirst();
    await second;
    await payer.idle();
    expect(fake.settledFees).toBe(2);
    expect(await counted()).toBe('1500');
  });

  it.each<[string, () => Promise<Response>]>([
    ['a 4xx', async () => new Response('{}', { status: 400 })],
    ['a 5xx', async () => new Response('{}', { status: 503 })],
    ['an answer with no settlement', async () => new Response('{}', { status: 200 })],
    ['a settlement of $0', async () => settledAt('0')],
  ])('leaves nothing counted after %s to a first send', async (_label, answer) => {
    const fake = new FakeRouter({ amount: '750' });
    const payer = new RoutingPayer(payerDeps(fake, dir, wallet));
    const through = { ...fake, fetch: onPaid(fake, answer) } as unknown as FakeRouter;
    await send(runRoute(payer, 750n), through).catch(() => undefined);
    await payer.idle();
    expect(await readSpendSummary(dir)).toMatchObject({
      committedAtomic: '0',
      reservations: [],
      exposures: [],
    });
  });

  it('leaves nothing counted when a local guard stops the send', async () => {
    const fake = new FakeRouter({ amount: '750' });
    const payer = new RoutingPayer(payerDeps(fake, dir, wallet));
    const blocked = onPaid(fake, async () => {
      throw new LocalSendBlocked(new Error('stopped'));
    });
    const through = { ...fake, fetch: blocked } as unknown as FakeRouter;
    await expect(send(runRoute(payer, 750n), through)).rejects.toBeInstanceOf(RouteSkipped);
    await payer.idle();
    expect(await counted()).toBe('0');
  });

  it('sends nothing when the ledger cannot take the fee', async () => {
    const fake = new FakeRouter({ amount: '750' });
    const deps = payerDeps(fake, dir, wallet);
    const payer = new RoutingPayer({
      ...deps,
      authorizer: (policy) => ({
        ...deps.authorizer(policy),
        commit: async () => {
          throw new Error('the disk is full');
        },
      }),
    });
    await expect(send(runRoute(payer, 750n), fake)).rejects.toBeInstanceOf(RouteSkipped);
    await payer.idle();
    expect(fake.paidRequests()).toBe(0);
  });

  it.each<[string, Partial<SpendPolicy>]>([
    ['an empty daily budget', { sessionBudgetAtomic: 0n }],
    ['a per-call limit of 0', { maxAutoSpendAtomic: 0n }],
  ])('is paid for an approved run with %s', async (_label, change) => {
    const fake = new FakeRouter({ amount: '750' });
    const policy = { ...TEST_POLICY, ...change };
    const payer = new RoutingPayer(payerDeps(fake, dir, wallet, { policy: async () => policy }));
    expect((await send(runRoute(payer, 750n, { approved: true }), fake)).ok).toBe(true);
    await payer.idle();
    // A person said yes to this fee: the wallet moves only what it lacks.
    expect([...fake.channels.values()][0]).toMatchObject({ balance: 750n, charged: 750n });
    expect(await readSpendSummary(dir)).toMatchObject({
      committedAtomic: '750',
      automaticCommittedAtomic: '0',
    });
  });

  it('refuses an old paid call over the remaining budget with no signature', async () => {
    const fake = new FakeRouter({ amount: '3000' });
    let policy: SpendPolicy = TEST_POLICY;
    const payer = new RoutingPayer(payerDeps(fake, dir, wallet, { policy: async () => policy }));
    await send(payer.routeFor(BASE), fake);
    await payer.idle();
    const sent = fake.paidRequests();
    policy = { ...TEST_POLICY, sessionBudgetAtomic: 5000n };
    await expect(send(payer.routeFor(BASE), fake)).rejects.toMatchObject({
      why: 'budget_reached',
    });
    await payer.idle();
    expect(fake.paidRequests()).toBe(sent);
    expect(await counted()).toBe('3000');
    expect((await readSpendSummary(dir))!.reservations).toEqual([]);
  });
});

describe('a run whose wallet cannot pay its service', () => {
  it('pays no fee, though the channel holds $0.05 and the fee is $0.00075', async () => {
    const fake = new FakeRouter({ amount: '750' });
    let wallet_ = 10_000_000n;
    const payer = new RoutingPayer(
      payerDeps(fake, dir, wallet, { walletBalance: async () => wallet_ }),
    );
    await send(runRoute(payer, 750n), fake);
    await payer.idle();
    const sent = fake.paidRequests();
    wallet_ = 5499n;
    await expect(send(runRoute(payer, 750n, { run: 'run-2' }), fake)).rejects.toMatchObject({
      why: 'wallet_low',
    });
    await payer.idle();
    expect(fake.paidRequests()).toBe(sent);
    expect(await counted()).toBe('750');
  });

  it.each<[string, bigint, string]>([
    ['needs only the service, which the channel covers', 0n, 'paid'],
    ['needs a deposit too', 100_000n, 'balance_unreadable'],
  ])('reads no balance: a run that %s', async (_label, fee, outcome) => {
    const fake = new FakeRouter({ amount: '750' });
    let readable = true;
    const payer = new RoutingPayer(
      payerDeps(fake, dir, wallet, {
        walletBalance: async () => (readable ? 10_000_000n : null),
      }),
    );
    await send(runRoute(payer, 750n), fake);
    await payer.idle();
    readable = false;
    if (fee > 0n) fake.requirement.amount = fee.toString();
    const sent = send(runRoute(payer, fee > 0n ? fee : 750n, { run: 'run-2' }), fake);
    if (outcome === 'paid') expect((await sent).ok).toBe(true);
    else await expect(sent).rejects.toMatchObject({ why: outcome });
    await payer.idle();
  });
});

describe('a top-up whose receipt is late', () => {
  const DAY = { ...TEST_POLICY, sessionBudgetAtomic: 100_000n };
  const pay = async (payer: RoutingPayer, fake: FakeRouter, run: string) => {
    const outcome = await send(runRoute(payer, 750n, { run }), fake).then(
      (response) => (response.ok ? 'paid' : 'not paid'),
      (err: unknown) => (err as RouteSkipped).why,
    );
    await payer.idle();
    return outcome;
  };

  it('is used from the chain, and no second one is signed', async () => {
    const fake = new FakeRouter({ amount: '750' });
    fake.settlementPending = 'landed';
    const payer = new RoutingPayer(payerDeps(fake, dir, wallet, { policy: async () => DAY }));
    expect(await pay(payer, fake, 'run-0')).toBe(TOP_UP_PENDING);
    for (let i = 1; i < 6; i += 1) expect(await pay(payer, fake, `run-${i}`)).toBe('paid');
    expect(fake.deposits).toBe(1);
    expect(fake.settledFees).toBe(5);
  });

  it('is waited for while it has not reached the chain, also by a new process', async () => {
    const fake = new FakeRouter({ amount: '750' });
    fake.settlementPending = 'in_flight';
    const now = 1_800_000_000_000;
    const deps = () => payerDeps(fake, dir, wallet, { policy: async () => DAY, now: () => now });
    expect(await pay(new RoutingPayer(deps()), fake, 'run-0')).toBe(TOP_UP_PENDING);
    const sent = fake.paidRequests();
    const next = new RoutingPayer(deps());
    for (let i = 1; i < 6; i += 1) expect(await pay(next, fake, `run-${i}`)).toBe(TOP_UP_PENDING);
    expect(fake.paidRequests()).toBe(sent);
    fake.settlementPending = null;
    fake.land();
    expect(await pay(next, fake, 'run-6')).toBe('paid');
    expect(fake.deposits).toBe(1);
  });

  it('is signed again once its authorization can no longer be used', async () => {
    const fake = new FakeRouter({ amount: '750' });
    fake.settlementPending = 'in_flight';
    let now = 1_800_000_000_000;
    const payer = new RoutingPayer(
      payerDeps(fake, dir, wallet, { policy: async () => DAY, now: () => now }),
    );
    expect(await pay(payer, fake, 'run-0')).toBe(TOP_UP_PENDING);
    fake.settlementPending = null;
    // The fake quotes 15 seconds for the authorization, as the router does.
    now += 30_000;
    expect(await pay(payer, fake, 'run-1')).toBe('paid');
    expect(fake.deposits).toBe(1);
  });

  it.each(['insufficient_funds', 'invalid_batch_settlement_evm_channel_busy'])(
    'is not remembered for a refusal that sent nothing (%s)',
    async (reason) => {
      const fake = new FakeRouter({ amount: '750' });
      fake.depositError = reason;
      const payer = new RoutingPayer(payerDeps(fake, dir, wallet, { policy: async () => DAY }));
      expect(await pay(payer, fake, 'run-0')).not.toBe(TOP_UP_PENDING);
      fake.depositError = null;
      expect(await pay(payer, fake, 'run-1')).toBe('paid');
      expect(fake.deposits).toBe(1);
    },
  );

  it('is waited for after an answer that never came', async () => {
    const fake = new FakeRouter({ amount: '750' });
    let lost = true;
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (lost && request.headers.has('payment-signature')) throw new TypeError('fetch failed');
      return fake.fetch(request);
    };
    const payer = new RoutingPayer(
      payerDeps(fake, dir, wallet, { policy: async () => DAY, fetchImpl }),
    );
    const through = async (run: string) => {
      const why = await runRoute(payer, 750n, { run })
        .send(`${BASE}${ROUTE_PAID_PATH}`, {
          method: 'POST',
          timeoutMs: 5000,
          jsonBody: {},
          fetchImpl,
        } as Parameters<typeof httpRequest>[1])
        .then(
          () => 'paid',
          (err: unknown) => (err as RouteSkipped).why,
        );
      await payer.idle();
      return why;
    };
    expect(await through('run-0')).toBe(TOP_UP_PENDING);
    lost = false;
    expect(await through('run-1')).toBe(TOP_UP_PENDING);
    expect(fake.deposits).toBe(0);
  });

  it('signs nothing when the channel cannot be read, and pays no fee', async () => {
    const fake = new FakeRouter({ amount: '750' });
    let readable = true;
    fake.settlementPending = 'landed';
    const payer = new RoutingPayer(
      payerDeps(fake, dir, wallet, {
        policy: async () => DAY,
        readContract: (async (args: never) => {
          if (!readable) throw new Error('rpc down');
          return fake.readContract(args);
        }) as never,
      }),
    );
    expect(await pay(payer, fake, 'run-0')).toBe(TOP_UP_PENDING);
    readable = false;
    const sent = fake.paidRequests();
    expect(await pay(payer, fake, 'run-1')).toBe('chain_unreadable');
    expect(fake.paidRequests()).toBe(sent);
    expect(fake.deposits).toBe(1);
  });
});

describe('a top-up out, or an `exact` fee whose receipt is late', () => {
  const FEE = 50_000n;
  const DAY = { ...TEST_POLICY, sessionBudgetAtomic: 1_000_000n };
  const exactRouter = () => new FakeRouter({ amount: FEE.toString(), exact: true });
  const why = (work: Promise<unknown>) =>
    work.then(
      () => 'paid',
      (err: unknown) => (err as RouteSkipped).why,
    );

  it.each(['landed', 'in_flight'] as const)(
    'signs one fee for the run, counted once and listed unconfirmed (%s)',
    async (when) => {
      const fake = exactRouter();
      fake.settlementPending = when;
      const payer = new RoutingPayer(payerDeps(fake, dir, wallet, { policy: async () => DAY }));
      const route = runRoute(payer, FEE);
      expect(await why(send(route, fake))).toBe(DEADLINE_AFTER_PAYMENT_SENT);
      const asked = fake.log.length;
      expect(await why(send(route, fake))).toBe(DEADLINE_AFTER_PAYMENT_SENT);
      await payer.idle();
      expect(fake.nonces).toHaveLength(1);
      expect(fake.log).toHaveLength(asked);
      expect(await counted()).toBe(FEE.toString());
      expect(await readPaidRecords(dir)).toMatchObject([{ settlement: 'unknown' }]);
    },
  );

  it('pays an `exact` fee while a top-up is out, with no chain read', async () => {
    const batch = new FakeRouter({ amount: '750' });
    batch.settlementPending = 'in_flight';
    let reads = 0;
    const payer = new RoutingPayer(
      payerDeps(batch, dir, wallet, {
        policy: async () => DAY,
        readContract: (async (args: Parameters<FakeRouter['readContract']>[0]) => {
          reads += 1;
          return batch.readContract(args);
        }) as never,
      }),
    );
    expect(await why(send(runRoute(payer, 750n, { run: 'run-0' }), batch))).toBe(TOP_UP_PENDING);
    await payer.idle();
    expect(reads).toBeGreaterThan(0);
    reads = 0;
    const exact = exactRouter();
    expect(await why(send(runRoute(payer, FEE), exact))).toBe('paid');
    await payer.idle();
    expect(exact.nonces).toHaveLength(1);
    expect(reads).toBe(0);
  });

  it('backs no later top-up off for one that may still land', async () => {
    const fake = new FakeRouter({ amount: '750' });
    fake.settlementPending = 'in_flight';
    let now = 1_800_000_000_000;
    const payer = new RoutingPayer(
      payerDeps(fake, dir, wallet, { policy: async () => DAY, now: () => now }),
    );
    await payer.prewarm();
    await payer.topUpIfLow(BASE);
    await payer.idle();
    fake.settlementPending = null;
    // Past the authorization's 20 seconds, inside the first 30 of a backoff.
    now += 25_000;
    await payer.topUpIfLow(BASE);
    await payer.idle();
    expect(fake.deposits).toBe(1);
  });
});
