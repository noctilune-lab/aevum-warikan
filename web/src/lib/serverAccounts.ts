import { isHex, type Hex } from "viem";
import { nonceManager, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { aevumFork, isAnvilAccount, localAnvil } from "@aevum-kit/aevum";
import type { Network } from "./env";

/**
 * Server-only wallet helpers for the relayer (gasless payments) and the agent
 * treasurer (automatic refunds). Keys come from environment variables and are
 * never sent to the browser. Use fresh test wallets with a little tQDAY.
 */

const LOCAL_CHAINS = new Set<number>([localAnvil.id, aevumFork.id]);

const cache = new Map<string, PrivateKeyAccount | null>();

export function accountFromEnv(envName: string): PrivateKeyAccount | undefined {
  if (cache.has(envName)) return cache.get(envName) ?? undefined;
  const raw = process.env[envName]?.trim();
  const key = (raw?.startsWith("0x") ? raw : `0x${raw ?? ""}`) as Hex;
  const account = raw && isHex(key) && key.length === 66 ? privateKeyToAccount(key, { nonceManager }) : null;
  cache.set(envName, account);
  return account ?? undefined;
}

/** Public test keys (anvil/hardhat defaults) are only acceptable on local chains. */
export function usableOn(account: PrivateKeyAccount | undefined, net: Network): PrivateKeyAccount | undefined {
  if (!account) return undefined;
  if (isAnvilAccount(account.address) && !LOCAL_CHAINS.has(net.chain.id)) return undefined;
  return account;
}

// ---- in-memory rate limits (per server process; move to a shared store before scaling out) ----

const hits = new Map<string, number[]>();

export function limited(bucket: string, maxPerMinute: number): boolean {
  const now = Date.now();
  const recent = (hits.get(bucket) ?? []).filter((t) => now - t < 60_000);
  recent.push(now);
  hits.set(bucket, recent);
  if (hits.size > 10_000) {
    for (const [k, times] of hits) if (times.every((t) => now - t >= 60_000)) hits.delete(k);
  }
  return recent.length > maxPerMinute;
}

export function clientIp(req: Request): string {
  const trusted = process.env.TRUSTED_IP_HEADER?.trim().toLowerCase();
  if (trusted) return req.headers.get(trusted)?.split(",")[0]?.trim() || "unknown";
  const xff = req.headers.get("x-forwarded-for");
  if (xff) return xff.split(",").at(-1)?.trim() || "unknown";
  return req.headers.get("x-real-ip")?.trim() || "unknown";
}

const inFlight = new Map<string, number>();
const IN_FLIGHT_MS = 120_000;

export function claimInFlight(key: string): boolean {
  const now = Date.now();
  for (const [k, t] of inFlight) if (now - t > IN_FLIGHT_MS) inFlight.delete(k);
  if (inFlight.has(key)) return false;
  inFlight.set(key, now);
  return true;
}

export function releaseInFlight(key: string): void {
  inFlight.delete(key);
}
