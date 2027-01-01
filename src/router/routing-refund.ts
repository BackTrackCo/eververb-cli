import { decodePaymentRequiredHeader } from '@x402/core/http';
import { toClientEvmSigner } from '@x402/evm';
import {
  BatchSettlementEvmScheme,
  readChannelBalanceAndTotalClaimed,
  type BatchSettlementClientContext,
} from '@x402/evm/batch-settlement/client';
import { FileClientChannelStorage } from '@x402/evm/batch-settlement/client/file-storage';
import { buildSiwxHeader, SIWX_CHAIN_ID, SIWX_HEADER } from '../lib/siwx';
import { USDC_ADDRESS } from '../lib/usdc-balance';
import type { EverVerbSigner } from '../lib/wallet/provider';
import { channelCredit } from './channel-credit';
import { chainCheckedStorage } from './channel-record';
import { ROUTE_PAID_PATH } from './decision';
import { payerDir } from './fee';
import { cooperativeRefund, REFUND_TIMEOUT_MS } from './neon-refund';
import { claimRouterMemo, releaseRouterMemo } from './router-memo';
import type { ChainRead } from './routing-payer';

/**
 * THE MONEY SET ASIDE FOR ROUTING FEES, ASKED BACK with the SDK's own
 * cooperative refund on the channel the payer's deposits went to. The router
 * returns what no fee used. Nothing here writes to the spend ledger: the money
 * was the user's all along. THE CHAIN SAYS WHAT THE CHANNEL HOLDS, not this
 * machine's record, which misses a deposit whose answer was lost: `empty` is
 * said only of a channel the chain was read for. A refund that does not happen
 * leaves the record, so the next fee still draws on it and a later run of this
 * can ask again.
 */

export interface RoutingRefund {
  state: 'refunded' | 'empty' | 'failed';
  refundedAtomic?: string;
  transaction?: string;
  note?: string;
}

/** Network of the router's fee, and so of its refund. */
const BASE = 'eip155:8453';
/** One read of the chain, for a record the SDK has to check. */
const READ_TIMEOUT_MS = 5_000;

export async function refundRouting(o: {
  dataDir: string;
  baseUrl: string;
  signer: EverVerbSigner;
  readContract: ChainRead;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): Promise<RoutingRefund> {
  const { dataDir, signer } = o;
  const credit = () => channelCredit(dataDir, signer.address);
  const url = new URL(ROUTE_PAID_PATH, o.baseUrl).toString();
  const now = o.now ?? Date.now;
  const scope = signer.address.toLowerCase();
  // A top-up in flight would deposit into the channel this empties.
  const token = await claimRouterMemo(dataDir, 'topping-up', url, {
    now: now(),
    ttlMs: REFUND_TIMEOUT_MS,
    scope,
  });
  if (token === null) {
    return { state: 'failed', note: 'a top-up of the routing balance is in progress' };
  }
  try {
    const chain = toClientEvmSigner(
      {
        address: signer.address,
        signTypedData: (message) =>
          signer.signTypedData(
            message as unknown as Parameters<EverVerbSigner['signTypedData']>[0],
          ),
      },
      { readContract: (args) => o.readContract(args, READ_TIMEOUT_MS) },
    );
    const records = new FileClientChannelStorage({
      directory: payerDir(dataDir, signer.address),
    });
    // What the SDK drops after a refund, to be written back below.
    let closed: { key: string; charged: string } | undefined;
    const storage = chainCheckedStorage(
      {
        get: (key) => records.get(key),
        set: (key, context) => records.set(key, context),
        delete: async (key) => {
          const charged = (await records.get(key))?.chargedCumulativeAmount;
          if (charged !== undefined) closed = { key, charged };
          await records.delete(key);
        },
      },
      async (channelId) => (await readChannelBalanceAndTotalClaimed(chain, channelId))[0],
    );
    const scheme = new BatchSettlementEvmScheme(chain, { storage });
    const result = await cooperativeRefund({
      refund: (signal) => scheme.refund(url, { fetch: refundFetch(o, url, signal) }),
    });
    // The record says money is there, so "nothing to refund" is about another
    // channel: the router asks under other terms than these were paid under.
    if (result.state === 'empty' && (await credit()) > 0n) {
      return {
        state: 'failed',
        note: 'the router no longer uses the terms this money was set aside under',
      };
    }
    if (result.state !== 'refunded') return result;
    // MARKED, so that no session start puts the money back before a fee is paid
    // (`refundedSinceLastFee`): the channel now holds only what was charged.
    if (closed !== undefined) {
      const { key, charged } = closed;
      await records.set(key, {
        balance: charged,
        chargedCumulativeAmount: charged,
        totalClaimed: charged,
        refundedAt: charged,
      } as BatchSettlementClientContext);
    }
    return {
      state: 'refunded',
      ...(result.amountAtomic !== undefined ? { refundedAtomic: result.amountAtomic } : {}),
      ...(result.transaction !== undefined ? { transaction: result.transaction } : {}),
    };
  } finally {
    await releaseRouterMemo(dataDir, 'topping-up', url, { token, now: now(), scope });
  }
}

/**
 * THE ONLY TWO REQUESTS A REFUND MAKES: the unsigned GET whose 402 names the
 * terms, and the signed one, which also proves the wallet. No redirect is
 * followed, and the terms must be USDC on Base before anything is signed.
 */
function refundFetch(
  o: { signer: EverVerbSigner; fetchImpl?: typeof fetch },
  url: string,
  signal: AbortSignal,
): typeof fetch {
  return async (input, init) => {
    if (input !== url || init?.method !== 'GET') throw new Error('Invalid refund request');
    const headers = new Headers(init.headers);
    const signed = headers.has('payment-signature');
    if (signed) {
      headers.set(
        SIWX_HEADER,
        await buildSiwxHeader(o.signer, {
          baseUrl: new URL(url).origin,
          chainId: SIWX_CHAIN_ID,
          ttlMs: REFUND_TIMEOUT_MS,
        }),
      );
    }
    const response = await (o.fetchImpl ?? fetch)(url, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal,
    });
    if (signed) return response;
    if (response.status === 404 || response.status === 405) {
      throw new Error('this router does not return routing money yet');
    }
    const required = response.headers.get('payment-required');
    if (response.status === 402 && required !== null) {
      for (const offer of decodePaymentRequiredHeader(required).accepts) {
        if (offer.network !== BASE || offer.asset.toLowerCase() !== USDC_ADDRESS.toLowerCase()) {
          throw new Error('the router asked for a refund in something other than USDC on Base');
        }
      }
    }
    return response;
  };
}
