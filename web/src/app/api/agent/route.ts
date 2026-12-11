import { NextResponse } from "next/server";
import {
  BaseError,
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  getAbiItem,
  http,
  type Address,
  type Hex,
} from "viem";
import { getLogsChunked, warikanAbi } from "@aevum-kit/aevum";
import { defaultNetwork, networkByChainId, type Network } from "@/lib/env";
import { explain } from "@/lib/errors";
import { accountFromEnv, claimInFlight, clientIp, limited, releaseInFlight, usableOn } from "@/lib/serverAccounts";

/**
 * The agent treasurer behind automatic refunds. When a collection misses its
 * goal, anyone can ask this route to sweep the refunds; the route submits
 * Warikan.agentRefundBatch with AGENT_PRIVATE_KEY.
 *
 * The agent's power is scoped on-chain, not by this server: the organizer
 * grants the agent a session key with a cumulative refund cap and an expiry,
 * and the contract only lets that key push refunds to the original
 * contributors. This route cannot move money anywhere else even if it wanted
 * to — it can only call agentRefundBatch on YOUR Warikan, for payers read
 * from the chain, after simulating.
 *
 * Rails, in the order they run:
 *  1. Only YOUR Warikan, only agentRefundBatch.
 *  2. Refunds must be open (deadline passed under goal, or cancelled) and the
 *     agent key must be active and unexpired — read from chain.
 *  3. The payer list comes from ContributionReceived events minus refunds
 *     already issued; it is never taken from the request.
 *  4. Simulated first; rate limits per IP and per session, plus a daily cap.
 */
export const runtime = "nodejs";

const PER_IP_PER_MINUTE = 10;
const PER_SESSION_PER_MINUTE = 3;
const DAILY_TX_LIMIT = Number(process.env.AGENT_DAILY_TX_LIMIT ?? 100);
const MAX_BATCH = 50;
const isDev = process.env.NODE_ENV !== "production";

let day = "";
let sentToday = 0;
function overDailyLimit(): boolean {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== day) {
    day = today;
    sentToday = 0;
  }
  return sentToday >= DAILY_TX_LIMIT;
}

const isUint = (v: unknown): v is string => typeof v === "string" && /^\d{1,78}$/.test(v);
const fail = (error: string, status = 400) => NextResponse.json({ error }, { status });

/** The configured network a request is for. No chainId means the default network. */
function networkFor(chainId: unknown): Network | undefined {
  if (chainId === undefined || chainId === null || chainId === "") return defaultNetwork;
  return networkByChainId(Number(chainId));
}

interface PendingRefund {
  payer: Address;
  amount: bigint;
}

/** Contributors who paid and have not been refunded yet, from events. */
async function pendingRefunds(net: Network, warikan: Address, sessionId: bigint): Promise<PendingRefund[]> {
  const client = createPublicClient({ chain: net.chain, transport: http() });
  const fromBlock = net.deployBlock ?? 0n;
  const [contributions, refunds] = await Promise.all([
    getLogsChunked(client, {
      address: warikan,
      event: getAbiItem({ abi: warikanAbi, name: "ContributionReceived" }),
      args: { sessionId },
      fromBlock,
    }),
    getLogsChunked(client, {
      address: warikan,
      event: getAbiItem({ abi: warikanAbi, name: "RefundIssued" }),
      args: { sessionId },
      fromBlock,
    }),
  ]);
  const refundedSet = new Set(refunds.map((l) => (l.args.payer as Address).toLowerCase()));
  return contributions
    .filter((l) => !refundedSet.has((l.args.payer as Address).toLowerCase()))
    .map((l) => ({ payer: l.args.payer as Address, amount: l.args.amount as bigint }));
}

/**
 * GET /api/agent?chainId=…[&sessionId=…] — whether the agent is configured,
 * and (with a sessionId) its key status and the refunds still pending.
 */
export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const net = networkFor(params.get("chainId"));
  const account = net ? usableOn(accountFromEnv("AGENT_PRIVATE_KEY"), net) : undefined;
  const base = { enabled: Boolean(account && net?.warikan), agent: account?.address ?? null };
  const sessionIdRaw = params.get("sessionId");
  if (!net || !net.warikan || !isUint(sessionIdRaw)) return NextResponse.json(base);

  const sessionId = BigInt(sessionIdRaw);
  const client = createPublicClient({ chain: net.chain, transport: http() });
  try {
    const [, , , , refundsOpen] = await client.readContract({
      address: net.warikan,
      abi: warikanAbi,
      functionName: "getProgress",
      args: [sessionId],
    });
    const pending = await pendingRefunds(net, net.warikan, sessionId);
    let key: { refundCap: string; refundedTotal: string; expiresAt: string; active: boolean } | null = null;
    if (account) {
      const [refundCap, refundedTotal, expiresAt, active] = await client.readContract({
        address: net.warikan,
        abi: warikanAbi,
        functionName: "getAgentKey",
        args: [sessionId, account.address],
      });
      key = { refundCap: refundCap.toString(), refundedTotal: refundedTotal.toString(), expiresAt: expiresAt.toString(), active };
    }
    return NextResponse.json({
      ...base,
      refundsOpen,
      key,
      pending: pending.map((p) => ({ payer: p.payer, amount: p.amount.toString() })),
      pendingTotal: pending.reduce((sum, p) => sum + p.amount, 0n).toString(),
    });
  } catch (e) {
    return fail(explain(e));
  }
}

/** POST { chainId, sessionId } — run one agent refund sweep for the session. */
export async function POST(req: Request) {
  if (limited(`agent-ip:${clientIp(req)}`, PER_IP_PER_MINUTE)) return fail("Too many requests. Wait a minute.", 429);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return fail("Invalid JSON.");
  }

  const net = networkFor(body.chainId);
  if (!net) return fail("This network isn't enabled in the app.");
  const account = usableOn(accountFromEnv("AGENT_PRIVATE_KEY"), net);
  const warikanAddress = net.warikan;
  if (!account || !warikanAddress) {
    return fail(
      isDev
        ? `The agent is off on ${net.label}. Set AGENT_PRIVATE_KEY (not a public test key, except on local chains) and NEXT_PUBLIC_WARIKAN_${net.key.toUpperCase()} in web/.env.local.`
        : "The agent isn't available right now. Refunds can still be claimed individually.",
      503,
    );
  }
  if (!isUint(body.sessionId)) return fail("Malformed refund request.");
  const sessionId = BigInt(body.sessionId);
  if (limited(`agent-session:${net.chain.id}:${sessionId}`, PER_SESSION_PER_MINUTE)) {
    return fail("Refunds for this collection were just run. Wait a minute.", 429);
  }

  const transport = http();
  const client = createPublicClient({ chain: net.chain, transport });
  const wallet = createWalletClient({ account, chain: net.chain, transport });

  const flightKey = `agent:${net.chain.id}:${sessionId}`;
  if (!claimInFlight(flightKey)) return fail("A refund sweep for this collection is already running.", 409);
  try {
    const [, , , , refundsOpen] = await client.readContract({
      address: warikanAddress,
      abi: warikanAbi,
      functionName: "getProgress",
      args: [sessionId],
    });
    if (!refundsOpen) {
      releaseInFlight(flightKey);
      return fail("Refunds aren't open for this collection (still running, or it reached its goal).", 409);
    }
    const [refundCap, refundedTotal, expiresAt, active] = await client.readContract({
      address: warikanAddress,
      abi: warikanAbi,
      functionName: "getAgentKey",
      args: [sessionId, account.address],
    });
    const now = BigInt(Math.floor(Date.now() / 1000));
    if (!active) {
      releaseInFlight(flightKey);
      return fail("The agent has no session key for this collection. The organizer must grant one first.", 409);
    }
    if (now >= expiresAt) {
      releaseInFlight(flightKey);
      return fail("The agent's session key expired. The organizer can grant a fresh one.", 409);
    }
    if (refundedTotal >= refundCap) {
      releaseInFlight(flightKey);
      return fail("The agent key's refund cap is exhausted. The organizer can grant a key with a higher cap.", 409);
    }

    const pending = await pendingRefunds(net, warikanAddress, sessionId);
    if (pending.length === 0) {
      releaseInFlight(flightKey);
      return fail("No refunds are pending for this collection.", 409);
    }
    if (overDailyLimit()) {
      releaseInFlight(flightKey);
      return fail("The agent reached its daily limit. Refunds can still be claimed individually.", 503);
    }

    const payers = pending.slice(0, MAX_BATCH).map((p) => p.payer);
    const call = {
      account,
      address: warikanAddress,
      abi: warikanAbi,
      functionName: "agentRefundBatch",
      args: [sessionId, payers],
    } as const;
    const { result } = await client.simulateContract(call);
    const hash = await wallet.writeContract({ ...call, type: "legacy" });
    sentToday++;
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") {
      releaseInFlight(flightKey);
      return fail("The refund transaction reverted on chain. Nothing was refunded.");
    }
    // The AgentBatchRefund log is the on-chain record of what actually moved.
    let processedCount = result[0];
    let totalAmount = result[1];
    for (const log of receipt.logs) {
      try {
        const parsed = decodeEventLog({ abi: warikanAbi, data: log.data, topics: log.topics as [Hex, ...Hex[]] });
        if (parsed.eventName === "AgentBatchRefund") {
          processedCount = parsed.args.processedCount as bigint;
          totalAmount = parsed.args.totalAmount as bigint;
        }
      } catch {
        // not our event
      }
    }
    releaseInFlight(flightKey);
    return NextResponse.json({
      hash,
      processedCount: processedCount.toString(),
      totalAmount: totalAmount.toString(),
      remaining: (pending.length - Number(processedCount)).toString(),
    });
  } catch (e) {
    releaseInFlight(flightKey);
    // Out of gas here means the AGENT is out of gas.
    if (e instanceof BaseError && /insufficient funds/i.test(e.message)) {
      console.error("[agent] agent is out of gas", account.address);
      return fail("The agent is out of gas. Refunds can still be claimed individually.", 503);
    }
    return fail(explain(e));
  }
}
