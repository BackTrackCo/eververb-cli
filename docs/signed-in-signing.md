# How a signed-in balance signs

This page is for contributors. It records how the CLI signs for a signed-in balance, the evidence that the recipe is right, and how to check it again. Read the [safety model](./safety-model.md) first.

No user can reach this yet. No command writes a signed-in record: sign-in, `eververb login` and the install question are later changes.

## The two kinds of wallet

| Kind                            | Where the money is                                                                             | What this computer holds                                                                    | What it signs with                         |
| ------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------ |
| A wallet saved on this computer | An ordinary address. The key is the account.                                                   | The account's key, encrypted.                                                               | That key, plainly.                         |
| A signed-in balance             | A wallet contract on Base that belongs to the person (ZeroDev Kernel v3.3, made by Crossmint). | Its own ordinary key, encrypted. The person registers it on the contract and can remove it. | That key, in the form the contract checks. |

For both kinds the CLI signs every payment itself. No server signs, and signing makes no call to Crossmint.

## The recipe

To sign typed data (a payment is a USDC `TransferWithAuthorization` whose `from` is the wallet contract):

1. `d` is the EIP-712 hash of the typed data.
2. `w` is the EIP-712 hash of `{ domain: { name: "Kernel", version: "0.3.3", chainId, verifyingContract: <wallet> }, types: { Kernel: [{ name: "hash", type: "bytes32" }] }, message: { hash: d } }`.
3. `s` is the computer key's signature over `w`, personal style: EIP-191 over the 32 raw bytes of `w`.
4. The signature is `0x02`, then the 4-byte permission id, then `0xff`, then `s`. That is 71 bytes. A deployed wallet needs no ERC-6492 wrapper.

The code is `kernelWrappedHash` and `signForKernelWallet` in `src/lib/wallet/crossmint.ts`. It uses viem only.

### Why each step is what it is

From the contract's source, `zerodevapp/kernel` at tag `v3.3` (commit `cd697c7e21715d015e0643af22310a99aa17433b`):

- `src/Kernel.sol` lines 282 to 284: `isValidSignature(hash, signature)` calls `_verifySignature`.
- `src/core/ValidationManager.sol` lines 424 to 457: `_verifySignature` reads the first byte as the validation type. `0x02` is a permission, and the next 4 bytes are its id. A permission that is not installed makes the call revert with `InvalidValidator` (lines 435 to 437).
- Lines 459 to 475: `_checkPermissionSignature` hands the permission's signer `_toWrappedHash(hash)` and the rest of the signature.
- Lines 581 to 596: `_checkSignaturePolicy` requires the byte `0xff` before the signer's signature.
- Lines 638 to 641: `_toWrappedHash` is `_hashTypedData(keccak256(abi.encode(KERNEL_WRAPPER_TYPE_HASH, hash)))`, with the type hash in `src/types/Constants.sol` line 71. That is step 2.

The signer module then recovers a personal-style signature, which is step 3.

### A sign-in message

A server that checks a sign-in message from a wallet contract asks the contract about the message's EIP-191 hash:

- viem `actions/public/verifyMessage.ts` line 68 computes `hashMessage(message)` and passes it to `verifyHash`, which calls `isValidSignature`.
- The EverVerb server does exactly that for an address its plain recovery does not match: `lib/auth/siwx.ts` `makeEvmVerifier` (lines 215 to 256 at commit `318537d3` of the server) tries `recoverMessageAddress`, then `verifyMessageWithFallback` in `lib/auth/rpc.ts` (lines 83 to 89), which is viem's `verifyMessage`.

So `signMessage` wraps `hashMessage(message)` with the same four steps.

### The routing fee

The routing fee is paid from a channel. The balance signs the deposit into the channel, with the recipe. A seller checks each voucher with a plain recovery and no chain read, so the computer's own key signs vouchers plainly, through the x402 SDK's `voucherSigner` option. The channel then names that key as its `payerAuthorizer`. A wallet saved on this computer keeps signing both, and its channel id does not change. The code is `src/router/channel-signers.ts`.

## The record

`wallet.json` holds one record. A signed-in record has `schemaVersion` 3 and `provider` `crossmint`. Its top-level `address` is the wallet contract, so every reader that asks only "is there a wallet" and "what address" works unchanged. It also holds the chain id, the contract's name and version, the permission id, and the computer key's address and encrypted keystore. The keystore uses the same passphrase stores as a local wallet, filed under the computer key's own address.

A released CLI reads version 2 only. It refuses a version 3 record with "written by a newer eververb" and tells the person to update. It never reads the record as its own, and never tells the person to recreate the wallet. This was checked with the installed 0.1.0 CLI against a signed-in record in a temporary data folder.

## When this computer cannot pay

The first unlock in a process asks the contract one read-only question: does it accept a signature from this computer? Only a definite answer blocks:

- The contract refuses the signature, or reverts: this computer was removed. The reason is `signed_out`.
- The address has no code: the wallet has not made its first transaction. The reason is `sign_in_unfinished`.
- Anything else (an RPC that is down, a timeout, another chain): unknown. Signing goes ahead, and the question is asked again after a minute.

The contract's source cannot tell a removed key from one that was never installed: both revert the same way.

## Evidence

All values here are public chain data.

**A settled payment on Base mainnet.** Transaction `0xdd495d6619e3e755a48830f685186614233bfcf51b77f73b8d3aa5b603289acb` is a USDC `transferWithAuthorization` from wallet `0x10937cf82b666ee621cc9d7b2e600e88183009a8` that Coinbase's facilitator settled. Its signature starts `0x02bf177aa2ff`, so the permission id is `0xbf177aa2`. Its typed data gives `d = 0x93de4faed9b8752eb15e7650e914b51c2627ecb364182b41f870dae1091d81d1` and `w = 0xfc44170a9e4f421f294b248b04189b9235067bc11d04aed041139e1ba9ac62ac`. A personal-style recovery over `w` gives `0x0b9c5552f4094b4e0a48C3e0970Fa7ac24f96896`, the key registered on that wallet. A raw recovery gives another address. The test "rebuilds the hash a settled mainnet payment was signed over" in `src/lib/wallet/crossmint.test.ts` repeats this offline on every run.

**The test network, Base Sepolia, 2026-12-25.** Wallet `0x814F6a93e0384a352DE76a5B85c450FD2691Fd3f`. The open key's permission id is `0x826fb10f`, installed in transaction `0x0d818d9c5c8f0336cf17f6fbc24f69718f70b9a6879b2e07dd58014aac16c79d`. The contract's `isValidSignature` accepts what the recipe signs for a payment, refuses the same signature for another payment, and refuses a key that is not registered.

Other findings from the same runs:

- The permission id is not in an event. It is bytes 2 to 6 of the nonce in the `UserOperationEvent` of the transaction that installs the key, when byte 1 is `0x02`.
- A key registered with a spending limit is refused for every payment of this kind. So the key is registered without one, and the limits stay in the CLI.
- A key cannot be added to an existing wallet from the command line. It needs the browser and an emailed code.
- The wallet must have made one transaction before a key can sign for it.

## Check it again

Run the offline tests:

```bash
npx vitest run src/lib/wallet/crossmint.test.ts
```

The same file holds an opt-in live check. It is off unless its variables are set, so CI never runs it. It makes two read-only calls to a public RPC, and sends and spends nothing. Use a throwaway test key, and pass it from a file or a secret store, never on the command line of a shared shell.

```bash
EVERVERB_LIVE_SIGNED_IN_WALLET=0x814F6a93e0384a352DE76a5B85c450FD2691Fd3f \
EVERVERB_LIVE_SIGNED_IN_PERMISSION=0x826fb10f \
EVERVERB_LIVE_SIGNED_IN_KEY="$(cat path/to/throwaway-test-key)" \
npx vitest run src/lib/wallet/crossmint.test.ts -t "live: a real wallet contract"
```

`EVERVERB_LIVE_SIGNED_IN_RPC` and `EVERVERB_LIVE_SIGNED_IN_CHAIN` point it at another network. They default to Base Sepolia.

Run the live check after any change to the recipe, and when Crossmint may have changed the contract its wallets use. A contract upgrade that changes the wrap or the signature layout fails the live check at once. The offline tests then still pass, because they hold the old contract's rules. The record keeps the contract's name and version so that a later recipe can be chosen by them.

## Not checked live

- A channel deposit signed by a wallet contract, against the real facilitator.
- A payment from a wallet of our own that settles. The settled payment above is public evidence from another wallet.
- A seller whose facilitator is not Coinbase's.
- A sign-in message from a wallet contract, against the real server.
- The revert for a permission that is not installed. The live check covers a refused signature and an unregistered key.
