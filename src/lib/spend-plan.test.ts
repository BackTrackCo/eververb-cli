import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spendLedgerPath } from './paths';
import type { SpendPolicy } from './policy';
import { readSpendSummary, spentOf } from './spend-ledger';
import { admitPlan } from './spend-plan';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'eververb-plan-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const policy = (over: Partial<SpendPolicy> = {}): SpendPolicy => ({
  maxAutoSpendAtomic: 2_000_000n,
  sessionBudgetAtomic: 2_000_000n,
  allowlistCreators: [],
  ...over,
});

/** A fee and a service maximum, to one host. */
const PLAN = [
  { amountAtomic: 50_000n, creator: 'router.test' },
  { amountAtomic: 1_100_000n, creator: 'router.test' },
];

const spent = async (now?: () => number): Promise<bigint> => {
  const ledger = await readSpendSummary(dir, now !== undefined ? { now } : {});
  return ledger === null ? 0n : spentOf(ledger);
};

describe('a plan that is held', () => {
  it('admits one of two plans started at one time when the budget has room for one', async () => {
    const admit = () => admitPlan(PLAN, { dataDir: dir, policy: policy(), hold: true });
    const results = await Promise.all([admit(), admit()]);
    expect(results.filter((r) => 'admitted' in r)).toHaveLength(1);
    expect(results.filter((r) => 'over' in r)).toHaveLength(1);
    expect(await spent()).toBe(1_150_000n);
  });

  it('counts the total at once, one hold for each payment', async () => {
    const admission = await admitPlan(PLAN, { dataDir: dir, policy: policy(), hold: true });
    if (!('admitted' in admission)) throw new Error('not admitted');
    const ledger = await readSpendSummary(dir);
    expect(await spent()).toBe(1_150_000n);
    expect(admission.admitted.map((slot) => slot.reservationId)).toEqual(
      (ledger!.reservations as unknown as { id: string }[]).map((r) => r.id),
    );
  });

  it('holds nothing for a payment of 0', async () => {
    const admission = await admitPlan([{ amountAtomic: 0n, creator: 'router.test' }, PLAN[1]!], {
      dataDir: dir,
      policy: policy(),
      hold: true,
    });
    if (!('admitted' in admission)) throw new Error('not admitted');
    expect(admission.admitted[0]!.reservationId).toBeUndefined();
    expect(admission.admitted[1]!.reservationId).toBeTypeOf('string');
    expect((await readSpendSummary(dir))!.reservations).toHaveLength(1);
  });

  it.each<[string, Partial<SpendPolicy>, 'over' | 'refused']>([
    ['a plan over the per-call limit', { maxAutoSpendAtomic: 1_000_000n }, 'over'],
    ['a plan over the daily budget', { sessionBudgetAtomic: 1_000_000n }, 'over'],
    ['a payee that is not allowed', { allowlistCreators: ['someone-else.test'] }, 'refused'],
  ])('writes nothing for %s', async (_label, change, outcome) => {
    const admission = await admitPlan(PLAN, { dataDir: dir, policy: policy(change), hold: true });
    expect(admission).toHaveProperty(outcome);
    await expect(stat(spendLedgerPath(dir))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('no longer counts eleven minutes later', async () => {
    let now = 1_800_000_000_000;
    const clock = () => now;
    await admitPlan(PLAN, { dataDir: dir, policy: policy(), hold: true, now: clock });
    expect(await spent(clock)).toBe(1_150_000n);
    now += 11 * 60_000;
    expect(await spent(clock)).toBe(0n);
    const again = await admitPlan(PLAN, {
      dataDir: dir,
      policy: policy(),
      hold: true,
      now: clock,
    });
    expect(again).toHaveProperty('admitted');
  });
});
