import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { FileClientChannelStorage } from '@x402/evm/batch-settlement/client/file-storage';
import { ATOMIC_RE } from '../lib/ids';
import { payerDir } from './fee';
import { modelChannelDir } from './model-channel';
import { readPaidRecords } from './paid';

/**
 * The wallet's routing channels, from the SDK's own files: what each one was
 * deposited (`balance`) and what the router has charged against it
 * (`chargedCumulativeAmount`). Local estimates, with no chain read.
 *
 * Not hook-safe (it loads the x402 SDK's storage), so `fee.ts` does not carry it.
 */
async function channels(
  dir: string,
): Promise<{ depositedAtomic: bigint; leftAtomic: bigint; refunded: boolean }[]> {
  const storage = new FileClientChannelStorage({ directory: dir });
  const out: { depositedAtomic: bigint; leftAtomic: bigint; refunded: boolean }[] = [];
  for (const name of await readdir(join(dir, 'client')).catch(() => [] as string[])) {
    const id = /^(0x[0-9a-f]{64})\.json$/.exec(name)?.[1];
    const channel = id === undefined ? undefined : await storage.get(id).catch(() => undefined);
    if (channel === undefined) continue;
    const depositedAtomic = BigInt(channel.balance ?? '0');
    const left = depositedAtomic - BigInt(channel.chargedCumulativeAmount ?? '0');
    // Set by a refund (routing-refund.ts); the next fee moves the charged amount past it.
    const refundedAt = (channel as { refundedAt?: string }).refundedAt;
    out.push({
      depositedAtomic,
      leftAtomic: left > 0n ? left : 0n,
      refunded: refundedAt !== undefined && refundedAt === channel.chargedCumulativeAmount,
    });
  }
  return out;
}

/** Whether the routing money was refunded and no fee has been paid since. */
export async function refundedSinceLastFee(dataDir: string, address: string): Promise<boolean> {
  return (await channels(payerDir(dataDir, address))).some((channel) => channel.refunded);
}

async function bestCredit(dir: string): Promise<bigint> {
  let best = 0n;
  for (const { leftAtomic } of await channels(dir)) {
    if (leftAtomic > best) best = leftAtomic;
  }
  return best;
}

/**
 * What the wallet has set aside in the active routing channel, or in the
 * model routing channel. Each directory may contain earlier channel records,
 * so take its largest available balance.
 */
export async function channelCredit(
  dataDir: string,
  address: string,
  lane: 'tool' | 'model-routing' = 'tool',
  origin?: string,
): Promise<bigint> {
  if (lane === 'tool') return bestCredit(payerDir(dataDir, address));
  if (!origin) throw new Error('Model credit requires its server origin');
  return bestCredit(modelChannelDir(dataDir, address, lane, origin));
}

/**
 * WHAT ROUTING HAS COST, the routing total status and wallet balance show:
 * the deposits sent less the credit they still hold, over every channel file
 * this wallet has here, plus the fees it paid directly that are confirmed.
 * Offers show no fee, so this is where a person finds it.
 */
export async function routingSpent(dataDir: string, address: string): Promise<bigint> {
  let total = 0n;
  for (const { depositedAtomic, leftAtomic } of await channels(payerDir(dataDir, address))) {
    total += depositedAtomic - leftAtomic;
  }
  // A fee paid from the wallet is in no channel file: its record holds it.
  const wallet = address.toLowerCase();
  for (const record of await readPaidRecords(dataDir)) {
    if (
      record.routingFee !== undefined &&
      record.settlement === 'settled' &&
      record.payer?.toLowerCase() === wallet &&
      ATOMIC_RE.test(record.amountAtomic)
    ) {
      total += BigInt(record.amountAtomic);
    }
  }
  return total;
}
