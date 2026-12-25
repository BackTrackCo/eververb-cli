import { CliError } from '../lib/errors';
import { resolveContextSettings } from '../lib/settings';
import { readUsdcBalanceWithFallback } from '../lib/usdc-balance';
import { resolveSpendAuthorizer, resolveWalletProvider } from '../lib/wallet';
import { createLocalSpendAuthorizer } from '../lib/wallet/spend';
import type { CommandContext, CommandResult } from '../context';
import { chainReader, RoutingPayer } from './routing-payer';
import { runRequestTool, type RequestToolDeps, type RequestToolResult } from './tool';

/**
 * `eververb request`, FOR SCRIPTS: the `request` tool's operation forms from a shell.
 * It prints the tool's own envelope (the same `status`, `operation`, `run`,
 * `output`, `receipt` and `fullResultPath` the model reads), obeys the same
 * spend limits, and ends with an exit code per status. It never asks anyone
 * (no `approve`): a run over the limits is refused with nothing paid, and
 * says what it would cost. The input stays on this machine.
 *
 * Exit codes follow the CLI's: 0 a fulfilled run or a read; 2 an input the
 * operation does not take; 3 refused (over the limits, or not routed); 4 a
 * failure or no result after money may have moved, a job still running
 * included; 1 any other failure. `--job <id>` collects a running job.
 */

export interface RequestCommandArgs {
  operation?: string;
  /** A job an earlier run left running: polled, nothing paid. */
  job?: string;
  /** The input as JSON text; absent reads the operation. */
  input?: string;
  choice?: string;
}

/** The exit-code class of a result that is not fulfilled. */
function failureOf(result: RequestToolResult, collecting = false): CliError {
  const status = String(result.envelope['status'] ?? 'failed');
  const message = result.summary;
  const details = result.envelope;
  if (status === 'needs_input') return new CliError('USAGE', message, { details });
  if (status === 'running' || status === 'partial') {
    const job = result.envelope['job'];
    return new CliError('PAYMENT_FAILED', message, {
      details,
      ...(typeof job === 'string'
        ? { fix: `Run \`eververb request --job ${job}\` for its result; nothing more is paid.` }
        : {}),
    });
  }
  if (status === 'needs_approval') return new CliError('POLICY_REFUSED', message, { details });
  // A routing payment that went out with no answer is money that moved.
  if (status === 'native' && result.envelope['routingPaymentSent'] !== true)
    return new CliError('REFUSED', message, { details });
  if (status === 'native') return new CliError('PAYMENT_FAILED', message, { details });
  type ServicePayment = { state?: string } | null;
  const receipt = result.envelope['receipt'] as
    | { service?: ServicePayment; services?: ServicePayment[]; routingFee?: { paid?: boolean } }
    | undefined;
  // A job exists only past a payment, so one that ended badly is past one too.
  const moved =
    collecting ||
    result.envelope['possiblyPaid'] === true ||
    result.envelope['routingPaymentSent'] === true ||
    receipt?.routingFee?.paid === true ||
    receipt?.service?.state === 'paid' ||
    receipt?.services?.some((service) => service?.state === 'paid') === true;
  return new CliError(moved ? 'PAYMENT_FAILED' : 'API_UNREACHABLE', message, { details });
}

export async function runRequestCommand(
  ctx: CommandContext,
  args: RequestCommandArgs,
  seams: Partial<RequestToolDeps> = {},
): Promise<CommandResult> {
  const forms = args.job !== undefined ? [args.operation, args.input, args.choice] : [];
  if (
    (args.job === undefined && args.operation === undefined) ||
    forms.some((v) => v !== undefined)
  )
    throw new CliError('USAGE', 'Name an --operation, or a --job alone.');
  let input: Record<string, unknown> | undefined;
  if (args.input !== undefined) {
    try {
      const parsed: unknown = JSON.parse(args.input);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('not an object');
      }
      input = parsed as Record<string, unknown>;
    } catch {
      throw new CliError('USAGE', '--input takes one JSON object, such as \'{"query":"x402"}\'.');
    }
  }
  const settings = await resolveContextSettings(ctx);
  const provider = resolveWalletProvider(ctx);
  const authorizer = resolveSpendAuthorizer(ctx, settings.policy);
  const payer = new RoutingPayer({
    dataDir: ctx.dataDir,
    getSigner: () => provider.getSigner(),
    policy: async () => (await resolveContextSettings(ctx)).policy,
    authorizer: (policy) => createLocalSpendAuthorizer({ dir: ctx.dataDir, policy }),
    walletBalance: (address, timeoutMs) =>
      readUsdcBalanceWithFallback(address, settings.rpcUrl, { timeoutMs }),
    readContract: chainReader(settings.rpcUrl),
  });
  try {
    const result = await runRequestTool(
      args.job !== undefined
        ? { job: args.job }
        : {
            operation: args.operation!,
            ...(input !== undefined ? { input } : {}),
            ...(args.choice !== undefined ? { choice: args.choice } : {}),
          },
      {
        ctx,
        provider,
        authorizer,
        route: payer.routeFor.bind(payer),
        approves: false,
        ...seams,
      },
    );
    if (
      result.isError ||
      ['needs_input', 'needs_approval', 'native', 'running', 'partial'].includes(
        String(result.envelope['status']),
      )
    ) {
      throw failureOf(result, args.job !== undefined);
    }
    return { data: result.envelope, humanLines: [result.summary] };
  } finally {
    await payer.idle();
  }
}
