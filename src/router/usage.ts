import { CliError } from '../lib/errors';
import { ATOMIC_RE } from '../lib/ids';
import { toMoney } from '../lib/money';
import { paint } from '../lib/output';
import { paidLedgerPath } from '../lib/paths';
import type { CommandContext, CommandResult } from '../context';
import { readPaidRecords } from './paid';

/**
 * `eververb usage [--since 7d]`: WHAT THIS MACHINE'S LOOKUPS COST, BY DAY, paid
 * from the EverVerb balance. It reads the local ledger and nothing else.
 *
 * The routing fee is not in it: the ledger keeps the calls a lookup made, and
 * the fee's history lives only in today's spend window (`eververb status`), so
 * the table says so in one dim line.
 */

export interface UsageOptions {
  /** How far back: `24h`, `7d`, `30d`, or a date (`2026-10-01`). Default 7d. */
  since?: string;
}

const DAY_MS = 24 * 60 * 60_000;
const MAX_DAYS = 366;

/** The start of the window `since` names, in ms, and its name: "Last 7 days". */
export function sinceWindow(
  since: string | undefined,
  now: number,
): { from: number; title: string } {
  const text = (since ?? '7d').trim();
  const span = /^(\d{1,4})([hd])$/.exec(text);
  if (span !== null) {
    const n = Number(span[1]);
    const hours = span[2] === 'h';
    const ms = hours ? n * 60 * 60_000 : n * DAY_MS;
    const unit = hours ? 'hour' : 'day';
    if (n > 0 && ms <= MAX_DAYS * DAY_MS)
      return { from: now - ms, title: n === 1 ? `Last ${unit}` : `Last ${n} ${unit}s` };
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const at = Date.parse(`${text}T00:00:00.000Z`);
    if (Number.isFinite(at) && at <= now && now - at <= MAX_DAYS * DAY_MS)
      return { from: at, title: `Since ${text}` };
  }
  throw new CliError(
    'USAGE',
    `--since takes 24h, 7d, 30d or a date such as 2026-10-01; got "${text}".`,
    {
      fix: 'eververb usage --since 7d',
    },
  );
}

interface Group {
  day: string;
  calls: number;
  spentAtomic: bigint;
}

export async function runRouterUsage(
  ctx: CommandContext,
  opts: UsageOptions = {},
  deps: { now?: () => number } = {},
): Promise<CommandResult> {
  const now = (deps.now ?? Date.now)();
  const { from, title } = sinceWindow(opts.since, now);
  // A PAYMENT THE CHAIN SAYS WAS NEVER USED (`not_charged`, from reconcile)
  // never left the balance: it is no spending, and no call that cost anything.
  const records = (await readPaidRecords(ctx.dataDir)).filter((record) => {
    const at = Date.parse(record.ts);
    return (
      record.settlement !== 'not_charged' &&
      Number.isFinite(at) &&
      at >= from &&
      at <= now &&
      ATOMIC_RE.test(record.amountAtomic)
    );
  });
  const groups = new Map<string, Group>();
  for (const record of records) {
    const day = record.ts.slice(0, 10);
    const group = groups.get(day) ?? { day, calls: 0, spentAtomic: 0n };
    group.calls += 1;
    group.spentAtomic += BigInt(record.amountAtomic);
    groups.set(day, group);
  }
  const rows = [...groups.values()].sort((a, b) => b.day.localeCompare(a.day));
  const balanceAtomic = rows.reduce((sum, row) => sum + row.spentAtomic, 0n);
  const data = {
    ledger: paidLedgerPath(ctx.dataDir),
    since: new Date(from).toISOString(),
    days: rows.map((row) => ({
      day: row.day,
      calls: row.calls,
      spent: toMoney(row.spentAtomic.toString()),
    })),
    totals: {
      balance: toMoney(balanceAtomic.toString()),
      balanceCalls: records.length,
    },
  };
  return { data, humanLines: usageTable(ctx, title, rows, balanceAtomic, { from, now }) };
}

/** `$1.14`, rounded to the cent; a charge under half a cent is `<$0.01`. */
function cents(atomic: bigint): string {
  if (atomic > 0n && atomic < 5_000n) return '<$0.01';
  const total = (atomic + 5_000n) / 10_000n;
  return `$${total / 100n}.${(total % 100n).toString().padStart(2, '0')}`;
}

/** `Nov 13`, and the year too when it is not this one. */
function shortDay(day: string, now: number): string {
  const at = new Date(`${day}T00:00:00.000Z`);
  const sameYear = at.getUTCFullYear() === new Date(now).getUTCFullYear();
  return at.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
    timeZone: 'UTC',
  });
}

/** The days as a table: a header, one row a day, the total. */
function usageTable(
  ctx: CommandContext,
  title: string,
  rows: readonly Group[],
  balanceAtomic: bigint,
  { from, now }: { from: number; now: number },
): string[] {
  if (rows.length === 0)
    return [
      title.startsWith('Since')
        ? `No lookups ${title.toLowerCase()}.`
        : `No lookups in the ${title.toLowerCase()}.`,
    ];
  const shown = rows.map((row) => ({
    day: shortDay(row.day, now),
    calls: String(row.calls),
    cost: cents(row.spentAtomic),
  }));
  const dayWidth = Math.max(...shown.map(({ day }) => day.length));
  const callsWidth = Math.max('calls'.length, ...shown.map(({ calls }) => calls.length));
  const left = Math.max(2 + dayWidth, title.length);
  const line = (start: string, calls: string, cost: string) =>
    `${start.padEnd(left)}  ${calls.padStart(callsWidth)}    ${cost}`;
  const total = cents(balanceAtomic);
  const width = Math.max(...shown.map(({ cost }) => cost.length), total.length, 'cost'.length);
  return [
    line(title, 'calls', 'cost'),
    ...shown.map(({ day, calls, cost }) => line(`  ${day}`, calls, cost)),
    `  ${'─'.repeat(left + callsWidth + 4 + width)}`,
    `${line('  Total', '', total)}  from your EverVerb balance`,
    paint(
      ctx.io,
      'dim',
      `Routing fees aren't in this history.${now - from < 30 * DAY_MS ? ' For longer: eververb usage --since 30d' : ''}`,
    ),
  ];
}
