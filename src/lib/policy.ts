/**
 * Spend-policy evaluation, pure and provider-agnostic. The wallet provider layer
 * (lib/wallet/spend.ts) owns the ledger and calls this; a hosted provider
 * would reuse the same decision rules, so the knobs live in exactly one
 * place. Nothing here does IO, the caller supplies the already-spent total and
 * decides how to satisfy a `confirm` decision (a `--yes`, a TTY prompt, or a
 * non-interactive refusal).
 */

export type PaymentMode = 'automatic' | 'manual';

export interface SpendPolicy {
  /** Automatic per-call ceiling; zero blocks positive automatic payments. */
  maxAutoSpendAtomic: bigint;
  /** Rolling ceiling on automatic exposure. null = no ceiling; zero blocks positive automatic payments. */
  sessionBudgetAtomic: bigint | null;
}

export interface SpendRequest {
  /** Omitted by legacy consumers: conservatively automatic. */
  mode?: PaymentMode;
  amountAtomic: bigint;
  /** Creator identity from the 402 preview / candidate, handle or 0x address. */
  creator: string;
  /** The caller's `--max-price` cap, if given. A hard ceiling, never bypassable. */
  maxPriceAtomic?: bigint;
  /** Cumulative spend already recorded in this rolling session window. */
  sessionSpentAtomic: bigint;
}

/**
 * `allow`: within policy, proceed silently. `confirm`: an approval is required ,
 * the caller satisfies it with `--yes`, an interactive prompt, or refuses. `deny`:
 * a hard gate blocked it (price cap, allowlist, session budget); NOT satisfiable
 * by `--yes` or a prompt.
 */
export type SpendDecision = 'allow' | 'confirm' | 'deny';

/**
 * `duplicate_in_flight` is the one reason this pure evaluator never returns: it
 * is a fact about the ledger (an identical request already holds a reservation
 * in this turn), so the authorizer raises it. It lives in the union because
 * every caller renders a decision's reason from one vocabulary.
 */
export type PolicyReason =
  | 'within_policy'
  | 'duplicate_in_flight'
  | 'price_cap_exceeded'
  | 'session_budget_exceeded'
  | 'above_auto_spend'
  | 'confirm_always';

export interface PolicyEvaluation {
  decision: SpendDecision;
  reason: PolicyReason;
  message: string;
}

/** The hard price check applies in both modes. Manual payments require consent;
 * automatic payments must fit both configured ceilings without prompting. */
export function evaluateSpendPolicy(policy: SpendPolicy, req: SpendRequest): PolicyEvaluation {
  if (req.maxPriceAtomic !== undefined && req.amountAtomic > req.maxPriceAtomic) {
    return {
      decision: 'deny',
      reason: 'price_cap_exceeded',
      message: `Price ${req.amountAtomic} exceeds the --max-price cap ${req.maxPriceAtomic}.`,
    };
  }

  if (req.mode === 'manual') {
    return req.amountAtomic > 0n
      ? {
          decision: 'confirm',
          reason: 'confirm_always',
          message: 'Manual payment requires explicit consent.',
        }
      : { decision: 'allow', reason: 'within_policy', message: 'No payment required.' };
  }

  if (policy.sessionBudgetAtomic !== null) {
    const projected = req.sessionSpentAtomic + req.amountAtomic;
    if (projected > policy.sessionBudgetAtomic) {
      return {
        decision: 'deny',
        reason: 'session_budget_exceeded',
        message: `This spend would bring the session total to ${projected}, over sessionBudget ${policy.sessionBudgetAtomic}.`,
      };
    }
  }

  if (req.amountAtomic > policy.maxAutoSpendAtomic) {
    return {
      decision: 'deny',
      reason: 'above_auto_spend',
      message: `Price ${req.amountAtomic} is above maxAutoSpend ${policy.maxAutoSpendAtomic}; automatic payment refused.`,
    };
  }

  return { decision: 'allow', reason: 'within_policy', message: 'within spend policy' };
}

/**
 * WHETHER ONE CALL'S PAYMENTS FIT, AS A WHOLE, before any is signed. Their
 * TOTAL meets the session budget with what the window already spent, and
 * `maxAutoSpend`, which is the
 * automatic limit for the whole call however many payments it makes. The
 * first refusal is the answer; each payment still meets the gate when it is
 * signed.
 */
export function evaluatePlan(
  policy: SpendPolicy,
  payments: readonly { amountAtomic: bigint; creator: string }[],
  sessionSpentAtomic: bigint,
): PolicyEvaluation {
  if (payments.length === 0) {
    return { decision: 'allow', reason: 'within_policy', message: 'No payment required.' };
  }
  return evaluateSpendPolicy(policy, {
    mode: 'automatic',
    amountAtomic: payments.reduce((sum, payment) => sum + payment.amountAtomic, 0n),
    creator: payments[0]!.creator,
    sessionSpentAtomic,
  });
}
