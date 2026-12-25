import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodePaymentSignatureHeader } from '@x402/core/http';
import {
  hashMessage,
  hashTypedData,
  recoverTypedDataAddress,
  size,
  slice,
  type Address,
  type Hex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { CliError } from '../errors';
import { buildPaymentRequired } from '../read-test-utils';
import { classifyUnlockError } from '../wallet-unlock';
import { buildExactPayment } from '../x402-pay';
import {
  createCrossmintProvider,
  rpcWalletChain,
  signForKernelWallet,
  type CrossmintProviderDeps,
  type KernelWallet,
  type WalletAnswer,
  type WalletChain,
} from './crossmint';
import { writeWalletRecord } from './store';
import {
  KNOWN_PASSPHRASE,
  signedInRecord,
  signerTheWalletSees,
  walletOfRecord,
} from './test-support';

/**
 * A PUBLIC, SETTLED PAYMENT from a wallet of this kind, read from Base mainnet:
 * transaction 0xdd495d6619e3e755a48830f685186614233bfcf51b77f73b8d3aa5b603289acb,
 * a USDC `transferWithAuthorization` that Coinbase's facilitator settled. The
 * fields are its calldata. `registeredKey` is the address of the key installed
 * on the wallet under permission 0xbf177aa2. No key of ours is involved.
 */
const SETTLED = {
  wallet: {
    address: '0x10937Cf82B666EE621cC9D7B2E600e88183009a8',
    chainId: 8453,
    kernel: { name: 'Kernel', version: '0.3.3' },
    permissionId: '0xbf177aa2',
  } satisfies KernelWallet,
  registeredKey: '0x0b9c5552f4094b4e0a48C3e0970Fa7ac24f96896',
  payment: {
    domain: {
      name: 'USD Coin',
      version: '2',
      chainId: 8453,
      verifyingContract: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    },
    types: {
      TransferWithAuthorization: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
      ],
    },
    primaryType: 'TransferWithAuthorization',
    message: {
      from: '0x10937Cf82B666EE621cC9D7B2E600e88183009a8',
      to: '0x7dd5Be069f2d2eAd75eC7C3423B116fF043c2629',
      value: 1000n,
      validAfter: 1795811309n,
      validBefore: 1795811669n,
      nonce: '0x4092e73649b2c354d11239d147216180c7d1fab6088de09ea9faf9b5fa4a9d21',
    },
  },
  signature:
    '0x02bf177aa2ff6ed04b6ac4ad53ba350f7d8f7e4f37dc9f5117d0084e1c48e33fdfd0679ecde906daab3553cf310611e5d00a4de49684eb83599dd7a8a2c770ae3cef0d4b25501b',
} as const;

/** A chain whose wallet has `key` installed: it answers as the contract would. */
function chainWith(wallet: KernelWallet, key: Address): WalletChain & { asked: number } {
  const chain = {
    asked: 0,
    async accepts({ hash, signature }: { hash: Hex; signature: Hex }): Promise<WalletAnswer> {
      chain.asked += 1;
      return (await signerTheWalletSees(wallet, hash, signature)) === key ? 'accepted' : 'refused';
    },
  };
  return chain;
}

const answering = (answer: WalletAnswer | Error): WalletChain => ({
  accepts: async () => {
    if (answer instanceof Error) throw answer;
    return answer;
  },
});

let tmp: string;
let dataDir: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'eververb-signed-in-'));
  dataDir = join(tmp, '.tenjin');
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

/** A signed-in data dir whose key opens with the env passphrase, and its provider. */
async function signedIn(
  deps: Partial<CrossmintProviderDeps> = {},
  recordFields: Parameters<typeof signedInRecord>[1] = {},
) {
  const key = generatePrivateKey();
  const record = await signedInRecord(key, recordFields);
  await writeWalletRecord(dataDir, record);
  const computer = privateKeyToAccount(key);
  const wallet = walletOfRecord(record);
  const provider = createCrossmintProvider({
    dir: dataDir,
    env: { TENJIN_WALLET_PASSPHRASE: KNOWN_PASSPHRASE },
    passphrase: { platform: 'openbsd' as NodeJS.Platform },
    chain: chainWith(wallet, computer.address),
    ...deps,
  });
  return { provider, record, wallet, computer };
}

describe('the signing recipe', () => {
  // If Crossmint changes the wallet contract's rules, or this file's wrap
  // drifts from them, the settled signature stops recovering the key that was
  // registered when it settled.
  it('rebuilds the hash a settled mainnet payment was signed over', async () => {
    const hash = hashTypedData(SETTLED.payment);
    expect(await signerTheWalletSees(SETTLED.wallet, hash, SETTLED.signature)).toBe(
      SETTLED.registeredKey,
    );
  });

  it('gives the wallet a 71-byte signature that names the permission and recovers the key', async () => {
    const computer = privateKeyToAccount(generatePrivateKey());
    const hash = hashTypedData(SETTLED.payment);
    const signature = await signForKernelWallet(SETTLED.wallet, computer, hash);
    expect(size(signature)).toBe(71);
    expect(slice(signature, 0, 6)).toBe('0x02bf177aa2ff');
    expect(await signerTheWalletSees(SETTLED.wallet, hash, signature)).toBe(computer.address);
  });

  // The wallet must refuse a signature for any payment but the one signed.
  it('does not pass for a different payment, wallet or chain', async () => {
    const computer = privateKeyToAccount(generatePrivateKey());
    const hash = hashTypedData(SETTLED.payment);
    const signature = await signForKernelWallet(SETTLED.wallet, computer, hash);
    const dearer = hashTypedData({
      ...SETTLED.payment,
      message: { ...SETTLED.payment.message, value: 1001n },
    });
    expect(await signerTheWalletSees(SETTLED.wallet, dearer, signature)).not.toBe(computer.address);
    const otherWallet = { ...SETTLED.wallet, address: computer.address };
    expect(await signerTheWalletSees(otherWallet, hash, signature)).not.toBe(computer.address);
    const otherChain = { ...SETTLED.wallet, chainId: 84532 };
    expect(await signerTheWalletSees(otherChain, hash, signature)).not.toBe(computer.address);
  });
});

describe('the signed-in provider', () => {
  it('describes the balance by its own address without opening anything', async () => {
    const { provider, record } = await signedIn({ env: {}, chain: answering(new Error('no')) });
    expect(await provider.describe()).toEqual({
      address: record.address,
      provider: 'crossmint',
      credentialSource: 'file',
      policyEnforcement: 'client-only',
      passphraseAccount: record.signer.address,
    });
  });

  it('pays from the balance: the x402 payload names it and carries the wallet form of signature', async () => {
    const { provider, wallet, computer } = await signedIn({}, { chainId: 8453 });
    const signer = await provider.getSigner();
    const { paymentRequired } = buildPaymentRequired();
    const built = await buildExactPayment(paymentRequired, signer);
    expect(built.payer).toBe(wallet.address);

    const payload = decodePaymentSignatureHeader(built.headers['PAYMENT-SIGNATURE'] as string);
    const exact = payload.payload as {
      signature: Hex;
      authorization: Record<'from' | 'to' | 'nonce', Hex> &
        Record<'value' | 'validAfter' | 'validBefore', string>;
    };
    expect(exact.authorization.from.toLowerCase()).toBe(wallet.address.toLowerCase());
    expect(size(exact.signature)).toBe(71);
    // The hash USDC would hand the wallet for this authorization.
    const requirement = paymentRequired.accepts[0]!;
    const extra = requirement.extra as { name: string; version: string };
    const hash = hashTypedData({
      ...SETTLED.payment,
      domain: {
        name: extra.name,
        version: extra.version,
        chainId: 8453,
        verifyingContract: requirement.asset as Address,
      },
      message: {
        from: exact.authorization.from,
        to: exact.authorization.to,
        value: BigInt(exact.authorization.value),
        validAfter: BigInt(exact.authorization.validAfter),
        validBefore: BigInt(exact.authorization.validBefore),
        nonce: exact.authorization.nonce,
      },
    });
    expect(await signerTheWalletSees(wallet, hash, exact.signature)).toBe(computer.address);
  });

  // The server checks a sign-in message by handing the wallet the message's
  // EIP-191 hash (viem's verifyMessage). A signature over anything else is a
  // person who cannot add funds or re-read what they bought.
  it('signs a sign-in message so a verifier that asks the wallet accepts it', async () => {
    const { provider, wallet, computer } = await signedIn();
    const signer = await provider.getSigner();
    const message = 'example.com wants you to sign in with your Ethereum account';
    const signature = await signer.signMessage({ message });
    expect(await signerTheWalletSees(wallet, hashMessage(message), signature)).toBe(
      computer.address,
    );
  });

  it('refuses a payment on a chain the balance is not on, before signing', async () => {
    const { provider } = await signedIn(); // a Base Sepolia balance
    const signer = await provider.getSigner();
    const err = (await signer.signTypedData(SETTLED.payment).catch((e) => e)) as CliError;
    expect(err.code).toBe('REFUSED');
  });

  it('refuses a raw transaction with a coded error', async () => {
    const { provider } = await signedIn();
    const signer = await provider.getSigner();
    await expect(signer.signTransaction({ to: signer.address })).rejects.toMatchObject({
      code: 'REFUSED',
    });
  });

  it("signs a fee voucher plain with the computer's own key, and nothing else that way", async () => {
    const { provider, computer } = await signedIn();
    const { voucherSigner } = await provider.getSigner();
    expect(voucherSigner?.address).toBe(computer.address);
    const voucher = {
      domain: { name: 'x402 Batch Settlement', version: '1', chainId: 84532 },
      types: {
        Voucher: [
          { name: 'channelId', type: 'bytes32' },
          { name: 'maxClaimableAmount', type: 'uint128' },
        ],
      },
      primaryType: 'Voucher',
      message: { channelId: `0x${'11'.repeat(32)}`, maxClaimableAmount: 3000n },
    } as const;
    const signature = await voucherSigner!.signTypedData(voucher);
    expect(await recoverTypedDataAddress({ ...voucher, signature })).toBe(computer.address);
    await expect(
      voucherSigner!.signTypedData({
        ...SETTLED.payment,
        domain: { ...SETTLED.payment.domain, chainId: 84532 },
      }),
    ).rejects.toMatchObject({ code: 'REFUSED' });
  });
});

describe('a signed-in computer that cannot pay', () => {
  const reasonOf = async (provider: { getSigner: () => Promise<unknown> }) =>
    classifyUnlockError(await provider.getSigner().catch((e: unknown) => e));

  it('is signed out when the balance refuses it (the owner removed this computer)', async () => {
    const { provider } = await signedIn({ chain: answering('refused') });
    expect(await reasonOf(provider)).toEqual({ reason: 'signed_out', definite: true });
  });

  it('has an unfinished sign-in when the balance is not set up on chain yet', async () => {
    const { provider } = await signedIn({ chain: answering('not_set_up') });
    expect(await reasonOf(provider)).toEqual({ reason: 'sign_in_unfinished', definite: true });
  });

  // A chain that did not answer says nothing about this computer: paying must
  // not stop for an RPC outage, and the wallet is not asked again at once.
  it.each([['unknown' as const], [new Error('rpc down')]])(
    'still signs when the chain settles nothing (%s)',
    async (answer) => {
      let asked = 0;
      let clock = 1_000;
      const { provider, wallet } = await signedIn({
        now: () => clock,
        chain: {
          accepts: async () => {
            asked += 1;
            if (answer instanceof Error) throw answer;
            return answer;
          },
        },
      });
      expect((await provider.getSigner()).address).toBe(wallet.address);
      await provider.getSigner();
      expect(asked).toBe(1);
      clock += 60_000;
      await provider.getSigner();
      expect(asked).toBe(2);
    },
  );

  it('asks the chain once per process for a computer the balance accepts', async () => {
    const { provider, wallet, computer } = await signedIn();
    const chain = chainWith(wallet, computer.address);
    const again = createCrossmintProvider({
      dir: dataDir,
      env: { TENJIN_WALLET_PASSPHRASE: KNOWN_PASSPHRASE },
      passphrase: { platform: 'openbsd' as NodeJS.Platform },
      chain,
    });
    await provider.getSigner();
    await again.getSigner();
    expect(chain.asked).toBe(0);
  });

  // The person never chose this passphrase, so `wallet repair` (which asks for
  // it) is a dead end: a saved sign-in that cannot be opened is mended by
  // signing in again, and nothing may prompt for it.
  it('is signed out, never prompted, when its saved sign-in cannot be opened', async () => {
    let prompted = false;
    const { provider } = await signedIn({
      env: {},
      passphrase: {
        platform: 'openbsd' as NodeJS.Platform,
        isTTY: true,
        prompt: async () => {
          prompted = true;
          return KNOWN_PASSPHRASE;
        },
      },
    });
    const err = (await provider.getSigner().catch((e) => e)) as CliError;
    expect(classifyUnlockError(err)).toEqual({ reason: 'signed_out', definite: true });
    expect(err.fix).toContain('eververb login');
    expect(prompted).toBe(false);
  });
});

describe('verify, for doctor', () => {
  it('is verified when the key opens and the balance accepts it', async () => {
    const { provider } = await signedIn();
    expect(await provider.verify?.()).toMatchObject({
      status: 'verified',
      source: 'passphrase-env',
    });
  });

  it.each([
    ['refused' as const, 'signed_out'],
    ['not_set_up' as const, 'sign_in_unfinished'],
  ])('is broken when the chain answers %s', async (answer, reason) => {
    const { provider } = await signedIn({ chain: answering(answer) });
    expect(await provider.verify?.()).toMatchObject({ status: 'broken', reason });
  });

  it('is neither ok nor a block when the chain did not answer', async () => {
    const { provider } = await signedIn({ chain: answering('unknown') });
    expect(await provider.verify?.()).toMatchObject({
      status: 'unverified',
      reason: 'unlock_timeout',
    });
  });

  it('is signed out when no saved passphrase opens the key', async () => {
    const { provider } = await signedIn({ env: {} });
    expect(await provider.verify?.()).toMatchObject({ status: 'broken', reason: 'signed_out' });
  });
});

describe('rpcWalletChain', () => {
  const WALLET = SETTLED.wallet.address;
  /** A JSON-RPC node that answers each method from `answers`. */
  const node = (answers: Record<string, unknown>): typeof fetch =>
    (async (_url: unknown, init?: { body?: unknown }) => {
      const { id, method } = JSON.parse(String(init?.body)) as { id: number; method: string };
      const answer = answers[method];
      if (answer === undefined) return new Response('down', { status: 503 });
      const body =
        typeof answer === 'object' && answer !== null && 'error' in answer
          ? { jsonrpc: '2.0', id, error: (answer as { error: unknown }).error }
          : { jsonrpc: '2.0', id, result: answer };
      return new Response(JSON.stringify(body), {
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
  const ask = (answers: Record<string, unknown>, chainId = 8453) =>
    rpcWalletChain(() => 'http://rpc.invalid', node(answers)).accepts({
      wallet: WALLET,
      chainId,
      hash: `0x${'22'.repeat(32)}`,
      signature: SETTLED.signature,
      timeoutMs: 1_000,
    });
  const MAGIC = `0x1626ba7e${'00'.repeat(28)}`;

  it('reads the magic value as accepted', async () => {
    expect(await ask({ eth_chainId: '0x2105', eth_call: MAGIC })).toBe('accepted');
  });

  it('reads any other answer, and a revert, as refused', async () => {
    expect(await ask({ eth_chainId: '0x2105', eth_call: `0xffffffff${'00'.repeat(28)}` })).toBe(
      'refused',
    );
    const revert = { error: { code: 3, message: 'execution reverted', data: '0x682a6e7c' } };
    expect(await ask({ eth_chainId: '0x2105', eth_call: revert })).toBe('refused');
  });

  it('reads an address with no code as not set up', async () => {
    expect(await ask({ eth_chainId: '0x2105', eth_call: '0x', eth_getCode: '0x' })).toBe(
      'not_set_up',
    );
  });

  // Only the contract's own answer is definite. A node's internal error, an
  // outage, or a node for another chain must never read as "removed".
  it('never reads a node failure or another chain as an answer', async () => {
    const internal = { error: { code: -32603, message: 'internal error' } };
    await expect(ask({ eth_chainId: '0x2105', eth_call: internal })).rejects.toThrow();
    await expect(ask({})).rejects.toThrow();
    expect(await ask({ eth_chainId: '0x14a34', eth_call: '0x', eth_getCode: '0x' })).toBe(
      'unknown',
    );
  });
});

/**
 * THE OPT-IN LIVE CHECK. Off unless its variables are set, so CI and a plain
 * test run never reach a network. It asks a REAL wallet contract, over a
 * public RPC, whether it accepts what this file's recipe signs, which the
 * offline tests above can only model. Run it after any change to the recipe,
 * and when the wallet vendor may have changed its contract:
 *
 *   EVERVERB_LIVE_SIGNED_IN_WALLET      the wallet contract's address
 *   EVERVERB_LIVE_SIGNED_IN_PERMISSION  the 4-byte permission id of the key
 *   EVERVERB_LIVE_SIGNED_IN_KEY         a key registered on that wallet (a throwaway test key)
 *   EVERVERB_LIVE_SIGNED_IN_RPC         optional; default Base Sepolia's public RPC
 *   EVERVERB_LIVE_SIGNED_IN_CHAIN       optional; default 84532 (Base Sepolia)
 *
 * It sends nothing and spends nothing: two read-only `eth_call`s.
 */
const LIVE = {
  wallet: process.env.EVERVERB_LIVE_SIGNED_IN_WALLET,
  permissionId: process.env.EVERVERB_LIVE_SIGNED_IN_PERMISSION,
  key: process.env.EVERVERB_LIVE_SIGNED_IN_KEY,
  rpc: process.env.EVERVERB_LIVE_SIGNED_IN_RPC ?? 'https://sepolia.base.org',
  chainId: Number(process.env.EVERVERB_LIVE_SIGNED_IN_CHAIN ?? 84532),
};

describe.skipIf(
  LIVE.wallet === undefined || LIVE.permissionId === undefined || LIVE.key === undefined,
)('live: a real wallet contract', () => {
  const wallet = (): KernelWallet => ({
    address: LIVE.wallet as Address,
    chainId: LIVE.chainId,
    kernel: { name: 'Kernel', version: '0.3.3' },
    permissionId: LIVE.permissionId as Hex,
  });
  /** A payment of the kind the wallet is asked about: its hash is what USDC would pass. */
  const payment = () =>
    hashTypedData({
      ...SETTLED.payment,
      domain: { ...SETTLED.payment.domain, chainId: LIVE.chainId },
      message: { ...SETTLED.payment.message, from: LIVE.wallet as Address },
    });
  const ask = (hash: Hex, signature: Hex) =>
    rpcWalletChain(() => LIVE.rpc).accepts({
      wallet: LIVE.wallet as Address,
      chainId: LIVE.chainId,
      hash,
      signature,
      timeoutMs: 10_000,
    });

  it('accepts a payment signed by the recipe, and refuses it for another payment', async () => {
    const computer = privateKeyToAccount(LIVE.key as Hex);
    const hash = payment();
    const signature = await signForKernelWallet(wallet(), computer, hash);
    expect(await ask(hash, signature)).toBe('accepted');
    expect(await ask(hashMessage('another payment'), signature)).toBe('refused');
  }, 30_000);

  it('refuses a key that is not registered on it', async () => {
    const stranger = privateKeyToAccount(generatePrivateKey());
    const hash = payment();
    expect(await ask(hash, await signForKernelWallet(wallet(), stranger, hash))).toBe('refused');
  }, 30_000);
});
