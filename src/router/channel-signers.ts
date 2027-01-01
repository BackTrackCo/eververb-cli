import { toClientEvmSigner, type ClientEvmSigner } from '@x402/evm';
import type { TypedDataDefinition } from 'viem';
import type { EverVerbSigner } from '../lib/wallet';

/**
 * THE TWO SIGNERS OF A FEE CHANNEL, from one unlocked wallet.
 *
 * `payer` signs the deposit: it is the wallet the money leaves. `scheme` is
 * what the x402 batch-settlement scheme takes beside it.
 *
 * - A wallet saved on this computer signs its vouchers itself. `scheme` is
 *   empty, and the scheme is built exactly as it was before this file.
 * - A signed-in balance is a wallet contract. A seller checks a voucher with a
 *   plain recovery and no chain read, so this computer's own key signs it
 *   (`voucherSigner`); the scheme then names that key as the channel's
 *   `payerAuthorizer`, and the deposit is still the balance's own signature.
 *
 * `before` runs ahead of every signature of either signer, and refuses one by
 * throwing: an aborted run, or a payer with no call in flight.
 */
export function channelSigners(
  signer: EverVerbSigner,
  before: () => void,
  chain?: Parameters<typeof toClientEvmSigner>[1],
): { payer: ClientEvmSigner; scheme: { voucherSigner?: ClientEvmSigner } } {
  const guarded = (
    from: Pick<EverVerbSigner, 'address' | 'signTypedData'>,
    reads?: Parameters<typeof toClientEvmSigner>[1],
  ): ClientEvmSigner =>
    toClientEvmSigner(
      {
        address: from.address,
        signTypedData: async (message) => {
          before();
          return from.signTypedData(message as unknown as TypedDataDefinition);
        },
      },
      reads,
    );
  const voucher = signer.voucherSigner;
  return {
    payer: guarded(signer, chain),
    scheme: voucher !== undefined ? { voucherSigner: guarded(voucher) } : {},
  };
}

/**
 * The address a channel of `signer`'s names as its `payerAuthorizer`, in lower
 * case: the wallet itself, or this computer's key for a signed-in balance.
 */
export function voucherAuthorizer(signer: EverVerbSigner): string {
  return (signer.voucherSigner?.address ?? signer.address).toLowerCase();
}
