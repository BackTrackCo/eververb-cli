import { readFile, stat } from 'node:fs/promises';
import { z } from 'zod';
import * as Keystore from 'ox/Keystore';
import { CliError } from '../errors';
import { writeFileAtomicExclusive } from '../atomic-json';
import { hasCode } from '../errno';
import { walletPath } from '../paths';
import { unlockDetails } from '../wallet-unlock';
import { ADDRESS_RE } from '../ids';

/**
 * A 0x-prefixed 32-byte hex private key (case-insensitive). Defined once, in the
 * hook-safe `wallet-unlock.ts`, so the hooks' wallet facts and `loadCredential`
 * test exactly the same thing; re-exported here for the wallet layer.
 */
export { PRIVATE_KEY_RE } from '../wallet-unlock';

/**
 * The at-rest shape of a Keystore v3 document (Web3 Secret Storage). Validated
 * structurally on read so an obviously-corrupt keystore fails as
 * WALLET_INVALID_KEY before we ever ask for a passphrase; the real integrity
 * check is the keystore's own MAC, verified by ox at decrypt time. `kdfparams`
 * stays an open object because scrypt and pbkdf2 carry different fields and only
 * ox needs to interpret them.
 */
const KeystoreV3Schema = z.object({
  crypto: z.object({
    cipher: z.literal('aes-128-ctr'),
    ciphertext: z.string(),
    cipherparams: z.object({ iv: z.string() }),
    kdf: z.enum(['scrypt', 'pbkdf2']),
    kdfparams: z.record(z.string(), z.unknown()),
    mac: z.string(),
  }),
  id: z.string(),
  version: z.literal(3),
});

/** The schema a LOCAL wallet record is written with. It stays 2, so a local
 *  record is byte for byte what every earlier CLI wrote and reads. */
export const WALLET_SCHEMA_VERSION = 2;

/**
 * The schema of a SIGNED-IN record ({@link SignedInRecordSchema}), and the
 * highest this build reads. It is 3 ON PURPOSE: a CLI from before sign-in reads
 * `schemaVersion > 2` as "written by a newer eververb" and refuses with
 * CONTRACT_MISMATCH, whose fix says to update and never to delete or recreate
 * the wallet. Had this record kept version 2 with a new `provider`, that CLI
 * would have called it corrupt and told the person to move it aside and run
 * `wallet create`. Anything higher on disk was written by a newer CLI.
 */
export const SIGNED_IN_SCHEMA_VERSION = 3;

/** The `provider` value of a signed-in record, and that provider's id. */
export const SIGNED_IN_PROVIDER = 'crossmint';

/**
 * The persisted wallet record (schema v2). The private key is NEVER stored in
 * cleartext: `keystore` is a Keystore v3 document (scrypt + AES-128-CTR) and the
 * key is recovered only by decrypting it with the wallet passphrase. `address`
 * stays top-level in cleartext ON PURPOSE so `show`/`balance` keep working
 * without a passphrase; signing decrypts, and so does `doctor` when it can reach
 * a passphrase without prompting. The `provider`
 * discriminator keeps the schema from implying every future wallet embeds a
 * keystore. Validated on read (a corrupt file is WALLET_INVALID_KEY, never a
 * silent partial parse).
 */
export const WalletRecordSchema = z.object({
  schemaVersion: z.literal(WALLET_SCHEMA_VERSION),
  provider: z.literal('local'),
  address: z.string().regex(ADDRESS_RE, 'expected a 0x-prefixed 20-byte address'),
  keystore: KeystoreV3Schema,
  createdAt: z.string(),
});
export type WalletRecord = Omit<z.infer<typeof WalletRecordSchema>, 'keystore'> & {
  keystore: Keystore.Keystore;
};

/**
 * The record of a SIGNED-IN balance (schema v3). The balance sits in a wallet
 * contract on `chainId` (a ZeroDev Kernel account that Crossmint deploys), and
 * this computer holds its own ordinary key, registered on that contract.
 *
 * - `address` is the CONTRACT's address, top-level and cleartext like a local
 *   record's, so every reader that asks "is there a wallet, and what address"
 *   (`show`, `balance`, the hook-safe `wallet-facts.ts`) answers without
 *   knowing the kind.
 * - `signer` is this computer's key: its own address and its Keystore v3
 *   document, encrypted and unlocked exactly as a local wallet's key is. Its
 *   passphrase is filed under `signer.address`, never under `address`: one
 *   balance has a key per computer, and a second sign-in on this machine must
 *   not meet the first one's entry.
 * - `kernel` and `permissionId` are what the contract checks a signature
 *   against (`eip712Domain()`'s name and version, and the 4-byte id the key
 *   was installed under). `src/lib/wallet/crossmint.ts` signs with them.
 */
export const SignedInRecordSchema = z.object({
  schemaVersion: z.literal(SIGNED_IN_SCHEMA_VERSION),
  provider: z.literal(SIGNED_IN_PROVIDER),
  address: z.string().regex(ADDRESS_RE, 'expected a 0x-prefixed 20-byte address'),
  chainId: z.number().int().positive(),
  kernel: z.object({ name: z.string().min(1), version: z.string().min(1) }),
  permissionId: z.string().regex(/^0x[0-9a-fA-F]{8}$/, 'expected a 0x-prefixed 4-byte id'),
  signer: z.object({
    address: z.string().regex(ADDRESS_RE, 'expected a 0x-prefixed 20-byte address'),
    keystore: KeystoreV3Schema,
  }),
  createdAt: z.string(),
});
export type SignedInWalletRecord = Omit<z.infer<typeof SignedInRecordSchema>, 'signer'> & {
  signer: { address: string; keystore: Keystore.Keystore };
};

/** Either kind of record this build reads. */
export type AnyWalletRecord = WalletRecord | SignedInWalletRecord;

const AnyWalletRecordSchema = z.union([WalletRecordSchema, SignedInRecordSchema]);

/** Whether `record` is a signed-in balance's record. */
export function isSignedInRecord(record: AnyWalletRecord): record is SignedInWalletRecord {
  return record.provider === SIGNED_IN_PROVIDER;
}

/**
 * The refusal a command that works on a local wallet's own file gives a
 * signed-in computer: `wallet create --replace` and `wallet repair` park,
 * re-key and save a passphrase for a wallet whose key IS the wallet, and a
 * signed-in computer's key is not.
 */
export function signedInRefusal(): CliError {
  return new CliError(
    'REFUSED',
    'This computer is signed in, and this command works only on a wallet saved on this computer.',
    { fix: 'Nothing was changed. To sign in again, run `eververb login`.' },
  );
}

export async function walletFileExists(dir: string): Promise<boolean> {
  return (await walletFileMode(dir)) !== null;
}

/** File permission bits (`mode & 0o777`), or null when the wallet file is absent. */
export async function walletFileMode(dir: string): Promise<number | null> {
  try {
    return (await stat(walletPath(dir))).mode & 0o777;
  } catch (err) {
    if (hasCode(err, 'ENOENT')) return null;
    throw err;
  }
}

/**
 * Read + validate a LOCAL wallet record; null when absent, WALLET_INVALID_KEY
 * when corrupt. A signed-in computer's record is refused
 * ({@link signedInRefusal}): every caller of this works on a local wallet's own
 * key, and reads the other kind through {@link readAnyWalletRecord}.
 */
export async function readWalletRecord(dir: string): Promise<WalletRecord | null> {
  const record = await readAnyWalletRecord(dir);
  if (record !== null && isSignedInRecord(record)) throw signedInRefusal();
  return record;
}

/** Read + validate the wallet record of either kind; null when absent, WALLET_INVALID_KEY when corrupt. */
export async function readAnyWalletRecord(dir: string): Promise<AnyWalletRecord | null> {
  const path = walletPath(dir);
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err) {
    if (hasCode(err, 'ENOENT')) return null;
    throw new CliError('WALLET_INVALID_KEY', `Could not read the wallet file at ${path}.`, {
      fix: `Check file permissions on ${path}.`,
      cause: err,
      details: unlockDetails('wallet_corrupt'),
    });
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new CliError('WALLET_INVALID_KEY', `The wallet file at ${path} is not valid JSON.`, {
      fix: `Move ${path} aside, then run \`eververb wallet create\`.`,
      cause: err,
      details: unlockDetails('wallet_corrupt'),
    });
  }
  // A pre-encryption record (schema v1 stored the raw key). There is no in-place
  // migration: the old key must be swept and a fresh encrypted wallet created.
  if (isPreEncryptionRecord(json)) {
    throw new CliError(
      'WALLET_INVALID_KEY',
      `The wallet file at ${path} predates encrypted storage.`,
      {
        fix: `Move ${path} aside and run \`eververb wallet create\`; sweep any funds from the old address first.`,
        details: unlockDetails('wallet_corrupt'),
      },
    );
  }
  // A NEWER CLI's record is a downgrade, not a corruption, and must be caught
  // BEFORE the generic parse failure below: that failure says to move the file
  // aside and run `wallet create`, which on a downgrade abandons a funded wallet.
  // CONTRACT_MISMATCH is the API layer's code for a schema version skew.
  const newer = newerSchemaVersion(json);
  if (newer !== null) {
    throw new CliError(
      'CONTRACT_MISMATCH',
      `The wallet file at ${path} was written by a newer eververb (wallet schema v${newer.found}; this build reads v${newer.reads}).`,
      {
        fix: 'Upgrade with `eververb update`. Do not delete or recreate the wallet: the newer CLI still reads this one, and the funds are on the address it holds.',
      },
    );
  }
  const parsed = AnyWalletRecordSchema.safeParse(json);
  if (!parsed.success) {
    throw new CliError(
      'WALLET_INVALID_KEY',
      `The wallet file at ${path} is not a valid wallet record.`,
      {
        // A damaged signed-in record is mended by signing in again. `wallet
        // create` would make a wallet for this computer only in its place.
        fix: namesSignedIn(json)
          ? 'Sign in again with `eververb login`.'
          : `Move ${path} aside, then run \`eververb wallet create\`.`,
        details: parsed.error.issues,
      },
    );
  }
  return parsed.data as AnyWalletRecord;
}

/**
 * The one WALLET_EXISTS error, shared by the create pre-check and the exclusive
 * write's race loser so the two surfaces can never drift apart.
 */
export function walletExistsError(dir: string, cause?: unknown): CliError {
  const path = walletPath(dir);
  return new CliError('WALLET_EXISTS', `A wallet already exists at ${path}.`, {
    fix: `Run \`eververb wallet create --replace\` to archive it and create a new one: its keystore is parked beside the new wallet and its passphrase stays preserved in the OS credential store (service tenjin-cli, account = its address), so its funds remain reachable. That passphrase is unrecoverable — never delete the credential-store entry, or the wallet's funds are stranded.`,
    ...(cause !== undefined ? { cause } : {}),
  });
}

/**
 * Persist a validated record at 0600 in a 0700 dir, NO-CLOBBER. The exclusive
 * write — not an earlier existence check — is the authority: two concurrent
 * `create` runs can both pass a pre-check, but only one can win the atomic
 * commit; the loser surfaces as WALLET_EXISTS instead of silently overwriting
 * (and losing) a non-recoverable key.
 */
export async function writeWalletRecord(dir: string, record: AnyWalletRecord): Promise<void> {
  const validated = AnyWalletRecordSchema.parse(record);
  const path = walletPath(dir);
  try {
    await writeFileAtomicExclusive(path, `${JSON.stringify(validated, null, 2)}\n`, {
      mode: 0o600,
      dirMode: 0o700,
    });
  } catch (err) {
    if (hasCode(err, 'EEXIST')) throw walletExistsError(dir, err);
    throw err;
  }
}

/**
 * Whether the wallet file at `dir` says it is a signed-in record. Never
 * rejects: no file, or one nothing can read, is not one, and the local
 * provider then reports it as it always has.
 */
export async function recordNamesSignedIn(dir: string): Promise<boolean> {
  try {
    return namesSignedIn(JSON.parse(await readFile(walletPath(dir), 'utf8')));
  } catch {
    return false;
  }
}

/** Whether the raw record says it is a signed-in one, whatever else it holds. */
function namesSignedIn(json: unknown): boolean {
  return (
    typeof json === 'object' &&
    json !== null &&
    (json as Record<string, unknown>).provider === SIGNED_IN_PROVIDER
  );
}

/**
 * The schema version of a record from a future CLI, with the version this build
 * reads for that record's kind, or null when this build reads it. A signed-in
 * record is read at v3; every other record, a local one included, at v2 as before.
 */
function newerSchemaVersion(json: unknown): { found: number; reads: number } | null {
  if (typeof json !== 'object' || json === null) return null;
  const v = (json as Record<string, unknown>).schemaVersion;
  const reads = namesSignedIn(json) ? SIGNED_IN_SCHEMA_VERSION : WALLET_SCHEMA_VERSION;
  // Integral only: `2.5` is not a schema we will ship, and calling it "from the
  // future" would send the operator into an upgrade loop. Integrality rather than
  // SAFE integrality, because an absurd-but-whole version is still a version, and
  // the alternative branch tells them to move the wallet aside and recreate it.
  return typeof v === 'number' && Number.isInteger(v) && v > reads ? { found: v, reads } : null;
}

/** A cleartext-key record from before encrypted storage: schema v1 or a bare `privateKey`. */
function isPreEncryptionRecord(json: unknown): boolean {
  if (typeof json !== 'object' || json === null) return false;
  const rec = json as Record<string, unknown>;
  return rec.schemaVersion === 1 || 'privateKey' in rec;
}
