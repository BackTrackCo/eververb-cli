import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { size } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { CliError } from '../errors';
import type { CommandContext } from '../../context';
import { testCtx } from '../../context-test-utils';
import { createWalletProvider, describeWallet, resolveWalletProvider } from './index';
import type { WalletProvider } from './provider';
import { writeWalletRecord } from './store';
import { KNOWN_PASSPHRASE, encryptedRecord, signedInRecord } from './test-support';

/** A throwaway key, new on every run. */
const KNOWN_KEY = generatePrivateKey();

function makeCtx(dataDir: string): CommandContext {
  return testCtx(dataDir, { timeout: 10000 });
}

const stubProvider = (describe: WalletProvider['describe']): WalletProvider => ({
  id: 'stub',
  describe,
  getSigner: async () => {
    throw new Error('unused');
  },
  diagnostics: async () => ({ warnings: [] }),
});

describe('resolveWalletProvider', () => {
  it('returns the injected provider when given one', () => {
    const injected = stubProvider(async () => {
      throw new Error('unused');
    });
    expect(resolveWalletProvider(makeCtx('/tmp/x'), { provider: injected })).toBe(injected);
  });

  it('defaults to the local provider', () => {
    expect(resolveWalletProvider(makeCtx('/tmp/x')).id).toBe('local');
  });
});

describe('describeWallet', () => {
  it('passes a CliError through unchanged', async () => {
    const provider = stubProvider(async () => {
      throw new CliError('WALLET_MISSING', 'no wallet');
    });
    const err = (await describeWallet(provider).catch((e) => e)) as CliError;
    expect(err.code).toBe('WALLET_MISSING');
  });

  it('normalizes a non-CliError rejection to PROVIDER_ERROR', async () => {
    const provider = stubProvider(async () => {
      throw new Error('network down');
    });
    const err = (await describeWallet(provider).catch((e) => e)) as CliError;
    expect(err.code).toBe('PROVIDER_ERROR');
    expect(err.exitCode).toBe(1);
    expect(err.message).toContain('stub');
    expect(err.fix).toBeDefined();
  });
});

describe('createWalletProvider', () => {
  let tmp: string;
  let dir: string;
  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'eververb-pick-'));
    dir = join(tmp, '.tenjin');
  });
  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });
  const provider = (env: NodeJS.ProcessEnv) =>
    createWalletProvider({
      dir,
      env,
      passphrase: { platform: 'openbsd' as NodeJS.Platform },
      chain: { accepts: async () => 'accepted' },
    });
  const PAYMENT = {
    domain: { name: 'USDC', version: '2', chainId: 84532 },
    types: { Pay: [{ name: 'value', type: 'uint256' }] },
    primaryType: 'Pay',
    message: { value: 1n },
  } as const;

  // What a local wallet user gets must not move: their own address, a plain
  // 65-byte signature, raw transactions, and no second signer for vouchers.
  it('signs with the local key, as before, for a wallet saved on this computer', async () => {
    await writeWalletRecord(dir, await encryptedRecord(KNOWN_KEY));
    const signer = await provider({ TENJIN_WALLET_PASSPHRASE: KNOWN_PASSPHRASE }).getSigner();
    expect(signer.address).toBe(privateKeyToAccount(KNOWN_KEY).address);
    expect(size(await signer.signTypedData(PAYMENT))).toBe(65);
    expect(signer.voucherSigner).toBeUndefined();
  });

  it('signs for the balance when the record is a signed-in one', async () => {
    const record = await signedInRecord(generatePrivateKey());
    await writeWalletRecord(dir, record);
    const picked = provider({ TENJIN_WALLET_PASSPHRASE: KNOWN_PASSPHRASE });
    expect((await picked.describe()).provider).toBe('crossmint');
    const signer = await picked.getSigner();
    expect(signer.address).toBe(record.address);
    expect(size(await signer.signTypedData(PAYMENT))).toBe(71);
  });

  // TENJIN_WALLET_KEY has always won over the wallet file. A signed-in record
  // must not change that, or CI and scripted runs would pay from a balance.
  it('lets TENJIN_WALLET_KEY win over a signed-in record', async () => {
    await writeWalletRecord(dir, await signedInRecord(generatePrivateKey()));
    const key = generatePrivateKey();
    const picked = provider({ TENJIN_WALLET_KEY: key });
    expect(await picked.describe()).toMatchObject({ provider: 'local', credentialSource: 'env' });
    expect((await picked.getSigner()).address).toBe(privateKeyToAccount(key).address);
  });

  it('reports no wallet, as before, when there is no record', async () => {
    const err = (await provider({})
      .describe()
      .catch((e) => e)) as CliError;
    expect(err.code).toBe('WALLET_MISSING');
  });
});
