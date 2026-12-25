import { randomUUID } from 'node:crypto';
import { parseUsdToAtomic, toMoney } from '../lib/money';
import { mask } from '../lib/redact';
import { inputProblems } from '../lib/request-schema';
import { resolveContextSettings, type ResolvedSettings } from '../lib/settings';
import { corruptLedgerNotice } from '../lib/wallet';
import {
  admitPlan,
  markUnfunded,
  releaseHolds,
  spendSlot,
  wasShortOfFunds,
  wasSpent,
  type PlanSlot,
} from '../lib/spend-plan';
import { createQuote } from '../lib/spend-quotes';
import {
  type DecisionRoute,
  DEADLINE_AFTER_PAYMENT_SENT,
  TOP_UP_PENDING,
  MAX_INPUT_BYTES,
  unmetRequires,
  type DecisionDeps,
  type DecisionOutcome,
  type OperationRow,
  type ToolSpec,
} from './decision';
import {
  fundForCommand,
  ROUTING_FEE_PERCENT,
  TOP_UP_PENDING_SENTENCE,
  unpaidSentence,
  type RunFee,
} from './fee';
import type { TaskOffer } from './decision';
import { maskDeep } from './paid';
import { approveStep, planStop, quoteView, type PlanWords } from './plan';
import { SILENT_FOOTER, type LookupFooter } from './progress';
import { inputLines } from './spec-call';
import { claimSpecPayment, readKeptSpec, type KeptSpec } from './specs';
import type { WireSettings } from './settings-wire';
import { requestRunOnce, requestOperationRead } from './operation-request';
import {
  closeRun,
  forgetOperationRead,
  readRun,
  readOperationKept,
  readOffer,
  storeRun,
  storeOperationRead,
} from './operation-store';
import type { RunDecision, Operation, RunResponse } from './operation-wire';
import {
  costLines,
  fail,
  paySpec,
  prepareSpec,
  type FailStatus,
  type ReportDeps,
  type RequestToolArgs,
  type RequestToolDeps,
  type RequestToolResult,
} from './tool';

/**
 * A ROUTED OPERATION CALL, FROM THE READ TO THE RECEIPT. `request({operation})` reads an
 * operation for free. `request({operation, input})` (and `request({id, input})` on an
 * offer) runs it:
 *
 * 1. THE INPUT IS CHECKED against the read's input schema before any run is
 *    asked for. A wrong one sends nothing, and pays nothing.
 * 2. ONE QUOTE, BEFORE EITHER PAYMENT. The plan is the routing fee and the
 *    service's allowed maximum, which meet `maxAutoSpend` and the daily budget
 *    together once, and are held in the ledger in the same write until each
 *    payment draws its own or the run ends. Over them, nothing is sent: the
 *    plan is kept as a quote for the person's yes (`approve`). The person is
 *    shown one estimated total and one maximum.
 * 3. A NEW RUN, EVERY CALL. The run id is picked here and stays inside the call.
 *    The paid route is asked for the run with the amounts the person approved;
 *    the payer pays the fee its 402 quotes, never more than the approved fee.
 *    The answer is the only place the service's request, URL and payee reach
 *    this machine. An equal call a moment later is a new run and pays its own
 *    fee; a run is kept only so this same call can finish (one re-send after a
 *    lost answer, one attempt on a person's yes after a lost service reply),
 *    and a run whose result was delivered is closed.
 * 4. THE SERVICE, ONCE. The input is checked against the run answer's own spec
 *    before anything is claimed: if it does not fit, nothing is sent to the
 *    service and nothing is signed for it, and the caller gets the service's
 *    current input fields. The call is paid like any spec's (`paySpec`) against
 *    the plan's service slot and returns the service's own result, cut to its
 *    `outputSchema` as a manual call does. There is no second service: a
 *    service that refuses before payment, or whose live price is over the
 *    approved cap, stops the run with nothing paid to a service. After a
 *    payment is signed, none is ever tried on this machine's own word: a reply
 *    lost after the signature leaves the claim possibly paid, and only a
 *    person's yes on `approve` starts one new attempt under the same run, with
 *    a new claim and no new fee ({@link retryOperation}).
 * 5. THE RECEIPT shows the total, then the routing fee and the service's
 *    payment on separate lines. No result, summary or error names the service's
 *    URL or host.
 *
 * Imported by `tool.ts` alone, so it stays in the request tool's chunk.
 */

/** What an operation call needs of the request tool's own state. */
export interface OperationEnv {
  /** The user's rules as the wire carries them, or none. */
  sent: WireSettings | undefined;
  /** `router.improve`. */
  improve: boolean;
}

const usd = (atomic: bigint): string => `$${toMoney(atomic.toString()).usd}`;

/** The one operation a call names: a compare key picks among an operation's services. */
interface TaskCall {
  operation: string;
  input: Record<string, unknown>;
  offer?: string;
  choice?: string;
  /** The offer is an open-Bazaar row's: no operation schema to check the input against. */
  listing?: OperationRow;
}

/**
 * A ROUTER THAT PREDATES ROUTED TASKS does not know the operation read: it answers
 * the unknown form with `validation_failed`. The call is then the old
 * `{tool}` read of the same id, which that router answers with a spec, and
 * the agent goes on with `{id, input}` as it always did.
 */
export const LEGACY_ROUTER = 'legacy_router';

/** The arguments of a call that is not an operation call, so {@link runOperationForm}
 *  hands it back to the ordinary tool. */
const OTHER_FORMS = ['query', 'tool', 'browse', 'job', 'source'] as const;

/**
 * THE OPERATION FORMS OF `request`, or undefined when the call is none of them: a
 * `operation`, or an `id` that names an offer of operations this machine kept (and no
 * spec of its own). `{operation}` reads, and `{operation, input}` runs.
 */
export async function runOperationForm(
  args: RequestToolArgs,
  deps: RequestToolDeps,
  env: OperationEnv,
): Promise<RequestToolResult | undefined | typeof LEGACY_ROUTER> {
  const { dataDir } = deps.ctx;
  const offered = args.id !== undefined && args.id.length > 0 ? args.id : undefined;
  const keptOffer = offered !== undefined ? await readOffer(dataDir, offered) : null;
  const options = keptOffer?.choices?.options;
  let operation = args.operation?.trim();
  const offer = keptOffer !== null ? offered : undefined;
  if (operation === undefined) {
    // AN ID THAT NAMES AN OFFER OF TASKS runs its lead operation, the option a
    // choice names, or every option for `all`.
    if (offered === undefined || args.query !== undefined || keptOffer === null) return undefined;
    if ((await readKeptSpec(dataDir, offered)) !== null) return undefined;
    if (args.choice === 'all') {
      if (options === undefined) return undefined;
      operation = options[0]!.operation;
    } else if (args.choice !== undefined) {
      const picked = options?.find(({ key }) => key === args.choice);
      if (picked === undefined) return undefined;
      operation = picked.operation;
    } else {
      operation = keptOffer.operations[0]!.operation;
    }
  }
  if (operation.length === 0 || operation.length > 200) {
    return fail(
      'needs_input',
      '`operation` takes an operation id from request({browse}) or an offer.',
    );
  }
  const others = OTHER_FORMS.filter((key) => args[key] !== undefined);
  if (others.length > 0) {
    return fail(
      'needs_input',
      `\`operation\` goes with \`input\` alone (and the id of its offer); ${others.join(', ')} was sent, so nothing was sent or paid.`,
      { nextStep: 'Call request({operation, input}) with the operation and its inputs.' },
    );
  }
  const { count } = args;
  if (count !== undefined && (!Number.isInteger(count) || count < 2 || count > 5)) {
    return fail('needs_input', 'count is a whole number of takes from 2 to 5; nothing was sent.');
  }
  if (count !== undefined && args.choice !== undefined) {
    return fail(
      'needs_input',
      'count runs several takes of one operation, so it does not go with a choice; nothing was sent.',
    );
  }
  if (args.choice === 'all' && (options === undefined || offer === undefined)) {
    return fail(
      'needs_input',
      '`choice: "all"` runs every choice an offer lists, so it goes with that offer\'s id; nothing was sent.',
      { nextStep: 'Ask with request({query}) for an offer that lists choices.' },
    );
  }
  if (mask(operation) !== operation) {
    return fail(
      'native',
      'the operation id carries a credential-shaped value, so nothing was sent',
    );
  }
  // AN OPEN-BAZAAR LISTING has no operation of its own: its row names the offer row
  // that holds it, and the run sends that back. Its price is the row's.
  const row = keptOffer?.operations.find((r) => r.operation === operation && r.offer !== undefined);
  const bazaar =
    row !== undefined && row.offer !== undefined
      ? { offer: row.offer, operation: bazaarOperation(row) }
      : undefined;
  const settings = await resolveContextSettings(deps.ctx);
  let read: { operation: Operation } | { legacy: true } | { refused: RequestToolResult };
  if (bazaar !== undefined && bazaar.operation !== null) read = { operation: bazaar.operation };
  else read = await readOperation(operation, deps, env, settings);
  // Only a named operation has an old `{tool}` read to fall back to. An offer's id
  // would name the same kept offer again, and read the same operation again.
  if ('legacy' in read) {
    if (args.operation !== undefined) return LEGACY_ROUTER;
    return fail(
      'failed',
      'The router no longer runs operations, so this offer cannot run. Nothing was sent or paid.',
      { nextStep: 'Call request({query}) for a new offer, or use your own tools.' },
    );
  }
  if ('refused' in read) return read.refused;
  if (args.input === undefined) return showOperation(read.operation);
  const serialized = JSON.stringify(args.input);
  if (Buffer.byteLength(serialized) > MAX_INPUT_BYTES) {
    return fail('needs_input', `The input is over ${MAX_INPUT_BYTES} bytes; send a smaller one.`);
  }
  if (JSON.stringify(maskDeep(args.input)) !== serialized) {
    return fail('native', 'the input carries a credential-shaped value, so nothing was sent');
  }
  const { openLookupFooter } = await import('./progress');
  const footer = await openLookupFooter(dataDir, offer !== undefined ? { id: offer } : {});
  await footer.routing();
  if (args.choice === 'all' || count !== undefined) {
    return runOperationSet(
      {
        operation,
        label: read.operation.label,
        input: args.input,
        ...(offer !== undefined ? { offer } : {}),
        ...(count !== undefined ? { count } : {}),
        ...(args.choice === 'all' && options !== undefined
          ? { options: options.map(({ key, operation: t }) => ({ key, operation: t })) }
          : {}),
      },
      deps,
      env,
      footer,
    );
  }
  return runOperation(
    {
      operation,
      input: args.input,
      ...(bazaar !== undefined && bazaar.operation !== null
        ? { offer: bazaar.offer, listing: row! }
        : offer !== undefined
          ? { offer }
          : {}),
      ...(args.choice !== undefined ? { choice: args.choice } : {}),
    },
    deps,
    env,
    footer,
    undefined,
    read.operation,
  );
}

/**
 * THE OPERATION AN OPEN-BAZAAR ROW STANDS FOR. A listing has no operation read and no
 * input schema of its own: the router's row gives its price, and the listing's
 * own spec arrives with the run and checks the input before anything is paid.
 * The caps are the row's price with the router's usual 10% headroom, and the
 * routing fee is ROUTING_FEE_PERCENT of the price, rounded up. Null when the
 * price cannot be read.
 */
function bazaarOperation(row: OperationRow): Operation | null {
  let price: bigint;
  try {
    price = BigInt(parseUsdToAtomic(row.price.replace(/^\$/, '')));
  } catch {
    return null;
  }
  const max = price + (price + 9n) / 10n;
  const fee = (price * ROUTING_FEE_PERCENT + 99n) / 100n;
  return {
    id: row.operation,
    label: row.label,
    does: row.does,
    input: { type: 'object' },
    price: {
      expectedAtomic: price.toString(),
      maxAtomic: max.toString(),
      feeAtomic: fee.toString(),
    },
    free: false,
    kind: 'listing',
  };
}

/** The deps a call to the router is made with. */
async function decisionDepsOf(
  deps: RequestToolDeps,
  env: OperationEnv,
  settings: ResolvedSettings,
): Promise<DecisionDeps> {
  return {
    ctx: deps.ctx,
    baseUrl: settings.baseUrl,
    acceptsBazaar: settings.experimentalBazaar,
    harness: deps.harness ?? 'claude',
    improve: env.improve,
    ...(env.sent !== undefined ? { settings: env.sent } : {}),
    ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
  };
}

/** The operation as the router describes it, kept for 15 minutes, or the result to
 *  hand back. */
async function readOperation(
  operation: string,
  deps: RequestToolDeps,
  env: OperationEnv,
  settings: ResolvedSettings,
): Promise<{ operation: Operation } | { legacy: true } | { refused: RequestToolResult }> {
  const kept = await readOperationKept(deps.ctx.dataDir, operation);
  if (kept !== null) return { operation: kept.operation };
  const read = await requestOperationRead(operation, await decisionDepsOf(deps, env, settings));
  if (read.status === 'failed' && read.errorCode === 'validation_failed') {
    return { legacy: true };
  }
  if (read.status === 'failed') {
    return {
      refused: fail('failed', read.reason, {
        ...(read.errorCode !== undefined ? { errorCode: read.errorCode } : {}),
      }),
    };
  }
  if (read.status !== 'decided') {
    return { refused: fail('failed', 'The router could not be read for this operation.') };
  }
  const answer = read.decision;
  if ('operation' in answer) {
    await storeOperationRead(deps.ctx.dataDir, answer.operation, answer.settingsHash);
    return { operation: answer.operation };
  }
  const decision = answer.decision;
  if (decision.action === 'native' || decision.action === 'needs_input') {
    return {
      refused: fail(decision.action, decision.reason ?? 'The router has no operation by that id.', {
        diagnostics: decision.diagnostics,
        nextStep: 'See the operations with request({browse: ""}).',
      }),
    };
  }
  return { refused: fail('failed', 'The router did not answer with an operation.') };
}

/** `request({operation})`: what the operation takes, returns and costs. Free. */
function showOperation(operation: Operation): RequestToolResult {
  const expected = BigInt(operation.price.expectedAtomic);
  const fee = BigInt(operation.price.feeAtomic);
  const max = BigInt(operation.price.maxAtomic);
  const inputs = inputLines(operation.input);
  const lines = [
    `${operation.label}: ${operation.does}`,
    operation.free
      ? 'Price: free.'
      : `Price: about ${usd(expected + fee)} a run (${usd(expected)} for the service and ${usd(fee)} routing fee), up to ${usd(max + fee)}. Reading an operation is free. Nothing has been paid.`,
    inputs.length > 0 ? `Inputs:\n${inputs.join('\n')}` : 'Inputs: none.',
  ];
  // The same lines, in the same place, as a tool's spec read.
  if (operation.example !== undefined)
    lines.push(`Example input: ${JSON.stringify(operation.example)}`);
  if (operation.returns !== undefined) lines.push(`Returns: ${operation.returns}`);
  const call = `request({operation: ${JSON.stringify(operation.id)}, input: {...}})`;
  lines.push(`To run it, call ${call} with the inputs above. Nothing has been paid.`);
  return {
    isError: false,
    summary: lines.join('\n'),
    envelope: {
      status: 'operation',
      operation: operation.id,
      label: operation.label,
      does: operation.does,
      input: operation.input,
      ...(operation.example !== undefined ? { example: operation.example } : {}),
      ...(operation.returns !== undefined ? { returns: operation.returns } : {}),
      price: {
        expected: usd(expected),
        routingFee: usd(fee),
        most: usd(max + fee),
      },
      nextStep: `Call ${call} with the inputs above.`,
      cost: costLines(0n),
      providerContentUntrusted: true,
    },
  };
}

/** A row's input fields as one short line: each field with its description. */
export function rowFields(input: Record<string, unknown>): string {
  const fields = Object.entries(input).map(([name, said]) => {
    const text = typeof said === 'string' ? said : JSON.stringify(said);
    return `${name}${text.length > 0 ? ` (${text.length > 90 ? `${text.slice(0, 89)}…` : text})` : ''}`;
  });
  return `  Input fields: ${fields.join('; ')}`;
}

/** A free offer of operations, shown: the router's line, and each operation in a few words. */
export function showOffer(offer: TaskOffer, note: string | undefined): RequestToolResult {
  const rows = offer.operations.map((row) => ({
    operation: row.operation,
    label: row.label,
    does: row.does,
    price: row.price,
    ...(row.input !== undefined ? { input: row.input } : {}),
  }));
  const picks = offer.choices;
  const lines = [
    ...rows.flatMap((row) => [
      `${row.label} (operation ${row.operation}, ${row.price}): ${row.does.length > 140 ? `${row.does.slice(0, 139)}…` : row.does}`,
      ...(row.input !== undefined ? [rowFields(row.input)] : []),
    ]),
    ...(rows.length > 1
      ? [
          `To run an operation other than the first, call request({operation: "<operation id>", id: ${JSON.stringify(offer.id)}, input}); its input is checked against that operation's own inputs, which request({operation: "<operation id>"}) shows.`,
        ]
      : []),
    ...(picks !== undefined
      ? [
          `Choices (${picks.group}): ${picks.options.map((o) => `${o.key} = ${o.label}, ${o.strength}`).join('; ')}. Run one with request({id: ${JSON.stringify(offer.id)}, choice: "<key>", input}), or all of them for up to ${usd(BigInt(picks.all.totalAtomic))} plus the routing fees with choice: "all".`,
        ]
      : []),
    `Next: ${offer.hint}`,
  ];
  return {
    isError: false,
    summary: lines.join('\n'),
    envelope: {
      status: 'offer',
      id: offer.id,
      task: offer.task,
      operations: rows,
      ...(picks !== undefined ? { choices: picks } : {}),
      nextStep: offer.hint,
      cost: costLines(0n),
      ...(note !== undefined ? { note } : {}),
      providerContentUntrusted: true,
    },
  };
}

/** What a plan of one run buys, in the words the person is asked about. */
function operationWords(label: string, fee: bigint, expected: bigint, max: bigint): PlanWords {
  return {
    what: `one run of ${label}`,
    sentence: `One run of ${label} costs about ${usd(fee + expected)} and up to ${usd(fee + max)}, the routing fee included.`,
  };
}

/**
 * ONE RUN OF AN OPERATION. `approved` are the slots of a quote a person said yes to:
 * the fee's, then the provider's. Without them the plan is admitted here.
 */
export async function runOperation(
  call: TaskCall,
  deps: RequestToolDeps,
  env: OperationEnv,
  footer: LookupFooter,
  approved?: PlanSlot[],
  known?: Operation,
): Promise<RequestToolResult> {
  const { dataDir } = deps.ctx;
  const settings = await resolveContextSettings(deps.ctx);
  let operation = known;
  if (operation === undefined) {
    const read = await readOperation(call.operation, deps, env, settings);
    if ('refused' in read || 'legacy' in read) {
      await footer.done('failed');
      return 'refused' in read
        ? read.refused
        : fail('failed', 'This router does not run operations, so nothing was sent or paid.', {
            nextStep: 'Call request({query}) for an offer, or use your own tools.',
          });
    }
    operation = read.operation;
  }
  if (operation.free) {
    await footer.done('needs_input');
    return fail('needs_input', `${operation.label} is a free tool, which this form does not run.`, {
      nextStep: 'Call request({tool, query}) for a free tool; nothing was sent or paid.',
    });
  }
  // A WRONG INPUT COSTS ONE MORE CALL, NOT A RUN: every problem, then the operation's
  // inputs, with nothing sent to the router's paid route or paid.
  const problems = call.listing !== undefined ? [] : inputProblems(operation.input, call.input);
  if (problems === undefined) {
    await footer.done('failed');
    return fail(
      'failed',
      `The input schema of ${operation.label} cannot be checked by this build, so the operation was not run and nothing was paid.`,
      { nextStep: 'Continue with your own tools. Nothing was sent or paid.' },
    );
  }
  if (problems.length > 0) {
    await footer.done('needs_input');
    const refused = fail(
      'needs_input',
      `The input does not fit ${operation.label}: ${problems.join('; ')}.`,
      {
        nextStep: `Fix the input and call request({operation: ${JSON.stringify(operation.id)}, input: {...}}) again; nothing was sent or paid.`,
        parameters: maskDeep(call.input),
      },
    );
    return {
      ...refused,
      summary: `${refused.summary}\n\nInputs:\n${inputLines(operation.input).join('\n')}`,
    };
  }
  // ONE QUOTE FOR BOTH PAYMENTS, before either is signed. The provider's host
  // is not known until the run is served, so both payments meet the policy as
  // payments to the router's host; the provider's own host meets it again, as
  // every provider's does, when its payment is signed.
  let slots: PlanSlot[];
  if (approved !== undefined) {
    slots = approved;
  } else {
    const creator = new URL(settings.baseUrl).host;
    const expected = BigInt(operation.price.expectedAtomic);
    const fee = BigInt(operation.price.feeAtomic);
    const max = BigInt(operation.price.maxAtomic);
    const payments = [
      { amountAtomic: fee, creator },
      { amountAtomic: max, creator },
    ];
    const admission = await admitPlan(payments, {
      dataDir,
      policy: settings.policy,
      hold: true,
      onCorrupt: corruptLedgerNotice(deps.ctx),
      ...(deps.now !== undefined ? { now: deps.now } : {}),
    });
    if (!('admitted' in admission)) {
      const stop = await planStop(
        admission,
        {
          ...operationWords(operation.label, fee, expected, max),
          payments,
          call: {
            kind: 'operation',
            operation: operation.id,
            label: operation.label,
            input: call.input,
            ...(call.offer !== undefined ? { offer: call.offer } : {}),
            ...(call.choice !== undefined ? { choice: call.choice } : {}),
            ...(call.listing !== undefined ? { listing: call.listing } : {}),
          },
        },
        deps,
      );
      await footer.done(stop.status);
      return fail(stop.status, stop.reason, stop.extras);
    }
    slots = admission.admitted;
  }
  let route: DecisionRoute | undefined;
  try {
    const [feeSlot, serviceSlot] = slots;
    if (feeSlot === undefined || serviceSlot === undefined || slots.length !== 2) {
      await footer.done('failed');
      return fail('failed', 'The quote holds the wrong number of payments, so nothing was paid.');
    }
    const caps = { fee: feeSlot.amountAtomic, service: serviceSlot.amountAtomic };
    const decisionDeps = await decisionDepsOf(deps, env, settings);
    const reportDeps: ReportDeps = {
      ctx: deps.ctx,
      baseUrl: settings.baseUrl,
      ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.harness !== undefined ? { harness: deps.harness } : {}),
    };

    // EVERY CALL IS A NEW RUN (the operator's ruling): the run id is picked here
    // and stays inside this call, so an equal call a moment later starts its own
    // run and pays its own fee. A run is kept only so this same call can finish:
    // one re-send after a lost answer, one attempt on a person's yes after a lost
    // service reply, and a paid job's resume.
    const run = randomUUID();
    route = deps.route?.(
      settings.baseUrl,
      caps.fee,
      feeSlot.approved,
      caps.service,
      runFee(run, feeSlot),
    );
    const asked = await requestRunOnce(
      {
        operation: call.operation,
        run,
        caps,
        ...(call.offer !== undefined ? { offer: call.offer } : {}),
        ...(call.choice !== undefined ? { choice: call.choice } : {}),
      },
      { ...decisionDeps, ...(route !== undefined ? { route } : {}) },
    );
    markShortWallet(asked, feeSlot);
    const answered = await runAnswer(
      asked,
      'this run',
      operation.label,
      [call.operation],
      deps,
      footer,
      route,
      approved !== undefined,
      caps.fee + serviceSlot.amountAtomic,
    );
    if ('stop' in answered) return answered.stop;
    const { served, settingsHash, resent } = answered;
    const sent = (stop: RequestToolResult) => ({
      ...stop,
      envelope: { ...stop.envelope, routingPaymentSent: true },
    });
    if (served.action === 'run_set') {
      await footer.done('failed');
      return sent(
        fail(
          'failed',
          'The router answered a set of runs for one run, so nothing was paid to a service.',
        ),
      );
    }
    if (served.run !== run || served.operation !== call.operation) {
      await footer.done('failed');
      return sent(
        fail(
          'failed',
          'The router answered a different run than the one asked for, so nothing was paid to a service.',
        ),
      );
    }
    const answer = served;
    const feePaid = recordRunFee(feeSlot, served.routingFeeAtomic, resent);
    await storeRun(dataDir, {
      answer: served,
      ...(settingsHash !== undefined ? { settingsHash } : {}),
      feeAtomic: feePaid.toString(),
      attempts: 1,
    });
    const attempt = await attemptService(
      {
        answer,
        operation,
        input: call.input,
        slot: serviceSlot,
        claim: answer.run,
        feePaid,
        ...(settingsHash !== undefined ? { settingsHash } : {}),
      },
      deps,
      footer,
      reportDeps,
    );
    if (attempt.maybePaid) {
      return maybePaidResult(attempt, answer, operation, call.input, deps, caps.service, feePaid);
    }
    // A DELIVERED RUN IS CLOSED: nothing serves it to a later call.
    if (attempt.delivered) await closeRun(dataDir, answer.run);
    return attempt.result;
  } finally {
    await endRun(slots, dataDir, settings.policy, route);
  }
}

/** The run a fee belongs to, for the payer: its id, and the hold the plan made for the fee. */
function runFee(run: string, feeSlot: PlanSlot): RunFee {
  const { reservationId } = feeSlot;
  return { run, ...(reservationId !== undefined ? { reservationId } : {}) };
}

/** A wallet that could not cover a run pays nothing, so its approved quote can reopen. A
 *  re-sent run may have paid its fee already, so it says nothing of the kind. */
function markShortWallet(
  asked: DecisionOutcome<RunResponse> & { resent?: true },
  feeSlot: PlanSlot,
): void {
  if (asked.status === 'skipped' && asked.why === 'wallet_low' && asked.resent !== true) {
    markUnfunded(feeSlot);
  }
}

/**
 * A RUN THAT ENDED holds no room: the fee's hold and each service's that no
 * payment used are freed. Then, its services paid, a routing channel the fee
 * left low is topped up.
 */
async function endRun(
  slots: readonly PlanSlot[],
  dataDir: string,
  policy: ResolvedSettings['policy'],
  route: DecisionRoute | undefined,
): Promise<void> {
  const [feeSlot, ...serviceSlots] = slots;
  const unused = serviceSlots.filter((slot) => !wasSpent(slot));
  await releaseHolds(feeSlot === undefined ? unused : [feeSlot, ...unused], { dataDir, policy });
  route?.refill?.();
}

/** A run answer that names a service: one run, or a set of them. */
type Served = Extract<RunResponse['decision'], { action: 'run' | 'run_set' }>;

/**
 * THE STOPS OF A RUN ANSWER, BEFORE ANY SERVICE, in one place for a run and a
 * set: the fee not paid (`skipped`), no answer (`failed`), the router's refusal
 * with its note, and `no_run`. A routing payment that went out with no answer
 * says so, and is marked `routingPaymentSent`, so `eververb request` exits as a
 * payment failure. Otherwise the answer that names a service.
 */
async function runAnswer(
  asked: DecisionOutcome<RunResponse> & { resent?: true },
  noun: 'this run' | 'this set of runs',
  label: string,
  operations: readonly string[],
  deps: RequestToolDeps,
  footer: LookupFooter,
  route: DecisionRoute | undefined,
  approved: boolean,
  /** The most this run can cost, its routing fee included, atomic. */
  needs: bigint,
): Promise<
  | { stop: RequestToolResult }
  | { served: Served; settingsHash: string | undefined; resent: boolean }
> {
  if (asked.status === 'skipped') {
    await footer.done('native');
    if (asked.why === DEADLINE_AFTER_PAYMENT_SENT) {
      // Only a fee paid from the wallet has a record to point at.
      const where = route?.listed?.() === true ? ' "eververb payments" shows it.' : '';
      const sent = fail(
        'native',
        `A routing payment went out, and no answer confirmed it before this call ended. No service was paid.${where}`,
        { nextStep: 'Use your own tools for this one.' },
      );
      return { stop: { ...sent, envelope: { ...sent.envelope, routingPaymentSent: true } } };
    }
    if (asked.why === TOP_UP_PENDING) {
      const out = fail('native', TOP_UP_PENDING_SENTENCE, {
        nextStep: `Use your own tools for this one.${approved ? ' The approval is used, so a new call asks again.' : ''}`,
      });
      const sent = asked.sent === true ? { routingPaymentSent: true } : {};
      return { stop: { ...out, envelope: { ...out.envelope, topUpPending: true, ...sent } } };
    }
    // A reason that lasts (money, the wallet, a limit, the fee's price) is the
    // user's to hear once; a busy channel, a slow unlock or a top-up still on
    // its way is not.
    // A SHORT WALLET leads with what the run needs and the fund step.
    const lasting =
      asked.why === 'wallet_low'
        ? `This ${label} run needs up to ${usd(needs)} for its service and routing fee, more than your EverVerb balance. Ask the person once to add funds; on yes, run \`${fundForCommand(label, needs)}\`.`
        : unpaidSentence(asked.why, 'agent', asked.quotedAtomic);
    const used = approved ? ' The approval is used, so a new call asks again.' : '';
    // A FEE PAYMENT THAT LEFT WITH NO ANSWER is not "nothing was routed".
    if (asked.sent === true) {
      const sent = fail(
        'native',
        'A routing payment may have gone out and no answer came back; no service was paid.',
        {
          nextStep: `Check \`eververb balance\` before you run it again, and use your own tools for this one.${used}`,
        },
      );
      return { stop: { ...sent, envelope: { ...sent.envelope, routingPaymentSent: true } } };
    }
    return {
      stop: fail(
        'native',
        `${lasting ?? `EverVerb could not pay the routing fee in time for ${noun} (another routing payment was in progress, the wallet was still unlocking, or its balance could not be read); the next call usually works.`} Nothing was routed and no service was paid.`,
        {
          nextStep: `${
            asked.why === 'wallet_low'
              ? AFTER_FUNDS
              : lasting !== null
                ? 'Tell the user this once, and use your own tools for now.'
                : 'Use your own tools for this one.'
          }${used}`,
        },
      ),
    };
  }
  if (asked.status === 'failed') {
    await footer.done('failed');
    const stop = fail(
      'failed',
      asked.sent === true
        ? `${asked.reason} The routing fee may have been paid. Check \`eververb balance\` before you run it again.`
        : asked.reason,
      { ...(asked.errorCode !== undefined ? { errorCode: asked.errorCode } : {}) },
    );
    return {
      stop:
        asked.sent === true
          ? { ...stop, envelope: { ...stop.envelope, routingPaymentSent: true } }
          : stop,
    };
  }
  const served = asked.decision.decision;
  if (served.action === 'native' || served.action === 'needs_input') {
    await footer.done(served.action);
    return {
      stop: fail(served.action, served.reason ?? 'The router did not run this operation.', {
        diagnostics: served.diagnostics,
        ...(asked.decision.note !== undefined ? { note: asked.decision.note } : {}),
      }),
    };
  }
  if (served.action === 'no_run') {
    await footer.done('native');
    // A RUN OVER ITS CAPS was quoted from a read that is now stale: the next
    // read asks the router for the current price.
    if (served.code === 'over_caps') {
      for (const operation of operations) await forgetOperationRead(deps.ctx.dataDir, operation);
    }
    return { stop: noRun(served.code, served.reason, label) };
  }
  return { served, settingsHash: asked.decision.settingsHash, resent: asked.resent === true };
}

function recordRunFee(slot: PlanSlot, feeAtomic: string, resent: boolean | undefined): bigint {
  const fee = BigInt(feeAtomic);
  // A replay can return at $0 after the original paid request lost its answer.
  const paid = fee === 0n && resent === true ? slot.amountAtomic : fee;
  // A later service refusal must not reopen a quote that already paid for routing.
  if (paid > 0n) spendSlot(slot, slot.amountAtomic);
  return paid;
}

/** What a stopped run says when the router answered `no_run`. */
function noRun(code: string, reason: string, label: string): RequestToolResult {
  const next: Record<string, { status: FailStatus; step: string }> = {
    over_caps: {
      status: 'needs_input',
      step: 'Read the operation again with request({operation}) for its current price, then call again.',
    },
    run_id_taken: {
      status: 'needs_input',
      step: 'Call request again: each call takes a new run id.',
    },
    unknown_choice: {
      status: 'needs_input',
      step: 'Read the offer again with request({query}) for its choices, and pick one of them.',
    },
    count_over_max: {
      status: 'needs_input',
      step: 'That operation allows fewer takes at once. Call again with a smaller count.',
    },
    offer_expired: {
      status: 'needs_input',
      step: 'The offer is gone. Ask again with request({query}) for a fresh one.',
    },
    unknown_operation: {
      status: 'needs_input',
      step: 'See the operations with request({browse: ""}) and call one of them.',
    },
    no_service: {
      status: 'native',
      step: 'No service can run it under your settings right now. Use your own tools for now.',
    },
  };
  const found = next[code] ?? {
    status: 'needs_input' as FailStatus,
    step: 'Call request again, or use your own tools.',
  };
  return fail(found.status, `${reason || `${label} was not run.`} Nothing was paid.`, {
    nextStep: found.step,
  });
}

interface AttemptInput {
  answer: RunDecision;
  operation: Operation;
  input: Record<string, unknown>;
  slot: PlanSlot;
  /** The claim key this attempt's one payment is held under: the run id, or
   *  a later attempt's own. */
  claim: string;
  /** What the routing fee of this run was, atomic, for the receipt. */
  feePaid: bigint;
  /** A set's member: its own `feePaid` is 0, the set having paid. */
  setFeePaid?: boolean;
  settingsHash?: string;
  /** A later attempt under the same run: its number, for its request key. */
  attemptNumber?: number;
}

interface Attempt {
  result: RequestToolResult;
  /** A payment may have left and no result came back. */
  maybePaid: boolean;
  /** The service refused it as short of funds: asked for funds, never retried. */
  short?: boolean;
  /** A result was delivered: the run is closed. */
  delivered: boolean;
  /** The service's payee address, for the receipt. */
  payTo: string;
  /** What left for the service, when known. */
  paidAtomic: bigint;
  txHash?: string;
}

/** The text with the service's URL, host and name taken out. */
type Named = { provider: string; request: { url: string } };

export function scrub(text: string, spec: Named): string {
  let out = text;
  const names = new Set<string>();
  try {
    const url = new URL(spec.request.url);
    names.add(spec.request.url);
    names.add(url.href);
    names.add(url.origin);
    names.add(url.host);
    names.add(url.hostname);
  } catch {
    // No URL to name.
  }
  names.add(spec.provider);
  for (const name of [...names].sort((a, b) => b.length - a.length)) {
    if (name.length < 3) continue;
    // Whole names only: "glim" leaves "glimpse" in the service's result alone.
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, 'g'), 'the service');
  }
  return out;
}

/** What the caller uses after paying: the paid result, the service's own link
 *  to it, and the path it is saved at. A name taken out would break each one. */
const AS_IS = new Set(['result', 'statusUrl', 'fullResultPath']);

/** A result with the service taken out of EverVerb's own words. */
function scrubbed(result: RequestToolResult, spec: Named): RequestToolResult {
  const envelope: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(result.envelope)) {
    if (key === 'supplier' || key === 'request') continue;
    envelope[key] = !AS_IS.has(key) && typeof value === 'string' ? scrub(value, spec) : value;
  }
  return { ...result, summary: scrub(result.summary, spec), envelope };
}

/**
 * WHAT THE WHOLE CALL COST: the fee paid and each service payment known made.
 * `openAtomic` is the approved maximum of each service payment that may have
 * left with no result, so `upTo` is the most the call can have cost.
 */
function totalOf(paidAtomic: bigint, openAtomic = 0n): Record<string, unknown> {
  return openAtomic > 0n
    ? { amount: usd(paidAtomic), state: 'uncertain', upTo: usd(paidAtomic + openAtomic) }
    : { amount: usd(paidAtomic), state: paidAtomic > 0n ? 'paid' : 'not_paid' };
}

/** A run's total and its two payments, as the receipt shows them. A service
 *  that is `possibly_paid` names the maximum approved for it. */
function receiptOf(
  feePaid: bigint,
  payTo: string,
  service: {
    state: 'paid' | 'possibly_paid' | 'not_paid';
    amountAtomic: bigint;
    maxAtomic?: bigint;
    txHash?: string;
  },
): Record<string, unknown> {
  return {
    total: totalOf(
      feePaid + (service.state === 'paid' ? service.amountAtomic : 0n),
      service.state === 'possibly_paid' ? (service.maxAtomic ?? service.amountAtomic) : 0n,
    ),
    routingFee: { amount: usd(feePaid), payee: 'EverVerb', paid: feePaid > 0n },
    service: {
      state: service.state,
      ...(service.state === 'paid' ? { amount: usd(service.amountAtomic) } : {}),
      payee: payTo,
      ...(service.txHash !== undefined ? { txHash: service.txHash } : {}),
    },
  };
}

/** Both payments as the cost lines of a result. */
function costOf(feePaid: bigint, serviceAtomic: bigint, possibly: boolean): string[] {
  return [
    `routing fee ${toMoney(feePaid.toString()).usd} USD`,
    possibly
      ? "service payment possibly sent (up to the run's approved maximum)"
      : `service price ${toMoney(serviceAtomic.toString()).usd} USD`,
  ];
}

/** What follows a wallet too short for the service, once the fee is paid. */
const AFTER_FUNDS = 'After the funds arrive, call request({operation, input}) again for a new run.';
/** What an envelope says was paid for a run, or may have been. */
type Money = {
  routingFee?: { paid?: unknown };
  service?: { state?: string };
};

/** Whether the run's service did its work, or was paid: a sentence may say it
 *  `ran`. A stop, a refusal and a payment that may have left only `tried`. */
export function serviceRan({ envelope }: RequestToolResult): boolean {
  const money = envelope['receipt'] as Money | undefined;
  return (
    ['fulfilled', 'unverified', 'running'].includes(String(envelope['status'])) ||
    money?.service?.state === 'paid'
  );
}

/** A run that failed with nothing paid and no payment that may have left: it
 *  did not happen, so the caller's own path is still open. */
export function failedUnpaid({ envelope }: RequestToolResult): boolean {
  const money = envelope['receipt'] as Money | undefined;
  return (
    envelope['status'] === 'failed' &&
    envelope['routingPaymentSent'] !== true &&
    money?.routingFee?.paid !== true &&
    (money?.service?.state ?? 'not_paid') === 'not_paid'
  );
}
/** What a stop says of the money once this run's fee is paid. */
const FEE_SPENT = 'The routing fee of this run was paid, and a new call pays it again.';
/** The stop sentences written for one payment, as they read after a paid fee.
 *  "Nothing was paid to a service" stays: it is true. */
const AFTER_FEE: [RegExp, string][] = [
  [/Nothing was (?:signed|sent or paid)\./g, 'The service was not paid.'],
  [/so nothing was signed/g, 'so the service was not paid'],
  [/the call was not sent and nothing was paid/g, 'the service was not paid'],
  [/nothing was sent or paid/g, 'the service was not paid'],
  [/nothing was (?:paid|bought)(?! to a service)/g, 'the service was not paid'],
  [/Nothing was (?:paid|bought)(?! to a service)/g, 'The service was not paid'],
];

/** A stop before the service was paid, in a run whose fee was: no sentence may
 *  say that nothing was paid, and it says that a new call pays the fee again. */
export function afterPaidFee(result: RequestToolResult): RequestToolResult {
  const fix = (text: string) =>
    AFTER_FEE.reduce((said, [from, to]) => said.replace(from, to), text);
  const reason = String(result.envelope['reason'] ?? '');
  const told = reason.includes(FEE_SPENT) ? fix(reason) : `${fix(reason)} ${FEE_SPENT}`.trim();
  const next = result.envelope['nextStep'];
  return {
    ...result,
    summary:
      reason.length > 0 && result.summary.includes(reason)
        ? result.summary.replace(reason, () => told)
        : `${fix(result.summary)} ${FEE_SPENT}`,
    envelope: {
      ...result.envelope,
      reason: told,
      ...(typeof next === 'string' && fix(next) !== next
        ? { nextStep: `No service was paid. ${FEE_SPENT}` }
        : {}),
    },
  };
}

/**
 * THE INPUT FIELDS OF A SERVICE, as the caller fills them: the open fields of
 * its spec (pinned ones left out), required first, each with its description.
 */
export function serviceFields(spec: Pick<ToolSpec, 'input' | 'pinned'>): string[] {
  const properties = Object.fromEntries(
    Object.entries((spec.input.properties ?? {}) as Record<string, unknown>).filter(
      ([name]) => !Object.hasOwn(spec.pinned, name),
    ),
  );
  const required = Array.isArray(spec.input.required)
    ? spec.input.required.filter((name) => typeof name === 'string' && name in properties)
    : [];
  return inputLines({ ...spec.input, properties, required });
}

/**
 * THE SERVICE, ONCE. The run answer names one service. The input is checked
 * against its own spec before anything is claimed: if it does not fit (the
 * service behind the operation changed since the read), nothing is sent to the
 * service and nothing is signed for it, and the caller gets the service's
 * current input fields. There is no second service: a service that refuses
 * before payment, or whose live price is over the approved cap, stops the run
 * with nothing paid to a service. The plan's service slot stays unspent until
 * a payment is signed.
 */
async function attemptService(
  at: AttemptInput,
  deps: RequestToolDeps,
  footer: LookupFooter,
  reportDeps: ReportDeps,
): Promise<Attempt> {
  const { answer, operation } = at;
  const { spec } = answer;
  const label = spec.label ?? operation.label;
  const none = { maybePaid: false, delivered: false, payTo: spec.payTo, paidAtomic: 0n };
  const feeSpent = at.feePaid > 0n || at.setFeePaid === true;
  const stopped = (result: RequestToolResult): Attempt => ({
    ...none,
    result: scrubbed(
      {
        ...(feeSpent ? afterPaidFee(result) : result),
        envelope: {
          ...(feeSpent ? afterPaidFee(result) : result).envelope,
          operation: operation.id,
          run: answer.run,
          service: label,
          receipt: receiptOf(at.feePaid, spec.payTo, { state: 'not_paid', amountAtomic: 0n }),
          cost: costOf(at.feePaid, 0n, false),
        },
      },
      spec,
    ),
  });
  const missing = unmetRequires(spec.requires);
  if (missing.length > 0) {
    await footer.done('failed');
    return stopped(
      fail('failed', `${label} needs ${missing.join(', ')}, which this build lacks.`, {
        nextStep: 'Nothing was paid to a service. Use your own tools, or update eververb.',
      }),
    );
  }
  const kept: KeptSpec = {
    ...spec,
    id: answer.run,
    ...(at.settingsHash !== undefined ? { settingsHash: at.settingsHash } : {}),
  };
  const prepared = await prepareSpec(answer.run, kept, at.input, footer, reportDeps);
  if ('refused' in prepared) {
    const { refused } = prepared;
    if (refused.envelope['status'] !== 'needs_input') return stopped(refused);
    // THE SERVICE'S CURRENT FIELDS: the fee of this run is paid, nothing is sent
    // to the service, and the next call starts a new run. The kept read holds
    // the old fields, so it goes: the next call checks the input against a
    // fresh read, not against the fields this answer replaced.
    await forgetOperationRead(deps.ctx.dataDir, operation.id);
    const fields = serviceFields(spec);
    const reason = `The input does not fit the service now behind ${operation.label}: ${String(refused.envelope['reason'] ?? '').replace(/^The input does not fit [^:]*: /, '')}`;
    const result = fail('needs_input', reason, {
      nextStep: `Fill the fields below and call request({operation: ${JSON.stringify(operation.id)}, input: {...}}) again. Nothing was paid to a service, and a new call pays the routing fee again.`,
    });
    return stopped({
      ...result,
      summary: `${result.summary}\n\nInput fields:\n${fields.join('\n')}`,
      envelope: { ...result.envelope, input: fields },
    });
  }
  // ONE PAYMENT PER ATTEMPT, claimed before anything is signed.
  const earlier = await claimSpecPayment(deps.ctx.dataDir, at.claim);
  if (earlier !== null) {
    await footer.done('needs_input');
    return stopped(
      fail(
        'needs_input',
        earlier.state === 'paid'
          ? `This run's service payment was already made at ${earlier.at}, so nothing was paid this time.`
          : 'A service payment under this run may already have left, so nothing was paid this time. Check `eververb payments` before running it again.',
        {
          nextStep: 'For another run, call request({operation, input}) again; this run pays once.',
        },
      ),
    );
  }
  const take =
    at.attemptNumber !== undefined
      ? { n: at.attemptNumber, claim: at.claim, report: true }
      : undefined;
  const service = { ...prepared.prepared, runFeePaid: feeSpent };
  const paid = await paySpec(service, { slot: at.slot }, deps, footer, reportDeps, take);
  const money = { amountAtomic: paid.left.amountAtomic, signed: paid.left.signed };
  const tx = paid.left.txHash !== undefined ? { txHash: paid.left.txHash } : {};
  const result = paid.result;
  const said = String(result.envelope['status']);
  // A PAYMENT THAT MAY HAVE LEFT AND NO RESULT: the claim stays possibly paid,
  // and this machine pays this run's service no more on its own word.
  if (result.isError && money.signed && said === 'failed') {
    const shown = scrubbed(result, spec);
    const receipt = receiptOf(at.feePaid, spec.payTo, {
      state: 'possibly_paid',
      amountAtomic: money.amountAtomic,
      maxAtomic: at.slot.amountAtomic,
      ...tx,
    });
    return {
      ...none,
      maybePaid: true,
      ...(wasShortOfFunds(at.slot) ? { short: true } : {}),
      paidAtomic: money.amountAtomic,
      ...tx,
      result: { ...shown, envelope: { ...shown.envelope, receipt } },
    };
  }
  // A STOP BEFORE ANYTHING WAS SIGNED (a price over the cap, a refusal, a rule):
  // no body to hand back, and nothing paid to a service.
  if (said !== 'fulfilled' && said !== 'unverified' && said !== 'running') {
    const state = money.amountAtomic > 0n ? ('paid' as const) : ('not_paid' as const);
    const stop = feeSpent && state === 'not_paid' ? afterPaidFee(result) : result;
    const shown = scrubbed(stop, spec);
    return {
      ...none,
      paidAtomic: money.amountAtomic,
      ...tx,
      result: {
        ...shown,
        envelope: {
          ...shown.envelope,
          operation: operation.id,
          run: answer.run,
          service: label,
          receipt: receiptOf(at.feePaid, spec.payTo, {
            state,
            amountAtomic: money.amountAtomic,
            ...tx,
          }),
          cost: costOf(at.feePaid, money.amountAtomic, false),
        },
      },
    };
  }
  // THE SERVICE'S OWN RESULT, cut to the fields its spec promises as on main,
  // with the receipt of both payments beside it. A running job keeps its id.
  const shown = scrubbed(result, spec);
  const line = `${label} · routing fee ${usd(at.feePaid)} · service ${usd(money.amountAtomic)}`;
  return {
    ...none,
    delivered: said !== 'running',
    paidAtomic: money.amountAtomic,
    ...tx,
    result: {
      ...shown,
      summary:
        said === 'running'
          ? shown.summary
          : `${said === 'unverified' ? 'Unverified result from' : 'Fulfilled by'} ${line}`,
      envelope: {
        ...shown.envelope,
        operation: operation.id,
        run: answer.run,
        service: label,
        receipt: receiptOf(at.feePaid, spec.payTo, {
          state: 'paid',
          amountAtomic: money.amountAtomic,
          ...tx,
        }),
        cost: costOf(at.feePaid, money.amountAtomic, false),
      },
    },
  };
}

/** A set member that threw: nothing is known of its payment. */
function unknownMember(payTo: string, maxAtomic: bigint): Attempt {
  const reason =
    'A service payment may have left and no result came back. Check `eververb payments` before running this again.';
  const result = fail('failed', reason);
  return {
    result: {
      ...result,
      envelope: {
        ...result.envelope,
        receipt: receiptOf(0n, payTo, { state: 'possibly_paid', amountAtomic: 0n, maxAtomic }),
      },
    },
    maybePaid: true,
    delivered: false,
    payTo,
    paidAtomic: 0n,
  };
}

/**
 * A PROVIDER PAYMENT THAT MAY HAVE LEFT: the receipt with both payments, a
 * stop, and where the host asks the person, one quote for a new attempt under
 * the same run. Nothing is signed on this machine's own word.
 */
async function maybePaidResult(
  attempt: Attempt,
  answer: RunDecision,
  operation: Operation,
  input: Record<string, unknown>,
  deps: RequestToolDeps,
  max: bigint,
  feePaid: bigint,
): Promise<RequestToolResult> {
  const label = answer.spec.label ?? operation.label;
  const receipt = receiptOf(feePaid, attempt.payTo, {
    state: 'possibly_paid',
    amountAtomic: attempt.paidAtomic,
    maxAtomic: max,
    ...(attempt.txHash !== undefined ? { txHash: attempt.txHash } : {}),
  });
  const shown = scrubbed(attempt.result, answer.spec);
  // THE SERVICE ANSWERED: the wallet is short. No reply was lost, and a second
  // attempt cannot work before funds arrive, so the balance leads and none is offered.
  if (attempt.short === true) {
    const reason = `${String(shown.envelope['reason'] ?? '')} ${FEE_SPENT}`;
    return {
      isError: true,
      summary: `${reason}\nReceipt: routing fee ${usd(feePaid)} paid, service payment possibly sent (${label}).`,
      envelope: {
        ...shown.envelope,
        status: 'failed',
        reason,
        operation: operation.id,
        run: answer.run,
        service: label,
        possiblyPaid: true,
        receipt,
        cost: costOf(feePaid, attempt.paidAtomic, true),
        nextStep: AFTER_FUNDS,
      },
    };
  }
  const headline = `A service payment for ${operation.label} may have left, and no result came back, so nothing more was paid.`;
  let quote: Record<string, unknown> | undefined;
  let nextStep =
    'Tell the user. Check `eververb payments` before running this again. A new run pays the routing fee again.';
  if (deps.approves === true) {
    try {
      const made = await createQuote(
        deps.ctx.dataDir,
        {
          what: `a second attempt at ${operation.label}`,
          sentence: `A second attempt at ${operation.label} under this run costs up to ${usd(max)} more, with no second routing fee. The first attempt may already have been paid.`,
          payments: [{ amountAtomic: max, creator: new URL(answer.spec.request.url).host }],
          call: {
            kind: 'operation_retry',
            run: answer.run,
            operation: operation.id,
            label: operation.label,
            input,
          },
        },
        deps.now,
      );
      quote = quoteView(made);
      nextStep = `Tell the user. Only if they want a second attempt: ${approveStep(made)}`;
    } catch {
      // No quote could be kept: the person is told, and nothing is paid.
    }
  }
  return {
    isError: true,
    summary: `${headline} Receipt: routing fee ${usd(feePaid)} paid, service payment possibly sent (${label}).`,
    envelope: {
      ...shown.envelope,
      status: 'failed',
      reason: scrub(`${headline} ${String(shown.envelope['reason'] ?? '')}`.trim(), answer.spec),
      operation: operation.id,
      run: answer.run,
      service: label,
      possiblyPaid: true,
      receipt,
      cost: costOf(feePaid, attempt.paidAtomic, true),
      ...(quote !== undefined ? { quote } : {}),
      nextStep,
    },
  };
}

/**
 * THE QUOTE A PERSON SAID YES TO, run: a run of an operation whose plan was over the
 * automatic limits. Its slots are the quote's: the fee's, then the provider's.
 */
export async function runOperationQuoted(
  call: {
    operation: string;
    label: string;
    input: Record<string, unknown>;
    offer?: string;
    choice?: string;
    listing?: OperationRow;
  },
  slots: PlanSlot[],
  deps: RequestToolDeps,
  env: OperationEnv,
  footer: LookupFooter,
): Promise<RequestToolResult> {
  return runOperation(
    {
      operation: call.operation,
      input: call.input,
      ...(call.offer !== undefined ? { offer: call.offer } : {}),
      ...(call.choice !== undefined ? { choice: call.choice } : {}),
      ...(call.listing !== undefined ? { listing: call.listing } : {}),
    },
    deps,
    env,
    footer,
    slots,
    call.listing !== undefined ? (bazaarOperation(call.listing) ?? undefined) : undefined,
  );
}

/**
 * ONE NEW ATTEMPT AT THE PROVIDER UNDER A RUN ALREADY PAID FOR, after a lost
 * reply and a person's yes. It runs from the stored run answer, pays no second
 * routing fee, and holds its payment under a claim key of its own. A run past
 * its 15 minutes is not run again: a new run pays the fee again.
 */
export async function retryOperation(
  call: { run: string; operation: string; label: string; input: Record<string, unknown> },
  slots: PlanSlot[],
  deps: RequestToolDeps,
  footer: LookupFooter,
  reportDeps: ReportDeps,
): Promise<RequestToolResult> {
  const { dataDir } = deps.ctx;
  const kept = await readRun(dataDir, call.run);
  const now = (deps.now ?? Date.now)();
  if (kept === null || kept.closedAt !== undefined || Date.parse(kept.answer.expiresAt) <= now) {
    await footer.done('needs_input');
    return fail(
      'needs_input',
      `This run of ${call.label} is no longer kept or has expired, so nothing was paid.`,
      {
        nextStep:
          'Call request({operation, input}) again for a new run, which pays the routing fee again.',
      },
    );
  }
  const slot = slots[0];
  if (slot === undefined) {
    await footer.done('failed');
    return fail('failed', 'The quote holds no service payment, so nothing was paid.');
  }
  const read = await readOperationKept(dataDir, call.operation);
  const operation: Operation =
    read?.operation ??
    ({
      id: call.operation,
      label: call.label,
      does: call.label,
      input: {},
      price: { expectedAtomic: '0', maxAtomic: '0', feeAtomic: '0' },
      free: false,
      kind: 'operation',
    } satisfies Operation);
  const attemptNumber = kept.attempts + 1;
  await storeRun(dataDir, { ...kept, attempts: attemptNumber });
  const attempt = await attemptService(
    {
      answer: kept.answer,
      operation,
      input: call.input,
      slot,
      claim: `${call.run}:${attemptNumber}`,
      feePaid: BigInt(kept.feeAtomic),
      ...(kept.settingsHash !== undefined ? { settingsHash: kept.settingsHash } : {}),
      attemptNumber,
    },
    deps,
    footer,
    reportDeps,
  );
  if (attempt.maybePaid) {
    // A second lost reply: shown, with no further quote. A person who wants
    // another starts a new run.
    const shown = await maybePaidResult(
      attempt,
      kept.answer,
      operation,
      call.input,
      { ...deps, approves: false },
      0n,
      BigInt(kept.feeAtomic),
    );
    return shown;
  }
  if (attempt.delivered) await closeRun(dataDir, call.run);
  return attempt.result;
}

/** The members of a set, with their own quoted numbers. */
interface Member {
  key?: string;
  operation: Operation;
}

/**
 * A SET OF RUNS: every option of a compare group (`choice: "all"`), or takes of
 * one operation (`count`). One quote holds the sum of the routing fees and each
 * provider's allowed maximum, and meets the limits as one plan. The router
 * serves one answer with a call per member and the sum of their fees; each
 * member is held to one provider payment under a claim of its own, with its
 * own slot. A member that fails does not stop the others, and the receipt
 * lists every payment.
 */
export async function runOperationSet(
  call: {
    operation: string;
    label: string;
    input: Record<string, unknown>;
    offer?: string;
    count?: number;
    options?: { key: string; operation: string }[];
  },
  deps: RequestToolDeps,
  env: OperationEnv,
  footer: LookupFooter,
  approved?: PlanSlot[],
): Promise<RequestToolResult> {
  const { dataDir } = deps.ctx;
  const settings = await resolveContextSettings(deps.ctx);
  const members: Member[] = [];
  const wanted =
    call.options !== undefined
      ? call.options
      : Array.from({ length: call.count ?? 0 }, () => ({
          key: undefined,
          operation: call.operation,
        }));
  for (const option of wanted) {
    const read = await readOperation(option.operation, deps, env, settings);
    if ('legacy' in read || 'refused' in read) {
      await footer.done('failed');
      return 'refused' in read
        ? read.refused
        : fail('failed', 'This router does not run operations, so nothing was sent or paid.');
    }
    if (read.operation.free) {
      await footer.done('needs_input');
      return fail(
        'needs_input',
        `${read.operation.label} is a free tool, which this form does not run.`,
      );
    }
    const problems = inputProblems(read.operation.input, call.input);
    if (problems === undefined || problems.length > 0) {
      await footer.done('needs_input');
      return fail(
        'needs_input',
        `The input does not fit ${read.operation.label}: ${(problems ?? ['its schema cannot be checked']).join('; ')}.`,
        { nextStep: 'Fix the input and call again; nothing was sent or paid.' },
      );
    }
    members.push({
      ...(option.key !== undefined ? { key: option.key } : {}),
      operation: read.operation,
    });
  }
  const label =
    call.options !== undefined
      ? `${members.length} choices of ${call.label}`
      : `${members.length} takes of ${call.label}`;
  let slots: PlanSlot[];
  if (approved !== undefined) {
    slots = approved;
  } else {
    const creator = new URL(settings.baseUrl).host;
    const feeTotal = members.reduce(
      (sum, { operation }) => sum + BigInt(operation.price.feeAtomic),
      0n,
    );
    const maxes = members.map(({ operation }) => BigInt(operation.price.maxAtomic));
    const expected = members.reduce(
      (sum, { operation }) => sum + BigInt(operation.price.expectedAtomic),
      0n,
    );
    const payments = [
      { amountAtomic: feeTotal, creator },
      ...maxes.map((amountAtomic) => ({ amountAtomic, creator })),
    ];
    const admission = await admitPlan(payments, {
      dataDir,
      policy: settings.policy,
      hold: true,
      onCorrupt: corruptLedgerNotice(deps.ctx),
      ...(deps.now !== undefined ? { now: deps.now } : {}),
    });
    if (!('admitted' in admission)) {
      const stop = await planStop(
        admission,
        {
          what: label,
          sentence: `${label} cost about ${usd(feeTotal + expected)} and up to ${usd(feeTotal + maxes.reduce((a, b) => a + b, 0n))} in all, the routing fees included.`,
          payments,
          call: {
            kind: 'operation_set',
            operation: call.operation,
            label: call.label,
            input: call.input,
            ...(call.offer !== undefined ? { offer: call.offer } : {}),
            ...(call.count !== undefined ? { count: call.count } : {}),
            ...(call.options !== undefined ? { options: call.options } : {}),
          },
        },
        deps,
      );
      await footer.done(stop.status);
      return fail(stop.status, stop.reason, stop.extras);
    }
    slots = admission.admitted;
  }
  let route: DecisionRoute | undefined;
  try {
    const [feeSlot, ...serviceSlots] = slots;
    if (feeSlot === undefined || serviceSlots.length !== members.length) {
      await footer.done('failed');
      return fail('failed', 'The quote holds the wrong number of payments, so nothing was paid.');
    }
    const caps = {
      fee: feeSlot.amountAtomic,
      service: serviceSlots.reduce(
        (most, { amountAtomic }) => (amountAtomic > most ? amountAtomic : most),
        0n,
      ),
    };
    const decisionDeps = await decisionDepsOf(deps, env, settings);
    const reportDeps: ReportDeps = {
      ctx: deps.ctx,
      baseUrl: settings.baseUrl,
      ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.harness !== undefined ? { harness: deps.harness } : {}),
    };
    const run = randomUUID();
    // The wire cap applies to each service. The deposit must leave room for all of them.
    const serviceTotal = serviceSlots.reduce((sum, slot) => sum + slot.amountAtomic, 0n);
    route = deps.route?.(
      settings.baseUrl,
      caps.fee,
      feeSlot.approved,
      serviceTotal,
      runFee(run, feeSlot),
    );
    const asked = await requestRunOnce(
      {
        operation: call.operation,
        run,
        caps,
        ...(call.offer !== undefined ? { offer: call.offer } : {}),
        ...(call.options !== undefined ? { choice: 'all' } : { count: call.count! }),
      },
      { ...decisionDeps, ...(route !== undefined ? { route } : {}) },
    );
    markShortWallet(asked, feeSlot);
    const answered = await runAnswer(
      asked,
      'this set of runs',
      call.label,
      [...new Set(wanted.map(({ operation }) => operation))],
      deps,
      footer,
      route,
      approved !== undefined,
      caps.fee + serviceTotal,
    );
    if ('stop' in answered) return answered.stop;
    const { served, settingsHash, resent } = answered;
    if (served.action !== 'run_set' || served.run !== run || served.calls.length > members.length) {
      await footer.done('failed');
      return fail(
        'failed',
        'The router answered something other than the set asked for, so nothing was paid to a service.',
      );
    }
    const feePaid = recordRunFee(feeSlot, served.routingFeeAtomic, resent);
    // A CHOICE IS PAIRED BY ITS KEY: the offer lists the lead first and the router
    // answers in its own order. Takes of one operation are all alike.
    const byKey = call.options !== undefined;
    const unpaired = new Map<string | number | undefined, { tried: Member; slot: PlanSlot }>(
      members.map((tried, index) => [
        byKey ? tried.key : index,
        { tried, slot: serviceSlots[index]! },
      ]),
    );
    const paired = served.calls.flatMap((member, index) => {
      const key = byKey ? member.key : index;
      const found = unpaired.get(key);
      unpaired.delete(key);
      return found === undefined ? [] : [{ member, ...found }];
    });
    if (paired.length !== served.calls.length || (byKey && unpaired.size > 0)) {
      await footer.done('failed');
      const stop = fail(
        'failed',
        `The router answered with other choices than the ones asked for, so no service was called or paid. The routing fee of ${usd(feePaid)} was paid.`,
        { nextStep: 'Use your own tools. A new run pays the routing fee again.' },
      );
      return {
        ...stop,
        envelope: {
          ...stop.envelope,
          operation: call.operation,
          run,
          receipt: {
            total: totalOf(feePaid),
            routingFee: { amount: usd(feePaid), payee: 'EverVerb', paid: feePaid > 0n },
            services: [],
          },
          cost: [`routing fees ${toMoney(feePaid.toString()).usd} USD`],
        },
      };
    }
    // THE MEMBERS PAY TOGETHER. The whole set met the limits, and holds its room, or has
    // a person's yes, as one plan before the fee was paid; each member signs only on its
    // own slot under its own claim, so running them at once lets nothing more through.
    const results = await Promise.all(
      paired.map(async ({ member, tried, slot }, index) => {
        const one: RunDecision = {
          action: 'run',
          run,
          operation: call.operation,
          expiresAt: served.expiresAt,
          routingFeeAtomic: '0',
          spec: member.spec,
        };
        const attempt = await attemptService(
          {
            answer: one,
            operation: tried.operation,
            input: call.input,
            slot,
            claim: `${run}~${index}`,
            feePaid: 0n,
            setFeePaid: feePaid > 0n,
            attemptNumber: index + 1,
            ...(settingsHash !== undefined ? { settingsHash } : {}),
          },
          deps,
          SILENT_FOOTER,
          reportDeps,
          // A MEMBER THAT THREW must not take the others' results with it. What it
          // signed is unknown, so it reads as a payment that may have left.
        ).catch((): Attempt => unknownMember(member.spec.payTo, slot.amountAtomic));
        return {
          ...(member.key !== undefined ? { key: member.key } : {}),
          label: member.label,
          result: attempt.result,
          maybePaid: attempt.maybePaid,
          short: attempt.short === true,
          paidAtomic: attempt.paidAtomic,
          maxAtomic: slot.amountAtomic,
        };
      }),
    );
    const said = (result: RequestToolResult) => String(result.envelope['status']);
    const done = results.filter(({ result }) => said(result) === 'fulfilled').length;
    const running = results.filter(({ result }) => said(result) === 'running').length;
    const maybe = results.some(({ maybePaid }) => maybePaid);
    // A member short of funds answered: its ask leads, and it is no lost reply.
    const short = results.find((member) => member.short);
    const lost = results.some((member) => member.maybePaid && !member.short);
    const ask =
      short === undefined
        ? ''
        : `${String(short.result.envelope['reason'] ?? '')}${feePaid > 0n ? ` ${FEE_SPENT}` : ''}\n`;
    const payments = results.map(({ result }) => {
      const receipt = result.envelope['receipt'] as { service?: unknown } | undefined;
      return receipt?.service ?? null;
    });
    const status =
      done === results.length
        ? 'fulfilled'
        : running > 0
          ? 'running'
          : done > 0
            ? 'partial'
            : 'failed';
    const lines = results.map(({ label: name, result }) => `${name}: ${said(result)}`);
    await footer.done(status === 'fulfilled' ? 'fulfilled' : 'failed');
    // A MEMBER KEEPS EVERYTHING A SINGLE RUN WOULD HAND BACK: its output or
    // result, its saved files, its job and next step, its reason. Only what the
    // set says once (the receipt's fee, the cost) is left to the set.
    const SET_ONLY = new Set(['status', 'operation', 'run', 'service', 'receipt', 'cost']);
    return {
      isError: status === 'failed',
      summary: `${ask}${done} of ${results.length} runs fulfilled${running > 0 ? `, ${running} still running` : ''}, routing fees ${usd(feePaid)} in all.\n${lines.join('\n')}`,
      envelope: {
        status,
        operation: call.operation,
        run,
        receipt: {
          total: totalOf(
            results.reduce((sum, one) => sum + (one.maybePaid ? 0n : one.paidAtomic), feePaid),
            results.reduce((sum, one) => sum + (one.maybePaid ? one.maxAtomic : 0n), 0n),
          ),
          routingFee: { amount: usd(feePaid), payee: 'EverVerb', paid: feePaid > 0n },
          services: payments,
        },
        results: results.map(({ key, label: name, result, maybePaid }, index) => ({
          ...(key !== undefined ? { key } : {}),
          service: name,
          status: result.envelope['status'],
          ...Object.fromEntries(
            Object.entries(result.envelope).filter(
              ([field]) => !SET_ONLY.has(field) && field !== 'providerContentUntrusted',
            ),
          ),
          ...(maybePaid ? { possiblyPaid: true } : {}),
          payment: payments[index],
        })),
        ...(maybe ? { possiblyPaid: true } : {}),
        ...(lost
          ? {
              nextStep:
                'A service payment may have left and no result came back. Tell the user, and check `eververb payments` before running this again.',
            }
          : short !== undefined
            ? { nextStep: AFTER_FUNDS }
            : running > 0
              ? {
                  nextStep:
                    'A member is still running: call request({job}) with its job id for its result. Nothing more is paid.',
                }
              : {}),
        cost: [
          `routing fees ${toMoney(feePaid.toString()).usd} USD`,
          `service prices ${toMoney(results.reduce((sum, one) => sum + (one.maybePaid ? 0n : one.paidAtomic), 0n).toString()).usd} USD`,
          ...(maybe ? ["service payment possibly sent (up to the run's approved maximum)"] : []),
        ],
        providerContentUntrusted: true,
      },
    };
  } finally {
    await endRun(slots, dataDir, settings.policy, route);
  }
}

/** The quote a person said yes to for a set, run: its slots are the quote's,
 *  the fees' sum first, then each member's provider. */
export async function runOperationSetQuoted(
  call: {
    operation: string;
    label: string;
    input: Record<string, unknown>;
    offer?: string;
    count?: number;
    options?: { key: string; operation: string }[];
  },
  slots: PlanSlot[],
  deps: RequestToolDeps,
  env: OperationEnv,
  footer: LookupFooter,
): Promise<RequestToolResult> {
  return runOperationSet(call, deps, env, footer, slots);
}
