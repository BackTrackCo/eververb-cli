import { randomUUID } from 'node:crypto';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { recoverMessageAddress, size, slice, type Address, type Hex } from 'viem';
import * as Keystore from 'ox/Keystore';
import { kernelWrappedHash, type KernelWallet } from './crossmint';
import type { SignedInWalletRecord, WalletRecord } from './store';

/** Shared test-only fixtures for encrypted (keystore v3) wallet records. Never bundled into dist. */

export const KNOWN_PASSPHRASE = 'correct horse battery staple';

/**
 * A structurally-valid Keystore v3 with placeholder ciphertext. Fast (no scrypt)
 * and enough for read/describe/show paths that never decrypt. A unique `id`
 * keeps the provider's decrypt cache from ever colliding across tests.
 */
export function fakeKeystore(id: string = randomUUID()): Keystore.Keystore {
  return {
    crypto: {
      cipher: 'aes-128-ctr',
      ciphertext: 'ab'.repeat(32),
      cipherparams: { iv: 'cd'.repeat(16) },
      kdf: 'scrypt',
      kdfparams: { dklen: 32, n: 262144, p: 8, r: 1, salt: 'ef'.repeat(32) },
      mac: '00'.repeat(32),
    },
    id,
    version: 3,
  };
}

/** A v2 record with a fast fake keystore and a real, coherent top-level address. */
export function fakeRecord(overrides: Partial<WalletRecord> = {}): WalletRecord {
  return {
    schemaVersion: 2,
    provider: 'local',
    address: privateKeyToAccount(generatePrivateKey()).address,
    keystore: fakeKeystore(),
    createdAt: '2026-07-17T00:00:00.000Z',
    ...overrides,
  };
}

/**
 * A v2 record with a REAL keystore encrypting `key` under `passphrase` — for the
 * decryption paths (roundtrip, wrong passphrase, tamper). `address` defaults to
 * the key's own address but can be overridden to fabricate a tamper fixture.
 */
export async function encryptedRecord(
  key: Hex,
  passphrase: string = KNOWN_PASSPHRASE,
  address?: Address,
): Promise<WalletRecord> {
  const [derivedKey, opts] = await Keystore.scryptAsync({ password: passphrase });
  const keystore = Keystore.encrypt(key, derivedKey, opts);
  return {
    schemaVersion: 2,
    provider: 'local',
    address: address ?? privateKeyToAccount(key).address,
    keystore,
    createdAt: '2026-07-17T00:00:00.000Z',
  };
}

/**
 * A signed-in record with a REAL keystore encrypting `key`, this computer's
 * key. `wallet` is the balance's address; the permission id, chain and Kernel
 * version default to the Base Sepolia test wallet's public values.
 */
export async function signedInRecord(
  key: Hex,
  overrides: Partial<Omit<SignedInWalletRecord, 'signer'>> & { passphrase?: string } = {},
): Promise<SignedInWalletRecord> {
  const { passphrase = KNOWN_PASSPHRASE, ...fields } = overrides;
  const [derivedKey, opts] = await Keystore.scryptAsync({ password: passphrase });
  return {
    schemaVersion: 3,
    provider: 'crossmint',
    address: '0x814F6a93e0384a352DE76a5B85c450FD2691Fd3f',
    chainId: 84532,
    kernel: { name: 'Kernel', version: '0.3.3' },
    permissionId: '0x826fb10f',
    signer: {
      address: privateKeyToAccount(key).address,
      keystore: Keystore.encrypt(key, derivedKey, opts),
    },
    createdAt: '2026-12-25T00:00:00.000Z',
    ...fields,
  };
}

/**
 * WHAT THE WALLET CONTRACT DOES WITH A SIGNATURE, as Kernel v3.3's source has
 * it: read `0x02`, the permission id and `0xff`, then check that the rest is
 * the installed key's personal signature over the wrapped hash. Returns the
 * address that signed, or null for a signature not in that form.
 */
export async function signerTheWalletSees(
  wallet: KernelWallet,
  hash: Hex,
  signature: Hex,
): Promise<Address | null> {
  if (size(signature) !== 71) return null;
  if (slice(signature, 0, 1) !== '0x02' || slice(signature, 5, 6) !== '0xff') return null;
  if (slice(signature, 1, 5).toLowerCase() !== wallet.permissionId.toLowerCase()) return null;
  return recoverMessageAddress({
    message: { raw: kernelWrappedHash(wallet, hash) },
    signature: slice(signature, 6),
  });
}

/** The wallet a signed-in record names, as the recipe takes it. */
export const walletOfRecord = (record: SignedInWalletRecord): KernelWallet => ({
  address: record.address as Address,
  chainId: record.chainId,
  kernel: record.kernel,
  permissionId: record.permissionId as Hex,
});
