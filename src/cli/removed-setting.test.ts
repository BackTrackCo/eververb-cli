import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../cli';
import type { Io } from '../lib/output';
import { ALLOWLIST_SENTENCE, TERMS_CHANGED_SENTENCE, termsNotice } from '../router/terms-notice';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'eververb-removed-setting-'));
  vi.stubEnv('TENJIN_DATA_DIR', dir);
  vi.stubEnv('TENJIN_NO_UPDATE_CHECK', '1');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

const holding = () =>
  writeFile(join(dir, 'config.json'), JSON.stringify({ allowlistCreators: ['x.test'] }));

/** What one `config get` writes to stderr. */
async function warned(isTTY = true): Promise<string> {
  const chunks: string[] = [];
  const sink = (keep: boolean) =>
    ({
      write: (s: string) => {
        if (keep) chunks.push(s);
        return true;
      },
    }) as NodeJS.WritableStream;
  const io: Io = { isTTY, stdout: sink(false), stderr: sink(true) };
  expect(await main(['config', 'get', 'maxAutoSpend'], io)).toBe(0);
  return chunks.join('');
}

describe('a config file that still holds the host list', () => {
  it('warns a person at a terminal once', async () => {
    await holding();
    expect(await warned()).toContain(`warning: ${ALLOWLIST_SENTENCE}`);
    expect(await warned()).toBe('');
  });

  it('keeps the warning for a person when a script reads first', async () => {
    await holding();
    expect(await warned(false)).toBe('');
    expect(await warned()).toContain(ALLOWLIST_SENTENCE);
  });

  it('says nothing when the file does not hold it', async () => {
    expect(await warned()).toBe('');
    expect(await termsNotice(dir)).toBe(TERMS_CHANGED_SENTENCE);
  });

  it('is told with the terms on a first routing call, once', async () => {
    await holding();
    expect(await termsNotice(dir)).toBe(`${TERMS_CHANGED_SENTENCE} ${ALLOWLIST_SENTENCE}`);
    expect(await termsNotice(dir)).toBeNull();
  });
});
