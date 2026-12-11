"use client";

import Link from "next/link";
import { STATUS_LABEL, fmtAmount, sessionStatus, timeLeft, type SessionSummary } from "@/lib/warikan";

const PILL_CLASS: Record<string, string> = {
  collecting: "info",
  funded: "good",
  withdrawn: "muted",
  refunding: "warn",
  cancelled: "warn",
};

export function StatusPill({ status }: { status: keyof typeof STATUS_LABEL }) {
  return <span className={`status-pill ${PILL_CLASS[status]}`}>{STATUS_LABEL[status]}</span>;
}

export function ProgressMeter({ collected, goal }: { collected: bigint; goal: bigint }) {
  const pct = goal === 0n ? 0 : Math.min(100, Number((collected * 10000n) / goal) / 100);
  return (
    <div className="progress" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
      <span style={{ width: `${pct}%` }} />
    </div>
  );
}

/** One row in the home page's collection list. */
export function SessionRow({
  session,
  decimals,
  symbol,
  nowSeconds,
}: {
  session: SessionSummary;
  decimals: number;
  symbol: string;
  nowSeconds: bigint;
}) {
  const status = sessionStatus(session, nowSeconds);
  const people = session.perPersonAmount > 0n ? Number(session.goalAmount / session.perPersonAmount) : 0;
  return (
    <Link href={`/s/${session.id.toString()}`} className="session-row">
      <div className="session-row-top">
        <span className="session-title">{session.title || `Collection #${session.id.toString()}`}</span>
        <StatusPill status={status} />
      </div>
      <ProgressMeter collected={session.collected} goal={session.goalAmount} />
      <div className="session-meta">
        <span className="num">
          {fmtAmount(session.collected, decimals, symbol)} of {fmtAmount(session.goalAmount, decimals, symbol)}
        </span>
        <span>
          {session.contributorCount}
          {people > 0 ? ` of ${people}` : ""} paid
        </span>
        <span>{timeLeft(session.deadline, nowSeconds)}</span>
      </div>
    </Link>
  );
}
