# Warikan — Agent-Chaired Bill Splitting on QDay Aevum

A bill-splitting ("warikan") collection app for the Aevum Builder Challenge #1,
settled in tUSD8 on QDay Aevum testnet (chain 44005).

An organizer creates a collection session with a goal, a fixed per-person
share and a deadline, then shares a link/QR code. Each participant pays one
share gaslessly by signing an EIP-3009 authorization — no tQDAY needed. When
the goal is reached the organizer withdraws. If the collection fails, every
contribution becomes refundable, and the organizer's agent can push the
refunds out autonomously under a scoped session key whose spending cap and
expiry are enforced on-chain.

## Why an agent chair?

Splitting a bill is mostly chasing people. The agent chair does the chasing:
it watches `ContributionReceived` events, sends reminders, aggregates
progress — and when a collection fails, it finishes the money movement too.
The organizer grants the agent a **session key** per session:

- **Scope:** refund processing only. The key cannot withdraw to the
  organizer, change session terms, or send funds anywhere except back to
  the original contributors.
- **Spending cap:** a cumulative ceiling on refunds the key may process,
  enforced by the contract. A misbehaving or compromised agent still cannot
  move more than the cap.
- **Expiry and revocation:** the key dies at a set time, and the organizer
  can revoke it instantly.

## How payments work

**Gasless (primary).** The payer signs
`ReceiveWithAuthorization(from, to=Warikan, value, validAfter, validBefore, nonce)`
off-chain (EIP-712 domain `tUSD8` / version `2`). Any relayer submits it to
`Warikan.payWithAuthorization`, which pulls the funds via tUSD8's
`receiveWithAuthorization`. Two bindings keep signatures safe:

- `receiveWithAuthorization` (not `transferWithAuthorization`) means only
  the Warikan contract can pull the funds — a signature can never be
  front-run into a plain transfer.
- The nonce must equal `Warikan.authorizationNonce(sessionId, payer)` =
  `keccak256(abi.encode(Warikan, sessionId, payer))`, so a signature
  authorizes exactly one share, in exactly one session, for exactly one
  payer. The contract also enforces the fixed share amount and one share
  per payer.

**Standard.** `approve` + `Warikan.pay(sessionId)` for payers who prefer to
send their own transactions.

## Session lifecycle

| State | Meaning |
|---|---|
| Open | Before the deadline, goal not yet reached. Shares accepted. |
| Funded | `collected >= goalAmount`. Payments close; organizer may withdraw. |
| Withdrawn | Organizer took the collected amount. Terminal. |
| Refunds open | Deadline passed under the goal, or organizer cancelled. Contributors pull refunds, or the agent pushes them under its key. |

## Contracts

- `contracts/Warikan.sol` — sessions, payments, withdrawals, refunds, agent
  session keys. Emits `SessionCreated`, `ContributionReceived`,
  `SessionFunded`, `Withdrawn`, `SessionCancelled`, `RefundIssued`,
  `AgentKeyGranted`, `AgentKeyRevoked`, `AgentBatchRefund` for dashboards
  and the agent's off-chain loop.
- `contracts/MockUSD8.sol` — local tUSD8 stand-in for tests (6 decimals,
  same EIP-712 domain, EIP-2612 permit, EIP-3009; EOA signatures only, open
  mint). Never deployed to Aevum.
- `contracts/interfaces/IERC3009.sol` — the token surface Warikan uses.

## Network

| | |
|---|---|
| Network | QDay Aevum Testnet |
| Chain ID | 44005 |
| RPC | https://rpc-test.qday.info |
| Explorer | https://explorer-test.qday.info |
| tUSD8 | `0x456569838f1d43009A91ebA4263147Afd7233483` (6 decimals) |
| EVM | Shanghai — compiled with `evmVersion: "shanghai"` |

## Web app

A Next.js app (`web/`) built on the official Aevum Starter Kit's shell
(wagmi + RainbowKit, network switching, setup checks), with Warikan
screens and server routes:

- `/` — create a collection (title, per-person share, headcount, deadline)
  and get a share link + QR code; recent collections with live progress.
- `/s/[sessionId]` — the collection page: progress meter, gasless payment
  (sign once, the relayer submits) or standard approve + pay, share QR,
  activity from chain events, organizer actions (withdraw, cancel, grant /
  revoke the agent session key), and the agent treasurer card (key status,
  cap usage, pending refunds, "Run agent refunds").
- `/setup` — wallet, network, gas, token, contract and relayer/agent
  readiness checks.
- `/docs` — how it works, the agent key model, and the submission checklist.
- `POST /api/relay` — submits `payWithAuthorization` for a signed share.
  Rails: only this Warikan, amount/session/payer re-read from chain,
  signature window ≤ 1 hour (judged by chain time), simulated first,
  per-payer/IP rate limits, daily cap.
- `GET|POST /api/agent` — the agent treasurer. GET reports key status and
  pending refunds (from events); POST runs one `agentRefundBatch` sweep
  after checking refunds are open and the key is active, unexpired and
  under its cap. The payer list always comes from chain events, never
  from the request.

Screenshots of the local run are attached to the DoraHacks submission
(the PNG files are kept out of this repo snapshot).

## Run it

One command brings up the full local demo (chain, deployment, seeded
sessions, web build, web server):

```bash
./start-demo.sh        # then open http://127.0.0.1:3000/setup (7/7 green)
./start-demo.sh status # check what is running
./start-demo.sh stop   # stop the node and web server
```

Or step by step:

```bash
pnpm install
pnpm test                                 # 24 unit tests, local Hardhat network

pnpm node:local                           # terminal 1: local chain (31337)
pnpm deploy:local                         # MockUSD8 + Warikan + 3 seeded sessions,
                                          # writes web/.env.local (mock wallet = payer3)
pnpm build:web && pnpm --filter web start # http://localhost:3000
pnpm e2e:local                            # funded -> withdraw, missed -> capped
                                          # agent refunds, via the HTTP APIs
```

The local seed creates three sessions to look at: collecting (2 of 3
paid), funded (2 of 2), and refunding (deadline passed, agent key
granted, refunds pending).

For Aevum testnet:

```bash
npx ts-node scripts/gen-wallets.ts        # fresh testnet wallets -> .env
npm run check-network                     # chain, tUSD8 domain, balances (read-only)
# fund the DEPLOYER address: Discord /faucet or https://faucet.qday.info
npm run deploy:aevum                      # deploy Warikan against real tUSD8
npx hardhat run scripts/demo-flow.ts --network aevum   # end-to-end evidence flow
```

The demo flow needs only one faucet claim (1 tQDAY + 5 tUSD8 to the
deployer): it redistributes tUSD8 to two payer wallets and gas to the
relayer and agent, then runs a funded session (withdraw) and a failed
session (agent batch refund), saving every transaction hash to
`deployments/demo-evidence.json`.

## Status

- 2026-12-06: contract, web app, relay/agent APIs complete. Local
  verification done: 24 unit tests pass; `pnpm e2e:local` passes all
  checks through the HTTP APIs (evidence in
  `deployments/e2e-local-evidence.json`).
- 2026-12-08: local demo rehearsal passed all 13 checks (funded ->
  withdraw, double-payment prevention, cross-session signature
  rejection, cap-limited agent refunds that stop at the cap and resume
  after a top-up).
- 2026-12-08: clean-clone verification passed — from a fresh clone,
  `pnpm install --frozen-lockfile`, all 24 unit tests, and the web
  production build (`pnpm build:web`) succeed by following this README.
- Testnet deployment is waiting on faucet funds for the deployer wallet
  (the QDay Discord faucet reported it was temporarily out of funds on
  2026-12-06 and was still dry at the final check on 2026-12-11).
  Deploy + demo evidence follow as soon as it is funded; the scripts
  below produce the testnet evidence files in one run.

## Deployment

Testnet deployment could not be executed before the deadline because
the faucet stayed out of funds (deployer balance re-checked at
0 tQDAY / 0 tUSD8 through 2026-12-11). The evidence in this repo is
from a local chain run of the exact same code path:

- Local chain (31337): Warikan `0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512`,
  MockUSD8 `0x5FbDB2315678afecb367f032d93F642f64180aa3`
  (see `deployments/local.json`).
- End-to-end evidence: `deployments/e2e-local-evidence.json`
  (13/13 checks through the HTTP APIs: funded → withdraw,
  double-payment prevention, cross-session signature rejection,
  cap-limited agent refunds).
- Testnet (chain 44005) parameters are verified against the live
  network: RPC https://rpc-test.qday.info, real tUSD8
  `0x456569838f1d43009A91ebA4263147Afd7233483`, EIP-712 domain
  separator matches. With one faucet claim (1 tQDAY + 5 tUSD8 to the
  deployer), `npm run deploy:aevum` and
  `npx hardhat run scripts/demo-flow.ts --network aevum` deploy
  Warikan and write `deployments/aevum.json` +
  `deployments/demo-evidence.json` with the same evidence shape.

## License

MIT. Built with OpenZeppelin Contracts 5.0.2 (MIT) — pinned because later
5.x releases use Cancun opcodes that the Shanghai EVM on Aevum rejects.
Network parameters follow the official Aevum Starter Kit documentation
(MIT, PQA Labs); all contract and test code here is original.
