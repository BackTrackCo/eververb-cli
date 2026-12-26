import { randomUUID } from 'node:crypto';
import { createPublicClient, http, type TypedDataDefinition } from 'viem';
import { x402Client, x402HTTPClient } from '@x402/core/client';
import { decodePaymentResponseHeader } from '@x402/core/http';
import type { PaymentRequirements } from '@x402/core/types';
import { toClientEvmSigner, type ClientEvmSigner } from '@x402/evm';
import {
  BatchSettlementEvmScheme,
  readChannelBalanceAndTotalClaimed,
  type BatchSettlementDepositStrategyContext,
} from '@x402/evm/batch-settlement/client';
import { FileClientChannelStorage } from '@x402/evm/batch-settlement/client/file-storage';
import { wrapFetchWithPayment } from '@x402/fetch';
import {
  httpRequest,
  type HttpRequestOptions,
  type HttpResponse,
  type HttpResult,
} from '../lib/http';
import type { SpendPolicy } from '../lib/policy';
import { paymentShortOfFunds, reasonCode } from '../lib/payment-failure';
import { releaseUnchargedExposure, type SpendAuthorizer } from '../lib/wallet/spend';
import type { EverVerbSigner } from '../lib/wallet/provider';
import { classifyUnlockError, DEFINITE_UNLOCK, type UnlockReason } from '../lib/wallet-unlock';
import { buildExactPayment } from '../lib/x402-pay';
import { channelCredit, refundedSinceLastFee } from './channel-credit';
import {
  modelChannelDir,
  modelChannelLane,
  modelChannelScope,
  modelInferenceRunDir,
  modelInferenceRunScope,
  modelRunDepositKeys,
  type ModelPaymentPath,
} from './model-channel';
import {
  appendPaidRecord,
  dropPaidRecord,
  recordedSent,
  updatePaidRecord,
  type SignedAuthorization,
} from './paid';
import {
  acceptsFor,
  buildWarmBody,
  CHANNEL_BUSY,
  DEPOSIT_DEFERRED,
  isUnreachable,
  isWarmAnswer,
  PAYMENT_FAILED,
  TOP_UP_PENDING,
  PAYMENT_UNSUPPORTED,
  DEADLINE_AFTER_PAYMENT_SENT,
  ROUTE_PAID_PATH,
  RouteSkipped,
  TOP_UP_UNAVAILABLE,
  TOPPING_UP,
  type DecisionRoute,
} from './decision';
import { isDefiniteBlock, type SignVerdict } from './eligibility';
import { DEPOSIT_GATE_TIMEOUT_MS, GATE_TIMEOUT_MS } from './gate';
import {
  CHANNEL_DEPOSIT_ATOMIC,
  FEE_ABOVE_CEILING,
  feeRefusal,
  LEGACY_ROUTING_QUOTE_ATOMIC,
  payerDir,
  refusedWhy,
  ROUTING_DEPOSIT_KEY,
  ROUTING_FEE_KEY,
  MODEL_ROUTING_FEE_CEILING_ATOMIC,
  routingDepositAtomic,
  type RunFee,
} from './fee';
import type { Harness } from './names';
import {
  claimRouterMemo,
  clearRouterMemo,
  readRouterMemo,
  releaseRouterMemo,
  TOPPING_UP_MEMO_MS,
  WARM_ABSENT_MS,
  writeRouterMemo,
} from './router-memo';
import type { RouterObservation } from './router-observation';
import { chosenOffer, exactRunOffer, offersFromHeader, routingOffers } from './routing-quote';
import { UNKNOWN_DETAIL, WALLET_REASONS } from './wallet-reasons';

export { reasonCode } from '../lib/payment-failure';

/** A trusted local guard stopped this request before delegating to network fetch. */
export class LocalSendBlocked extends Error {
  constructor(cause: unknown) {
    super('The local send guard refused transmission.', { cause });
  }
}

/**
 * THE ROUTING FEE, PAID THE WAY THE SDK'S OWN CLIENT PAYS. It runs inside
 * `eververb mcp`, never in a hook. The user approved it with the automatic spend
 * limits at install, and every fee counts against them.
 *
 * The shape is the x402 guide's "MCP server with x402": a local stdio MCP
 * server whose tool calls an HTTP API through `wrapFetchWithPayment` over an
 * `x402Client` with a `BatchSettlementEvmScheme` the wallet signs for. The
 * stock wrapper sends the call, reads the 402, builds the payment (with an
 * inline deposit when the channel cannot cover the fee), sends it, runs
 * `processPaymentResult` and retries once after a recovery. The channel lives
 * in the SDK's `FileClientChannelStorage`. Nothing here builds a payload, a
 * header or a channel total by hand.
 *
 * What is EverVerb's own, because the SDK has no equivalent:
 *
 * - THE QUOTE. Check the per-answer price against the caller's fee and the
 *   wallet's spend policy before unlocking. The SDK may only pay that price
 *   on the configured route. A cheaper fixed offer for older clients cannot
 *   substitute for a rejected quote. Provider payments have separate checks
 *   in `runPay`.
 * - ONE CHANNEL PER WALLET, in the SDK's file storage under the wallet's own
 *   folder, with the SDK's default salt, so every `eververb mcp` process on the
 *   machine finds the same channel. Calls inside a process take turns on it.
 *   Two sessions paying at the same moment meet the server's refusal of a
 *   second payment in flight on one channel (`channel_busy`): that call is
 *   skipped. A stale total after such a meeting is the SDK's to resync
 *   from the corrective 402, and a cumulative voucher cannot charge twice.
 * - ORDINARY FEES ARE FUNDED IN THE BACKGROUND. A prompt's hook leg
 *   has 3.5 s and a deposit settles on chain in about 5, so the channel is
 *   funded in the background instead ({@link RoutingPayer.topUpIfLow}): one
 *   `warm` call to the paid route, which the server answers in code and
 *   settles at $0, carries the deposit the stock SDK adds to it. The top-up
 *   starts when `eververb mcp` starts on a channel that cannot cover a fee (a
 *   new one included), after a voucher leaves it low (a run's once its
 *   services are paid), and when the fixed quote needs a deposit; never under
 *   a spend limit of 0. A call that meets one in flight in this process asks
 *   the router without a payment first: a free answer returns at once, while a
 *   402 waits inside its own budget. A different price, or a run, deposits
 *   inline. A router that answers `warm` with anything but its answer (an older
 *   server) has no form: for
 *   {@link WARM_ABSENT_MS} a deposit rides the next paid call, as it did
 *   before, and that call gets {@link DEPOSIT_GATE_TIMEOUT_MS}.
 * - THE FEE IS THE SPEND, NOT THE DEPOSIT. A deposit is still the user's money,
 *   so it writes nothing to the spend ledger. The SDK's `depositStrategy` sizes
 *   it: $0.05 ({@link routingDepositAtomic}: $0.01 below $0.10 liquid, more
 *   only when a fee needs more, keeping one cent, or a run's service total, in
 *   the wallet). Each fee counts from the moment it is sent, against the
 *   per-call limit and the rolling daily budget. A run's
 *   plan, or a person's yes, already passed both limits, so its fee draws the
 *   plan's hold; a paid call with no plan is authorized as one automatic
 *   payment. A channel answer that proves no fee was taken (a 4xx or 5xx, a
 *   settlement of $0 or none, a local refusal) gives it back, unless an earlier
 *   send of the run is still unanswered.
 * - ONE BALANCE LOOKUP, bounded by the call deadline: for a deposit, and before
 *   the fee of a run with a service to pay, so a wallet that cannot pay the
 *   service pays no fee. Other vouchers make no balance read. The facilitator
 *   still checks funds. A 402 that `paymentShortOfFunds` reads as low funds (a reason
 *   code of `insufficient_funds`, `invalid_exact_evm_insufficient_funds`, or
 *   one ending in `insufficient_balance`) skips the call as `wallet_low`,
 *   with no retry.
 * - THE TIMEOUT. The wrapper runs inside `httpRequest`, whose deadline is the
 *   caller's, and the SDK's chain reads are each cut at what is left of it,
 *   so a leg returns inside the hook's 5 s. An inline deposit gets
 *   {@link DEPOSIT_GATE_TIMEOUT_MS}. The top-up has its own
 *   {@link TOP_UP_TIMEOUT_MS}. A payment already sent when the time runs out
 *   is not cut: the call returns, and the request finishes in the background
 *   ({@link DETACHED_CEILING_MS} at most) so the SDK's channel records it; a
 *   fee in it was counted in the spend ledger when it was sent.
 * - A RUN FEE THE ROUTER ASKS AS `exact` (a larger one) is one payment from the
 *   wallet, with no channel, deposit or turn on the channel
 *   ({@link RoutingPayer.payExact}). A run signs once, and a fee that was sent
 *   stays counted until the chain shows it unused.
 * - A CALL THIS CANNOT PAY (a refusal above, a failed or refused payment, a
 *   server error) throws `RouteSkipped` with the reason, and the caller skips
 *   it: the native tool runs, with no second request. The server is asked
 *   before the wallet is unlocked, so a router that charges nothing (the fee
 *   off, in development) costs no unlock and no notice.
 * - A WALLET THAT CANNOT SIGN skips with its classified reason
 *   (`classifyUnlockError`): a definite one (no wallet, a wrong or missing
 *   passphrase, a corrupt file) or an unknown one (a keychain that did not
 *   answer, an unlock still running at the call's deadline, an unclassified
 *   failure). A definite block is remembered for {@link SIGNER_RECHECK_MS}, or
 *   until `wallet.json` or the passphrase sidecar changes, so a known-wrong
 *   passphrase costs no scrypt on every prompt. Every call still reaches the
 *   router, allowing a later free answer without a wallet. An unknown answer
 *   is never remembered as a block: the next call tries again.
 * - THE UNLOCK IS ONE FLIGHT, BOUNDED IN ITS WAIT, NEVER IN ITS READ. Every
 *   caller (and the prewarm) awaits the same unlock, each only up to its own
 *   call's budget less the paid call's reserve (`unlock_timeout`). Nothing
 *   here aborts the unlock or the
 *   store read under it, so an OS unlock dialog stays up, and whatever it
 *   answers is the next call's (B3).
 *
 * Left upstream, as cent-level papercuts: the SDK exports `ErrChannelBusy`
 * only from its server entry, and its fetch wrapper rewraps a hook's error as
 * a plain `Error`, so the reason rides on the call instead.
 *
 * A model lane (a subagent's inference) keeps its own rule: there the deposit
 * is the automatic payment, counted when sent, and its fees do not count again.
 */

/** The sign verdict before any unlock has settled, or while one runs over a stale block. */
const NOT_CHECKED: SignVerdict = {
  status: 'unknown',
  reason: 'not_checked',
  detail: UNKNOWN_DETAIL['not_checked']!,
};

/** The SDK's default multiplier, spelled out because the deposit is cap × it. */
export const DEPOSIT_MULTIPLIER = 5;

/** An inline deposit call's budget past the caller's: the hook leg's rest.
 *  A dear quote or a router with no `warm` form gets an inline deposit. */
const DEPOSIT_EXTRA_MS = DEPOSIT_GATE_TIMEOUT_MS - GATE_TIMEOUT_MS;
/** How long a paid request still out at its call's deadline may run on. */
export const DETACHED_CEILING_MS = 15_000;
/**
 * THE BACKGROUND TOP-UP'S OWN BUDGET: the 402, the wallet read and the `warm`
 * call, whose deposit waits on verify and the on-chain settle (5.0 s
 * measured on Base), with room. It is no prompt's: nothing waits on it but a
 * call that meets it, and that call only inside its own budget.
 */
export const TOP_UP_TIMEOUT_MS = 15_000;
/** How long a refused or failed top-up holds off the next, by how many in a
 *  row have failed; the last repeats. Contention backs off nothing. */
export const TOP_UP_BACKOFF_MS: readonly number[] = [30_000, 120_000, 600_000];
/**
 * A WALLET TOO LOW stops at 2 minutes: a new user funds it in the browser and
 * comes back in the same sitting. Each retry is a top-up (its 402 and the
 * balance read, and the deposit once funded), started by the first prompt
 * that needs a deposit once the wait ends, so routing resumes within about
 * 2 minutes of funding, not 10.
 */
export const WALLET_LOW_BACKOFF_MS: readonly number[] = [30_000, 120_000];

/**
 * HOW LONG A DEFINITE SIGN BLOCK IS BELIEVED without unlocking again, unless
 * the wallet file or the passphrase sidecar changes first (`unlockStamp`): a
 * `eververb wallet repair` is picked up at once, anything else within a minute.
 */
export const SIGNER_RECHECK_MS = 60_000;
/**
 * THE PAID CALL'S SHARE OF ITS BUDGET: a call waiting on an unlock stops
 * waiting this long before its budget ends, since an unlock that lands later
 * leaves no time to sign and send the payment and read its answer.
 */
export const PAID_CALL_RESERVE_MS = 1_000;
/**
 * THE SDK'S CHAIN READS: `recoverChannel` on a process's first call and the
 * recovery after a corrective 402. Persisted channels skip recovery. With no
 * retries and never past the call's own budget, so a slow RPC costs the call
 * its routing rather than holding the prompt.
 */
export const RPC_TIMEOUT_MS = 2_000;

/** A chain read with its own timeout, in milliseconds. */
export type ChainRead = (
  args: Parameters<NonNullable<ClientEvmSigner['readContract']>>[0],
  timeoutMs: number,
) => Promise<unknown>;

/** The production {@link ChainRead}: one RPC request, no retry. */
export function chainReader(rpcUrl: string, fetchFn?: typeof fetch): ChainRead {
  return (args, timeoutMs) =>
    createPublicClient({
      transport: http(rpcUrl, {
        timeout: timeoutMs,
        retryCount: 0,
        ...(fetchFn !== undefined ? { fetchFn } : {}),
      }),
    }).readContract(args as Parameters<ReturnType<typeof createPublicClient>['readContract']>[0]);
}

/** The chain's latest block: its number, and its time in seconds. */
export type LatestBlockRead = (timeoutMs: number) => Promise<{ number: bigint; timestamp: bigint }>;

/** The production {@link LatestBlockRead}: one RPC request, no retry. */
export function latestBlockReader(rpcUrl: string): LatestBlockRead {
  return async (timeoutMs) => {
    const block = await createPublicClient({
      transport: http(rpcUrl, { timeout: timeoutMs, retryCount: 0 }),
    }).getBlock({ blockTag: 'latest' });
    return { number: block.number, timestamp: block.timestamp };
  };
}

/** The refund journal checks the configured chain and expires unused funding authorizations. */
export function chainRefundReads(rpcUrl: string) {
  const client = (timeout: number) =>
    createPublicClient({ transport: http(rpcUrl, { timeout, retryCount: 0 }) });
  return {
    readChainId: (timeoutMs: number) => client(timeoutMs).getChainId(),
    readBlockTimestamp: async (timeoutMs: number) =>
      (await client(timeoutMs).getBlock({ blockTag: 'latest' })).timestamp,
  };
}

export interface RoutingPayerDeps {
  dataDir: string;
  /** Separate inference lane; never widens the routing-fee instance. */
  modelLane?: {
    path: ModelPaymentPath;
    ceilingAtomic: bigint;
    origin: string;
    inferenceRun?: string;
  };
  /** The wallet signer, unlocked without a prompt; it signs deposits and vouchers. */
  getSigner: () => Promise<EverVerbSigner>;
  /** The spend policy, read fresh per deposit. */
  policy: () => Promise<SpendPolicy>;
  /** The local spend authorizer over that policy (`createLocalSpendAuthorizer`). */
  authorizer: (policy: SpendPolicy) => SpendAuthorizer;
  /** One bounded balance read only when the SDK needs a deposit. */
  walletBalance: (address: string, timeoutMs: number) => Promise<bigint | null>;
  /** Chain reads for the SDK's channel recovery. */
  readContract?: ChainRead;
  readBlockTimestamp?: (timeoutMs: number) => Promise<bigint>;
  readChainId?: (timeoutMs: number) => Promise<number>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** The timer functions the payer arms; the globals unless a test injects its own. */
  timers?: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'>;
  warn?: (line: string) => void;
  /** Called only when the sign or routing verdict changes (status+reason). */
  observe?: (u: PayerObservation) => void;
  /** wallet.json + sidecar mtimes (`unlockStamp(readWalletFacts(...))`); a change re-checks a memoized block at once. */
  unlockStamp?: () => Promise<string>;
  /** The host this `eververb mcp` serves, named on the top-up's `warm` call; absent is Claude Code. */
  harness?: Harness;
}

/**
 * WHAT THE PAYER LEARNED, for `eververb mcp`'s live observation (P4): the
 * latest sign verdict (with the address once one unlocked) and the latest
 * routing outcome. Never a passphrase, a key or a store's output.
 */
export interface PayerObservation {
  sign?: RouterObservation['sign'];
  routing?: RouterObservation['routing'];
  address?: string;
}

/** The last settled unlock's verdict, when it settled, and the stamp it saw. */
interface SignMemo {
  verdict: SignVerdict;
  at: number;
  stamp: string | null;
  address?: string;
}

/** Money and policy refusals that are definite until something changes: a
 *  person acts, or the router lowers its quote. */
const ROUTING_BLOCKED: ReadonlySet<string> = new Set([
  'wallet_low',
  'limit_below_deposit',
  'budget_reached',
  FEE_ABOVE_CEILING,
]);

/** Skips that say nothing about whether routing can pay: contention, a
 *  payment already out, a callback outside a call, a deposit on its way. */
const ROUTING_SILENT: ReadonlySet<string> = new Set([
  CHANNEL_BUSY,
  'busy',
  DEADLINE_AFTER_PAYMENT_SENT,
  'no_call',
  TOPPING_UP,
  DEPOSIT_DEFERRED,
  TOP_UP_UNAVAILABLE,
  TOP_UP_PENDING,
]);

/** Top-up refusals that back the next one off nothing: contention, a
 *  payment still out, a callback outside a call. */
const NO_BACKOFF: ReadonlySet<string> = new Set([
  CHANNEL_BUSY,
  'busy',
  DEADLINE_AFTER_PAYMENT_SENT,
  TOP_UP_PENDING,
  'no_call',
]);

interface Channel {
  payer: `0x${string}`;
  client: x402Client;
  http: x402HTTPClient;
  signer: ClientEvmSigner;
}

/** Where the fee of one run, or of one call with no plan, stands against the limits. */
interface FeeCount {
  /** The ledger key its exposure is counted under. */
  key: string;
  counted: boolean;
  /** A send of it was charged, or got no answer: nothing a later send is told
   *  takes it back. */
  kept: boolean;
}

/** The authorization of a fee with no plan, kept until its send counts it, over
 *  every attempt of one call: a top-up in between must not free its room. */
interface FeeHold {
  hold?: { authorizer: SpendAuthorizer; reservationId: string | undefined; amountAtomic: bigint };
}

const feeCount = (run: string): FeeCount => ({
  key: `${ROUTING_FEE_KEY}${run}`,
  counted: false,
  kept: false,
});

/**
 * Whether an answer to a signed payment proves that no fee was taken: an error
 * status settles nothing, and neither does a success with no settlement or
 * with a charge of 0.
 */
function tookNoFee(response: Response): boolean {
  if (response.status >= 400) return true;
  if (!response.ok) return false;
  const header = response.headers.get('PAYMENT-RESPONSE');
  if (header === null) return true;
  try {
    return decodePaymentResponseHeader(header).extra?.['chargedAmount'] === '0';
  } catch {
    return false;
  }
}

/** A run's fee signed as one `exact` payment. A run has one: it is sent again
 *  as it is, and nothing else is signed for the run. */
interface ExactFee {
  offer: PaymentRequirements;
  headers: Record<string, string>;
  authorization: SignedAuthorization;
  policy: SpendPolicy;
  run: string;
  /** A send of it left this machine. */
  sent: boolean;
  /** The request out now; nothing cuts it once it is sent. */
  flight?: Promise<ExactAnswer>;
  /** Its paid record, being written: `unknown` until an answer confirms it. */
  listing?: Promise<void>;
  /** An answer stopped the run: nothing more is asked. */
  stopped?: true;
}

/** What the signed request of an `exact` fee got: the served run, an answer
 *  that stops it, no answer, or no send at all. */
type ExactAnswer = HttpResponse | 'refused' | 'lost' | 'blocked';

type ExactOffer = NonNullable<ReturnType<typeof exactRunOffer>>;

/** Whether an answer serves a run: a success that is no refusal of it. */
function servesRun(response: HttpResult): response is HttpResponse {
  if (!response.ok || response.status >= 300) return false;
  const body = response.json as { decision?: { action?: unknown } } | null | undefined;
  return body?.decision?.action !== 'no_run';
}

/** The settlement a served answer reports, when it reports a successful one. */
function settlementOf(response: HttpResponse): { transaction: string } | undefined {
  const header = response.header('PAYMENT-RESPONSE');
  if (header === undefined) return undefined;
  try {
    const { success, transaction } = decodePaymentResponseHeader(header);
    return success === true ? { transaction } : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a second 402 asks for the payment already signed. */
const sameTerms = (a: PaymentRequirements, b: PaymentRequirements): boolean =>
  a.network === b.network &&
  a.amount === b.amount &&
  a.asset.toLowerCase() === b.asset.toLowerCase() &&
  a.payTo.toLowerCase() === b.payTo.toLowerCase();

/** A fee went out and no answer serves the run: never "nothing was paid". */
const sentStop = (): RouteSkipped =>
  new RouteSkipped(DEADLINE_AFTER_PAYMENT_SENT, { answered: true });

/** Past an authorization's last usable second: a block's time and a lagging read. */
const TOP_UP_CHAIN_SLACK_MS = 5_000;

/** Whether an answer to a signed deposit leaves it able to land: a settlement
 *  the facilitator still has pending. An answered error otherwise settles
 *  nothing; no answer at all proves nothing either way. */
function mayStillLand(response: Response): boolean {
  const header = response.headers.get('PAYMENT-RESPONSE');
  if (header === null) return false;
  try {
    const settled = decodePaymentResponseHeader(header);
    return !settled.success && reasonCode(settled.errorReason) === 'settlement_pending';
  } catch {
    return false;
  }
}

/** A model lane's deposit the strategy reserved, and how far its paid request got. */
interface Deposit {
  authorizer: SpendAuthorizer;
  reservationId: string | undefined;
  amountAtomic: bigint;
  /** The ledger key its exposure is committed under when it is sent. */
  key: string;
  state: 'signed' | 'sent' | 'settled' | 'refused';
}

/** What the call in progress brings to the SDK's callbacks. */
interface Call {
  /** The tool deposit just signed: who paid it, and how long it stays usable. */
  topUp?: { payer: string; ttlMs: number };
  /** A top-up this call sent that may still land. */
  topUpPending?: boolean;
  host: string;
  /** The router's paid route, which a top-up this call starts goes to. */
  router: string;
  /** The background top-up's `warm` call; ordinary fees defer deposits to it. */
  carrier?: boolean;
  /** When the caller's budget ends; later once the SDK sizes an inline deposit. */
  until: number;
  /** The SDK asked for a deposit on this call, made or deferred. */
  deposit?: boolean;
  /** Its payment was out when its budget ended: it finishes in the background. */
  detached?: boolean;
  /** Its budget ended before anything was paid. */
  expired?: boolean;
  /** What `httpRequest` returned. */
  result?: HttpResult;
  /** Its fee is one `exact` payment from the wallet. */
  exact?: true;
  /** Why a check refused to pay; the wrapper rethrows the error as its own. */
  skipped?: string;
  /** The routing fee the router's 402 quoted, once read. */
  quoted?: bigint;
  /** The fee allowed for this call by its operation quote or job budget. */
  limitAtomic?: bigint;
  /** `limitAtomic` is a fee a person approved: it passes the automatic limits. */
  approved?: true;
  /** The service payments that follow this fee, at their quoted maxima. */
  serviceAtomic?: bigint;
  /** The run this fee belongs to; absent for a paid call with no plan. */
  fee?: RunFee;
  /** A tool call's fee against the limits; a `warm` call has none. */
  count?: FeeCount;
  /** A fee with no plan: the authorization its send counts. */
  held?: FeeHold;
  /** The wallet's USDC, once read. */
  balance?: bigint;
  /** The call's budget was lengthened for a deposit. */
  extended?: boolean;
  /** Whether a request carrying a payment went out. */
  paid: boolean;
  /** A non-warm signed routing payment completed successfully. */
  paidAnswer?: true;
  /** Whether the router answered any request of this call. */
  answered: boolean;
  /** The wallet's channel, once the server asked for a payment. */
  channel?: Channel;
  deposits: Deposit[];
}

/** How a background top-up ended. */
type TopUp =
  /** The router answered `warm`: the channel holds what the next fee needs,
   *  a deposit carried on it or none needed. */
  | { status: 'done' }
  /** The router has no `warm` form: a deposit rides the next paid call. */
  | { status: 'absent' }
  /** Another process on this machine is topping the channel up. */
  | { status: 'elsewhere' }
  /** It was not paid, and why. */
  | { status: 'refused'; skip: RouteSkipped };

/** A call to anything but the configured router's paid route is not paid. */
const NOT_ROUTE = 'not_the_routing_route';

/**
 * The server's refusal of a second payment in flight on one channel. The SDK
 * names it `ErrChannelBusy` but exports it only from its server entry.
 */
const CHANNEL_BUSY_ERROR = 'invalid_batch_settlement_evm_channel_busy';

/** Model services have their own ceiling; the tool router's per-answer choice does not apply. */
function modelOffer(offers: PaymentRequirements[], ceiling: bigint) {
  return offers.find((offer) => BigInt(offer.amount) <= ceiling) ?? offers[0];
}

export class RoutingPayer {
  /** Tool fees are bounded by the caller's quote. Model lanes also have their own limits. */
  private paymentCeiling(): bigint | undefined {
    const lane = this.deps.modelLane;
    const limit = this.call?.limitAtomic;
    if (!lane) return limit;
    if (modelChannelLane(lane.path) !== 'model-routing') return lane.ceilingAtomic;
    const widest =
      lane.ceilingAtomic < MODEL_ROUTING_FEE_CEILING_ATOMIC
        ? lane.ceilingAtomic
        : MODEL_ROUTING_FEE_CEILING_ATOMIC;
    return limit !== undefined && limit < widest ? limit : widest;
  }

  private channel: Channel | null = null;
  private call: Call | null = null;
  /** The call `pay` ran last, for its one diagnostic line. */
  private last: Call | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  /** A detached request still finishing; the next call waits for it. */
  private tail: Promise<void> = Promise.resolve();
  /** A sent payment still settling after its caller returned. Only unsigned requests bypass it. */
  private settling = false;
  /** The one unlock in flight, which every caller and the prewarm await. */
  private unlocking: Promise<EverVerbSigner> | null = null;
  /** Calls waiting on `unlocking` right now (the prewarm is not one). */
  private waiters = 0;
  /** A signer an unlock settled with after every call waiting on it gave up:
   *  the next call signs with it rather than unlocking again (B3). */
  private handoff: EverVerbSigner | null = null;
  /** The last settled unlock's verdict (decision 16). */
  private memo: SignMemo | null = null;
  /** The sign and routing verdicts last reported to `observe`, as status:reason. */
  private reported: { sign?: string; routing?: string } = {};
  /** The background top-up in flight, which a call that meets it waits for. */
  private topping: Promise<TopUp> | null = null;
  /** The last top-up started, settled or not: what a call that deferred its
   *  deposit waits on. */
  private lastTopUp: Promise<TopUp> | null = null;
  /** The last top-up's refusal, which holds the next off until `until`. */
  private failed: {
    skip: RouteSkipped;
    steps: readonly number[];
    count: number;
    until: number;
  } | null = null;
  /** Background work a test or a shutdown can wait out ({@link idle}). */
  private pending: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: RoutingPayerDeps) {}

  /**
   * THE UNLOCK, ahead of any call: `eververb mcp` starts it when it starts, so
   * the first prompt finds a verdict (and usually a signer) waiting. The same
   * single flight as a call's, with no budget; its answer goes to the memo and
   * to `observe`, and nothing else. Never rejects.
   */
  async prewarm(): Promise<void> {
    await this.unlock().catch(() => undefined);
  }

  /**
   * What the last settled unlock said, with no waiting; unknown `not_checked`
   * before any. A definite block is believed only as the pay path believes it
   * (decision 16): within {@link SIGNER_RECHECK_MS}, with no unlock running
   * and nothing it was read from changed. Past that it reads unknown, which
   * gates nothing, and an unlock starts in the background, so a wallet created
   * or repaired mid-session is picked up although no call asks for the fee.
   * The stamp is read in the background too: a change starts the unlock, and
   * the next caller reads its answer.
   */
  signVerdict(): SignVerdict {
    const memo = this.memo;
    if (memo === null) return NOT_CHECKED;
    if (!isDefiniteBlock(memo.verdict)) return memo.verdict;
    if (this.unlocking !== null) return NOT_CHECKED;
    if (this.now() - memo.at >= SIGNER_RECHECK_MS) {
      void this.prewarm();
      return NOT_CHECKED;
    }
    void this.stamp().then((stamp) => {
      if (this.memo === memo && stamp !== memo.stamp) void this.prewarm();
    });
    return memo.verdict;
  }

  /**
   * The paid route for one routing call to the router at `baseUrl`. ONLY
   * THAT ROUTE IS PAID: a URL on any other origin or path is refused before
   * anything is sent, so the routing channel never sees a
   * provider's 402.
   */
  routeFor(
    baseUrl: string,
    limitAtomic?: bigint,
    approved = false,
    serviceAtomic = 0n,
    fee?: RunFee,
  ): DecisionRoute {
    // Only a named fee can be approved: no limit, nothing approved.
    const limits = {
      ...(limitAtomic !== undefined ? { limitAtomic } : {}),
      ...(approved && limitAtomic !== undefined ? { approved: true as const } : {}),
      ...(serviceAtomic > 0n ? { serviceAtomic } : {}),
      ...(fee !== undefined ? { fee } : {}),
    };
    // ONE COUNT FOR A RUN: its caller may send it a second time on this route.
    const runCount = fee === undefined ? undefined : feeCount(fee.run);
    const exactRun = fee !== undefined && !this.deps.modelLane;
    // A run's one `exact` payment, kept for its second send.
    const exact: { fee?: ExactFee } = {};
    const calls: Call[] = [];
    const route = new URL(this.deps.modelLane?.path ?? ROUTE_PAID_PATH, baseUrl);
    return {
      send: async (url, options) => {
        const target = new URL(url);
        if (
          target.origin !== route.origin ||
          target.pathname !== route.pathname ||
          (this.deps.modelLane && route.origin !== new URL(this.deps.modelLane.origin).origin)
        ) {
          throw new RouteSkipped(NOT_ROUTE);
        }
        // The caller's budget starts now, not when this call's turn comes.
        const sent = this.now();
        const until = sent + options.timeoutMs;
        let firstChallenge: Response | undefined;
        const earlier = exact.fee;
        if (earlier !== undefined) {
          if (earlier.stopped) throw sentStop();
          // The next request starts only after the one still out has ended.
          if (earlier.flight !== undefined) {
            const answer = await this.within(earlier.flight, until);
            if (answer === undefined || answer === 'refused') throw sentStop();
          }
        }
        if (this.topping !== null || this.settling || exactRun) {
          // ONLY THE UNSIGNED REQUEST MAY PASS A TOP-UP. It cannot touch the
          // SDK, signer or this.call: that shared state belongs to the queued
          // payment still settling. A free answer needs none of that state.
          // A run always asks this way: an `exact` fee waits for no turn.
          const call: Call = {
            host: target.host,
            router: url,
            until,
            paid: false,
            answered: false,
            deposits: [],
          };
          calls.push(call);
          let headers: Headers | undefined;
          const base = options.fetchImpl ?? this.deps.fetchImpl ?? fetch;
          const response = (call.result = await httpRequest(url, {
            ...options,
            timeoutMs: Math.max(0, until - this.now()),
            fetchImpl: async (input, init) => {
              const answer = await base(input, init);
              call.answered = true;
              headers = new Headers(answer.headers);
              return answer;
            },
          }));
          if (!response.ok || response.status >= 500) {
            this.note(PAYMENT_FAILED, call, sent);
            this.reportRouting(PAYMENT_FAILED);
            if (earlier?.sent) throw sentStop();
            throw new RouteSkipped(PAYMENT_FAILED, {
              answered: call.answered,
              ...(!response.ok && !call.answered && isUnreachable(response)
                ? { unreached: response }
                : {}),
            });
          }
          if (response.status !== 402) {
            if (earlier?.sent && !servesRun(response)) {
              earlier.stopped = true;
              throw sentStop();
            }
            return response;
          }
          if (exactRun) {
            const offered = exactRunOffer(headers?.get('payment-required'));
            const signed = earlier?.offer;
            // A fee of this run that may have gone out from the channel: no
            // second payment is signed for the run.
            const batch = chosenOffer(offersFromHeader(headers?.get('payment-required')));
            if (signed === undefined && runCount!.counted && !batch) throw sentStop();
            if (signed !== undefined && !(offered && sameTerms(offered.offer, signed))) {
              if (!earlier!.sent) throw new RouteSkipped(PAYMENT_FAILED, { answered: true });
              earlier!.stopped = true;
              throw sentStop();
            }
            if (offered !== undefined) {
              Object.assign(call, { ...limits, count: runCount! });
              return this.payExact(exact, offered, call, url, options, sent);
            }
          }
          // No top-up can make a payment this client cannot, so none is waited for.
          if (
            !this.deps.modelLane &&
            !chosenOffer(offersFromHeader(headers?.get('payment-required')))
          ) {
            this.note(PAYMENT_UNSUPPORTED, call, sent);
            this.reportRouting(PAYMENT_UNSUPPORTED);
            throw new RouteSkipped(PAYMENT_UNSUPPORTED, { answered: true });
          }
          // Its bounded body and exact headers become the SDK's first answer
          // after the top-up, without asking or charging this prompt twice.
          firstChallenge = new Response(response.text, { status: 402, headers });
        }
        const held: FeeHold = {};
        const counted = { ...limits, count: runCount ?? feeCount(randomUUID()), held };
        const once = () =>
          this.turn(
            () => {
              const first = firstChallenge;
              firstChallenge = undefined;
              return this.noted(sent, () =>
                this.pay(url, options, until, calls, false, first, counted),
              );
            },
            until,
            sent,
          );
        // ONLY THE PAYMENT RETRY WAITS for the top-up inside its budget. A
        // router answer that needs no payment has already returned above.
        if (
          this.topping !== null &&
          (await this.waitForTopUp(this.topping, until, sent)) === null
        ) {
          throw new RouteSkipped(TOPPING_UP, {
            ...(firstChallenge !== undefined ? { answered: true } : {}),
          });
        }
        const attempt = async () => {
          try {
            return await once();
          } catch (err) {
            // ITS OWN SDK ASKED FOR A DEPOSIT, which only the top-up makes: once
            // that lands, the call is made once more, as a voucher. The top-up's
            // refusal is this call's reason too (a low wallet, a failed payment;
            // contention or an unavailable router, no fault), as a skip of its
            // own: never the top-up's transport failure, since this call reached
            // the router (its 402 asked for the deposit), which each skip says.
            // A payment still out is on its way, and stays deferred.
            const flight = this.lastTopUp;
            if (!(err instanceof RouteSkipped) || err.why !== DEPOSIT_DEFERRED || flight === null) {
              throw err;
            }
            const answered = { answered: err.answered };
            const outcome = await this.waitForTopUp(flight, until, sent);
            if (outcome === null) throw new RouteSkipped(TOPPING_UP, answered);
            if (outcome.status === 'refused' && outcome.skip.why !== DEADLINE_AFTER_PAYMENT_SENT) {
              const { quotedAtomic } = outcome.skip;
              throw new RouteSkipped(outcome.skip.why, {
                ...answered,
                ...(quotedAtomic !== undefined ? { quotedAtomic } : {}),
              });
            }
            if (outcome.status !== 'done' && outcome.status !== 'absent') throw err;
            return await once();
          }
        };
        try {
          return await attempt();
        } finally {
          // A fee authorized and never sent is free again. Sending it consumed the hold.
          await held.hold?.authorizer
            .release(held.hold.reservationId)
            .catch((err: unknown) => this.ledgerWarn(err));
        }
      },
      refill: () => {
        const last = [...calls].reverse().find((call) => call.paidAnswer === true);
        // A call that funded its own shortfall starts no second deposit.
        if (last !== undefined && last.deposit !== true) this.track(this.refillIfLow(last));
      },
      paid: () => calls.at(-1)?.paidAnswer === true,
      listed: () => exact.fee?.listing !== undefined,
      // A direct payment waits in no turn, so it is waited for by itself.
      landed: () => Promise.allSettled([this.tail, exact.fee?.flight]).then(() => undefined),
      authorized: () => {
        const last = calls.at(-1);
        return last?.paid === true ? (last.quoted ?? 0n) : 0n;
      },
    };
  }

  /**
   * THE SESSION'S FIRST TOP-UP. `eververb mcp` calls this as it starts, after
   * the prewarm, so a new channel, or one that cannot cover the next fee, is
   * funded before the first prompt needs it. The channel is read from the
   * SDK's own files, with no request. The fixed routing quote is the low-credit
   * threshold; a dear answer funds its own larger shortfall inline. Never rejects.
   */
  async topUpIfLow(baseUrl: string): Promise<void> {
    if (this.deps.modelLane) return;
    await this.unlocking?.catch(() => undefined);
    const memo = this.memo;
    if (memo?.verdict.status !== 'ready' || memo.address === undefined) return;
    const credit = await channelCredit(this.deps.dataDir, memo.address).catch(() => null);
    if (credit === null || credit >= LEGACY_ROUTING_QUOTE_ATOMIC) return;
    // A refund took the money back: it stays back until a paid call.
    if (await refundedSinceLastFee(this.deps.dataDir, memo.address).catch(() => false)) return;
    await this.topUpWhenDue(new URL(ROUTE_PAID_PATH, baseUrl).toString(), memo.address);
  }

  /** Resolves once no top-up is in flight or about to start, and no payment
   *  is still finishing in the background: for `eververb mcp`'s exit and the
   *  tests, anything that must not end the process mid-deposit. */
  async idle(): Promise<void> {
    for (;;) {
      const pending = this.pending;
      await pending;
      await this.topping;
      await this.tail;
      if (pending === this.pending && this.topping === null) return;
    }
  }

  private get timers(): Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'> {
    return this.deps.timers ?? globalThis;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private warn(line: string): void {
    (this.deps.warn ?? ((l: string) => process.stderr.write(`${l}\n`)))(
      `eververb mcp: routing fee: ${line}`,
    );
  }

  /** Calls inside one process take turns on its channel, a detached
   *  request's tail included, so none starts from a stale channel. A queued
   *  call gives up at its own deadline (`busy`) rather than wait out the
   *  call ahead of it, and then never starts. The deadline covers the wait
   *  only: once a call runs, its own budget applies. */
  private turn<T>(run: () => Promise<T>, until: number, sent: number, carrier = false): Promise<T> {
    let gaveUp = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const go = () => {
      if (gaveUp) return Promise.reject(new RouteSkipped('busy'));
      // Its turn came: from here its own budget, which a deposit lengthens, applies.
      this.timers.clearTimeout(timer);
      return run();
    };
    const next = this.queue.then(go, go);
    this.queue = next.catch(() => undefined).then(() => this.tail);
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = this.timers.setTimeout(
        () => {
          gaveUp = true;
          // It never ran, so `noted` cannot say it: its one line is here.
          this.note('busy', null, sent, undefined, carrier);
          reject(new RouteSkipped('busy'));
        },
        Math.max(0, until - this.now()),
      );
    });
    return Promise.race([next, deadline]).finally(() => this.timers.clearTimeout(timer));
  }

  /** One stderr line for a call the paid path did not answer; a detached
   *  one says it when its request ends. `carrier`: the top-up's own call. */
  private async noted(
    sent: number,
    run: () => Promise<HttpResult>,
    carrier = false,
  ): Promise<HttpResult> {
    this.last = null;
    try {
      return await run();
    } catch (err) {
      // Set by `run`, which the narrowing above cannot see.
      const call = this.last as Call | null;
      if (err instanceof RouteSkipped && call?.detached !== true) {
        this.note(err.why, call, sent, undefined, carrier);
      }
      if (err instanceof RouteSkipped) this.reportRouting(err.why);
      throw err;
    }
  }

  private note(why: string, call: Call | null, sent: number, late?: string, carrier = false): void {
    const result = call?.result;
    const cause =
      late ??
      (call === null
        ? 'queued'
        : call.skipped !== undefined
          ? 'refused'
          : result === undefined
            ? 'none'
            : result.ok
              ? `http ${result.status}`
              : call.expired === true
                ? 'timeout'
                : result.kind);
    const stage =
      call === null
        ? 'queue'
        : call.exact === true
          ? 'exact'
          : call.paid
            ? call.deposit === true
              ? 'deposit'
              : 'voucher'
            : result?.ok === true
              ? 'answer'
              : 'challenge';
    const what = carrier || call?.carrier === true ? `top-up ${why}` : why;
    this.warn(`${what} (cause ${cause}, ${this.now() - sent}ms, stage ${stage})`);
  }

  /**
   * THE DEADLINE CUTS NOTHING ALREADY PAID. Before a payment goes out, the
   * call's budget aborts it as always. Once one is out, aborting would lose
   * the answer that records it (the SDK's channel and the ledger) while the
   * server settles it anyway, so the call returns at its deadline and the
   * request runs on here, up to {@link DETACHED_CEILING_MS}; the next call
   * waits for it. `httpRequest`'s own timeout is the outer bound.
   */
  private detachable(call: Call, sent: number, run: typeof fetch): typeof fetch {
    return (input, init) => {
      const caller = init?.signal ?? undefined;
      const own = new AbortController();
      const work = run(input, { ...init, signal: own.signal });
      return new Promise<Response>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const settle = () => {
          this.timers.clearTimeout(timer);
          caller?.removeEventListener('abort', onAbort);
        };
        const stop = (reason: unknown) => {
          settle();
          if (!call.paid) return own.abort(reason);
          call.detached = true;
          this.settling = true;
          this.tail = this.finishDetached(call, sent, work, own);
          reject(reason);
        };
        const onAbort = () => stop(caller?.reason);
        // The call's own budget, which a deposit lengthens while it runs.
        const check = () => {
          const left = call.until - this.now();
          if (left > 0) timer = this.timers.setTimeout(check, left);
          else {
            call.expired = true;
            stop(new DOMException('The routing call ran out of time.', 'TimeoutError'));
          }
        };
        check();
        if (caller?.aborted === true) onAbort();
        else caller?.addEventListener('abort', onAbort);
        work.then(
          (response) => {
            settle();
            // A detached request's answer is drained by `finishDetached`, so
            // its body is left unlocked.
            resolve(call.detached === true ? response : bounded(response, caller, own));
          },
          (err: unknown) => {
            settle();
            reject(err);
          },
        );
      });
    };
  }

  /** The detached request's end: its answer read and dropped, its one line. */
  private async finishDetached(
    call: Call,
    sent: number,
    work: Promise<Response>,
    own: AbortController,
  ): Promise<void> {
    const ceiling = this.timers.setTimeout(() => own.abort(), DETACHED_CEILING_MS);
    ceiling.unref?.();
    try {
      const response = await work;
      await response.arrayBuffer().catch(() => undefined);
      const why = response.ok ? DEADLINE_AFTER_PAYMENT_SENT : PAYMENT_FAILED;
      this.note(why, call, sent, `late http ${response.status}`);
    } catch {
      this.note(PAYMENT_FAILED, call, sent, own.signal.aborted ? 'late ceiling' : 'late network');
    } finally {
      this.timers.clearTimeout(ceiling);
      this.settling = false;
    }
  }

  /**
   * ONE PAID CALL on the wallet's channel, inside the caller's budget. The
   * server's 402 becomes the stock wrapper's first answer, so asking before
   * the unlock adds no round trip.
   */
  private async pay(
    url: string,
    options: HttpRequestOptions,
    until: number,
    calls: Call[],
    carrier = false,
    firstChallenge?: Response,
    limits: Pick<
      Call,
      'limitAtomic' | 'approved' | 'serviceAtomic' | 'fee' | 'count' | 'held'
    > = {},
  ): Promise<HttpResult> {
    if (until - this.now() <= 0) throw new RouteSkipped('busy');
    const call: Call = {
      host: new URL(url).host,
      router: url,
      ...(carrier ? { carrier } : {}),
      until,
      paid: false,
      answered: false,
      deposits: [],
      ...limits,
    };
    // The route's own record, which `paid` and `refill` read once the call ends.
    calls.push(call);
    const base = options.fetchImpl ?? this.deps.fetchImpl ?? fetch;
    const hookBody = options.jsonBody;
    const refreshHookBudget = (request: Request): Request => {
      if (hookBody === null || typeof hookBody !== 'object' || !('budgetMs' in hookBody)) {
        return request;
      }
      // The payer may have waited in its queue, for the 402, and for wallet
      // work. A deposit can also extend this deadline before the paid send.
      return new Request(request, {
        body: JSON.stringify({
          ...hookBody,
          budgetMs: Math.min(5_000, Math.max(0, call.until - this.now())),
        }),
      });
    };
    const askFirst: typeof fetch = async (input, init) => {
      const request = refreshHookBudget(new Request(input, init));
      // Every send below gets the caller's budget signal itself. A signal that
      // only follows it through copied Requests stops following once a copy is
      // garbage collected, and the call then outlives the hook's budget.
      const signal = init?.signal ?? request.signal;
      let asked: Response | undefined = firstChallenge ?? (await base(request.clone(), { signal }));
      firstChallenge = undefined;
      call.answered = true;
      if (asked.status !== 402) return asked;
      let policy: SpendPolicy;
      try {
        // Even a voucher against existing credit must pass the current fee
        // checks before unlocking. A free response never reaches this point.
        const offers = offersFromHeader(asked.headers.get('payment-required'));
        const lane = this.deps.modelLane;
        const offer =
          lane && modelChannelLane(lane.path) === 'model-inference'
            ? modelOffer(offers, lane.ceilingAtomic)
            : chosenOffer(offers);
        if (!offer) throw new RouteSkipped(lane ? PAYMENT_FAILED : PAYMENT_UNSUPPORTED);
        const quoted = BigInt(offer.amount);
        call.quoted = quoted;
        const limit = this.paymentCeiling();
        if (limit !== undefined && quoted > limit) throw new RouteSkipped(FEE_ABOVE_CEILING);
        policy = await this.deps.policy();
        // A tool's fee with no plan and no yes meets both limits here, before
        // the unlock. A run's plan or a person already passed them, a `warm`
        // call is charged nothing, and a model lane counts its deposits.
        const planned = call.fee !== undefined || call.approved === true || call.carrier === true;
        if (lane || planned) {
          const refused = feeRefusal(
            policy,
            call.host,
            quoted,
            call.approved === true || (!lane && planned),
          );
          if (refused !== null) throw new RouteSkipped(refused);
        } else await this.holdFee(call, policy, quoted);
        call.channel = this.channelFor(await this.signer(call));
        if (!lane && call.serviceAtomic !== undefined) await this.checkWallet(call, quoted);
        // Paid calls are serialized. Refresh the cached client's atomic cap
        // even when the wallet is unchanged. A tool's quote is above the
        // per-call limit only where a plan or a person let it through.
        const automatic = policy.maxAutoSpendAtomic;
        const cap = lane
          ? modelChannelLane(lane.path) === 'model-inference'
            ? 1_000_000n
            : MODEL_ROUTING_FEE_CEILING_ATOMIC
          : quoted > automatic
            ? quoted
            : automatic;
        call.channel.client.setSpendControls({
          allowedAssets: [
            { network: offer.network, asset: offer.asset, maxAmountPerPayment: cap.toString() },
          ],
        });
        if (until - this.now() <= 0) throw new RouteSkipped('busy');
      } catch (err) {
        if (err instanceof RouteSkipped) call.skipped = err.why;
        throw err;
      }
      const watched: typeof fetch = async (input, init) => {
        const request = refreshHookBudget(new Request(input, init));
        const paying = request.headers.has('PAYMENT-SIGNATURE') && !signal.aborted;
        if (!paying && asked !== undefined) {
          const first = asked;
          asked = undefined;
          return first;
        }
        const deposit = paying ? call.deposits.find((d) => d.state === 'signed') : undefined;
        const count = paying && !this.deps.modelLane ? call.count : undefined;
        const topUp = paying ? call.topUp : undefined;
        if (paying) call.topUp = undefined;
        const previouslyPaid = call.paid;
        if (paying) call.paid = true;
        // FAIL CLOSED: a fee, or a model lane's deposit, counts from the moment
        // it is sent, so a lost answer or a process killed mid-call leaves it
        // counted. A ledger that cannot take the write stops the request.
        if (deposit !== undefined) await this.commitDeposit(deposit);
        if (count !== undefined && !count.counted) {
          try {
            await this.countFee(call, count, policy);
          } catch (error) {
            call.paid = previouslyPaid;
            this.ledgerWarn(error);
            throw error;
          }
        }
        // WRITTEN BEFORE IT LEAVES, so a lost answer or a killed process is
        // still remembered.
        if (topUp !== undefined) {
          await claimRouterMemo(this.deps.dataDir, 'top-up-sent', call.router, {
            now: this.now(),
            ttlMs: topUp.ttlMs,
            scope: topUp.payer,
          });
          call.topUpPending = true;
        }
        const settled = async () => {
          if (topUp === undefined) return;
          call.topUpPending = false;
          await clearRouterMemo(this.deps.dataDir, 'top-up-sent', call.router, topUp.payer);
        };
        let response: Response;
        try {
          response = await base(request, { signal });
        } catch (error) {
          // A local refusal proves this leg never entered network fetch. Earlier
          // paid legs and failures from the network itself retain their exposure.
          if (error instanceof LocalSendBlocked) {
            call.paid = previouslyPaid;
            await settled();
            if (deposit !== undefined) await this.releaseDeposit(deposit);
            if (count !== undefined) await this.uncountFee(count);
          } else if (count !== undefined) count.kept = true;
          throw error;
        }
        // Only an answered error proves it did not settle: the server settles
        // nothing on a 4xx or 5xx.
        if (!mayStillLand(response)) await settled();
        if (deposit !== undefined && response.status >= 400) await this.releaseDeposit(deposit);
        else if (deposit !== undefined) deposit.state = 'settled';
        if (count !== undefined && tookNoFee(response)) await this.uncountFee(count);
        else if (count !== undefined) count.kept = true;
        return response;
      };
      return wrapFetchWithPayment(watched, call.channel.http)(request);
    };
    this.call = call;
    this.last = call;
    let response: HttpResult;
    try {
      response = call.result = await httpRequest(url, {
        ...options,
        // The outer bound: a deposit's budget, which a call without one never reaches.
        timeoutMs: until + DEPOSIT_EXTRA_MS - this.now(),
        fetchImpl: this.detachable(call, until - options.timeoutMs, askFirst),
      });
    } finally {
      this.call = null;
      await this.settleDeposits(call);
    }
    // A skip after the router answered says so: it is reachable.
    const answered = { answered: call.answered };
    if (call.skipped !== undefined) {
      throw new RouteSkipped(call.skipped, {
        ...answered,
        ...(call.quoted !== undefined ? { quotedAtomic: call.quoted } : {}),
      });
    }
    // The router could not be reached: the call ends as that transport
    // failure, which starts the backoff. A timeout or a reset socket is
    // skipped below, as any other unanswered call is.
    if (!response.ok && !call.answered && isUnreachable(response)) {
      throw new RouteSkipped(PAYMENT_FAILED, { unreached: response });
    }
    // No answer, a failed payment or a server error: the call is skipped.
    if (!response.ok) {
      // A payment went out and the call's time ended before its answer did,
      // detached or with the body still arriving: no fault, it was charged.
      const late = call.detached === true || (call.paid && response.kind === 'timeout');
      const why = call.topUpPending === true ? TOP_UP_PENDING : PAYMENT_FAILED;
      throw new RouteSkipped(late ? DEADLINE_AFTER_PAYMENT_SENT : why, {
        ...answered,
        ...(call.paid ? { sent: true } : {}),
      });
    }
    // Another session's call was in flight on the channel (nothing was
    // charged), or the facilitator found the wallet below the deposit: the
    // call is skipped. Any other refusal is a failed payment.
    // A TOP-UP THAT MAY STILL LAND is money that may have left.
    if (response.status === 402 && call.topUpPending === true) {
      throw new RouteSkipped(TOP_UP_PENDING, { ...answered, sent: true });
    }
    if (response.status === 402) {
      const error = call.channel === undefined ? undefined : paymentError(call.channel, response);
      throw new RouteSkipped(
        error === CHANNEL_BUSY_ERROR
          ? CHANNEL_BUSY
          : paymentShortOfFunds(response)
            ? 'wallet_low'
            : PAYMENT_FAILED,
        answered,
      );
    }
    if (response.status >= 500) throw new RouteSkipped(PAYMENT_FAILED, answered);
    // A fee paid and answered: routing works, whatever was said before.
    if (call.paid && response.status < 400) {
      this.report({ routing: { status: 'ready', at: this.now() } });
      if (!carrier) {
        if (response.status >= 200 && response.status < 300) call.paidAnswer = true;
        this.track(this.afterPaid(call));
      }
    }
    return response;
  }

  /**
   * A RUN'S FEE AS ONE `exact` PAYMENT FROM THE WALLET, outside the channel's
   * queue. It is counted before it is sent, and the run signs once: a second
   * send carries the same headers.
   */
  private async payExact(
    run: { fee?: ExactFee },
    offered: ExactOffer,
    call: Call,
    url: string,
    options: HttpRequestOptions,
    sent: number,
  ): Promise<HttpResult> {
    call.exact = true;
    call.quoted = BigInt(offered.offer.amount);
    try {
      run.fee ??= await this.signExact(call, offered);
      return await this.sendExact(run.fee, call, url, options);
    } catch (err) {
      if (!(err instanceof RouteSkipped)) {
        this.warn(err instanceof Error ? err.message : String(err));
      }
      const skip =
        err instanceof RouteSkipped ? err : new RouteSkipped(PAYMENT_FAILED, { answered: true });
      this.note(skip.why, call, sent);
      this.reportRouting(skip.why);
      throw skip;
    }
  }

  /** The checks of an `exact` fee, then its one signature. */
  private async signExact(call: Call, { required, offer }: ExactOffer): Promise<ExactFee> {
    const quoted = call.quoted!;
    const refused = (why: string) =>
      new RouteSkipped(why, { answered: true, quotedAtomic: quoted });
    if (call.limitAtomic !== undefined && quoted > call.limitAtomic) {
      throw refused(FEE_ABOVE_CEILING);
    }
    // The run's plan or a person passed both limits, so only the wallet is left.
    const policy = await this.deps.policy();
    const signer = await this.unlockedSigner(call.until);
    // The fee leaves the wallet now, so a balance nobody could read stops it.
    const balance = await this.readBalance(call, signer.address);
    if (balance === null) throw refused('balance_unreadable');
    if (balance < quoted + (call.serviceAtomic ?? 0n)) throw refused('wallet_low');
    const built = await buildExactPayment(required, signer, offer);
    if (built.authorization === undefined) throw refused(PAYMENT_FAILED);
    return {
      offer,
      headers: built.headers,
      authorization: built.authorization,
      policy,
      run: call.fee!.run,
      sent: false,
    };
  }

  /**
   * THE SIGNED REQUEST. Once sent it is never cut: the call returns at its
   * deadline and the request runs on, up to {@link DETACHED_CEILING_MS} more.
   * No status of it proves that nothing was charged, since a settlement can
   * fail in the report and still land, so only a request that never left
   * gives the count back.
   */
  private async sendExact(
    fee: ExactFee,
    call: Call,
    url: string,
    options: HttpRequestOptions,
  ): Promise<HttpResult> {
    const stop = (unsent: string) =>
      fee.sent ? sentStop() : new RouteSkipped(unsent, { answered: true });
    if (call.until - this.now() <= 0) throw stop('busy');
    const count = call.count!;
    if (!count.counted) {
      try {
        await this.countFee(call, count, fee.policy);
      } catch (error) {
        this.ledgerWarn(error);
        throw stop(PAYMENT_FAILED);
      }
    }
    call.paid = true;
    // Listed before it is sent, so a process stopped here still has a record
    // that reconcile can find.
    await this.listFee(fee, url, options);
    // The router waits for one transaction on Base before it answers.
    this.extend(call);
    const base = options.fetchImpl ?? this.deps.fetchImpl ?? fetch;
    const sentBefore = fee.sent;
    fee.sent = true;
    let blocked = false;
    const flight = httpRequest(url, {
      ...options,
      headers: { ...options.headers, ...fee.headers },
      blockRedirects: true,
      timeoutMs: call.until - this.now() + DETACHED_CEILING_MS,
      fetchImpl: async (input, init) => {
        try {
          return await base(input, init);
        } catch (error) {
          blocked = error instanceof LocalSendBlocked;
          throw error;
        }
      },
    }).then(async (response): Promise<ExactAnswer> => {
      if (blocked) {
        fee.sent = sentBefore;
        if (!sentBefore) {
          await dropPaidRecord(this.deps.dataDir, fee.authorization.nonce);
          delete fee.listing;
        }
        await this.uncountFee(count);
        return 'blocked';
      }
      count.kept = true;
      if (!response.ok && response.kind !== 'blocked-redirect') return 'lost';
      if (!servesRun(response)) {
        fee.stopped = true;
        return 'refused';
      }
      const txHash = settlementOf(response)?.transaction || undefined;
      if (txHash !== undefined) {
        await updatePaidRecord(this.deps.dataDir, fee.authorization.nonce, { txHash });
      }
      return response;
    });
    fee.flight = flight;
    this.track(flight);
    const answer = await this.within(flight, call.until);
    if (answer === undefined) {
      call.expired = true;
      throw sentStop();
    }
    if (typeof answer === 'string') throw stop(PAYMENT_FAILED);
    call.result = answer;
    call.paidAnswer = true;
    this.report({ routing: { status: 'ready', at: this.now() } });
    return answer;
  }

  /**
   * ONE PAID RECORD FOR A FEE PAID FROM THE WALLET, which no channel file
   * holds: `unknown` until an answer names the transaction, or until
   * `eververb payments reconcile` asks the chain. It holds no signature.
   */
  private listFee(fee: ExactFee, url: string, options: HttpRequestOptions): Promise<void> {
    const operation = (options.jsonBody as { operation?: unknown } | undefined)?.operation;
    return (fee.listing ??= appendPaidRecord(this.deps.dataDir, {
      version: 1,
      ts: new Date(this.now()).toISOString(),
      capabilityId: 'routing-fee',
      provider: 'EverVerb',
      label: 'Routing fee',
      url,
      sent: recordedSent(typeof operation === 'string' ? operation : ''),
      amountAtomic: fee.offer.amount,
      settlement: 'unknown',
      savedFiles: [],
      payer: fee.authorization.from,
      authorization: fee.authorization,
      routingFee: { run: fee.run },
    }));
  }

  /** `work`, or undefined once `until` passes; the work runs on. */
  private async within<T>(work: Promise<T>, until: number): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<undefined>((resolve) => {
      timer = this.timers.setTimeout(() => resolve(undefined), Math.max(0, until - this.now()));
    });
    try {
      return await Promise.race([work, deadline]);
    } finally {
      this.timers.clearTimeout(timer);
    }
  }

  /** A FEE WITH NO PLAN is one automatic payment to the router, reserved
   *  under the ledger lock before anything is signed. */
  private async holdFee(call: Call, policy: SpendPolicy, quoted: bigint): Promise<void> {
    const held = call.held;
    const earlier = held?.hold;
    if (earlier !== undefined) {
      // An attempt of this call already holds the room. The rules saved now
      // still apply to it.
      if (earlier.amountAtomic === quoted) {
        const refused = feeRefusal(policy, call.host, quoted);
        if (refused !== null) this.refuse(refused);
        return;
      }
      await earlier.authorizer.release(earlier.reservationId);
      delete held!.hold;
    }
    const authorizer = this.deps.authorizer(policy);
    const auth = await authorizer.authorize({
      mode: 'automatic',
      amountAtomic: quoted,
      creator: call.host,
    });
    if (auth.decision !== 'allow') {
      await authorizer.release(auth.reservationId);
      this.refuse(refusedWhy(auth.reason));
    }
    if (held !== undefined) {
      held.hold = { authorizer, reservationId: auth.reservationId, amountAtomic: quoted };
    }
  }

  /** The quoted fee, counted as it is sent: it replaces the hold made for it,
   *  and is recorded even where that hold has expired. */
  private async countFee(call: Call, count: FeeCount, policy: SpendPolicy): Promise<void> {
    const hold = call.held?.hold;
    const authorizer = hold?.authorizer ?? this.deps.authorizer(policy);
    await authorizer.commit(call.fee?.reservationId ?? hold?.reservationId, call.quoted!, {
      exposureAtomic: call.quoted!,
      mode: call.approved === true ? 'manual' : 'automatic',
      nonce: count.key,
    });
    if (call.held !== undefined) delete call.held.hold;
    count.counted = true;
  }

  /** Take back a fee an answer proved was not taken, unless an earlier send of
   *  it was charged or got no answer: this answer says nothing about that one. */
  private async uncountFee(count: FeeCount): Promise<void> {
    if (!count.counted || count.kept) return;
    const released = await releaseUnchargedExposure(this.deps.dataDir, count.key, {
      now: () => this.now(),
    });
    if (released === null) this.ledgerWarn(new Error('the refused fee stays counted'));
    else count.counted = false;
  }

  /**
   * ONE WALLET CHECK BEFORE THE FEE of a run with a service to pay: the wallet
   * must cover the services and what the routing channel cannot cover of the
   * fee, or nothing is signed. The read is the one a deposit needs. A read that
   * fails stops only a call that needs that deposit: a broken RPC must not stop
   * every run.
   */
  private async checkWallet(call: Call, quoted: bigint): Promise<void> {
    const payer = call.channel!.payer;
    const credit = await channelCredit(this.deps.dataDir, payer).catch(() => 0n);
    const short = quoted > credit ? quoted - credit : 0n;
    if (short > 0n) this.extend(call);
    const balance = await this.readBalance(call, payer);
    if (balance === null) {
      if (short > 0n) this.refuse('balance_unreadable');
      return;
    }
    if (balance < call.serviceAtomic! + short) this.refuse('wallet_low');
    call.balance = balance;
  }

  /** AN INLINE DEPOSIT GETS THE LONGER BUDGET, once per call. */
  private extend(call: Call): void {
    if (call.carrier === true || call.extended === true) return;
    call.extended = true;
    call.until += DEPOSIT_EXTRA_MS;
  }

  /**
   * EACH RESERVED DEPOSIT OF A MODEL LANE ENDS IN THE LEDGER. It is committed as it is sent,
   * so a lost answer leaves it counted whether or not it landed (an over-count
   * of a few cents, never an under-count), and the SDK resyncs the channel on
   * the next call. An answered 4xx or 5xx or a local refusal before fetch gives
   * exactly that exposure back. A deposit left uncommitted releases its
   * reservation (`settleDeposits`).
   */
  private async commitDeposit(d: Deposit): Promise<void> {
    // A ledger that cannot take the write stops the request: it is not sent.
    await d.authorizer.commit(d.reservationId, d.amountAtomic, { nonce: d.key });
    d.state = 'sent';
  }

  private async releaseDeposit(d: Deposit): Promise<void> {
    d.state = 'refused';
    const released = await releaseUnchargedExposure(this.deps.dataDir, d.key, {
      now: () => this.now(),
    });
    if (released === null) this.ledgerWarn(new Error('the refused deposit stays counted'));
  }

  private async settleDeposits(call: Call): Promise<void> {
    for (const d of call.deposits.filter((x) => x.state === 'signed')) {
      await d.authorizer.release(d.reservationId).catch((err: unknown) => this.ledgerWarn(err));
    }
  }

  private ledgerWarn(err: unknown): void {
    this.warn(`spend ledger: ${err instanceof Error ? err.message : String(err)}`);
  }

  /** Refuse to pay this call: nothing is signed, and the call is not made. */
  private refuse(why: string): never {
    if (this.call !== null) this.call.skipped = why;
    throw new RouteSkipped(why);
  }

  /**
   * A ROUTING CALL'S DEPOSIT, NOT MADE: the top-up starts in its place, and
   * the call skips with `deposit_deferred` for `send` to wait out. While a
   * refused top-up holds the next off, its refusal (a low wallet, with its
   * balance, or a failed payment) is the call's own reason, which the hook
   * says once per session, and nothing is sent for it.
   */
  private deferral(call: Call): never {
    const failed = this.backedOff();
    if (failed !== null) {
      // A refusal said again names the fee it was quoted.
      if (failed.quotedAtomic !== undefined) call.quoted = failed.quotedAtomic;
      this.refuse(failed.why);
    }
    void this.topUp(call.router, this.channel!.payer);
    this.refuse(DEPOSIT_DEFERRED);
  }

  /** Whether the router at `router` is known to have no `warm` form. */
  private async warmAbsent(router: string): Promise<boolean> {
    if (this.deps.modelLane) return true;
    return (await readRouterMemo(this.deps.dataDir, 'warm-absent', router, this.now())) !== null;
  }

  /** `payer`'s top-up, unless one is in flight, a refused one holds it off,
   *  the router has no `warm` form (the next paid call deposits instead), or a
   *  spend limit of 0 stops automatic money from moving. */
  private async topUpWhenDue(router: string, payer: string): Promise<void> {
    if (this.topping !== null || this.backedOff() !== null) return;
    const policy = await this.deps.policy().catch(() => null);
    if (policy === null || zeroLimit(policy)) return;
    if (await this.warmAbsent(router)) return;
    await this.topUp(router, payer);
  }

  /** The one top-up in flight, joined or started. Never rejects. */
  private topUp(router: string, payer: string): Promise<TopUp> {
    if (this.topping !== null) return this.topping;
    const flight: Promise<TopUp> = this.runTopUp(router, payer)
      .catch(() => this.refusedTopUp(new RouteSkipped(PAYMENT_FAILED)))
      .finally(() => {
        if (this.topping === flight) this.topping = null;
      });
    this.topping = this.lastTopUp = flight;
    this.track(flight);
    return flight;
  }

  /**
   * THE BACKGROUND TOP-UP: one `warm` call to the paid route, through the
   * same turns, payment checks and detach as any call, on its
   * own {@link TOP_UP_TIMEOUT_MS}. The stock SDK adds the deposit the channel
   * needs to it ({@link deposit} sizes it), and the server answers in code and
   * charges $0. ONE PROCESS ON THIS MACHINE TOPS UP A WALLET'S CHANNEL AT A
   * TIME: it claims the wallet's `topping-up` memo and holds it until a
   * deposit still out at the budget has its answer. The SDK reads the channel
   * file as it builds the payment, after the claim, so a top-up another
   * process just made is in it and is not made twice.
   * A refusal prints its one routing-fee line and backs the next off
   * ({@link TOP_UP_BACKOFF_MS}). A router that answers with
   * anything but the `warm` answer has no form, and the `warm-absent` memo
   * says so for {@link WARM_ABSENT_MS}.
   */
  private async runTopUp(router: string, payer: string): Promise<TopUp> {
    const { dataDir } = this.deps;
    const scope = payer.toLowerCase();
    const token = await claimRouterMemo(dataDir, 'topping-up', router, {
      now: this.now(),
      ttlMs: TOPPING_UP_MEMO_MS,
      scope,
    });
    if (token === null) return { status: 'elsewhere' };
    let landing: Promise<void> | null = null;
    try {
      const calls: Call[] = [];
      const sent = this.now();
      const until = sent + TOP_UP_TIMEOUT_MS;
      const options: HttpRequestOptions = {
        method: 'POST',
        timeoutMs: TOP_UP_TIMEOUT_MS,
        blockRedirects: true,
        jsonBody: buildWarmBody({
          accepts: acceptsFor(false),
          harness: this.deps.harness ?? 'claude',
        }),
      };
      let response: HttpResult;
      try {
        response = await this.turn(
          () => this.noted(sent, () => this.pay(router, options, until, calls, true), true),
          until,
          sent,
          true,
        );
      } catch (err) {
        if (!(err instanceof RouteSkipped)) throw err;
        // No connection reached the router: no fault, as on any call.
        if (err.unreached !== undefined) {
          return this.refusedTopUp(new RouteSkipped(TOP_UP_UNAVAILABLE));
        }
        // A DEPOSIT STILL OUT at the budget finishes in the background (the
        // detached request is `tail`): it is said once its answer lands.
        if (err.why === DEADLINE_AFTER_PAYMENT_SENT) landing = this.tail;
        return this.refusedTopUp(err);
      }
      const status = response.ok ? response.status : 0;
      if (status >= 200 && status < 300 && response.ok && isWarmAnswer(response.json)) {
        this.failed = null;
        return { status: 'done' };
      }
      // A rate limit is no answer about the form: it backs off, and is no
      // fault, as on any call.
      if (status === 429) {
        this.note(TOP_UP_UNAVAILABLE, calls.at(-1) ?? null, sent, undefined, true);
        return this.refusedTopUp(new RouteSkipped(TOP_UP_UNAVAILABLE, { answered: true }));
      }
      await writeRouterMemo(dataDir, 'warm-absent', router, {
        now: this.now(),
        ttlMs: WARM_ABSENT_MS,
        detail: `http ${status}`,
      });
      this.warn(
        `top-up: the router has no warm form (http ${status}), so a deposit rides the next paid call`,
      );
      return { status: 'absent' };
    } finally {
      const release = () =>
        releaseRouterMemo(dataDir, 'topping-up', router, { token, now: this.now(), scope });
      if (landing === null) await release();
      else this.track(landing.then(release));
    }
  }

  /** A top-up not paid: the next one waits out the backoff, unless the cause
   *  was contention or a payment still out, which back off nothing. A wallet
   *  too low has the shorter schedule ({@link WALLET_LOW_BACKOFF_MS}); a
   *  refusal on the other schedule starts it from its first step, so a server
   *  error just after a funded wallet waits 30 s, not 10 min. */
  private refusedTopUp(skip: RouteSkipped): TopUp {
    if (!NO_BACKOFF.has(skip.why)) {
      const steps = skip.why === 'wallet_low' ? WALLET_LOW_BACKOFF_MS : TOP_UP_BACKOFF_MS;
      const count = this.failed?.steps === steps ? this.failed.count + 1 : 1;
      const wait = steps[Math.min(count, steps.length) - 1]!;
      this.failed = { skip, steps, count, until: this.now() + wait };
    }
    return { status: 'refused', skip };
  }

  /** The last top-up's refusal while it still holds the next off; else null. */
  private backedOff(): RouteSkipped | null {
    return this.failed !== null && this.now() < this.failed.until ? this.failed.skip : null;
  }

  /**
   * A CHANNEL RUNNING LOW: after a paid call, the SDK's record (one small file
   * read, no request) says whether the next fee would need a deposit, and if
   * so the top-up starts now rather than on the prompt that would need it.
   * A call that already funded its own shortfall must not immediately
   * make a second balance read and deposit for a hypothetical future fee.
   */
  private async afterPaid(call: Call): Promise<void> {
    // A run's services are paid first: its caller refills after them.
    if (this.deps.modelLane || call.deposit) return;
    if (call.fee !== undefined || call.serviceAtomic !== undefined) return;
    await this.refillIfLow(call);
  }

  private async refillIfLow(call: Call): Promise<void> {
    const payer = call.channel?.payer;
    if (this.deps.modelLane || payer === undefined) return;
    const credit = await channelCredit(this.deps.dataDir, payer).catch(() => null);
    if (credit === null || credit >= LEGACY_ROUTING_QUOTE_ATOMIC) return;
    await this.topUpWhenDue(call.router, payer);
  }

  /** `flight` raced against the call's budget less the paid call's reserve:
   *  its outcome, or null, with the call's one line, when time ran out first. */
  private async waitForTopUp(
    flight: Promise<TopUp>,
    until: number,
    sent: number,
  ): Promise<TopUp | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>((resolve) => {
      timer = this.timers.setTimeout(
        () => resolve(null),
        Math.max(0, until - PAID_CALL_RESERVE_MS - this.now()),
      );
    });
    try {
      const outcome = await Promise.race([flight, deadline]);
      if (outcome === null) this.note(TOPPING_UP, null, sent, 'top-up in flight');
      return outcome;
    } finally {
      this.timers.clearTimeout(timer);
    }
  }

  /** Work that runs on after its caller returns, for {@link idle}. */
  private track(work: Promise<unknown>): void {
    // Settled to undefined, so no result is kept alive by the next one.
    this.pending = Promise.all([this.pending, work.catch(() => undefined)]).then(() => undefined);
  }

  /**
   * THE SDK'S `depositStrategy`, called right before it signs a deposit.
   *
   * Only the fixed quote with no run defers to `warm`. It may replenish too little for
   * a more expensive answer. Fund either shortfall inline at the actual quote.
   */
  private async deposit(ctx: BatchSettlementDepositStrategyContext): Promise<bigint | false> {
    const call = this.call;
    if (call === null) this.refuse('no_call');
    // Before the memo read below, so the call's deadline cannot pass during
    // it. A deferred call ends at once, whatever its budget says.
    this.extend(call);
    // `false` is the SDK's own "no deposit": it signs the voucher alone.
    if (!this.deps.modelLane && (await this.heldOnChain(call, ctx))) return false;
    call.deposit = true;
    if (
      call.carrier !== true &&
      call.fee === undefined &&
      call.serviceAtomic === undefined &&
      call.quoted === LEGACY_ROUTING_QUOTE_ATOMIC &&
      !(await this.warmAbsent(call.router))
    ) {
      this.deferral(call);
    }
    const policy = await this.deps.policy();
    return this.deps.modelLane
      ? this.countedDeposit(call, ctx, policy)
      : this.routingDeposit(call, ctx, policy);
  }

  /**
   * WHAT THE CHAIN SAYS THE CHANNEL HOLDS, read before any tool deposit, as a
   * refund reads it: the SDK's record learns a deposit only from the answer of
   * the call that carried it. True when it already covers this fee, so none is
   * signed. A read that fails signs nothing (`chain_unreadable`): it cannot
   * tell a late top-up from none.
   */
  private async heldOnChain(
    call: Call,
    ctx: BatchSettlementDepositStrategyContext,
  ): Promise<boolean> {
    const signer = call.channel?.signer;
    if (signer?.readContract === undefined) return false;
    const [held] = await readChannelBalanceAndTotalClaimed(signer, ctx.channelId);
    const payer = ctx.channelConfig.payer.toLowerCase();
    if (held >= BigInt(ctx.maxClaimableAmount)) {
      await clearRouterMemo(this.deps.dataDir, 'top-up-sent', call.router, payer);
      return true;
    }
    return false;
  }

  /**
   * A TOOL'S DEPOSIT IS THE USER'S OWN MONEY, set aside: it writes nothing to
   * the spend ledger, and meets neither limit. THE SIZE is $0.05 and not the
   * router's hint, larger only when this fee needs more, with local liquidity
   * bounds ({@link routingDepositAtomic}) under the SDK's own cap. A limit of
   * 0 moves nothing by itself; a person's yes to the fee moves what is missing.
   * A wallet too low is `wallet_low`, and nothing is paid.
   */
  private async routingDeposit(
    call: Call,
    ctx: BatchSettlementDepositStrategyContext,
    policy: SpendPolicy,
  ): Promise<bigint> {
    const needed = BigInt(ctx.minimumDepositAmount);
    const exact = zeroLimit(policy);
    if (exact && call.approved !== true) {
      this.refuse(policy.sessionBudgetAtomic === 0n ? 'budget_reached' : 'limit_below_deposit');
    }
    // A TOP-UP SENT AND NOT YET ON CHAIN is waited for, never signed again,
    // until its authorization can no longer be used.
    const payer = ctx.channelConfig.payer.toLowerCase();
    const out = await readRouterMemo(
      this.deps.dataDir,
      'top-up-sent',
      call.router,
      this.now(),
      payer,
    );
    if (out !== null) this.refuse(TOP_UP_PENDING);
    const balance = await this.depositBalance(call, ctx.channelConfig.payer);
    if (balance < needed) this.refuse('wallet_low');
    const suggested = exact ? needed : CHANNEL_DEPOSIT_ATOMIC;
    const larger = needed > suggested ? needed : suggested;
    const max = exact || ctx.maxDeposit === undefined ? larger : BigInt(ctx.maxDeposit);
    const amount = routingDepositAtomic({
      suggestedAtomic: suggested,
      neededAtomic: needed,
      balanceAtomic: balance,
      // A run keeps what its services cost in the wallet.
      ...(call.fee !== undefined || call.serviceAtomic !== undefined
        ? { serviceAtomic: call.serviceAtomic ?? 0n }
        : {}),
      perCallAtomic: max,
      maxAtomic: max,
    });
    if (amount === 0n) this.refuse('wallet_low');
    if (call.until - this.now() <= 0) this.refuse('busy');
    // The authorization the SDK signs is usable for the quote's own timeout.
    call.topUp = {
      payer,
      ttlMs: ctx.paymentRequirements.maxTimeoutSeconds * 1_000 + TOP_UP_CHAIN_SLACK_MS,
    };
    return amount;
  }

  /**
   * A MODEL LANE'S DEPOSIT IS AN AUTOMATIC PAYMENT: the SDK's target under the
   * per-call limit, reserved through the spend authorizer, so it counts against
   * both limits. A spend the authorizer denies
   * refuses it, and nothing is paid.
   */
  private async countedDeposit(
    call: Call,
    ctx: BatchSettlementDepositStrategyContext,
    policy: SpendPolicy,
  ): Promise<bigint> {
    const needed = BigInt(ctx.minimumDepositAmount);
    const lane = this.deps.modelLane!;
    const inference = modelChannelLane(lane.path) === 'model-inference';
    const max = ctx.maxDeposit === undefined ? policy.maxAutoSpendAtomic : BigInt(ctx.maxDeposit);
    if (needed > max || needed > policy.maxAutoSpendAtomic) this.refuse('limit_below_deposit');
    const balance = await this.depositBalance(call, ctx.channelConfig.payer);
    if (balance < needed) this.refuse('wallet_low');
    const amount = routingDepositAtomic({
      suggestedAtomic: BigInt(ctx.depositAmount),
      neededAtomic: needed,
      balanceAtomic: balance,
      perCallAtomic: policy.maxAutoSpendAtomic,
      maxAtomic: max,
    });
    if (amount === 0n) this.refuse('wallet_low');
    if (call.until - this.now() <= 0) this.refuse('busy');
    const authorizer = this.deps.authorizer(policy);
    const auth = await authorizer.authorize({
      mode: 'automatic',
      amountAtomic: amount,
      creator: call.host,
    });
    if (auth.decision !== 'allow') {
      await authorizer.release(auth.reservationId);
      this.refuse(refusedWhy(auth.reason));
    }
    call.deposits.push({
      authorizer,
      reservationId: auth.reservationId,
      amountAtomic: amount,
      // A run's own channel is refunded at its end: its deposits are counted under the run.
      key: `${
        inference && lane.inferenceRun
          ? modelRunDepositKeys(lane.origin, lane.inferenceRun).prefix
          : ROUTING_DEPOSIT_KEY
      }${auth.reservationId ?? randomUUID()}`,
      state: 'signed',
    });
    return amount;
  }

  /** The wallet's USDC for a deposit, read once per call. A failed or late
   *  read sends no new deposit or authorization: the call skips as
   *  `balance_unreadable`, a no-fault reason (fee.ts `NO_FAULT`). */
  private async depositBalance(call: Call, address: string): Promise<bigint> {
    if (call.balance !== undefined) return call.balance;
    if (call.until - this.now() - PAID_CALL_RESERVE_MS <= 0) this.refuse('busy');
    const balance = await this.readBalance(call, address);
    if (balance === null) this.refuse('balance_unreadable');
    return balance;
  }

  /** One bounded read of the wallet's USDC; null when it failed, ran late or
   *  the call had no time left for it. */
  private async readBalance(call: Call, address: string): Promise<bigint | null> {
    const left = call.until - this.now() - PAID_CALL_RESERVE_MS;
    if (left <= 0) return null;
    const timeoutMs = Math.min(RPC_TIMEOUT_MS, left);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const balance = await Promise.race([
        this.deps.walletBalance(address, timeoutMs),
        new Promise<null>((resolve) => {
          timer = this.timers.setTimeout(() => resolve(null), timeoutMs);
        }),
      ]);
      return balance === null || balance < 0n ? null : balance;
    } catch {
      return null;
    } finally {
      this.timers.clearTimeout(timer);
    }
  }

  /**
   * THE WALLET, unlocked without a prompt, for `call`. One that cannot be pays
   * nothing, and the call skips with WHY, as `classifyUnlockError` names it: a
   * definite reason (`no_wallet`, `passphrase_wrong`, ...), `keychain_locked`,
   * `unlock_timeout`, or `wallet_locked` for a failure nobody classified.
   *
   * A definite block the memo still believes skips before any unlock
   * ({@link freshBlock}). Otherwise the call joins the one unlock in flight
   * (or starts it) and waits for it only until {@link PAID_CALL_RESERVE_MS}
   * before its own budget ends, then skips with `unlock_timeout`. THE BUDGET
   * BOUNDS THE WAIT, NEVER THE READ
   * (B3): the unlock runs on, unaborted, its store read under no deadline, so
   * an OS unlock dialog stays up; its answer lands in the memo, and a signer
   * nobody was left waiting for is the next call's.
   *
   * The warned line is the classified error's message, which never carries a
   * store's output (S2).
   */
  private async signer(call: Call): Promise<ClientEvmSigner> {
    const signer = await this.unlockedSigner(call.until);
    return toClientEvmSigner(
      {
        address: signer.address,
        // Nothing is signed outside a call: a detached request finishes and
        // starts no retry, whose answer nobody would read.
        signTypedData: (message) =>
          this.call === null
            ? Promise.reject(new RouteSkipped('busy'))
            : signer.signTypedData(message as unknown as TypedDataDefinition),
      },
      this.deps.readContract !== undefined
        ? { readContract: (args) => this.chainRead(this.deps.readContract!, args) }
        : undefined,
    );
  }

  /** The unlocked wallet for a call whose budget ends at `until`, by the rules
   *  of {@link signer}. */
  private async unlockedSigner(until: number): Promise<EverVerbSigner> {
    const blocked = await this.freshBlock();
    if (blocked !== null) throw new RouteSkipped(blocked.reason);
    let signer: EverVerbSigner;
    const held = this.handoff;
    this.handoff = null;
    if (held !== null && (await this.freshReady())) signer = held;
    else {
      this.waiters += 1;
      try {
        signer = await this.waitFor(this.unlock(), until - PAID_CALL_RESERVE_MS);
      } catch (err) {
        if (err instanceof RouteSkipped) throw err;
        this.warn(err instanceof Error ? err.message : String(err));
        throw new RouteSkipped(classifyUnlockError(err).reason);
      } finally {
        this.waiters -= 1;
      }
    }
    return signer;
  }

  /**
   * THE ONE UNLOCK IN FLIGHT, joined or started. Its settlement, whoever is
   * still waiting, sets the memo (with the stamp read as it started, so a
   * repair that lands mid-unlock still reads as a change) and reports the
   * sign verdict, and clears the flight. A success no call is waiting for is
   * kept for the next call. Nothing here can abort it.
   */
  private unlock(): Promise<EverVerbSigner> {
    if (this.unlocking !== null) return this.unlocking;
    const stamp = this.stamp();
    const flight = (async () => {
      try {
        const signer = await this.deps.getSigner();
        const address = signer.address.toLowerCase();
        this.settle({ status: 'ready' }, await stamp, address);
        if (this.waiters === 0) this.handoff = signer;
        return signer;
      } catch (err) {
        this.settle(verdictOf(err), await stamp);
        throw err;
      } finally {
        this.unlocking = null;
      }
    })();
    // A flight every waiter gave up on still settles; its rejection is the memo's.
    flight.catch(() => undefined);
    this.unlocking = flight;
    return flight;
  }

  /** `unlock` raced against `until`: `unlock_timeout` when the budget ends
   *  first, and the unlock is left running. */
  private async waitFor(unlock: Promise<EverVerbSigner>, until: number): Promise<EverVerbSigner> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = this.timers.setTimeout(
        () => reject(new RouteSkipped('unlock_timeout')),
        Math.max(0, until - this.now()),
      );
    });
    try {
      return await Promise.race([unlock, deadline]);
    } finally {
      this.timers.clearTimeout(timer);
    }
  }

  /** The memo, set from a settled unlock, and its verdict reported. */
  private settle(verdict: SignVerdict, stamp: string | null, address?: string): void {
    this.memo = {
      verdict,
      at: this.now(),
      stamp,
      ...(address !== undefined ? { address } : {}),
    };
    this.report({ sign: signObservation(verdict), ...(address !== undefined ? { address } : {}) });
  }

  /** The wallet's unlock stamp, or null when there is none to read. */
  private async stamp(): Promise<string | null> {
    try {
      return (await this.deps.unlockStamp?.()) ?? null;
    } catch {
      return null;
    }
  }

  /** Whether the memo was set within {@link SIGNER_RECHECK_MS} and nothing it
   *  was read from has changed since. */
  private async freshMemo(memo: SignMemo): Promise<boolean> {
    return this.now() - memo.at < SIGNER_RECHECK_MS && (await this.stamp()) === memo.stamp;
  }

  /** The memo's definite block while it is fresh; null otherwise, an unknown
   *  verdict always (decision 16: only a definite block may skip anything). */
  private async freshBlock(): Promise<Extract<SignVerdict, { status: 'blocked' }> | null> {
    const memo = this.memo;
    if (memo === null || !isDefiniteBlock(memo.verdict)) return null;
    return (await this.freshMemo(memo)) ? memo.verdict : null;
  }

  /** Whether the memo is a fresh ready, so a handed-off signer is still this wallet's. */
  private async freshReady(): Promise<boolean> {
    const memo = this.memo;
    return memo !== null && memo.verdict.status === 'ready' && (await this.freshMemo(memo));
  }

  /** A routing outcome, reported when it says something (see {@link ROUTING_SILENT}). */
  private reportRouting(why: string): void {
    if (ROUTING_SILENT.has(why)) return;
    const blocked = DEFINITE_UNLOCK.has(why as UnlockReason) || ROUTING_BLOCKED.has(why);
    this.report({
      routing: { status: blocked ? 'blocked' : 'unknown', reason: why, at: this.now() },
    });
  }

  /** `deps.observe`, with only the parts whose status or reason changed; not
   *  called at all on a repeat. An observer that throws is ignored. */
  private report(u: PayerObservation): void {
    const out: PayerObservation = {};
    if (u.sign !== undefined) {
      const key = `${u.sign.status}:${u.sign.reason ?? ''}`;
      if (key !== this.reported.sign) {
        this.reported.sign = key;
        out.sign = u.sign;
        if (u.address !== undefined) out.address = u.address;
      }
    }
    if (u.routing !== undefined) {
      const key = `${u.routing.status}:${u.routing.reason ?? ''}`;
      if (key !== this.reported.routing) {
        this.reported.routing = key;
        out.routing = u.routing;
      }
    }
    if (out.sign === undefined && out.routing === undefined) return;
    try {
      this.deps.observe?.(out);
    } catch {
      // Advisory: an observation never fails a call.
    }
  }

  /**
   * ONE SDK CHAIN READ, inside {@link RPC_TIMEOUT_MS} and the call's budget.
   * One that fails or times out skips the call before anything is sent.
   */
  private async chainRead(read: ChainRead, args: Parameters<ChainRead>[0]): Promise<unknown> {
    const left = (this.call?.until ?? Infinity) - this.now();
    if (left <= 0) this.refuse('busy');
    try {
      return await read(args, Math.min(RPC_TIMEOUT_MS, left));
    } catch (err) {
      this.warn(`chain read: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
      this.refuse('chain_unreadable');
    }
  }

  /**
   * The stock client uses the wallet's channel for this lane, or the run's
   * own inference channel. A replaced wallet gets its own folder, and the old
   * channel stays in the old one.
   */
  private channelFor(signer: ClientEvmSigner): Channel {
    const payer = signer.address.toLowerCase() as `0x${string}`;
    if (this.channel !== null && this.channel.payer === payer) return this.channel;
    const lane = this.deps.modelLane;
    const modelLane = lane ? modelChannelLane(lane.path) : undefined;
    const runId = modelLane === 'model-inference' ? lane?.inferenceRun : undefined;
    // An inference channel exists only as one run's own, refunded when the run ends.
    if (modelLane === 'model-inference' && !runId)
      throw new Error('An inference payment needs its run');
    const salt =
      lane && modelLane
        ? runId
          ? modelInferenceRunScope(lane.origin, runId).salt
          : modelChannelScope(lane.origin, modelLane).salt
        : undefined;
    const dir =
      lane && modelLane
        ? runId
          ? modelInferenceRunDir(this.deps.dataDir, payer, lane.origin, runId)
          : modelChannelDir(this.deps.dataDir, payer, modelLane, lane.origin)
        : payerDir(this.deps.dataDir, payer);
    const scheme = new BatchSettlementEvmScheme(signer, {
      storage: new FileClientChannelStorage({ directory: dir }),
      ...(salt ? { salt } : {}),
      depositPolicy: { depositMultiplier: DEPOSIT_MULTIPLIER },
      depositStrategy: (ctx) => this.deposit(ctx),
    });
    const client = new x402Client()
      .register('eip155:*', scheme)
      .registerPolicy((version, requirements) =>
        routingOffers(version, requirements).filter(
          (offer) => BigInt(offer.amount) === this.call?.quoted,
        ),
      );
    this.channel = { payer, client, http: new x402HTTPClient(client), signer };
    return this.channel;
  }
}

/** A limit of 0 moves no money by itself. */
function zeroLimit(policy: SpendPolicy): boolean {
  return policy.maxAutoSpendAtomic === 0n || policy.sessionBudgetAtomic === 0n;
}

/**
 * THE BODY READ STAYS BOUNDED once the headers are in: the caller's abort
 * still reaches it. Piped here, under `own`, rather than left to the fetch's
 * own signal, whose link to `own` is weak and can be collected mid-read.
 */
function bounded(
  response: Response,
  caller: AbortSignal | undefined,
  own: AbortController,
): Response {
  if (caller === undefined || response.body === null) return response;
  if (caller.aborted) own.abort(caller.reason);
  else caller.addEventListener('abort', () => own.abort(caller.reason), { once: true });
  const body = response.body.pipeThrough(new TransformStream(), { signal: own.signal });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * A failed unlock as a sign verdict: a definite reason is blocked, worded from
 * WALLET_REASONS with the PERSON fix (model-facing callers swap in
 * `agentFixFor`, decision 15); anything else is unknown. Never the error's own
 * message, which may predate B1.
 */
function verdictOf(err: unknown): SignVerdict {
  const c = classifyUnlockError(err);
  if (c.definite && c.reason !== 'wallet_locked' && c.reason !== 'unlock_timeout') {
    const r = WALLET_REASONS[c.reason];
    return { status: 'blocked', reason: c.reason, detail: r.reason, fix: r.fix };
  }
  return {
    status: 'unknown',
    reason: c.reason,
    detail: UNKNOWN_DETAIL[c.reason] ?? UNKNOWN_DETAIL['check_failed']!,
  };
}

/** A sign verdict in the live observation's shape. */
function signObservation(v: SignVerdict): RouterObservation['sign'] {
  if (v.status === 'ready') {
    return { status: 'ready', ...(v.source !== undefined ? { source: v.source } : {}) };
  }
  if (v.status === 'blocked') {
    return { status: 'blocked', reason: v.reason, detail: v.detail, fix: v.fix };
  }
  return { status: 'unknown', reason: v.reason, detail: v.detail };
}

/** The reason code ({@link reasonCode}) a 402's payment-required header carries, if any. */
function paymentError(
  channel: Channel,
  response: Extract<HttpResult, { ok: true }>,
): string | undefined {
  try {
    return reasonCode(
      channel.http.getPaymentRequiredResponse((name) => response.header(name), response.json).error,
    );
  } catch {
    return undefined;
  }
}
