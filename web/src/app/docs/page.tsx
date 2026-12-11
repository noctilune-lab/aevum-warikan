import { links } from "@aevum-kit/aevum";
import type { Metadata } from "next";
import Link from "next/link";
import { repoUrl } from "@/lib/env";

export const metadata: Metadata = { title: "Docs" };

const toc = [
  { id: "how", label: "How Warikan works" },
  { id: "agent", label: "The agent's session key" },
  { id: "payments", label: "Payment modes" },
  { id: "local", label: "Run it locally" },
  { id: "aevum", label: "Deploy to Aevum" },
  { id: "submit", label: "Submission checklist" },
];

export default function DocsPage() {
  return (
    <main className="shell">
      <div className="page-head">
        <div>
          <p className="eyebrow">Docs</p>
          <h1>Warikan, end to end</h1>
          <p className="lede">
            Agent-chaired bill splitting on QDay Aevum testnet: gasless tUSD8 shares, and an agent treasurer that refunds automatically when a
            collection misses its goal — inside a cap the contract enforces.
          </p>
        </div>
      </div>

      <div className="docs">
        <nav className="docs-toc" aria-label="On this page">
          <p className="docs-toc-title">On this page</p>
          {toc.map((t) => (
            <a key={t.id} href={`#${t.id}`}>
              {t.label}
            </a>
          ))}
        </nav>

        <div className="docs-body">
          <section id="how">
            <h2>How Warikan works</h2>
            <p>
              <code>Warikan</code> holds collections ("sessions") of a fixed per-person share in tUSD8. The organizer creates a session with a
              goal, a share and a deadline, then shares the link or QR code. Each participant pays exactly one share, once.
            </p>
            <pre className="code">
              <code>{`organizer → createSession(goal, share, deadline, title)
participant → sign ReceiveWithAuthorization   (gasless, no tQDAY)
relayer → payWithAuthorization(sessionId, …)  → Warikan
goal reached → organizer withdraws
goal missed  → refunds open; agent pushes them back`}</code>
            </pre>
            <ul>
              <li>
                <strong>Funded:</strong> once <code>collected ≥ goal</code>, payments stop and the organizer can <code>withdraw</code>.
              </li>
              <li>
                <strong>Missed or cancelled:</strong> every contribution becomes refundable in full. Participants can pull their own refund with{" "}
                <code>refund</code>, or the agent can push them (next section).
              </li>
              <li>
                <strong>One share, once:</strong> the contract rejects second payments, wrong amounts, and payments after the deadline or after
                the goal is reached.
              </li>
            </ul>
            <p>
              Everything the dashboard shows — who paid, who was refunded and by whom, how much of the agent&apos;s cap is used — is read from
              contract events and views, so the page can&apos;t drift from the chain.
            </p>
          </section>

          <section id="agent">
            <h2>The agent&apos;s session key</h2>
            <p>
              The "agent treasurer" is an off-chain process with a wallet (<code>AGENT_PRIVATE_KEY</code>). What makes it safe to let it move
              money is the <strong>scoped session key</strong> the organizer grants per collection:
            </p>
            <div className="card flush">
              <div className="table-wrap">
                <table className="data docs-table">
                  <tbody>
                    <tr>
                      <th scope="row">Can do</th>
                      <td>
                        Call <code>agentRefund</code> / <code>agentRefundBatch</code>: push refunds to the original contributors of that one
                        collection, while refunds are open.
                      </td>
                    </tr>
                    <tr>
                      <th scope="row">Cannot do</th>
                      <td>Withdraw to the organizer, change the goal/share/deadline, refund anyone who didn&apos;t pay, or touch other collections.</td>
                    </tr>
                    <tr>
                      <th scope="row">Cap</th>
                      <td>
                        A cumulative <code>refundCap</code> in tUSD8. The contract tracks <code>refundedTotal</code> per key and rejects anything
                        past the cap — batches stop at the cap instead of reverting.
                      </td>
                    </tr>
                    <tr>
                      <th scope="row">Expiry</th>
                      <td>
                        The key stops working at <code>expiresAt</code>. The organizer can also <code>revokeAgentKey</code> at any moment, or
                        re-grant to replace the key (which resets its processed total).
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
            <p>
              The web app&apos;s <code>POST /api/agent</code> route is the agent&apos;s hands: anyone may call it, but it only ever submits{" "}
              <code>agentRefundBatch</code> on your Warikan, for payers read from <code>ContributionReceived</code> events, after simulating.
              The real limits live in the contract, not in the server — even a compromised agent wallet can only refund contributors, up to
              the cap, until expiry.
            </p>
          </section>

          <section id="payments">
            <h2>Payment modes</h2>
            <h3>Gasless (EIP-3009)</h3>
            <p>
              The participant signs a <code>ReceiveWithAuthorization</code> for exactly one share. Two bindings keep that signature honest:
            </p>
            <ul>
              <li>
                The <code>nonce</code> must equal <code>Warikan.authorizationNonce(sessionId, payer)</code> — a hash of the contract, the
                session and the payer. A signature authorizes one share in one collection and nothing else; it can&apos;t be replayed into
                another collection or used to mark someone else as paid.
              </li>
              <li>
                <code>receiveWithAuthorization</code> (not <code>transferWithAuthorization</code>) means only Warikan itself can pull the funds,
                so a leaked signature can&apos;t be spent elsewhere.
              </li>
            </ul>
            <p>
              The relayer (<code>POST /api/relay</code>) checks the session on-chain — payable, exact share, not yet paid, matching nonce —
              simulates, and only then submits. It never forwards arbitrary calls, and it rate-limits per IP and per payer with a daily cap.
            </p>
            <h3>Standard (approve + pay)</h3>
            <p>
              The participant approves Warikan for exactly the share amount, then calls <code>pay(sessionId)</code>. Two transactions, paid in
              tQDAY. The contract still enforces one share per payer.
            </p>
          </section>

          <section id="local">
            <h2>Run it locally</h2>
            <p>
              Everything runs against a local Hardhat chain with <code>MockUSD8</code>, a stand-in token with the same EIP-712 domain and
              EIP-3009 interface as the real tUSD8.
            </p>
            <pre className="code">
              <code>{`pnpm install
pnpm test                 # 24 contract tests

# terminal 1: local chain (Shanghai)
pnpm node:local

# terminal 2: deploy MockUSD8 + Warikan, seed demo collections,
# and write web/.env.local (local networks, relayer + agent keys)
pnpm deploy:local

# terminal 3: the app
pnpm dev                  # http://localhost:3000

# end-to-end check: funded → withdraw, missed → capped agent refunds
pnpm e2e:local`}</code>
            </pre>
            <p>
              <code>deploy:local</code> uses the local chain&apos;s public test accounts: account 0 organizes, accounts 1–3 pay, account 4
              relays, account 5 is the agent. It also sets <code>NEXT_PUBLIC_MOCK_WALLET</code> so the app auto-connects a local test wallet —
              handy for demos and screenshots. That mock connector only exists when the local chain is configured; it can never appear on
              Aevum testnet.
            </p>
          </section>

          <section id="aevum">
            <h2>Deploy to Aevum</h2>
            <ol>
              <li>
                Generate the five role wallets: <code>pnpm exec hardhat run scripts/gen-wallets.ts</code> (writes <code>.env</code>, gitignored).
              </li>
              <li>
                Fund the deployer from the faucet — Discord <code>/faucet &lt;address&gt;</code> or the{" "}
                <a href={links.faucetWeb} target="_blank" rel="noreferrer">
                  web faucet
                </a>{" "}
                (1 tQDAY + 5 tUSD8 is enough; the demo flow redistributes).
              </li>
              <li>
                Deploy: <code>pnpm deploy:aevum</code>. It records the address and block in <code>deployments/aevum.json</code>.
              </li>
              <li>
                Put the address in <code>web/.env.local</code> (<code>NEXT_PUBLIC_WARIKAN_AEVUM</code>,{" "}
                <code>NEXT_PUBLIC_DEPLOY_BLOCK_AEVUM</code>) plus <code>RELAYER_PRIVATE_KEY</code> and <code>AGENT_PRIVATE_KEY</code> from{" "}
                <code>.env</code>, then <code>pnpm build:web</code>.
              </li>
              <li>
                Produce judge-verifiable evidence: <code>pnpm exec hardhat run scripts/demo-flow.ts --network aevum</code> runs both flows
                (funded → withdraw; missed → agent batch refund) and saves tx hashes to <code>deployments/demo-evidence.json</code>.
              </li>
            </ol>
            <p>
              Aevum specifics that bite: compile for <code>shanghai</code> (Cancun builds deploy, then fail with <em>invalid opcode</em>);{" "}
              <code>eth_getLogs</code> accepts at most 1,000 blocks per call (the app uses <code>getLogsChunked</code>); no WebSocket RPC, so
              the app polls. The <Link href="/setup">Setup</Link> page checks all of this live.
            </p>
          </section>

          <section id="submit">
            <h2>Submission checklist</h2>
            <ul className="checklist">
              <li>Public GitHub repo with the contract, app and tests (this repo).</li>
              <li>
                Aevum integration evidence: Warikan address + tx hashes from <code>deployments/demo-evidence.json</code> (gasless payments,
                withdraw, agent batch refund).
              </li>
              <li>A working demo: create → share link/QR → gasless pay → goal reached → withdraw; and a missed goal refunded by the agent.</li>
              <li>Demo video (3–5 minutes) walking both flows, showing the agent key cap being enforced.</li>
              <li>Project description: the session-key scope table above is the safety story — lead with it.</li>
            </ul>
            <p className="fine">
              Source:{" "}
              <a href={repoUrl} target="_blank" rel="noreferrer">
                {repoUrl.replace("https://", "")}
              </a>{" "}
              · Built on the QDay Aevum starter kit (MIT). Network guide:{" "}
              <a href={links.docs} target="_blank" rel="noreferrer">
                community.qday.io/guide
              </a>
              .
            </p>
          </section>
        </div>
      </div>
    </main>
  );
}
