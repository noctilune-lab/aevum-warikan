"use client";

import { warikanAbi } from "@aevum-kit/aevum";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useState } from "react";
import { decodeEventLog, parseUnits, type Hash, type Hex, type PublicClient } from "viem";
import { useAccount, useConfig, usePublicClient } from "wagmi";
import { simulateContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { SessionRow } from "@/components/SessionRow";
import { ShareLink } from "@/components/ShareLink";
import { useToken } from "@/components/useToken";
import { explain } from "@/lib/errors";
import { useNetwork } from "@/lib/network";
import { fetchRecentSessions, fmtAmount } from "@/lib/warikan";

type Phase = "idle" | "working" | "done" | "error";

function defaultDeadline(): string {
  const d = new Date(Date.now() + 3 * 24 * 3600 * 1000);
  d.setMinutes(0, 0, 0);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:00`;
}

export default function HomePage() {
  const { net } = useNetwork();
  const appChain = net.chain;
  const warikanAddress = net.warikan;
  const config = useConfig();
  const client = usePublicClient({ chainId: appChain.id }) as PublicClient | undefined;
  const { address, isConnected, chainId } = useAccount();
  const onChain = isConnected && chainId === appChain.id;
  const token = useToken();

  const [title, setTitle] = useState("");
  const [share, setShare] = useState("10");
  const [people, setPeople] = useState("3");
  const [deadline, setDeadline] = useState(defaultDeadline);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [createdId, setCreatedId] = useState<bigint | null>(null);
  const [createdTx, setCreatedTx] = useState<Hash | null>(null);
  const [nowSeconds, setNowSeconds] = useState(() => BigInt(Math.floor(Date.now() / 1000)));

  useEffect(() => {
    const t = setInterval(() => setNowSeconds(BigInt(Math.floor(Date.now() / 1000))), 30_000);
    return () => clearInterval(t);
  }, []);

  const sessions = useQuery({
    queryKey: ["recent-sessions", appChain.id, warikanAddress],
    enabled: Boolean(client && warikanAddress),
    queryFn: () => fetchRecentSessions(client!, warikanAddress!, 12),
    refetchInterval: 15_000,
  });

  const shareValue = (() => {
    try {
      return parseUnits(share || "0", token.decimals);
    } catch {
      return 0n;
    }
  })();
  const peopleCount = Math.max(0, Math.min(1000, Math.floor(Number(people) || 0)));
  const goalValue = shareValue * BigInt(peopleCount);
  const deadlineSeconds = BigInt(Math.floor(new Date(deadline).getTime() / 1000) || 0);
  const formValid =
    title.trim().length > 0 && shareValue > 0n && peopleCount >= 1 && deadlineSeconds > nowSeconds;

  async function onCreate() {
    if (!address || !warikanAddress || !formValid) return;
    setError(null);
    setPhase("working");
    try {
      const { request } = await simulateContract(config, {
        account: address,
        address: warikanAddress,
        abi: warikanAbi,
        functionName: "createSession",
        args: [goalValue, shareValue, deadlineSeconds, title.trim()],
        chainId: appChain.id,
      });
      const hash = await writeContract(config, request);
      const receipt = await waitForTransactionReceipt(config, { hash, chainId: appChain.id });
      if (receipt.status !== "success") throw new Error("The transaction reverted on chain. Nothing was created.");
      // The new session id is in the SessionCreated log.
      let sessionId: bigint | null = null;
      for (const log of receipt.logs) {
        try {
          const parsed = decodeEventLog({ abi: warikanAbi, data: log.data, topics: log.topics as [Hex, ...Hex[]] });
          if (parsed?.eventName === "SessionCreated") sessionId = parsed.args.sessionId as bigint;
        } catch {
          // not our event
        }
      }
      if (sessionId === null) {
        const next = await client!.readContract({ address: warikanAddress, abi: warikanAbi, functionName: "nextSessionId" });
        sessionId = next - 1n;
      }
      setCreatedId(sessionId);
      setCreatedTx(hash);
      setPhase("done");
      sessions.refetch();
    } catch (e) {
      setError(explain(e));
      setPhase("error");
    }
  }

  const busy = phase === "working";
  const cta = !isConnected
    ? "Connect a wallet to create"
    : !onChain
      ? "Switch network to create"
      : !warikanAddress
        ? "Deploy Warikan first"
        : busy
          ? "Check your wallet…"
          : phase === "error"
            ? "Try again"
            : "Create collection";

  return (
    <main className="shell">
      <section className="page-head">
        <div>
          <p className="eyebrow">Warikan · agent-chaired bill splitting</p>
          <h1>Split the bill. Let the agent chase it.</h1>
          <p className="lede">
            Create a collection, share the link, and everyone pays one share in tUSD8 — gasless, with a signature.
            Reach the goal and withdraw. Miss it, and the agent treasurer refunds everyone automatically, inside a
            spending cap the contract enforces.
          </p>
        </div>
      </section>

      {!warikanAddress && (
        <div className="notice warn" role="status">
          <strong>No Warikan contract on {net.label} yet</strong>
          <span>
            Deploy it and set <code>NEXT_PUBLIC_WARIKAN_{net.key.toUpperCase()}</code> in <code>web/.env.local</code>. The{" "}
            <Link href="/setup">Setup</Link> page walks through it.
          </span>
        </div>
      )}

      <section className="grid-2" aria-label="Create and browse collections">
        <div className="card stack">
          <div>
            <h2>Start a collection</h2>
            <p className="sub">You set the share and the deadline. The link does the rest.</p>
          </div>

          {phase === "done" && createdId !== null ? (
            <>
              <div className="notice good" role="status">
                <strong>Collection #{createdId.toString()} is live</strong>
                <span>Share the link or QR code. Payments appear on the collection page as they land.</span>
              </div>
              <ShareLink url={`${window.location.origin}/s/${createdId.toString()}`} label="Send this to your group" />
              <div className="action-row">
                <Link className="btn" href={`/s/${createdId.toString()}`}>
                  Open collection page
                </Link>
                <button
                  type="button"
                  className="btn secondary"
                  onClick={() => {
                    setPhase("idle");
                    setCreatedId(null);
                    setCreatedTx(null);
                    setTitle("");
                  }}
                >
                  Create another
                </button>
              </div>
              {createdTx && net.hasExplorer && (
                <p className="fine">
                  Creation transaction:{" "}
                  <a href={`${appChain.blockExplorers?.default.url}/tx/${createdTx}`} target="_blank" rel="noreferrer">
                    view on explorer
                  </a>
                </p>
              )}
            </>
          ) : (
            <>
              <div className="form-grid">
                <div className="field-group full">
                  <label className="field-label" htmlFor="title">
                    Title
                  </label>
                  <input
                    id="title"
                    className="field text"
                    type="text"
                    maxLength={80}
                    placeholder="Team dinner at Izakaya"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    disabled={busy}
                  />
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="share">
                    Per-person share ({token.symbol})
                  </label>
                  <input
                    id="share"
                    className="field"
                    type="text"
                    inputMode="decimal"
                    value={share}
                    onChange={(e) => setShare(e.target.value)}
                    disabled={busy}
                  />
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="people">
                    People
                  </label>
                  <input
                    id="people"
                    className="field"
                    type="text"
                    inputMode="numeric"
                    value={people}
                    onChange={(e) => setPeople(e.target.value)}
                    disabled={busy}
                  />
                </div>
                <div className="field-group full">
                  <label className="field-label" htmlFor="deadline">
                    Deadline
                  </label>
                  <input
                    id="deadline"
                    className="field"
                    type="datetime-local"
                    value={deadline}
                    onChange={(e) => setDeadline(e.target.value)}
                    disabled={busy}
                  />
                  <span className="field-hint">
                    Goal: {goalValue > 0n ? fmtAmount(goalValue, token.decimals, token.symbol) : "—"} ({peopleCount} ×{" "}
                    {shareValue > 0n ? fmtAmount(shareValue, token.decimals, token.symbol) : "—"}). If the goal isn&apos;t
                    reached by the deadline, every share becomes refundable.
                  </span>
                </div>
              </div>

              {error && (
                <div className="notice bad" role="alert">
                  <strong>Couldn&apos;t create the collection</strong>
                  <span>{error}</span>
                </div>
              )}

              <button type="button" className="btn big block" disabled={!onChain || !warikanAddress || !formValid || busy} onClick={onCreate}>
                {cta}
              </button>
              <p className="fine">Creating a collection is one transaction from your wallet. You can grant the agent its refund key on the collection page.</p>
            </>
          )}
        </div>

        <div className="card flush">
          <div style={{ padding: "22px 22px 6px" }}>
            <h2>Recent collections</h2>
            <p className="sub">Live from the contract on {net.label}.</p>
          </div>
          {!warikanAddress ? (
            <div className="empty">Deploy Warikan to see collections here.</div>
          ) : sessions.isLoading ? (
            <div className="empty">Loading collections…</div>
          ) : sessions.isError ? (
            <div className="empty">Couldn&apos;t read the contract. Check the network and try again.</div>
          ) : sessions.data && sessions.data.length > 0 ? (
            <div className="session-list">
              {sessions.data.map((s) => (
                <SessionRow key={s.id.toString()} session={s} decimals={token.decimals} symbol={token.symbol} nowSeconds={nowSeconds} />
              ))}
            </div>
          ) : (
            <div className="empty">No collections yet. Create the first one.</div>
          )}
        </div>
      </section>

      <section className="card info" aria-label="How it works">
        <h2>How it works</h2>
        <ol style={{ margin: "10px 0 0", paddingLeft: 20, display: "flex", flexDirection: "column", gap: 8, color: "var(--text-2)", fontSize: 14 }}>
          <li>
            <strong>Create &amp; share.</strong> Set a per-person share and a deadline, then send the link or QR code to your group.
          </li>
          <li>
            <strong>Everyone pays one share.</strong> Gasless mode needs only a signature (EIP-3009) — a relayer submits it, so payers need no tQDAY. Standard mode is approve + pay.
          </li>
          <li>
            <strong>Goal reached:</strong> the organizer withdraws. <strong>Goal missed:</strong> refunds open, and the agent treasurer pushes them back automatically.
          </li>
          <li>
            <strong>The agent is on a leash.</strong> Its session key can only refund original contributors, up to a cap and expiry the contract enforces on-chain. It cannot withdraw, retarget, or overspend.
          </li>
        </ol>
      </section>
    </main>
  );
}
