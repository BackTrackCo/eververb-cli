import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey } from 'viem/accounts';
import { CliError } from '../errors';
import {
  SIGNED_IN_SCHEMA_VERSION,
  WALLET_SCHEMA_VERSION,
  WalletRecordSchema,
  readAnyWalletRecord,
  readWalletRecord,
  recordNamesSignedIn,
  walletFileExists,
  walletFileMode,
  writeWalletRecord,
} from './store';
import { fakeRecord, signedInRecord } from './test-support';

/** A throwaway key, new on every run. */
const KNOWN_KEY = generatePrivateKey();

const isWindows = process.platform === 'win32';

let tmp: string;
let dataDir: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'eververb-store-'));
  dataDir = join(tmp, '.tenjin');
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const walletFile = () => join(dataDir, 'wallet.json');

describe('writeWalletRecord', () => {
  it.skipIf(isWindows)('writes 0600 in a 0700 dir', async () => {
    await writeWalletRecord(dataDir, fakeRecord());
    expect((await stat(walletFile())).mode & 0o777).toBe(0o600);
    expect((await stat(dataDir)).mode & 0o777).toBe(0o700);
  });

  it('round-trips through readWalletRecord', async () => {
    const record = fakeRecord();
    await writeWalletRecord(dataDir, record);
    expect(await readWalletRecord(dataDir)).toEqual(record);
  });

  it('never writes the raw private key: no 0x-prefixed 64-hex appears in the file', async () => {
    await writeWalletRecord(dataDir, fakeRecord());
    const raw = await readFile(walletFile(), 'utf8');
    expect(raw).not.toMatch(/0x[0-9a-f]{64}/i);
  });
});

describe('readWalletRecord', () => {
  it('returns null when the file is absent', async () => {
    expect(await readWalletRecord(dataDir)).toBeNull();
  });

  it('throws WALLET_INVALID_KEY on malformed JSON', async () => {
    await writeWalletRecord(dataDir, fakeRecord());
    await writeFile(walletFile(), '{ not json');
    const err = (await readWalletRecord(dataDir).catch((e) => e)) as CliError;
    expect(err.code).toBe('WALLET_INVALID_KEY');
    expect(err.fix).toContain(walletFile());
  });

  it('throws WALLET_INVALID_KEY when the record fails the schema', async () => {
    await writeWalletRecord(dataDir, fakeRecord());
    await writeFile(walletFile(), JSON.stringify({ schemaVersion: 2, provider: 'local' }));
    const err = (await readWalletRecord(dataDir).catch((e) => e)) as CliError;
    expect(err.code).toBe('WALLET_INVALID_KEY');
  });

  it('rejects a malformed keystore in the record', async () => {
    await writeWalletRecord(dataDir, fakeRecord());
    await writeFile(
      walletFile(),
      JSON.stringify({
        schemaVersion: 2,
        provider: 'local',
        address: '0x' + 'a'.repeat(40),
        keystore: { version: 3, id: 'x', crypto: { cipher: 'nope' } },
        createdAt: new Date().toISOString(),
      }),
    );
    const err = (await readWalletRecord(dataDir).catch((e) => e)) as CliError;
    expect(err.code).toBe('WALLET_INVALID_KEY');
  });

  it('rejects a pre-encryption v1 plaintext record with the recreate fix', async () => {
    await writeWalletRecord(dataDir, fakeRecord());
    await writeFile(
      walletFile(),
      JSON.stringify({
        schemaVersion: 1,
        provider: 'local',
        address: '0x' + 'a'.repeat(40),
        privateKey: `0x${'de'.repeat(32)}`,
        createdAt: new Date().toISOString(),
      }),
    );
    const err = (await readWalletRecord(dataDir).catch((e) => e)) as CliError;
    expect(err.code).toBe('WALLET_INVALID_KEY');
    expect(err.message).toContain('predates encrypted storage');
    expect(err.fix).toContain('sweep any funds');
  });

  it('reports a newer-schema record as a downgrade, never as an invalid key', async () => {
    await writeWalletRecord(dataDir, fakeRecord());
    await writeFile(
      walletFile(),
      JSON.stringify({
        schemaVersion: WALLET_SCHEMA_VERSION + 1,
        provider: 'local',
        address: '0x' + 'a'.repeat(40),
        createdAt: new Date().toISOString(),
      }),
    );
    const err = (await readWalletRecord(dataDir).catch((e) => e)) as CliError;
    expect(err.code).toBe('CONTRACT_MISMATCH');
    expect(err.message).toContain('newer eververb');
  });

  // The whole point of the branch above: the generic parse failure's fix text
  // walks a downgraded operator into abandoning a funded wallet.
  it('never suggests recreating the wallet on a newer-schema record', async () => {
    await writeWalletRecord(dataDir, fakeRecord());
    await writeFile(
      walletFile(),
      JSON.stringify({ schemaVersion: WALLET_SCHEMA_VERSION + 1, provider: 'local' }),
    );
    const err = (await readWalletRecord(dataDir).catch((e) => e)) as CliError;
    expect(err.fix).not.toContain('wallet create');
    expect(err.fix).toContain('eververb update');
  });

  // A version we would never ship is a malformed record, not the future: calling it
  // a downgrade sends the operator into an upgrade loop that can never resolve.
  it('treats a non-integer schema version as corrupt, not as a newer CLI', async () => {
    await writeWalletRecord(dataDir, fakeRecord());
    await writeFile(walletFile(), JSON.stringify({ schemaVersion: 2.5, provider: 'local' }));
    const err = (await readWalletRecord(dataDir).catch((e) => e)) as CliError;
    expect(err.code).toBe('WALLET_INVALID_KEY');
  });

  it('still rejects an unknown-shape record at the current schema version', async () => {
    await writeWalletRecord(dataDir, fakeRecord());
    await writeFile(
      walletFile(),
      JSON.stringify({ schemaVersion: WALLET_SCHEMA_VERSION, provider: 'local', nonsense: true }),
    );
    const err = (await readWalletRecord(dataDir).catch((e) => e)) as CliError;
    expect(err.code).toBe('WALLET_INVALID_KEY');
  });
});

describe('walletFileExists / walletFileMode', () => {
  it('report absence before creation', async () => {
    expect(await walletFileExists(dataDir)).toBe(false);
    expect(await walletFileMode(dataDir)).toBeNull();
  });

  it('report presence after creation', async () => {
    await writeWalletRecord(dataDir, fakeRecord());
    expect(await walletFileExists(dataDir)).toBe(true);
    expect(await walletFileMode(dataDir)).not.toBeNull();
  });
});

describe('a signed-in record', () => {
  it('round-trips, and never holds the raw key', async () => {
    const record = await signedInRecord(KNOWN_KEY);
    await writeWalletRecord(dataDir, record);
    expect(await readAnyWalletRecord(dataDir)).toEqual(record);
    expect(await recordNamesSignedIn(dataDir)).toBe(true);
    expect(await readFile(walletFile(), 'utf8')).not.toContain(KNOWN_KEY.slice(2));
  });

  // `wallet create --replace`, `wallet repair` and the local provider read
  // through readWalletRecord. Handing them this record would let them treat a
  // balance as a key file: replace it, or ask for a passphrase nobody chose.
  it('is refused, not returned, to a caller that wants a local wallet', async () => {
    await writeWalletRecord(dataDir, await signedInRecord(KNOWN_KEY));
    const err = (await readWalletRecord(dataDir).catch((e) => e)) as CliError;
    expect(err.code).toBe('REFUSED');
    expect(err.fix).not.toContain('wallet create');
  });

  // WHAT A RELEASED CLI DOES WITH IT. Every release reads version 2 only: it
  // refuses a higher version with "written by a newer eververb" and tells the
  // person to update, never to recreate. That holds only while this record's
  // version is above 2 and its shape is not a version-2 wallet.
  it('is one an older CLI refuses with "update", never reads as its own', async () => {
    const record = await signedInRecord(KNOWN_KEY);
    expect(record.schemaVersion).toBe(SIGNED_IN_SCHEMA_VERSION);
    expect(SIGNED_IN_SCHEMA_VERSION).toBeGreaterThan(WALLET_SCHEMA_VERSION);
    expect(WalletRecordSchema.safeParse(record).success).toBe(false);
    expect(WalletRecordSchema.safeParse({ ...record, schemaVersion: 2 }).success).toBe(false);
  });

  // The same rule, seen from this build: the kind after this one.
  it('of a later kind is a downgrade to this build, with the update fix', async () => {
    await writeWalletRecord(dataDir, fakeRecord());
    await writeFile(
      walletFile(),
      JSON.stringify({ ...(await signedInRecord(KNOWN_KEY)), schemaVersion: 4 }),
    );
    const err = (await readAnyWalletRecord(dataDir).catch((e) => e)) as CliError;
    expect(err.code).toBe('CONTRACT_MISMATCH');
    expect(err.message).toContain('reads v3');
    expect(await recordNamesSignedIn(dataDir)).toBe(true);
  });

  // "Move it aside and run wallet create" is the local fix. On a signed-in
  // computer it would swap the person's balance for an empty local wallet.
  it('that is damaged sends the person to sign in again, never to create a wallet', async () => {
    await writeWalletRecord(dataDir, fakeRecord());
    const damaged = { ...(await signedInRecord(KNOWN_KEY)), permissionId: 'not-an-id' };
    await writeFile(walletFile(), JSON.stringify(damaged));
    const err = (await readAnyWalletRecord(dataDir).catch((e) => e)) as CliError;
    expect(err.code).toBe('WALLET_INVALID_KEY');
    expect(err.fix).toContain('eververb login');
    expect(err.fix).not.toContain('wallet create');
  });
});
