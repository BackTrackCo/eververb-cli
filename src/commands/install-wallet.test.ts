import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey } from 'viem/accounts';
import type { CommandContext } from '../context';
import { StoreExecError, type ExecFn } from '../lib/wallet/passphrase';
import { writeWalletRecord } from '../lib/wallet/store';
import { encryptedRecord, KNOWN_PASSPHRASE } from '../lib/wallet/test-support';
import { placePluginCopy } from '../lib/plugin-copy-test-utils';
import { pluginFirstRun } from '../router/plugin-inside';
import { defaultWalletSigning, resolveWallet } from './install-wallet';

/** A Secret Service with nothing stored, so no test reads the developer's own keyring. */
const emptySecretService: ExecFn = async () => {
  throw new StoreExecError('secret-tool', { code: 1 });
};

let dataDir: string;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'eververb-install-wallet-'));
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

describe('defaultWalletSigning', () => {
  const ctx = (): CommandContext => ({ dataDir }) as CommandContext;
  const walletPassphrase = { platform: 'linux' as NodeJS.Platform, exec: emptySecretService };

  it('reports a wrong variable with nothing saved as the definite block doctor reports', async () => {
    await writeWalletRecord(dataDir, await encryptedRecord(generatePrivateKey(), KNOWN_PASSPHRASE));
    const { signing } = await defaultWalletSigning(ctx(), {
      env: { TENJIN_WALLET_PASSPHRASE: 'not-the-passphrase' },
      walletPassphrase,
    });
    expect(signing).toMatchObject({ status: 'blocked', reason: 'env_passphrase_wrong' });
  });
});

describe('a decision to have no wallet', () => {
  const ctx = (): CommandContext => ({ dataDir }) as CommandContext;

  /** What the Claude Code plugin's own copy does with this data dir when it first starts. */
  async function pluginStart(): Promise<{ outcome: string; created: number }> {
    const createWallet = vi.fn(async () => undefined);
    const outcome = await pluginFirstRun(ctx(), {
      moduleDir: placePluginCopy(join(dataDir, 'cache', 'eververb')),
      // A home whose default data dir is elsewhere: no script install marks it.
      home: join(dataDir, 'home'),
      env: {},
      createWallet,
    });
    return { outcome, created: createWallet.mock.calls.length };
  }

  // Caught: a person who ran `install --no-wallet`, or answered no, getting a
  // wallet anyway the first time the plugin's server starts.
  it('holds for the plugin after `install --no-wallet`', async () => {
    expect(await resolveWallet(ctx(), { env: {} }, 'flag', false)).toMatchObject({
      status: 'skipped',
      reason: 'flag',
    });
    expect(await pluginStart()).toEqual({ outcome: 'decided', created: 0 });
  });

  it('holds for the plugin after the person answers no', async () => {
    const outcome = await resolveWallet(
      ctx(),
      { env: {}, confirmWallet: async () => false },
      undefined,
      true,
    );
    expect(outcome).toEqual({ status: 'declined' });
    expect(await pluginStart()).toEqual({ outcome: 'decided', created: 0 });
  });

  it('is not read from a dry run, which decides nothing', async () => {
    expect(await resolveWallet(ctx(), { env: {} }, 'dry-run', false)).toMatchObject({
      status: 'skipped',
    });
    expect(await pluginStart()).toEqual({ outcome: 'created', created: 1 });
  });
});
