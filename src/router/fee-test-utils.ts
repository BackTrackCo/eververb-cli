import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from '@x402/core/http';
import type { PaymentRequirements } from '@x402/core/types';
import type { TypedDataDefinition } from 'viem';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import type { SpendPolicy } from '../lib/policy';
import type { EverVerbSigner } from '../lib/wallet/provider';
import { createLocalSpendAuthorizer } from '../lib/wallet/spend';
import { ROUTE_PAID_PATH, ROUTER_PATH } from './decision';
import { CHANNEL_DEPOSIT_ATOMIC, LEGACY_ROUTING_QUOTE_ATOMIC } from './fee';
import type { RoutingPayerDeps } from './routing-payer';

/**
 * A FAKE ROUTER THAT SPEAKS THE REAL x402 `batch-settlement` HEADERS, for the
 * routing fee's tests. The stock SDK client builds every deposit and voucher
 * against it; it answers `PAYMENT-RESPONSE` the way a 2.28 server does (the
 * charged amount, and the channel state the client no longer copies), and a
 * stale voucher with a corrective 402 carrying the last voucher the wallet
 * signed, which the SDK's recovery checks. It serves one pending request per
 * channel, as the real server does. It answers the `warm` form the way a
 * router with the form does (its answer, settled at $0, with any deposit on
 * it), or, as a router from before the form, with a 400 and nothing settled.
 * With `exact` it quotes each run one `exact` payment from the wallet, takes
 * each authorization nonce once, and serves a settled run id again at $0.
 * No money moves and no network is touched.
 */

export const NETWORK = 'eip155:84532';
/** What the fake quotes by default: the router's fixed quote. */
export const FEE = LEGACY_ROUTING_QUOTE_ATOMIC.toString();
export const BASE = 'https://router.test';
export const MISMATCH = 'invalid_batch_settlement_evm_cumulative_amount_mismatch';
export const BUSY = 'invalid_batch_settlement_evm_channel_busy';
export const INSUFFICIENT = 'invalid_batch_settlement_evm_insufficient_balance';

/** A tool-form decision with nothing to buy. */
export const NATIVE = {
  schemaVersion: 1,
  routerVersion: 'test',
  decision: {
    action: 'native',
    diagnostics: { reasonCode: 'native', stage: 'gate', missing: [], nextAction: 'native' },
  },
};

interface Channel {
  balance: bigint;
  charged: bigint;
  last?: { maxClaimableAmount: string; signature: `0x${string}` };
  pending: boolean;
}

/** The `warm` answer, as a router with the form sends it. */
export const WARM = { schemaVersion: 1, routerVersion: 'test', warm: true };

/** What the router answered a routing form on its free route before routed tasks. */
const FEE_REQUIRED = {
  schemaVersion: 1,
  routerVersion: 'test',
  decision: {
    action: 'native',
    reason: 'This route no longer routes.',
    diagnostics: {
      reasonCode: 'fee_required',
      stage: 'capability',
      missing: [],
      nextAction: 'Update tenjin-cli.',
    },
  },
};

/**
 * A ROUTER THAT PREDATES ROUTED TASKS, in front of `inner`: its free route
 * refuses a routing form with `fee_required`, as the live router does, and
 * everything else is `inner`'s. `seen` gets one entry per refused form, so a
 * cold first call can be shown to try the free route once, then the paid one.
 */
export function legacyFree(inner: typeof fetch, seen: string[] = []): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname === ROUTER_PATH) {
      const form = (await request
        .clone()
        .json()
        .catch(() => ({}))) as Record<string, unknown>;
      if (form.packet !== undefined || form.query !== undefined || form.refused !== undefined) {
        seen.push('free');
        return json(FEE_REQUIRED, 200);
      }
    }
    return inner(input, init);
  }) as typeof fetch;
}

export class FakeRouter {
  readonly channels = new Map<string, Channel>();
  deposits = 0;
  settledFees = 0;
  /** Paid `warm` calls answered, each settled at $0. */
  warms = 0;
  /** What carried each settled deposit: the top-up's `warm` call, or a routing call. */
  readonly depositedOn: ('warm' | 'call')[] = [];
  /** Every request, as `METHOD path [warm] paid|unpaid`. */
  readonly log: string[] = [];
  /** Settle the next paid answer, then drop the connection before it is read. */
  abortAfterSettle = false;
  /** How long each paid request holds its channel. */
  delayMs = 0;
  /** Holds each paid request's channel until it resolves, with no clock: the
   *  test decides when the settle happens. */
  hold: Promise<void> | null = null;
  /** Called as a paid request starts holding its channel, by `delayMs` or `hold`. */
  onDelayArmed?: () => void;
  /** Every deposit's settle answers `settlement_pending`, with a transaction
   *  and no receipt for the call: `landed` has the money on chain at once,
   *  `in_flight` only after {@link land}. */
  settlementPending: 'landed' | 'in_flight' | null = null;
  private readonly inFlight: (() => void)[] = [];
  /** The body a settled paid call answers with. */
  body: unknown = NATIVE;
  /** The wallet the facilitator verifies a deposit against; null checks nothing. */
  walletAtomic: bigint | null = null;
  /** A 402 reason every deposit is refused with, ahead of the balance check. */
  depositError: string | null = null;
  /** The `error` a deposit over {@link walletAtomic} is refused with. */
  insufficientError = INSUFFICIENT;
  readonly requirement: PaymentRequirements;
  /** The router's fixed quote, offered second beside this answer's own when
   *  the fake is built with `legacy`, as the router does for released CLIs. */
  readonly legacyRequirement: PaymentRequirements | null;
  /** The amount each paid request's voucher was signed for, in order. */
  readonly paidAmounts: bigint[] = [];
  /** `exact`: the nonce of each signed request that arrived, in order. */
  readonly nonces: string[] = [];
  /** `exact`: the nonces the chain has used. */
  readonly used = new Set<string>();
  /** `exact`: run ids served at $0, and those whose settlement is open. */
  readonly settledRuns = new Set<string>();
  readonly openRuns = new Set<string>();
  /** `exact`: the next signed request is lost before it arrives. */
  dropBeforeArrive = false;
  /** `exact`: the settlement is reported as failed, and the run stays open. */
  refuseSettle = false;
  /** `exact`: each signed request is answered with this status, nothing settled. */
  paidStatus: number | null = null;

  /** What each settled call is charged: the matched quote unless `charge`
   *  says less, as batch settlement lets the server charge below its quote. */
  private readonly charge: bigint | null;

  constructor(
    private readonly opts: {
      path?: string;
      paid?: boolean;
      amount?: string;
      charge?: string;
      /** The 402's `extra.minDeposit`; `null` leaves the field out. */
      minDeposit?: string | null;
      /** Also offer the router's fixed quote, second. */
      legacy?: boolean;
      /** False: a router from before the `warm` form, which 400s it. */
      warm?: boolean;
      /** A background quote independent of the routing answer, as on the live router. */
      warmAmount?: string;
      /** A run's fee is one `exact` payment from the wallet. */
      exact?: true;
    } = {},
  ) {
    this.charge = opts.charge === undefined ? null : BigInt(opts.charge);
    this.requirement = {
      scheme: opts.exact ? 'exact' : 'batch-settlement',
      network: NETWORK,
      asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
      amount: opts.amount ?? FEE,
      payTo: privateKeyToAccount(generatePrivateKey()).address,
      maxTimeoutSeconds: opts.exact ? 300 : 15,
      extra: {
        // The hint the production server announces explicitly, whatever it quotes.
        ...(opts.minDeposit === null
          ? {}
          : { minDeposit: opts.minDeposit ?? CHANNEL_DEPOSIT_ATOMIC.toString() }),
        receiverAuthorizer: privateKeyToAccount(generatePrivateKey()).address,
        withdrawDelay: 108_000,
        name: 'USDC',
        version: '2',
      },
    };
    if (opts.exact) this.requirement.extra = { name: 'USDC', version: '2' };
    this.legacyRequirement = opts.legacy === true ? { ...this.requirement, amount: FEE } : null;
  }

  /** The amount one paid request settles: the charge, at most the matched quote. */
  private charged(matched: bigint): bigint {
    return this.charge !== null && this.charge < matched ? this.charge : matched;
  }

  /** What every 402 offers: this answer's quote, then the fixed one when set. */
  private accepts(requirement: PaymentRequirements = this.requirement): PaymentRequirements[] {
    return this.legacyRequirement === null
      ? [requirement]
      : [requirement, { ...requirement, amount: this.legacyRequirement.amount }];
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const signature = request.headers.get('payment-signature');
    const warm = await isWarm(request);
    const requirement =
      warm && this.opts.warmAmount !== undefined
        ? { ...this.requirement, amount: this.opts.warmAmount }
        : this.requirement;
    this.log.push(
      `${request.method} ${url.pathname}${warm ? ' warm' : ''} ${signature ? 'paid' : 'unpaid'}`,
    );
    // A router from before the form: its strict request schema refuses the
    // field, after verify and before settle, so nothing is charged.
    const refusesWarm = warm && this.opts.warm === false;
    // The fee off (development): the paid route answers with no 402.
    if (url.pathname !== (this.opts.path ?? ROUTE_PAID_PATH) || this.opts.paid === false) {
      // THE LIVE ROUTER'S FREE ROUTE, as it answered before routed tasks: a
      // routing form (a hook's packet, a query) is refused `native` with
      // `fee_required`, and a task client then sends it to the paid route.
      if (!warm && url.pathname === ROUTER_PATH && this.opts.paid !== false) {
        const form = (await request
          .clone()
          .json()
          .catch(() => ({}))) as Record<string, unknown>;
        if (form.packet !== undefined || form.query !== undefined || form.refused !== undefined) {
          return json(FEE_REQUIRED, 200);
        }
      }
      if (refusesWarm) return json({ error: { code: 'bad_request', message: 'warm' } }, 400);
      return json(warm ? WARM : this.body, 200);
    }
    if (this.opts.exact) return this.exact(request, url.toString(), signature);
    if (signature === null) return this.required(url.toString(), requirement);
    const decoded = decodePaymentSignatureHeader(signature);
    // The offer the voucher was signed for; the server charges at most it.
    const matched = BigInt(decoded.accepted?.amount ?? this.requirement.amount);
    const payload = decoded.payload as {
      type: 'deposit' | 'voucher';
      voucher: { channelId: string; maxClaimableAmount: string; signature: `0x${string}` };
      deposit?: { amount: string };
    };
    const id = payload.voucher.channelId.toLowerCase();
    const channel = this.channels.get(id) ?? { balance: 0n, charged: 0n, pending: false };
    this.channels.set(id, channel);
    if (channel.pending) return this.error(url.toString(), BUSY);
    if (BigInt(payload.voucher.maxClaimableAmount) !== channel.charged + matched) {
      return this.corrective(url.toString(), id, channel, requirement);
    }
    if (refusesWarm) return json({ error: { code: 'bad_request', message: 'warm' } }, 400);
    if (payload.type === 'deposit') {
      if (this.depositError !== null) return this.error(url.toString(), this.depositError);
      if (this.walletAtomic !== null && BigInt(payload.deposit!.amount) > this.walletAtomic) {
        return this.error(url.toString(), this.insufficientError);
      }
    }
    if (payload.type === 'deposit' && this.settlementPending !== null) {
      const land = () => {
        channel.balance += BigInt(payload.deposit!.amount);
        this.deposits += 1;
        this.depositedOn.push(warm ? 'warm' : 'call');
      };
      if (this.settlementPending === 'landed') land();
      else this.inFlight.push(land);
      return json({}, 402, {
        'PAYMENT-RESPONSE': encodePaymentResponseHeader({
          success: false,
          errorReason: 'settlement_pending',
          transaction: `0x${'ab'.repeat(32)}`,
          network: NETWORK,
        }),
      });
    }
    // `warm` is answered in code, with no gate, and settles at $0.
    const charge = warm ? 0n : this.charged(matched);
    channel.pending = true;
    try {
      if (this.hold !== null) {
        const held = this.hold;
        this.onDelayArmed?.();
        await held;
      } else if (this.delayMs > 0) {
        const held = new Promise((r) => setTimeout(r, this.delayMs));
        this.onDelayArmed?.();
        await held;
      }
      if (payload.type === 'deposit') {
        channel.balance += BigInt(payload.deposit!.amount);
        this.deposits += 1;
        this.depositedOn.push(warm ? 'warm' : 'call');
      }
      channel.last = {
        maxClaimableAmount: payload.voucher.maxClaimableAmount,
        signature: payload.voucher.signature,
      };
      channel.charged += charge;
      if (warm) this.warms += 1;
      else {
        this.paidAmounts.push(matched);
        this.settledFees += 1;
      }
    } finally {
      channel.pending = false;
    }
    if (this.abortAfterSettle) {
      this.abortAfterSettle = false;
      throw new DOMException('The operation was aborted.', 'AbortError');
    }
    return json(warm ? WARM : this.body, 200, {
      'PAYMENT-RESPONSE': encodePaymentResponseHeader({
        success: true,
        transaction: '0x',
        network: NETWORK,
        extra: { chargedAmount: charge.toString(), channelState: this.state(id, channel) },
      }),
    });
  };

  /** The pending deposits reach the chain. */
  land(): void {
    for (const land of this.inFlight.splice(0)) land();
  }

  private async exact(request: Request, url: string, signature: string | null): Promise<Response> {
    const run = String(((await request.clone().json()) as { run?: unknown }).run);
    // A settled run is served at $0, and a payment sent with it is not read.
    if (this.settledRuns.has(run)) return json(this.body, 200);
    if (signature === null) {
      if (this.openRuns.has(run)) return notReady();
      return this.required(url);
    }
    if (this.dropBeforeArrive) {
      this.dropBeforeArrive = false;
      throw new TypeError('fetch failed');
    }
    const decoded = decodePaymentSignatureHeader(signature);
    const { authorization } = decoded.payload as {
      authorization: { nonce: string; value: string; from: string; to: string };
    };
    this.nonces.push(authorization.nonce);
    if (this.hold !== null) {
      const held = this.hold;
      this.onDelayArmed?.();
      await held;
    }
    if (this.paidStatus !== null) return json({}, this.paidStatus);
    if (this.openRuns.has(run)) return notReady();
    const { amount, payTo } = this.requirement;
    const terms = ['scheme', 'network', 'asset', 'amount', 'payTo'] as const;
    if (
      terms.some((term) => decoded.accepted[term] !== this.requirement[term]) ||
      authorization.to.toLowerCase() !== payTo.toLowerCase() ||
      authorization.value !== amount
    ) {
      return this.required(url);
    }
    if (this.used.has(authorization.nonce)) return this.error(url, 'nonce_already_used');
    if (this.walletAtomic !== null && BigInt(amount) > this.walletAtomic) {
      return this.error(url, this.insufficientError);
    }
    if (this.settlementPending !== null) {
      // The router holds the run open, so it is served to no later ask.
      this.openRuns.add(run);
      const land = () => this.used.add(authorization.nonce);
      if (this.settlementPending === 'landed') land();
      else this.inFlight.push(land);
      return json({}, 402, {
        'PAYMENT-RESPONSE': encodePaymentResponseHeader({
          success: false,
          errorReason: 'settlement_pending',
          transaction: `0x${'ab'.repeat(32)}`,
          network: NETWORK,
        }),
      });
    }
    if (this.refuseSettle) {
      this.openRuns.add(run);
      return json({}, 402, {
        'PAYMENT-RESPONSE': encodePaymentResponseHeader({
          success: false,
          errorReason: 'invalid_exact_evm_transaction_failed',
          transaction: '',
          network: NETWORK,
        }),
      });
    }
    this.used.add(authorization.nonce);
    this.settledRuns.add(run);
    this.paidAmounts.push(BigInt(amount));
    this.settledFees += 1;
    if (this.abortAfterSettle) {
      this.abortAfterSettle = false;
      throw new TypeError('fetch failed');
    }
    return json(this.body, 200, {
      'PAYMENT-RESPONSE': encodePaymentResponseHeader({
        success: true,
        transaction: `0x${'ab'.repeat(32)}`,
        network: NETWORK,
        payer: authorization.from,
      }),
    });
  }

  /** The escrow's `channels(id)`: balance and total claimed. */
  readonly readContract = async (args: { args?: readonly unknown[] }) => {
    const channel = this.channels.get(String(args.args?.[0]).toLowerCase());
    return [channel?.balance ?? 0n, 0n] as const;
  };

  paidRequests(): number {
    return this.log.filter((l) => l.endsWith(' paid')).length;
  }

  private state(id: string, channel: Channel) {
    return {
      channelId: id,
      balance: channel.balance.toString(),
      chargedCumulativeAmount: channel.charged.toString(),
      totalClaimed: '0',
    };
  }

  private required(url: string, requirement: PaymentRequirements = this.requirement): Response {
    return json({}, 402, {
      'PAYMENT-REQUIRED': encodePaymentRequiredHeader({
        x402Version: 2,
        resource: { url, description: 'routing', mimeType: 'application/json' },
        accepts: this.accepts(requirement),
      }),
    });
  }

  private error(url: string, error: string): Response {
    return json({}, 402, {
      'PAYMENT-REQUIRED': encodePaymentRequiredHeader({
        x402Version: 2,
        error,
        resource: { url, description: 'routing', mimeType: 'application/json' },
        accepts: this.accepts(),
      }),
    });
  }

  private corrective(
    url: string,
    id: string,
    channel: Channel,
    requirement: PaymentRequirements = this.requirement,
  ): Response {
    return json({}, 402, {
      'PAYMENT-REQUIRED': encodePaymentRequiredHeader({
        x402Version: 2,
        error: MISMATCH,
        resource: { url, description: 'routing', mimeType: 'application/json' },
        accepts: this.accepts({
          ...requirement,
          extra: {
            ...requirement.extra,
            channelState: this.state(id, channel),
            ...(channel.last !== undefined
              ? {
                  voucherState: {
                    signedMaxClaimable: channel.last.maxClaimableAmount,
                    signature: channel.last.signature,
                  },
                }
              : {}),
          },
        }),
      }),
    });
  }
}

/** The router's answer for a run whose settlement is open. */
const notReady = (): Response => json({ error: { code: 'router_unavailable' } }, 503);

/** Whether a request's JSON body is the `warm` form. */
async function isWarm(request: Request): Promise<boolean> {
  if (request.method !== 'POST') return false;
  try {
    return ((await request.clone().json()) as { warm?: unknown }).warm === true;
  } catch {
    return false;
  }
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** A wallet signer over a fresh test key. */
export function testSigner(
  account: PrivateKeyAccount = privateKeyToAccount(generatePrivateKey()),
): EverVerbSigner {
  return {
    address: account.address,
    signMessage: (args) => account.signMessage(args),
    signTypedData: (args: TypedDataDefinition) => account.signTypedData(args),
    signTransaction: () => Promise.reject(new Error('unused')),
  };
}

/** The spend policy the payer tests run under unless they say otherwise. */
export const TEST_POLICY: SpendPolicy = {
  maxAutoSpendAtomic: 250_000n,
  sessionBudgetAtomic: 5_000_000n,
};

/**
 * A payer's deps against `router`, with the real local spend authorizer over
 * `dataDir`'s ledger.
 */
export function payerDeps(
  router: FakeRouter,
  dataDir: string,
  account: PrivateKeyAccount,
  overrides: Partial<RoutingPayerDeps> = {},
): RoutingPayerDeps {
  return {
    dataDir,
    getSigner: async () => testSigner(account),
    policy: async () => TEST_POLICY,
    authorizer: (policy) =>
      createLocalSpendAuthorizer({
        dir: dataDir,
        policy,
        ...(overrides.now !== undefined ? { now: overrides.now } : {}),
      }),
    walletBalance: async () => router.walletAtomic ?? 10_000_000n,
    readContract: router.readContract as never,
    fetchImpl: router.fetch,
    warn: () => undefined,
    ...overrides,
  };
}
