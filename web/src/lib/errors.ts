import { BaseError, ContractFunctionRevertedError, UserRejectedRequestError } from "viem";

/** Warikan custom errors, in words a participant or organizer can act on. */
const WARIKAN_ERRORS: Record<string, string> = {
  SessionNotFound: "This collection doesn't exist on this network. Check the link and the network switcher.",
  InvalidGoalAmount: "The goal must be more than zero.",
  InvalidPerPersonAmount: "The per-person share must be more than zero and no more than the goal.",
  InvalidDeadline: "The deadline must be in the future.",
  NotOrganizer: "Only the organizer can do that for this collection.",
  SessionClosed: "This collection is closed (withdrawn, cancelled, or past its deadline).",
  SessionAlreadyFunded: "This collection already reached its goal. No more payments are accepted.",
  WrongAmount: "The amount doesn't match this collection's per-person share.",
  AlreadyContributed: "This wallet already paid its share for this collection.",
  InvalidAuthorizationNonce: "The signature doesn't match this collection. Sign again.",
  GoalNotReached: "The goal hasn't been reached yet, so there's nothing to withdraw.",
  AlreadyWithdrawn: "The organizer already withdrew this collection.",
  RefundsNotOpen: "Refunds aren't open: the collection is still running, or it reached its goal.",
  NothingToRefund: "This wallet has nothing to refund in this collection.",
  AlreadyRefunded: "This share was already refunded.",
  InvalidAgentKey: "The agent key needs a non-zero cap and a future expiry.",
  AgentKeyNotActive: "The agent has no active session key for this collection. The organizer must grant one first.",
  AgentKeyExpired: "The agent's session key expired. The organizer can grant a fresh one.",
  AgentCapExceeded: "That refund would exceed the agent key's remaining cap. The organizer can grant a key with a higher cap.",
  TransferFailed: "The token transfer failed. Check the balance and try again.",
};

/** Turns wallet / RPC / revert errors into one sentence a user can act on. */
export function explain(error: unknown): string {
  if (!(error instanceof Error)) return "Something went wrong. Try again.";
  // MetaMask won't add a network whose RPC URL another saved network already uses.
  const dup = /same RPC endpoint as existing network for chain \w+ \('([^']*)'\)/.exec(fullMessage(error));
  if (dup) return `Your wallet already has a network ("${dup[1]}") using the same RPC address. Edit or remove that network in your wallet, then try again.`;
  if (error instanceof BaseError) {
    if (error.walk((e) => e instanceof UserRejectedRequestError)) return "You cancelled the request in your wallet. Nothing was sent.";
    const revert = error.walk((e) => e instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) {
      const name = revert.data?.errorName;
      if (name && WARIKAN_ERRORS[name]) return WARIKAN_ERRORS[name];
      const reason = revert.reason ?? "";
      if (/invalid signature/i.test(reason)) return "The signature doesn't match this payment. Sign again.";
      if (/expired/i.test(reason)) return "Your signature expired before it was submitted. Nothing was charged. Sign again.";
      if (/exceeds balance|insufficient/i.test(reason)) return "Not enough tUSD8 in your wallet for this payment.";
      if (/allowance/i.test(reason)) return "The approval is lower than the share amount. Approve again.";
      if (reason) return reason;
    }
    if (/insufficient funds/i.test(error.message)) return "Not enough tQDAY for gas. Get some from the faucet, or use Gasless mode.";
    return error.shortMessage;
  }
  return error.message;
}

/** Wallet errors often hide the real reason in `cause` or `data.cause`. */
function fullMessage(error: unknown, depth = 0): string {
  if (!error || typeof error !== "object" || depth > 5) return "";
  const e = error as { message?: unknown; details?: unknown; cause?: unknown; data?: { cause?: unknown; message?: unknown } };
  return [e.message, e.details, e.data?.message, fullMessage(e.cause, depth + 1), fullMessage(e.data?.cause, depth + 1)]
    .filter((m) => typeof m === "string" && m)
    .join(" | ");
}
