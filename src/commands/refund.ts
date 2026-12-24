import type { Hex } from 'viem';
import { CliError } from '../lib/errors';
import { toMoney } from '../lib/money';
import { resolveContextSettings } from '../lib/settings';
import { resolveWalletProvider } from '../lib/wallet';
import type { WalletProvider } from '../lib/wallet/provider';
import type { CommandContext, CommandResult } from '../context';
import { BatchSeller } from '../router/neon-seller';
import { NeonRefunds, type ChannelEntry, type WithdrawChain } from '../router/neon-refund';
import { withdrawChain } from '../router/neon-withdraw';
import { ModelJobStore } from '../router/model-job';
import { resolveNeonVoucherCalls } from '../router/neon-transport';
import { chainReader, type ChainRead } from '../router/routing-payer';
import { refundRouting, type RoutingRefund } from '../router/routing-refund';

const dollars = (atomic: string) => `$${toMoney(atomic).usd}`;

/** One channel in a person's words. */
function line(entry: ChannelEntry): string {
  const who = new URL(entry.terms.url).host;
  switch (entry.state) {
    case 'refunded':
      return `● ${who}: refunded${entry.refundedAtomic ? ` ${dollars(entry.refundedAtomic)}` : ''} to your wallet`;
    case 'withdrawn':
      return `● ${who}: withdrawn ${dollars(entry.refundedAtomic ?? '0')} to your wallet`;
    case 'empty':
      return `○ ${who}: nothing left in the channel`;
    case 'withdrawal_started': {
      const w = entry.withdrawal;
      return w
        ? `◐ ${who}: withdrawal of ${dollars(w.amountAtomic)} started; it can be finished ${w.delayS} seconds after it began. Run \`eververb refund\` again then.`
        : `◐ ${who}: withdrawal started. Run \`eververb refund\` again after its wait.`;
    }
    default:
      return `✗ ${who}: not refunded yet${entry.note ? ` (${entry.note})` : ''}. Run \`eververb refund\` again.`;
  }
}

/** The routing channel in a person's words; none for one that held nothing. */
function routingLines(routing: RoutingRefund): string[] {
  if (routing.state === 'empty') return [];
  if (routing.state === 'refunded') {
    const amount = routing.refundedAtomic ? ` ${dollars(routing.refundedAtomic)}` : '';
    return [
      `● Routing fees: refunded${amount} to your wallet`,
      '  A later paid call sets money aside again.',
    ];
  }
  return [
    `✗ Routing fees: not refunded yet${routing.note ? ` (${routing.note})` : ''}. Run \`eververb refund\` again.`,
  ];
}

/** One part of the refund, which fails by itself. */
async function part<T>(
  run: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: unknown; note: string }> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    const note = error instanceof Error ? error.message : String(error);
    return { ok: false, error, note: note.slice(0, 400) };
  }
}

/**
 * `eververb refund`: returns what is left of the money set aside for routing fees
 * ({@link refundRouting}), and asks again for the remainder of every Neon channel a job left, from the seller
 * and payee each job was paid under (saved with the job, never looked up again). A seller that
 * does not answer the cooperative refund gets the channel's timed on-chain withdrawal, which
 * costs a little gas and waits the channel's delay before it can be finished.
 */
export async function runRefund(
  ctx: CommandContext,
  deps: {
    refunds?: NeonRefunds;
    chain?: WithdrawChain;
    provider?: WalletProvider;
    fetchImpl?: typeof fetch;
    readContract?: ChainRead;
  } = {},
): Promise<CommandResult> {
  const settings = await resolveContextSettings(ctx);
  const provider = resolveWalletProvider(
    ctx,
    deps.provider !== undefined ? { provider: deps.provider } : {},
  );
  const refunds =
    deps.refunds ??
    new NeonRefunds({
      dataDir: ctx.dataDir,
      // A channel a Neon job in another session still pays from is left alone.
      live: (jobId) => new ModelJobStore(ctx.dataDir).runnerLive(jobId),
      // A retired channel the chain shows finished resolves the vouchers its jobs left unknown.
      resolve: (finished) => resolveNeonVoucherCalls(ctx.dataDir, finished),
      payer: (terms, salt) =>
        new BatchSeller({
          dataDir: ctx.dataDir,
          terms,
          ...(salt ? { salt: salt as Hex } : {}),
          provider,
          admit: async () => {
            throw new CliError('POLICY_REFUSED', 'A refund deposits nothing.');
          },
          readContract: chainReader(settings.rpcUrl),
        }),
    });
  // Both parts need the signer: it is read once.
  let reading: ReturnType<WalletProvider['getSigner']> | undefined;
  const signer = () => (reading ??= provider.getSigner());
  const neon = await part(async () =>
    refunds.retry(deps.chain ?? withdrawChain({ signer: await signer(), rpcUrl: settings.rpcUrl })),
  );
  const asked = await part(async () =>
    refundRouting({
      dataDir: ctx.dataDir,
      baseUrl: settings.baseUrl,
      signer: await signer(),
      readContract: deps.readContract ?? chainReader(settings.rpcUrl),
      ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
    }),
  );
  // Neither part could ask anything, as with no wallet: the command fails with its fix.
  if (!neon.ok && !asked.ok) throw neon.error;
  const channels = neon.ok ? neon.value : [];
  const open = channels.filter((entry) => entry.state !== 'empty');
  const routing: RoutingRefund = asked.ok ? asked.value : { state: 'failed', note: asked.note };
  const routed = routingLines(routing);
  return {
    data: {
      channels: channels.map((entry) => ({
        seller: new URL(entry.terms.url).host,
        state: entry.state,
        // The last refund's amount and transaction, only where the state says it happened: an
        // empty channel found nothing to take back now, whatever an earlier refund returned.
        ...(entry.refundedAtomic && (entry.state === 'refunded' || entry.state === 'withdrawn')
          ? { refundedAtomic: entry.refundedAtomic }
          : {}),
        ...(entry.transaction && (entry.state === 'refunded' || entry.state === 'withdrawn')
          ? { transaction: entry.transaction }
          : {}),
        ...(entry.retired ? { retired: true } : {}),
        ...(entry.withdrawal ? { withdrawal: entry.withdrawal } : {}),
        ...(entry.note ? { note: entry.note } : {}),
      })),
      ...(neon.ok ? {} : { channelsError: neon.note }),
      routing: { ...routing },
    },
    humanLines: [
      ...routed,
      ...(!neon.ok
        ? [`✗ Neon channels: not refunded yet (${neon.note}). Run \`eververb refund\` again.`]
        : channels.length > 0
          ? (open.length > 0 ? open : channels).map(line)
          : routed.length > 0
            ? []
            : ['  No Neon channel is on record.']),
    ],
  };
}
