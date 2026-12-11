import { getLogsChunked, receiveWithAuthorizationTypes, tusd8Domain, warikanAbi } from "@aevum-kit/aevum";
import { formatUnits, getAbiItem, type Address, type Hex, type PublicClient } from "viem";

/** A collection session, as returned by Warikan.getSession. */
export interface Session {
  organizer: Address;
  goalAmount: bigint;
  perPersonAmount: bigint;
  deadline: bigint;
  collected: bigint;
  contributorCount: number;
  withdrawn: boolean;
  cancelled: boolean;
  title: string;
}

export type SessionStatus = "collecting" | "funded" | "withdrawn" | "refunding" | "cancelled";

/** Where a session stands right now. Mirrors the contract's own rules. */
export function sessionStatus(s: Session, nowSeconds: bigint): SessionStatus {
  if (s.withdrawn) return "withdrawn";
  if (s.collected >= s.goalAmount) return "funded";
  if (s.cancelled) return "cancelled";
  if (nowSeconds >= s.deadline) return "refunding";
  return "collecting";
}

export const STATUS_LABEL: Record<SessionStatus, string> = {
  collecting: "Collecting",
  funded: "Goal reached",
  withdrawn: "Withdrawn",
  refunding: "Refunding",
  cancelled: "Cancelled · refunding",
};

/** Typed data for the gasless share payment. The nonce comes from Warikan.authorizationNonce. */
export function warikanTypedData(
  chainId: number,
  token: Address,
  message: { from: Address; to: Address; value: bigint; validAfter: bigint; validBefore: bigint; nonce: Hex },
) {
  return {
    domain: tusd8Domain(chainId, token),
    types: receiveWithAuthorizationTypes,
    primaryType: "ReceiveWithAuthorization" as const,
    message,
  };
}

/** "12.50 tUSD8" — amounts are 6-decimal; show at most 2 fraction digits unless dust matters. */
export function fmtAmount(value: bigint, decimals: number, symbol: string): string {
  const s = formatUnits(value, decimals);
  const [whole, frac = ""] = s.split(".");
  const trimmed = frac.replace(/0+$/, "");
  const shown = trimmed.length <= 2 ? trimmed.padEnd(2, "0") : trimmed;
  return `${whole}.${shown} ${symbol}`;
}

/** "2d 4h left" / "35m left" / "ended 3h ago". */
export function timeLeft(deadline: bigint, nowSeconds: bigint): string {
  const diff = Number(deadline - nowSeconds);
  const span = (sec: number) => {
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m`;
    return `${sec}s`;
  };
  return diff >= 0 ? `${span(diff)} left` : `ended ${span(-diff)} ago`;
}

export function fmtDeadline(deadline: bigint): string {
  return new Date(Number(deadline) * 1000).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function short(value: string, head = 6, tail = 4): string {
  return value.length > head + tail + 1 ? `${value.slice(0, head)}…${value.slice(-tail)}` : value;
}

export interface Contribution {
  payer: Address;
  amount: bigint;
  txHash: Hex;
  blockNumber: bigint;
}

export interface Refund {
  payer: Address;
  amount: bigint;
  processedBy: Address;
  txHash: Hex;
  blockNumber: bigint;
}

export interface AgentKeyInfo {
  agent: Address;
  refundCap: bigint;
  refundedTotal: bigint;
  expiresAt: bigint;
  active: boolean;
}

export interface SessionActivity {
  contributions: Contribution[];
  refunds: Refund[];
  agentKeys: AgentKeyInfo[];
  batchRefunds: { agent: Address; processedCount: bigint; totalAmount: bigint; txHash: Hex }[];
}

/**
 * Everything the dashboard shows about one session, from events: who paid, who was
 * refunded (and by whom), and which agent keys exist. Agent key totals are re-read
 * from the contract so the cap usage is exact, not event-summed.
 */
export async function fetchSessionActivity(
  client: PublicClient,
  warikan: Address,
  sessionId: bigint,
  fromBlock: bigint,
): Promise<SessionActivity> {
  const [contributionLogs, refundLogs, grantedLogs, batchLogs] = await Promise.all([
    getLogsChunked(client, { address: warikan, event: getAbiItem({ abi: warikanAbi, name: "ContributionReceived" }), args: { sessionId }, fromBlock }),
    getLogsChunked(client, { address: warikan, event: getAbiItem({ abi: warikanAbi, name: "RefundIssued" }), args: { sessionId }, fromBlock }),
    getLogsChunked(client, { address: warikan, event: getAbiItem({ abi: warikanAbi, name: "AgentKeyGranted" }), args: { sessionId }, fromBlock }),
    getLogsChunked(client, { address: warikan, event: getAbiItem({ abi: warikanAbi, name: "AgentBatchRefund" }), args: { sessionId }, fromBlock }),
  ]);

  const contributions: Contribution[] = contributionLogs.map((l) => ({
    payer: l.args.payer as Address,
    amount: l.args.amount as bigint,
    txHash: l.transactionHash as Hex,
    blockNumber: l.blockNumber as bigint,
  }));
  const refunds: Refund[] = refundLogs.map((l) => ({
    payer: l.args.payer as Address,
    amount: l.args.amount as bigint,
    processedBy: l.args.processedBy as Address,
    txHash: l.transactionHash as Hex,
    blockNumber: l.blockNumber as bigint,
  }));
  const batchRefunds = batchLogs.map((l) => ({
    agent: l.args.agent as Address,
    processedCount: l.args.processedCount as bigint,
    totalAmount: l.args.totalAmount as bigint,
    txHash: l.transactionHash as Hex,
  }));

  const agentAddresses = [...new Set(grantedLogs.map((l) => (l.args.agent as Address).toLowerCase()))] as Address[];
  const agentKeys: AgentKeyInfo[] = await Promise.all(
    agentAddresses.map(async (agent) => {
      const [refundCap, refundedTotal, expiresAt, active] = await client.readContract({
        address: warikan,
        abi: warikanAbi,
        functionName: "getAgentKey",
        args: [sessionId, agent],
      });
      return { agent, refundCap, refundedTotal, expiresAt, active };
    }),
  );

  return { contributions, refunds, agentKeys, batchRefunds };
}

export interface SessionSummary extends Session {
  id: bigint;
}

/** Recent sessions for the home list, newest first. Reads getSession per id. */
export async function fetchRecentSessions(
  client: PublicClient,
  warikan: Address,
  limit = 12,
): Promise<SessionSummary[]> {
  const next = await client.readContract({ address: warikan, abi: warikanAbi, functionName: "nextSessionId" });
  const ids: bigint[] = [];
  for (let i = next - 1n; i >= 0n && ids.length < limit; i--) ids.push(i);
  const sessions = await Promise.all(
    ids.map(async (id) => {
      const [organizer, goalAmount, perPersonAmount, deadline, collected, contributorCount, withdrawn, cancelled, title] =
        await client.readContract({ address: warikan, abi: warikanAbi, functionName: "getSession", args: [id] });
      return { id, organizer, goalAmount, perPersonAmount, deadline, collected, contributorCount, withdrawn, cancelled, title };
    }),
  );
  return sessions;
}
