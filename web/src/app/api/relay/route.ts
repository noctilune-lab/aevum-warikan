import { NextResponse } from "next/server";
import {
  BaseError,
  createPublicClient,
  createWalletClient,
  http,
  isAddress,
  isHex,
  parseSignature,
  type Hex,
} from "viem";
import { warikanAbi } from "@aevum-kit/aevum";
import { defaultNetwork, networkByChainId, type Network } from "@/lib/env";
import { explain } from "@/lib/errors";
import { accountFromEnv, claimInFlight, clientIp, limited, releaseInFlight, usableOn } from "@/lib/serverAccounts";

/**
 * The relayer behind gasless share payments. The participant only signs an
 * EIP-3009 ReceiveWithAuthorization; this route submits
 * Warikan.payWithAuthorization and pays the gas from RELAYER_PRIVATE_KEY.
 *
 * Anyone on the internet can call this route, and every transaction it sends
 * costs YOUR gas. The rails, in the order they run:
 *  1. Only YOUR Warikan, only payWithAuthorization. It never forwards arbitrary calls.
 *  2. The amount must equal the session's on-chain per-person share, the session
 *     must still be payable, and the payer must not have paid yet.
 *  3. The nonce must be the one the contract binds to (session, payer), so a
 *     signature can only ever pay one share in one session.
 *  4. Simulated first, so a bad or expired signature costs nothing.
 *  5. Rate limits per IP and per payer, and a daily cap on transactions.
 */
export const runtime = "nodejs";

const MAX_WINDOW_SECONDS = 3600n;
const PER_IP_PER_MINUTE = 10;
const PER_PAYER_PER_MINUTE = 3;
const DAILY_TX_LIMIT = Number(process.env.RELAYER_DAILY_TX_LIMIT ?? 500);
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

/** GET /api/relay?chainId=… tells the app whether gasless mode is available on that network. */
export async function GET(req: Request) {
  const net = networkFor(new URL(req.url).searchParams.get("chainId"));
  const account = net ? usableOn(accountFromEnv("RELAYER_PRIVATE_KEY"), net) : undefined;
  return NextResponse.json({ enabled: Boolean(account && net?.warikan), relayer: account?.address ?? null });
}

export async function POST(req: Request) {
  if (limited(`relay-ip:${clientIp(req)}`, PER_IP_PER_MINUTE)) return fail("Too many requests. Wait a minute.", 429);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return fail("Invalid JSON.");
  }

  const net = networkFor(body.chainId);
  if (!net) return fail("This network isn't enabled in the app.");
  const account = usableOn(accountFromEnv("RELAYER_PRIVATE_KEY"), net);
  const warikanAddress = net.warikan;
  if (!account || !warikanAddress) {
    return fail(
      isDev
        ? `Gasless mode is off on ${net.label}. Set RELAYER_PRIVATE_KEY (not a public test key, except on local chains) and NEXT_PUBLIC_WARIKAN_${net.key.toUpperCase()} in web/.env.local.`
        : "Gasless mode isn't available right now. Use Standard mode.",
      503,
    );
  }

  const { sessionId, from, value, validAfter, validBefore, nonce, signature } = body;
  if (
    !isUint(sessionId) ||
    !(typeof from === "string" && isAddress(from)) ||
    !isUint(value) || !isUint(validAfter) || !isUint(validBefore) ||
    !(typeof nonce === "string" && isHex(nonce) && nonce.length === 66) ||
    !(typeof signature === "string" && isHex(signature))
  ) {
    return fail("Malformed payment request.");
  }
  const sid = BigInt(sessionId);
  if (limited(`relay-payer:${from.toLowerCase()}`, PER_PAYER_PER_MINUTE)) return fail("Too many payments from this address. Wait a minute.", 429);

  let v: bigint | undefined, r: Hex, s: Hex, yParity: number | undefined;
  try {
    ({ v, r, s, yParity } = parseSignature(signature));
  } catch {
    return fail("Invalid signature.");
  }
  const vNum = v !== undefined ? Number(v) : 27 + (yParity ?? 0);

  const transport = http();
  const client = createPublicClient({ chain: net.chain, transport });
  const wallet = createWalletClient({ account, chain: net.chain, transport });

  const flightKey = `relay:${net.chain.id}:${sid}:${from.toLowerCase()}`;
  if (!claimInFlight(flightKey)) return fail("This payment is already being submitted.", 409);
  try {
    // Signature windows and deadlines are judged by chain time, not wall
    // clock (they track closely on Aevum; local test chains may drift).
    const now = (await client.getBlock()).timestamp;
    if (BigInt(validBefore) > now + MAX_WINDOW_SECONDS) {
      releaseInFlight(flightKey);
      return fail("Signature window is too long (max 1 hour).");
    }
    if (BigInt(validBefore) <= now) {
      releaseInFlight(flightKey);
      return fail("Your signature expired before it was submitted. Nothing was charged. Sign again.");
    }
    // The session decides what a valid payment looks like — read it from chain,
    // never from the request.
    const [, goalAmount, perPersonAmount, deadline, collected, , withdrawn, cancelled] = await client.readContract({
      address: warikanAddress,
      abi: warikanAbi,
      functionName: "getSession",
      args: [sid],
    });
    if (withdrawn || cancelled || now >= deadline) {
      releaseInFlight(flightKey);
      return fail("This collection is closed.", 409);
    }
    if (collected >= goalAmount) {
      releaseInFlight(flightKey);
      return fail("This collection already reached its goal.", 409);
    }
    if (BigInt(value) !== perPersonAmount) {
      releaseInFlight(flightKey);
      return fail("The amount doesn't match this collection's per-person share.");
    }
    const [expectedNonce, alreadyPaid] = await Promise.all([
      client.readContract({ address: warikanAddress, abi: warikanAbi, functionName: "authorizationNonce", args: [sid, from] }),
      client.readContract({ address: warikanAddress, abi: warikanAbi, functionName: "hasContributed", args: [sid, from] }),
    ]);
    if (nonce.toLowerCase() !== expectedNonce.toLowerCase()) {
      releaseInFlight(flightKey);
      return fail("The signature doesn't match this collection. Sign again.");
    }
    if (alreadyPaid) {
      releaseInFlight(flightKey);
      return fail("This wallet already paid its share.", 409);
    }
    if (overDailyLimit()) {
      releaseInFlight(flightKey);
      return fail("The relayer reached its daily limit. Use Standard mode.", 503);
    }

    const call = {
      account,
      address: warikanAddress,
      abi: warikanAbi,
      functionName: "payWithAuthorization",
      args: [sid, from, BigInt(value), BigInt(validAfter), BigInt(validBefore), nonce as Hex, vNum, r, s],
    } as const;
    await client.simulateContract(call);
    const hash = await wallet.writeContract({ ...call, type: "legacy" });
    sentToday++;
    releaseInFlight(flightKey);
    return NextResponse.json({ hash });
  } catch (e) {
    releaseInFlight(flightKey);
    // Out of gas here means the RELAYER is out of gas, not the payer.
    if (e instanceof BaseError && /insufficient funds/i.test(e.message)) {
      console.error("[relay] relayer is out of gas", account.address);
      return fail("The relayer is out of gas. Use Standard mode for now.", 503);
    }
    return fail(explain(e));
  }
}
