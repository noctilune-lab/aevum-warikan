"use client";

import { authorizationWindow, erc20Abi, txUrl, warikanAbi } from "@aevum-kit/aevum";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { use, useEffect, useState } from "react";
import { isAddress, parseUnits, type Address, type Hash, type PublicClient } from "viem";
import { useAccount, useConfig, usePublicClient, useReadContract } from "wagmi";
import { readContract, signTypedData, simulateContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { CheckIcon } from "@/components/Icons";
import { ProgressMeter, StatusPill } from "@/components/SessionRow";
import { ShareLink } from "@/components/ShareLink";
import { useToken } from "@/components/useToken";
import { explain } from "@/lib/errors";
import { useNetwork } from "@/lib/network";
import {
  STATUS_LABEL,
  fetchSessionActivity,
  fmtAmount,
  fmtDeadline,
  sessionStatus,
  short,
  timeLeft,
  warikanTypedData,
  type Session,
} from "@/lib/warikan";

type Mode = "gasless" | "standard";
type Phase = "idle" | "working" | "done" | "error";

const PAY_STEPS: Record<Mode, { title: string; who: string }[]> = {
  gasless: [
    { title: "Sign payment authorization", who: "EIP-3009 · your wallet signs, no gas" },
    { title: "Relayer submits transaction", who: "payWithAuthorization · the relayer pays gas" },
    { title: "Confirmed on chain", who: "Your share is in" },
  ],
  standard: [
    { title: "Approve tUSD8", who: "approve(Warikan, exact share) · you pay gas" },
    { title: "Pay your share", who: "Warikan.pay(sessionId) · you pay gas" },
    { title: "Confirmed on chain", who: "Your share is in" },
  ],
};

interface AgentStatus {
  enabled: boolean;
  agent: string | null;
  refundsOpen?: boolean;
  key?: { refundCap: string; refundedTotal: string; expiresAt: string; active: boolean } | null;
  pending?: { payer: string; amount: string }[];
  pendingTotal?: string;
  error?: string;
}

function toLocalInput(unixSeconds: bigint): string {
  const d = new Date(Number(unixSeconds) * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export default function SessionPage({ params }: { params: Promise<{ sessionId: string }> }) {
  const { sessionId: sessionIdRaw } = use(params);
  const { net } = useNetwork();
  const appChain = net.chain;
  const warikanAddress = net.warikan;
  const config = useConfig();
  const client = usePublicClient({ chainId: appChain.id }) as PublicClient | undefined;
  const { address, isConnected, chainId } = useAccount();
  const onChain = isConnected && chainId === appChain.id;
  const token = useToken();

  const sessionId = /^\d+$/.test(sessionIdRaw) ? BigInt(sessionIdRaw) : null;

  const [nowSeconds, setNowSeconds] = useState(() => BigInt(Math.floor(Date.now() / 1000)));
  useEffect(() => {
    const t = setInterval(() => setNowSeconds(BigInt(Math.floor(Date.now() / 1000))), 15_000);
    return () => clearInterval(t);
  }, []);

  const sessionQuery = useReadContract({
    address: warikanAddress,
    abi: warikanAbi,
    functionName: "getSession",
    args: sessionId !== null ? [sessionId] : undefined,
    chainId: appChain.id,
    query: { enabled: Boolean(warikanAddress && sessionId !== null), refetchInterval: 12_000 },
  });
  const session: Session | undefined = sessionQuery.data
    ? {
        organizer: sessionQuery.data[0],
        goalAmount: sessionQuery.data[1],
        perPersonAmount: sessionQuery.data[2],
        deadline: sessionQuery.data[3],
        collected: sessionQuery.data[4],
        contributorCount: sessionQuery.data[5],
        withdrawn: sessionQuery.data[6],
        cancelled: sessionQuery.data[7],
        title: sessionQuery.data[8],
      }
    : undefined;

  const myState = useReadContract({
    address: warikanAddress,
    abi: warikanAbi,
    functionName: "contributions",
    args: sessionId !== null && address ? [sessionId, address] : undefined,
    chainId: appChain.id,
    query: { enabled: Boolean(warikanAddress && sessionId !== null && address), refetchInterval: 12_000 },
  });
  const myRefundable = useReadContract({
    address: warikanAddress,
    abi: warikanAbi,
    functionName: "refundableAmount",
    args: sessionId !== null && address ? [sessionId, address] : undefined,
    chainId: appChain.id,
    query: { enabled: Boolean(warikanAddress && sessionId !== null && address), refetchInterval: 12_000 },
  });
  const balance = useReadContract({
    address: token.address,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    chainId: appChain.id,
    query: { enabled: onChain && Boolean(token.address), refetchInterval: 12_000 },
  });

  const relay = useQuery({
    queryKey: ["relay-status", appChain.id],
    queryFn: async () => (await fetch(`/api/relay?chainId=${appChain.id}`)).json() as Promise<{ enabled: boolean; relayer: string | null }>,
  });
  const agentStatus = useQuery({
    queryKey: ["agent-status", appChain.id, sessionIdRaw],
    enabled: sessionId !== null,
    queryFn: async () =>
      (await fetch(`/api/agent?chainId=${appChain.id}&sessionId=${sessionIdRaw}`)).json() as Promise<AgentStatus>,
    refetchInterval: 15_000,
  });
  const activity = useQuery({
    queryKey: ["session-activity", appChain.id, warikanAddress, sessionIdRaw],
    enabled: Boolean(client && warikanAddress && sessionId !== null),
    queryFn: () => fetchSessionActivity(client!, warikanAddress!, sessionId!, net.deployBlock ?? 0n),
    refetchInterval: 15_000,
  });

  const refetchAll = () => {
    sessionQuery.refetch();
    myState.refetch();
    myRefundable.refetch();
    balance.refetch();
    agentStatus.refetch();
    activity.refetch();
  };

  // ---- payment state ----
  const [mode, setMode] = useState<Mode>("gasless");
  const [step, setStep] = useState(0);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<Hash | null>(null);
  const gaslessAvailable = relay.data?.enabled ?? false;
  useEffect(() => {
    if (relay.data) setMode(relay.data.enabled ? "gasless" : "standard");
  }, [relay.data]);

  // ---- organizer / agent action state ----
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [actionDone, setActionDone] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [agentAddr, setAgentAddr] = useState("");
  const [agentCap, setAgentCap] = useState("");
  const [agentExpiry, setAgentExpiry] = useState("");
  useEffect(() => {
    if (agentStatus.data?.agent && !agentAddr) setAgentAddr(agentStatus.data.agent);
  }, [agentStatus.data?.agent, agentAddr]);
  useEffect(() => {
    if (session && !agentExpiry) setAgentExpiry(toLocalInput(session.deadline + 7n * 24n * 3600n));
    if (session && !agentCap) setAgentCap((Number(session.goalAmount) / 10 ** token.decimals).toString());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.deadline]);

  if (sessionId === null) {
    return (
      <main className="shell">
        <div className="card empty">
          That collection link doesn&apos;t look right. <Link href="/">Back to collections</Link>
        </div>
      </main>
    );
  }
  if (!warikanAddress) {
    return (
      <main className="shell">
        <div className="card empty">
          No Warikan contract is configured on {net.label}. See the <Link href="/setup">Setup</Link> page.
        </div>
      </main>
    );
  }
  if (sessionQuery.isLoading) {
    return (
      <main className="shell">
        <div className="card empty">Loading collection…</div>
      </main>
    );
  }
  if (sessionQuery.isError || !session) {
    return (
      <main className="shell">
        <div className="card empty">
          Collection #{sessionIdRaw} doesn&apos;t exist on {net.label}. Check the link and the network switcher.{" "}
          <Link href="/">Back to collections</Link>
        </div>
      </main>
    );
  }

  const status = sessionStatus(session, nowSeconds);
  const isOrganizer = address !== undefined && address.toLowerCase() === session.organizer.toLowerCase();
  const myContribution = myState.data ?? 0n;
  const iPaid = myContribution > 0n;
  const share = session.perPersonAmount;
  const people = share > 0n && session.goalAmount % share === 0n ? Number(session.goalAmount / share) : null;
  const enoughBalance = balance.data === undefined || balance.data >= share;
  const busy = phase === "working";
  const myPaymentTx = activity.data?.contributions.find((c) => address && c.payer.toLowerCase() === address.toLowerCase())?.txHash;
  const agent = agentStatus.data;
  const agentKey = agent?.key ?? null;
  const keyCap = agentKey ? BigInt(agentKey.refundCap) : 0n;
  const keyUsed = agentKey ? BigInt(agentKey.refundedTotal) : 0n;
  const keyRemaining = keyCap > keyUsed ? keyCap - keyUsed : 0n;
  const keyExpired = agentKey ? nowSeconds >= BigInt(agentKey.expiresAt) : false;
  const pending = agent?.pending ?? [];
  const refundsOpen = status === "refunding" || status === "cancelled";

  async function payGasless(): Promise<Hash> {
    const nonce = await readContract(config, {
      address: warikanAddress!,
      abi: warikanAbi,
      functionName: "authorizationNonce",
      args: [sessionId!, address!],
      chainId: appChain.id,
    });
    const { validAfter, validBefore } = authorizationWindow(600);
    const signature = await signTypedData(config, {
      account: address!,
      ...warikanTypedData(appChain.id, token.address!, { from: address!, to: warikanAddress!, value: share, validAfter, validBefore, nonce }),
    });
    setStep(1);
    const res = await fetch("/api/relay", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chainId: appChain.id,
        sessionId: sessionId!.toString(),
        from: address,
        value: share.toString(),
        validAfter: validAfter.toString(),
        validBefore: validBefore.toString(),
        nonce,
        signature,
      }),
    });
    const data = (await res.json()) as { hash?: Hash; error?: string };
    if (!res.ok || !data.hash) throw new Error(data.error ?? "The relayer didn't accept the payment.");
    setTxHash(data.hash);
    setStep(2);
    return data.hash;
  }

  async function payStandard(): Promise<Hash> {
    const allowance = await readContract(config, {
      address: token.address!,
      abi: erc20Abi,
      functionName: "allowance",
      args: [address!, warikanAddress!],
      chainId: appChain.id,
    });
    if (allowance < share) {
      const approveHash = await writeContract(config, {
        address: token.address!,
        abi: erc20Abi,
        functionName: "approve",
        args: [warikanAddress!, share],
        chainId: appChain.id,
      });
      await waitForTransactionReceipt(config, { hash: approveHash, chainId: appChain.id });
    }
    setStep(1);
    const { request } = await simulateContract(config, {
      account: address!,
      address: warikanAddress!,
      abi: warikanAbi,
      functionName: "pay",
      args: [sessionId!],
      chainId: appChain.id,
    });
    const hash = await writeContract(config, request);
    setTxHash(hash);
    setStep(2);
    return hash;
  }

  async function onPay() {
    setError(null);
    setPhase("working");
    setStep(0);
    try {
      const hash = mode === "gasless" ? await payGasless() : await payStandard();
      const receipt = await waitForTransactionReceipt(config, { hash, chainId: appChain.id });
      if (receipt.status !== "success") throw new Error("The transaction reverted on chain. Nothing was charged.");
      setStep(3);
      setPhase("done");
      refetchAll();
    } catch (e) {
      setError(explain(e));
      setPhase("error");
    }
  }

  async function runAction(name: string, fn: () => Promise<string>) {
    setActionError(null);
    setActionDone(null);
    setActionBusy(name);
    try {
      const message = await fn();
      setActionDone(message);
      refetchAll();
    } catch (e) {
      setActionError(explain(e));
    } finally {
      setActionBusy(null);
    }
  }

  async function contractCall(functionName: "withdraw" | "cancelSession" | "refund", args: [bigint]): Promise<Hash> {
    const { request } = await simulateContract(config, {
      account: address!,
      address: warikanAddress!,
      abi: warikanAbi,
      functionName,
      args,
      chainId: appChain.id,
    });
    const hash = await writeContract(config, request);
    const receipt = await waitForTransactionReceipt(config, { hash, chainId: appChain.id });
    if (receipt.status !== "success") throw new Error("The transaction reverted on chain.");
    return hash;
  }

  const payCta = !isConnected
    ? "Connect a wallet to pay"
    : !onChain
      ? "Switch network to pay"
      : iPaid
        ? "Your share is in"
        : phase === "error"
          ? mode === "gasless"
            ? "Sign again"
            : "Try again"
          : busy
            ? (["Check your wallet…", mode === "gasless" ? "Waiting for relayer…" : "Check your wallet…", "Confirming…"][step] ?? "Working…")
            : mode === "gasless"
              ? `Sign & pay ${fmtAmount(share, token.decimals, token.symbol)}`
              : `Approve & pay ${fmtAmount(share, token.decimals, token.symbol)}`;

  const shareUrl = typeof window !== "undefined" ? `${window.location.origin}/s/${sessionId.toString()}` : `/s/${sessionId.toString()}`;

  return (
    <main className="shell">
      <section className="page-head">
        <div>
          <p className="eyebrow">Collection #{sessionId.toString()} · {net.label}</p>
          <h1>{session.title || `Collection #${sessionId.toString()}`}</h1>
          <p className="lede">
            Organized by <span className="mono">{short(session.organizer)}</span>
            {isOrganizer ? " (you)" : ""} · deadline {fmtDeadline(session.deadline)} ({timeLeft(session.deadline, nowSeconds)})
          </p>
        </div>
        <StatusPill status={status} />
      </section>

      <section className="card stack" aria-label="Progress">
        <div className="check-top" style={{ alignItems: "baseline" }}>
          <span className="amount-big">
            {fmtAmount(session.collected, token.decimals, token.symbol)} <small>of {fmtAmount(session.goalAmount, token.decimals, token.symbol)}</small>
          </span>
          <span className="fine">
            {session.contributorCount}
            {people !== null ? ` of ${people}` : ""} paid · share {fmtAmount(share, token.decimals, token.symbol)}
          </span>
        </div>
        <ProgressMeter collected={session.collected} goal={session.goalAmount} />
        <dl className="kv" style={{ fontSize: 13 }}>
          <dt>Status</dt>
          <dd>{STATUS_LABEL[status]}</dd>
          <dt>Deadline</dt>
          <dd>
            {fmtDeadline(session.deadline)} · {timeLeft(session.deadline, nowSeconds)}
          </dd>
          <dt>Contract</dt>
          <dd>{short(warikanAddress)}</dd>
        </dl>
      </section>

      <div className="row">
        <div className="stack" style={{ flex: "1.3 1 420px" }}>
          {status === "collecting" && (
            <section className="card stack" aria-label="Pay your share">
              <h2>Pay your share</h2>
              {iPaid ? (
                <div className="notice good" role="status">
                  <div className="row-between">
                    <strong>Your share is in — {fmtAmount(myContribution, token.decimals, token.symbol)}</strong>
                    {myPaymentTx && net.hasExplorer && (
                      <a href={txUrl(myPaymentTx)} target="_blank" rel="noreferrer">
                        Explorer
                      </a>
                    )}
                  </div>
                  <span>Nothing more to do. If the goal is missed, your share comes back automatically.</span>
                </div>
              ) : (
                <>
                  <div className="modes" role="radiogroup" aria-label="Payment mode">
                    {(
                      [
                        {
                          id: "gasless",
                          title: "Gasless",
                          tag: "EIP-3009",
                          desc: gaslessAvailable ? "Sign once. A relayer submits it. You need no tQDAY." : "Off right now: the relayer isn't configured.",
                        },
                        { id: "standard", title: "Standard", tag: "approve + pay", desc: "Two wallet transactions. You pay gas in tQDAY." },
                      ] as const
                    ).map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        role="radio"
                        className="mode"
                        aria-checked={mode === m.id}
                        disabled={busy || (m.id === "gasless" && !gaslessAvailable)}
                        onClick={() => {
                          setMode(m.id);
                          setPhase("idle");
                          setStep(0);
                          setError(null);
                        }}
                      >
                        <span className="mode-top">
                          {m.title}
                          <span className="tag">{m.tag}</span>
                        </span>
                        <span className="mode-desc">{m.desc}</span>
                      </button>
                    ))}
                  </div>

                  <ol className="steps">
                    {PAY_STEPS[mode].map((s, i) => {
                      const done = step > i || phase === "done";
                      const active = busy && step === i;
                      return (
                        <li key={s.title} className={`step ${done ? "done" : active ? "active" : ""}`}>
                          <div className="step-dot">{done ? <CheckIcon /> : i + 1}</div>
                          <div className="step-body">
                            <div className="step-top">
                              <span className="step-title">{s.title}</span>
                              <span className="step-state">{done ? "Done" : active ? "In progress…" : "Waiting"}</span>
                            </div>
                            <p className="step-who">{s.who}</p>
                          </div>
                        </li>
                      );
                    })}
                  </ol>

                  {!enoughBalance && (
                    <div className="notice warn" role="status">
                      <strong>Not enough {token.symbol}</strong>
                      <span>
                        Your share is {fmtAmount(share, token.decimals, token.symbol)}. See the <Link href="/setup">Setup</Link> page for test tokens.
                      </span>
                    </div>
                  )}
                  {error && (
                    <div className="notice bad" role="alert">
                      <strong>Payment didn&apos;t go through</strong>
                      <span>{error}</span>
                    </div>
                  )}
                  {phase === "done" && txHash && (
                    <div className="notice good" role="status">
                      <div className="row-between">
                        <strong>Paid {fmtAmount(share, token.decimals, token.symbol)}</strong>
                        {net.hasExplorer && (
                          <a href={txUrl(txHash)} target="_blank" rel="noreferrer">
                            Explorer
                          </a>
                        )}
                      </div>
                    </div>
                  )}

                  <button type="button" className="btn big block" disabled={!onChain || busy || !enoughBalance} onClick={onPay}>
                    {payCta}
                  </button>
                  <p className="fine">
                    {mode === "gasless"
                      ? "The signature is valid for 10 minutes, for this exact share, and only for this collection."
                      : "The approval is for the exact share, never unlimited."}
                  </p>
                </>
              )}
            </section>
          )}

          {status === "funded" && (
            <div className="notice good" role="status">
              <strong>Goal reached</strong>
              <span>
                {isOrganizer ? "Withdraw the collected amount below." : "The organizer can withdraw the collected amount now."}
              </span>
            </div>
          )}
          {status === "withdrawn" && (
            <div className="notice good" role="status">
              <strong>Withdrawn</strong>
              <span>The organizer collected {fmtAmount(session.collected, token.decimals, token.symbol)}. This collection is complete.</span>
            </div>
          )}
          {refundsOpen && (
            <section className="card stack" aria-label="Refunds">
              <h2>Refunds are open</h2>
              <p className="sub">
                {status === "cancelled" ? "The organizer cancelled this collection." : "The deadline passed under the goal."} Every share is
                refundable in full.
              </p>
              {iPaid && (myRefundable.data ?? 0n) > 0n && (
                <button
                  type="button"
                  className="btn big block"
                  disabled={!onChain || actionBusy !== null}
                  onClick={() =>
                    runAction("refund", async () => {
                      await contractCall("refund", [sessionId]);
                      return `Your ${fmtAmount(myRefundable.data ?? 0n, token.decimals, token.symbol)} refund is on its way back.`;
                    })
                  }
                >
                  {actionBusy === "refund" ? "Check your wallet…" : `Claim my refund (${fmtAmount(myRefundable.data ?? 0n, token.decimals, token.symbol)})`}
                </button>
              )}
              {iPaid && (myRefundable.data ?? 0n) === 0n && (
                <div className="notice good" role="status">
                  <strong>Your share was refunded</strong>
                  <span>Check the activity below for the refund transaction.</span>
                </div>
              )}
              {!iPaid && <p className="fine">You didn&apos;t pay into this collection, so there&apos;s nothing to refund to your wallet.</p>}
            </section>
          )}

          <section className="card stack" aria-label="Agent treasurer">
            <div className="check-top" style={{ alignItems: "baseline" }}>
              <h2>Agent treasurer</h2>
              <span className={`status-pill ${agent?.enabled ? "info" : "muted"}`}>{agent?.enabled ? "Configured" : "Not configured"}</span>
            </div>
            <p className="sub">
              The organizer can give the agent a scoped session key: it may only push refunds to the original contributors, up to a cap and
              expiry the contract enforces. It cannot withdraw or redirect funds.
            </p>
            {agent?.agent && (
              <dl className="kv" style={{ fontSize: 13 }}>
                <dt>Agent</dt>
                <dd>{short(agent.agent)}</dd>
                <dt>Session key</dt>
                <dd>
                  {agentKey?.active
                    ? keyExpired
                      ? "expired"
                      : `active · expires ${fmtDeadline(BigInt(agentKey.expiresAt))}`
                    : "none granted"}
                </dd>
                {agentKey?.active && (
                  <>
                    <dt>Refund cap</dt>
                    <dd>
                      {fmtAmount(keyUsed, token.decimals, token.symbol)} used of {fmtAmount(keyCap, token.decimals, token.symbol)} ·{" "}
                      {fmtAmount(keyRemaining, token.decimals, token.symbol)} left
                    </dd>
                  </>
                )}
                <dt>{refundsOpen ? "Pending refunds" : "Refundable if missed"}</dt>
                <dd>
                  {pending.length} · {fmtAmount(BigInt(agent.pendingTotal ?? "0"), token.decimals, token.symbol)}
                </dd>
              </dl>
            )}
            {agentKey?.active && keyCap > 0n && (
              <div>
                <div className="meter-label">
                  <span>Cap usage</span>
                  <span className="num">
                    {fmtAmount(keyUsed, token.decimals, token.symbol)} / {fmtAmount(keyCap, token.decimals, token.symbol)}
                  </span>
                </div>
                <ProgressMeter collected={keyUsed} goal={keyCap} />
              </div>
            )}
            {pending.length > 0 && (
              <div className="table-wrap">
                <table className="data">
                  <thead>
                    <tr>
                      <th>{refundsOpen ? "Waiting for refund" : "Paid so far"}</th>
                      <th className="right">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pending.map((p) => (
                      <tr key={p.payer}>
                        <td className="mono">{short(p.payer)}</td>
                        <td className="right num">{fmtAmount(BigInt(p.amount), token.decimals, token.symbol)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {refundsOpen && agent?.enabled && (
              <button
                type="button"
                className="btn block"
                disabled={actionBusy !== null || pending.length === 0 || !agentKey?.active || keyExpired}
                onClick={() =>
                  runAction("agent", async () => {
                    const res = await fetch("/api/agent", {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ chainId: appChain.id, sessionId: sessionId.toString() }),
                    });
                    const data = (await res.json()) as { hash?: Hash; processedCount?: string; totalAmount?: string; error?: string };
                    if (!res.ok || !data.hash) throw new Error(data.error ?? "The agent couldn't run the refunds.");
                    return `Agent refunded ${data.processedCount} share(s), ${fmtAmount(BigInt(data.totalAmount ?? "0"), token.decimals, token.symbol)} total.`;
                  })
                }
              >
                {actionBusy === "agent" ? "Agent is refunding…" : "Run agent refunds"}
              </button>
            )}
            {refundsOpen && !agentKey?.active && (
              <p className="fine">No agent key is active for this collection, so refunds are claimed individually above.</p>
            )}
          </section>

          {isOrganizer && (
            <section className="card stack" aria-label="Organizer actions">
              <h2>Organizer</h2>
              {status === "funded" && (
                <button
                  type="button"
                  className="btn big block"
                  disabled={!onChain || actionBusy !== null}
                  onClick={() =>
                    runAction("withdraw", async () => {
                      await contractCall("withdraw", [sessionId]);
                      return `Withdrew ${fmtAmount(session.collected, token.decimals, token.symbol)} to your wallet.`;
                    })
                  }
                >
                  {actionBusy === "withdraw" ? "Check your wallet…" : `Withdraw ${fmtAmount(session.collected, token.decimals, token.symbol)}`}
                </button>
              )}
              {status === "collecting" &&
                (confirmCancel ? (
                  <div className="stack">
                    <div className="notice warn" role="alert">
                      <strong>Cancel this collection?</strong>
                      <span>Payments stop and every share becomes refundable immediately. This can&apos;t be undone.</span>
                    </div>
                    <div className="action-row">
                      <button
                        type="button"
                        className="btn warn"
                        disabled={!onChain || actionBusy !== null}
                        onClick={() =>
                          runAction("cancel", async () => {
                            await contractCall("cancelSession", [sessionId]);
                            setConfirmCancel(false);
                            return "Collection cancelled. Refunds are open.";
                          })
                        }
                      >
                        {actionBusy === "cancel" ? "Check your wallet…" : "Yes, cancel it"}
                      </button>
                      <button type="button" className="btn secondary" onClick={() => setConfirmCancel(false)}>
                        Keep collecting
                      </button>
                    </div>
                  </div>
                ) : (
                  <button type="button" className="btn ghost block" disabled={!onChain || actionBusy !== null} onClick={() => setConfirmCancel(true)}>
                    Cancel collection &amp; open refunds
                  </button>
                ))}

              <div className="rule" />
              <h3 style={{ fontSize: 16 }}>Agent session key</h3>
              <p className="sub" style={{ margin: 0 }}>
                Grant the agent a key so it can push refunds if this collection misses its goal. The cap is cumulative and enforced on-chain.
              </p>
              <div className="form-grid">
                <div className="field-group full">
                  <label className="field-label" htmlFor="agentAddr">
                    Agent address
                  </label>
                  <input id="agentAddr" className="field" type="text" value={agentAddr} onChange={(e) => setAgentAddr(e.target.value)} placeholder="0x…" />
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="agentCap">
                    Refund cap ({token.symbol})
                  </label>
                  <input id="agentCap" className="field" type="text" inputMode="decimal" value={agentCap} onChange={(e) => setAgentCap(e.target.value)} />
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="agentExpiry">
                    Key expiry
                  </label>
                  <input id="agentExpiry" className="field" type="datetime-local" value={agentExpiry} onChange={(e) => setAgentExpiry(e.target.value)} />
                </div>
              </div>
              <div className="action-row">
                <button
                  type="button"
                  className="btn"
                  disabled={!onChain || actionBusy !== null || !isAddress(agentAddr)}
                  onClick={() =>
                    runAction("grant", async () => {
                      const cap = parseUnits(agentCap || "0", token.decimals);
                      const expiry = BigInt(Math.floor(new Date(agentExpiry).getTime() / 1000));
                      const { request } = await simulateContract(config, {
                        account: address!,
                        address: warikanAddress,
                        abi: warikanAbi,
                        functionName: "grantAgentKey",
                        args: [sessionId, agentAddr as Address, cap, expiry],
                        chainId: appChain.id,
                      });
                      const hash = await writeContract(config, request);
                      const receipt = await waitForTransactionReceipt(config, { hash, chainId: appChain.id });
                      if (receipt.status !== "success") throw new Error("The transaction reverted on chain.");
                      return `Agent key granted: refunds up to ${fmtAmount(cap, token.decimals, token.symbol)} until ${fmtDeadline(expiry)}.`;
                    })
                  }
                >
                  {actionBusy === "grant" ? "Check your wallet…" : agentKey?.active ? "Replace agent key" : "Grant agent key"}
                </button>
                {agentKey?.active && (
                  <button
                    type="button"
                    className="btn ghost"
                    disabled={!onChain || actionBusy !== null || !agent?.agent}
                    onClick={() =>
                      runAction("revoke", async () => {
                        const { request } = await simulateContract(config, {
                          account: address!,
                          address: warikanAddress,
                          abi: warikanAbi,
                          functionName: "revokeAgentKey",
                          args: [sessionId, agent!.agent as Address],
                          chainId: appChain.id,
                        });
                        const hash = await writeContract(config, request);
                        const receipt = await waitForTransactionReceipt(config, { hash, chainId: appChain.id });
                        if (receipt.status !== "success") throw new Error("The transaction reverted on chain.");
                        return "Agent key revoked. The agent can no longer process refunds.";
                      })
                    }
                  >
                    {actionBusy === "revoke" ? "Check your wallet…" : "Revoke key"}
                  </button>
                )}
              </div>
            </section>
          )}

          {actionError && (
            <div className="notice bad" role="alert">
              <strong>That didn&apos;t go through</strong>
              <span>{actionError}</span>
            </div>
          )}
          {actionDone && (
            <div className="notice good" role="status">
              <strong>Done</strong>
              <span>{actionDone}</span>
            </div>
          )}
        </div>

        <div className="stack" style={{ flex: "1 1 320px" }}>
          <section className="card stack" aria-label="Share">
            <ShareLink url={shareUrl} />
          </section>

          <section className="card flush" aria-label="Activity">
            <div style={{ padding: "22px 22px 6px" }}>
              <h2>Activity</h2>
              <p className="sub">Payments and refunds, straight from chain events.</p>
            </div>
            {activity.isLoading ? (
              <div className="empty">Loading activity…</div>
            ) : activity.data && (activity.data.contributions.length > 0 || activity.data.refunds.length > 0) ? (
              <>
                {activity.data.contributions.length > 0 && (
                  <div className="table-wrap">
                    <table className="data">
                      <thead>
                        <tr>
                          <th>Paid</th>
                          <th className="right">Share</th>
                          <th className="right">Tx</th>
                        </tr>
                      </thead>
                      <tbody>
                        {activity.data.contributions.map((c) => (
                          <tr key={c.txHash}>
                            <td className="mono">
                              {short(c.payer)}
                              {address && c.payer.toLowerCase() === address.toLowerCase() ? " (you)" : ""}
                            </td>
                            <td className="right num">{fmtAmount(c.amount, token.decimals, token.symbol)}</td>
                            <td className="right">
                              {net.hasExplorer ? (
                                <a href={txUrl(c.txHash)} target="_blank" rel="noreferrer">
                                  view
                                </a>
                              ) : (
                                <span className="mono">{short(c.txHash)}</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                {activity.data.refunds.length > 0 && (
                  <div className="table-wrap">
                    <table className="data">
                      <thead>
                        <tr>
                          <th>Refunded</th>
                          <th>By</th>
                          <th className="right">Amount</th>
                          <th className="right">Tx</th>
                        </tr>
                      </thead>
                      <tbody>
                        {activity.data.refunds.map((r) => {
                          const by =
                            agent?.agent && r.processedBy.toLowerCase() === agent.agent.toLowerCase()
                              ? "Agent"
                              : r.processedBy.toLowerCase() === r.payer.toLowerCase()
                                ? "Self"
                                : short(r.processedBy);
                          return (
                            <tr key={r.txHash}>
                              <td className="mono">
                                {short(r.payer)}
                                {address && r.payer.toLowerCase() === address.toLowerCase() ? " (you)" : ""}
                              </td>
                              <td>{by}</td>
                              <td className="right num">{fmtAmount(r.amount, token.decimals, token.symbol)}</td>
                              <td className="right">
                                {net.hasExplorer ? (
                                  <a href={txUrl(r.txHash)} target="_blank" rel="noreferrer">
                                    view
                                  </a>
                                ) : (
                                  <span className="mono">{short(r.txHash)}</span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            ) : (
              <div className="empty">No payments yet. Share the link to get the first one in.</div>
            )}
          </section>
        </div>
      </div>
    </main>
  );
}
