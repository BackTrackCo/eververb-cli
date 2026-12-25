import {
  BaseError,
  concat,
  createPublicClient,
  encodeFunctionData,
  hashMessage,
  hashTypedData,
  http,
  keccak256,
  parseAbi,
  toHex,
  type Address,
  type Hex,
  type TypedDataDefinition,
} from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import { CliError } from '../errors';
import {
  ENV_PASSPHRASE_WRONG,
  SIGN_IN_UNFINISHED,
  SIGNED_OUT,
  unlockDetails,
  unlockReasonOf,
  type UnlockReason,
} from '../wallet-unlock';
import {
  localWalletDiagnostics,
  unlockStoredKey,
  verifyStoredKey,
  type LocalProviderDeps,
  type StoredKey,
} from './local';
import {
  SIGNED_IN_PROVIDER,
  isSignedInRecord,
  readAnyWalletRecord,
  type SignedInWalletRecord,
} from './store';
import type {
  EverVerbSigner,
  WalletDescription,
  WalletDiagnostics,
  WalletProvider,
  WalletVerification,
} from './provider';

/**
 * THE SIGNED-IN WALLET KIND. A signed-in person's balance sits in a wallet
 * contract on Base that belongs to them: a ZeroDev Kernel v3.3 account that
 * Crossmint deploys. Each computer holds its own ordinary secp256k1 key,
 * registered on that contract as one of its signers, and signs every payment
 * ITSELF. Nothing here calls Crossmint, and no server holds a key.
 *
 * The contract checks a signature by fixed public rules, so this file builds
 * the signature with viem alone ({@link signForKernelWallet}). The computer's
 * key is created, encrypted, unlocked and cached by the same code as a local
 * wallet's key (`./local.ts`): there is no second keystore.
 *
 * What differs from the local provider:
 * - `address` is the CONTRACT's address. Money is paid from it, and a server
 *   identifies the person by it.
 * - `signTypedData` and `signMessage` return the contract's 71-byte signature
 *   form, which a verifier checks by asking the contract (ERC-1271).
 * - `signTransaction` refuses: this computer's key is not an account that can
 *   send a transaction for the balance.
 * - A fee channel's vouchers are signed plain by the computer's own key
 *   (`voucherSigner`), so no chain read is needed to check one.
 * - Nothing on chain limits what the key may sign. The spend limits stay in
 *   this CLI, exactly as for a local wallet (`policyEnforcement: 'client-only'`).
 * - It never prompts. The person never chose this key's passphrase, so asking
 *   for it would ask for something they do not have.
 */

/**
 * What a Kernel wallet checks a signature against. Fixed after sign-in: the
 * contract's address and chain, the name and version its `eip712Domain()`
 * reports, and the 4-byte id this computer's key was installed under.
 */
export interface KernelWallet {
  address: Address;
  chainId: number;
  kernel: { name: string; version: string };
  permissionId: Hex;
}

/**
 * Step 2 of the recipe: the hash the wallet's signer actually checks.
 *
 * Kernel never hands a caller's hash to a signer as it is. `isValidSignature`
 * (`Kernel.sol:282-284`) calls `_verifySignature`, which for a permission
 * signature calls `signer.checkSignature(…, _toWrappedHash(hash), …)`
 * (`ValidationManager.sol:459-475`), and `_toWrappedHash` is the EIP-712 hash
 * of `Kernel(bytes32 hash)` under the wallet's own domain
 * (`ValidationManager.sol:638-641`, `KERNEL_WRAPPER_TYPE_HASH` in
 * `Constants.sol:71`). Line numbers are for tag v3.3 of zerodevapp/kernel.
 * The wrap binds a signature to one wallet on one chain.
 */
export function kernelWrappedHash(wallet: KernelWallet, hash: Hex): Hex {
  return hashTypedData({
    domain: {
      name: wallet.kernel.name,
      version: wallet.kernel.version,
      chainId: wallet.chainId,
      verifyingContract: wallet.address,
    },
    types: { Kernel: [{ name: 'hash', type: 'bytes32' }] },
    primaryType: 'Kernel',
    message: { hash },
  });
}

/**
 * THE SIGNING RECIPE: the signature a Kernel v3.3 wallet accepts for `hash`
 * from a key installed under `wallet.permissionId`.
 *
 * 1. `hash` is what the verifier will pass to `isValidSignature`: the EIP-712
 *    hash of a typed-data payment, or the EIP-191 hash of a message.
 * 2. Wrap it ({@link kernelWrappedHash}).
 * 3. Sign the wrapped hash with the computer's key, as a personal message over
 *    its 32 raw bytes. The wallet's key checker also accepts a plain signature
 *    over it; the personal form is the one Crossmint's own SDK produces, so
 *    these bytes equal Crossmint's.
 * 4. Join `0x02` (a permission signature, `ValidationManager.sol:424-457`), the
 *    4-byte permission id, `0xff` (the signer's part follows; no policy takes
 *    data, `ValidationManager.sol:581-596`) and the 65-byte signature: 71 bytes.
 *
 * A deployed wallet needs no ERC-6492 wrapper.
 *
 * Proven against a settled Base mainnet payment and a Base Sepolia wallet; the
 * evidence and how to repeat it are in `docs/signed-in-signing.md`.
 */
export async function signForKernelWallet(
  wallet: KernelWallet,
  account: Pick<PrivateKeyAccount, 'signMessage'>,
  hash: Hex,
): Promise<Hex> {
  const signature = await account.signMessage({
    message: { raw: kernelWrappedHash(wallet, hash) },
  });
  return concat(['0x02', wallet.permissionId, '0xff', signature]);
}

/** What the wallet said about one signature, or that nothing definite was learned. */
export type WalletAnswer = 'accepted' | 'refused' | 'not_set_up' | 'unknown';

/** Asks the wallet contract, on its chain, whether it accepts a signature. */
export interface WalletChain {
  accepts(args: {
    wallet: Address;
    chainId: number;
    hash: Hex;
    signature: Hex;
    timeoutMs: number;
  }): Promise<WalletAnswer>;
}

const ERC1271 = parseAbi(['function isValidSignature(bytes32, bytes) view returns (bytes4)']);
const ERC1271_MAGIC = '0x1626ba7e';

/**
 * The production {@link WalletChain}: `isValidSignature` over JSON-RPC.
 *
 * Only an answer the CONTRACT gave is definite. The magic value is
 * `accepted`; any other return, or a revert, is `refused` (Kernel reverts with
 * `InvalidValidator` for a permission that is not installed,
 * `ValidationManager.sol:435-437`); no return data from an address with no
 * code is `not_set_up`. Everything else is `unknown`: an RPC that fails, times
 * out, answers for another chain, or errors in a way that is not plainly a
 * revert. viem's own `readContract` is not used because it also reads an
 * RPC's internal error as a revert, and an unknown must never be read as a
 * refusal.
 */
export function rpcWalletChain(
  rpcUrl: () => string | Promise<string>,
  fetchFn?: typeof fetch,
): WalletChain {
  return {
    async accepts({ wallet, chainId, hash, signature, timeoutMs }) {
      const client = createPublicClient({
        transport: http(await rpcUrl(), {
          timeout: timeoutMs,
          retryCount: 0,
          ...(fetchFn !== undefined ? { fetchFn } : {}),
        }),
      });
      const data = encodeFunctionData({
        abi: ERC1271,
        functionName: 'isValidSignature',
        args: [hash, signature],
      });
      const [onChain, answer] = await Promise.all([
        client.getChainId(),
        client.request({ method: 'eth_call', params: [{ to: wallet, data }, 'latest'] }).then(
          async (returned): Promise<WalletAnswer> => {
            if (returned === '0x') {
              const code = await client.getCode({ address: wallet });
              return code === undefined || code === '0x' ? 'not_set_up' : 'refused';
            }
            return returned.toLowerCase().startsWith(ERC1271_MAGIC) ? 'accepted' : 'refused';
          },
          (err: unknown): WalletAnswer => {
            if (isRevert(err)) return 'refused';
            throw err;
          },
        ),
      ]);
      // An RPC for another chain knows nothing about this wallet.
      return onChain === chainId ? answer : 'unknown';
    },
  };
}

/** Whether an `eth_call` failure is the contract reverting, as the node reports it. */
function isRevert(err: unknown): boolean {
  if (!(err instanceof BaseError)) return false;
  return (
    err.walk((e) => {
      const { code, details, message } = e as {
        code?: unknown;
        details?: unknown;
        message?: unknown;
      };
      if (code === 3) return true;
      const text =
        typeof details === 'string' ? details : typeof message === 'string' ? message : '';
      return typeof code === 'number' && /execution reverted/i.test(text);
    }) !== null
  );
}

export interface CrossmintProviderDeps extends LocalProviderDeps {
  /** Asks the wallet whether it still accepts this computer. Absent: never asked. */
  chain?: WalletChain;
  now?: () => number;
}

/** A fixed hash that is no payment and no message: the wallet is asked about it only to learn whether it accepts this computer. */
const ACCEPTANCE_PROBE = keccak256(toHex('eververb: does this balance accept this computer?'));
/** One chain read, bounded: the first unlock of a process waits at most this long for it. */
const ACCEPTANCE_TIMEOUT_MS = 2_000;
/** After an answer that settled nothing, signing goes ahead and the wallet is not asked again for this long. */
const ACCEPTANCE_RETRY_MS = 60_000;

/** Wallets that accepted this computer, for the rest of the process: `<wallet>:<permission>:<keystore id>`. */
const accepted = new Set<string>();
/** When to ask again after an answer that settled nothing, by the same key. */
const askAgainAt = new Map<string, number>();

/** The unlock failures of this computer's key that signing in again mends. */
const SIGN_IN_LOST: ReadonlySet<UnlockReason> = new Set<UnlockReason>([
  'passphrase_missing',
  'passphrase_wrong',
  'env_passphrase_wrong',
  'wallet_corrupt',
]);

function signedOutError(cause?: unknown): CliError {
  return new CliError('WALLET_INVALID_KEY', SIGNED_OUT.message, {
    fix: SIGNED_OUT.fix,
    details: unlockDetails('signed_out'),
    ...(cause !== undefined ? { cause } : {}),
  });
}

function signInUnfinishedError(): CliError {
  return new CliError('WALLET_INVALID_KEY', SIGN_IN_UNFINISHED.message, {
    fix: SIGN_IN_UNFINISHED.fix,
    details: unlockDetails('sign_in_unfinished'),
  });
}

/**
 * The coded refusal for a raw transaction, which only a channel's timed
 * on-chain withdrawal still asks this signer for. This computer's key signs
 * FOR the balance; it is not an account that holds it or pays network fees.
 */
function cannotTransactError(): CliError {
  return new CliError('REFUSED', 'A signed-in balance cannot do this from this computer.', {
    fix: 'Nothing was signed or sent. Paying for tools works as before.',
  });
}

/** `eververb wallet send` on a signed-in computer, refused before anything is read or asked. */
export function cannotSendError(): CliError {
  return new CliError(
    'REFUSED',
    'Sending money out of a signed-in balance is not available from this computer.',
    { fix: 'Nothing was sent. Paying for tools works as before.' },
  );
}

export function createCrossmintProvider(deps: CrossmintProviderDeps): WalletProvider {
  const now = deps.now ?? Date.now;
  // Never a prompt: see the note at the top of this file.
  const keyDeps: LocalProviderDeps = { ...deps, passphrase: { ...deps.passphrase, isTTY: false } };
  const warned = new Set<string>();
  const warnOnce = (keystoreId: string): void => {
    if (warned.has(keystoreId)) return;
    warned.add(keystoreId);
    deps.onWarning?.({ code: 'env_passphrase_wrong', message: ENV_PASSPHRASE_WRONG });
  };

  /** What the wallet says about this computer; `unknown` when it was not or could not be asked. */
  const ask = async (
    record: SignedInWalletRecord,
    account: PrivateKeyAccount,
  ): Promise<WalletAnswer> => {
    if (deps.chain === undefined) return 'unknown';
    const wallet = walletOf(record);
    try {
      return await deps.chain.accepts({
        wallet: wallet.address,
        chainId: wallet.chainId,
        hash: ACCEPTANCE_PROBE,
        signature: await signForKernelWallet(wallet, account, ACCEPTANCE_PROBE),
        timeoutMs: ACCEPTANCE_TIMEOUT_MS,
      });
    } catch {
      return 'unknown';
    }
  };

  return {
    id: SIGNED_IN_PROVIDER,
    async describe(): Promise<WalletDescription> {
      const record = await signedInRecord(deps.dir);
      return {
        address: record.address as Address,
        provider: SIGNED_IN_PROVIDER,
        credentialSource: 'file',
        policyEnforcement: 'client-only',
        passphraseAccount: record.signer.address as Address,
      };
    },
    async getSigner(): Promise<EverVerbSigner> {
      const record = await signedInRecord(deps.dir);
      let account: PrivateKeyAccount;
      try {
        account = await unlockStoredKey(storedKeyOf(record), keyDeps, warnOnce);
      } catch (err) {
        const why = unlockReasonOf(err);
        if (why !== null && SIGN_IN_LOST.has(why)) throw signedOutError(err);
        throw err;
      }
      // ONE CHAIN READ PER PROCESS, and only a definite answer blocks: the
      // wallet refusing this computer, or having no code yet. An answer that
      // settles nothing lets signing go ahead, so a payment never waits on, or
      // fails for, an RPC that is down.
      const key =
        `${record.address}:${record.permissionId}:${record.signer.keystore.id}`.toLowerCase();
      if (!accepted.has(key) && now() >= (askAgainAt.get(key) ?? 0)) {
        const answer = await ask(record, account);
        if (answer === 'refused') throw signedOutError();
        if (answer === 'not_set_up') throw signInUnfinishedError();
        if (answer === 'accepted') accepted.add(key);
        else askAgainAt.set(key, now() + ACCEPTANCE_RETRY_MS);
      }
      const wallet = walletOf(record);
      return {
        address: wallet.address,
        // A verifier of a message passes the wallet the message's EIP-191 hash:
        // viem's `verifyMessage` calls `verifyHash` with `hashMessage(message)`
        // (viem `actions/public/verifyMessage.ts`), and that is the call the
        // server's sign-in check makes for a wallet contract (`lib/auth/rpc.ts`
        // `verifyMessageWithFallback`, reached from `lib/auth/siwx.ts` when
        // `recoverMessageAddress` does not match). So that hash is wrapped and
        // signed exactly as a payment's is.
        signMessage: ({ message }) => signForKernelWallet(wallet, account, hashMessage(message)),
        signTypedData: async (args) => {
          assertOnWalletChain(args, wallet);
          return signForKernelWallet(wallet, account, hashTypedData(args));
        },
        signTransaction: () => Promise.reject(cannotTransactError()),
        voucherSigner: {
          address: account.address,
          signTypedData: async (args) => {
            // The plain key signs a fee voucher and nothing else: a plain
            // signature over any other typed data is never the balance's.
            if (args.primaryType !== 'Voucher') {
              throw new CliError('REFUSED', 'This is not a fee voucher; nothing was signed.');
            }
            assertOnWalletChain(args, wallet);
            return account.signTypedData(args);
          },
        },
      };
    },
    async diagnostics(): Promise<WalletDiagnostics> {
      // The file's own facts only. How the computer's key is kept is not a
      // line a signed-in person reads, so `keyStorage` and the passphrase
      // source are left out and `wallet show` prints neither.
      const { walletPath, archivedWallets, warnings } = await localWalletDiagnostics(deps);
      return {
        ...(walletPath !== undefined ? { walletPath } : {}),
        ...(archivedWallets !== undefined ? { archivedWallets } : {}),
        warnings,
      };
    },
    async verify(): Promise<WalletVerification> {
      const record = await signedInRecord(deps.dir);
      let account: PrivateKeyAccount | undefined;
      const opened = await verifyStoredKey(storedKeyOf(record), keyDeps, (a) => {
        account = a;
      });
      if (opened.status !== 'verified') {
        return opened.reason !== undefined && SIGN_IN_LOST.has(opened.reason)
          ? broken('signed_out', SIGNED_OUT)
          : opened;
      }
      // `verified` always hands the account over; without it nothing can be asked.
      const answer = account === undefined ? 'unknown' : await ask(record, account);
      if (answer === 'accepted') return opened;
      if (answer === 'refused') return broken('signed_out', SIGNED_OUT);
      if (answer === 'not_set_up') return broken('sign_in_unfinished', SIGN_IN_UNFINISHED);
      // Not ok and not a block: the key opens, and the wallet was not heard from.
      return {
        status: 'unverified',
        reason: 'unlock_timeout',
        detail: 'the check that this computer can still use your balance did not finish in time',
      };
    },
  };
}

function broken(reason: UnlockReason, words: { message: string; fix: string }): WalletVerification {
  return { status: 'broken', reason, detail: words.message, fix: words.fix };
}

/** The signed-in record at `dir`, or the coded error for what is there instead. */
async function signedInRecord(dir: string): Promise<SignedInWalletRecord> {
  const record = await readAnyWalletRecord(dir);
  if (record === null) {
    throw new CliError('WALLET_MISSING', 'No wallet found.', {
      fix: 'Run `eververb wallet create` to create one.',
    });
  }
  if (!isSignedInRecord(record)) {
    // Only a file swapped between the kind check and this read gets here.
    throw new CliError('PROVIDER_ERROR', 'The wallet file changed while it was being read.', {
      fix: 'Run the command again.',
    });
  }
  return record;
}

function storedKeyOf(record: SignedInWalletRecord): StoredKey {
  return { keystore: record.signer.keystore, address: record.signer.address as Address };
}

function walletOf(record: SignedInWalletRecord): KernelWallet {
  return {
    address: record.address as Address,
    chainId: record.chainId,
    kernel: record.kernel,
    permissionId: record.permissionId as Hex,
  };
}

/**
 * Refuse typed data for another chain BEFORE anything is signed. The wrap
 * binds every signature to the wallet's chain, so one for another chain could
 * never settle, and a transmitted authorization still counts against limits.
 */
function assertOnWalletChain(args: TypedDataDefinition, wallet: KernelWallet): void {
  const chainId = (args.domain as { chainId?: number | bigint } | undefined)?.chainId;
  if (chainId === undefined || Number(chainId) === wallet.chainId) return;
  throw new CliError(
    'REFUSED',
    'This payment is on a network your balance is not on; nothing was signed.',
    { details: { paymentChainId: Number(chainId), balanceChainId: wallet.chainId } },
  );
}
