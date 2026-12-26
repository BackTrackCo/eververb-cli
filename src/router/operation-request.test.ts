import { describe, expect, it } from 'vitest';
import { DEADLINE_AFTER_PAYMENT_SENT, PAYMENT_FAILED, RouteSkipped } from './decision';
import { requestRunOnce } from './operation-request';

function once(why: string[]) {
  let n = 0;
  const deps = {
    baseUrl: 'https://router.example',
    ctx: { flags: { timeout: 1000 } },
    route: {
      send: async () => {
        throw new RouteSkipped(why[n++] ?? 'busy');
      },
    },
  };
  return deps as never;
}

describe('requestRunOnce', () => {
  it('keeps the first send as paid when the re-send ends busy', async () => {
    const out = await requestRunOnce(
      { operation: 'x', run: 'r1', caps: { fee: 1n, service: 1n } },
      once([DEADLINE_AFTER_PAYMENT_SENT, 'busy']),
    );
    expect(out).toMatchObject({
      status: 'skipped',
      why: DEADLINE_AFTER_PAYMENT_SENT,
      resent: true,
    });
  });

  it('keeps a first failed payment that may have left, as it keeps a late one', async () => {
    let n = 0;
    const out = await requestRunOnce(
      { operation: 'x', run: 'r1', caps: { fee: 1n, service: 1n } },
      {
        baseUrl: 'https://router.example',
        ctx: { flags: { timeout: 1000 } },
        route: {
          send: async () => {
            throw n++ === 0
              ? new RouteSkipped(PAYMENT_FAILED, { sent: true })
              : new RouteSkipped('budget_reached');
          },
        },
      } as never,
    );
    expect(out).toMatchObject({ status: 'skipped', why: PAYMENT_FAILED, sent: true });
  });

  it('sends again only once the first payment has been answered', async () => {
    let answered = false;
    const seen: boolean[] = [];
    await requestRunOnce({ operation: 'x', run: 'r1', caps: { fee: 1n, service: 1n } }, {
      baseUrl: 'https://router.example',
      ctx: { flags: { timeout: 1000 } },
      route: {
        send: async () => {
          seen.push(answered);
          throw new RouteSkipped(seen.length === 1 ? DEADLINE_AFTER_PAYMENT_SENT : 'busy');
        },
        landed: () =>
          new Promise<void>((resolve) =>
            setTimeout(() => {
              answered = true;
              resolve();
            }, 10),
          ),
      },
    } as never);
    expect(seen).toEqual([false, true]);
  });
});
