import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { testCtx } from '../context-test-utils';
import { CliError } from '../lib/errors';
import { runRouterUsage } from './usage';

/**
 * `eververb usage`: the local ledger, totalled by day, as a table whose header
 * names the window. An older version's account rows are not in it.
 */

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'router-usage-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const ctx = () => testCtx(dir, { json: false });

const NOW = Date.parse('2026-10-23T18:00:00.000Z');

function row(ts: string, over: Record<string, unknown>) {
  return JSON.stringify({
    version: 1,
    ts,
    capabilityId: 'x',
    provider: 'Exa',
    url: 'https://x.test',
    sent: '{}',
    amountAtomic: '7000',
    settlement: 'settled',
    savedFiles: [],
    ...over,
  });
}

describe('usage', () => {
  it('totals each day, without account rows, and leaves out what is older', async () => {
    await mkdir(join(dir, 'paid'), { recursive: true });
    await writeFile(
      join(dir, 'paid', 'ledger.jsonl'),
      [
        row('2026-10-01T10:00:00.000Z', {}),
        row('2026-10-22T10:00:00.000Z', {}),
        row('2026-10-23T10:00:00.000Z', { source: 'tenjin' }),
        row('2026-10-23T11:00:00.000Z', { amountAtomic: '3000' }),
        // Signed, and never used: the chain says so, so nothing left the balance.
        row('2026-10-23T11:30:00.000Z', { amountAtomic: '50000', settlement: 'not_charged' }),
        // An older version's call on the user's own account: nothing paid it here.
        row('2026-10-23T12:00:00.000Z', { source: 'apify', settlement: 'account' }),
      ].join('\n') + '\n',
    );
    const result = await runRouterUsage(ctx(), {}, { now: () => NOW });
    expect(result.humanLines).toEqual([
      'Last 7 days  calls    cost',
      '  Oct 23         2    $0.01',
      '  Oct 22         1    $0.01',
      `  ${'─'.repeat(25)}`,
      '  Total               $0.02  from your EverVerb balance',
      "Routing fees aren't in this history. For longer: eververb usage --since 30d",
    ]);
    expect(result.data).toMatchObject({
      totals: { balanceCalls: 3 },
      days: [
        { day: '2026-10-23', calls: 2 },
        { day: '2026-10-22', calls: 1 },
      ],
    });
    const day = await runRouterUsage(ctx(), { since: '24h' }, { now: () => NOW });
    expect(day.humanLines?.[0]).toMatch(/^Last 24 hours /);
    expect(day.data).toMatchObject({ totals: { balanceCalls: 2 } });
  });

  it('takes 24h, 7d, 30d or a date, and nothing else', async () => {
    const empty = await runRouterUsage(ctx(), { since: '2026-10-20' }, { now: () => NOW });
    expect(empty.humanLines).toEqual(['No lookups since 2026-10-20.']);
    await expect(runRouterUsage(ctx(), { since: 'last week' }, { now: () => NOW })).rejects.toThrow(
      CliError,
    );
  });
});
