// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC3009} from "./interfaces/IERC3009.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title Warikan
/// @notice Agent-chaired bill splitting ("warikan") collection on QDay Aevum
/// testnet, settled in tUSD8.
///
/// How it works:
/// 1. An organizer creates a collection session with a goal amount, a fixed
///    per-person share and a deadline, then shares a link/QR code for it.
/// 2. Each participant pays exactly one share. The primary path is gasless:
///    the participant signs an EIP-3009 ReceiveWithAuthorization off-chain
///    and any relayer submits it; the participant needs no tQDAY. A standard
///    approve + pay path exists for participants who prefer to send their
///    own transaction. The signed nonce is bound to (this contract, session,
///    payer), so a signature can never be replayed into another session or
///    used to mark a different person as paid.
/// 3. When the goal is reached the organizer withdraws the collected amount.
/// 4. If the deadline passes under the goal (or the organizer cancels),
///    every contribution becomes refundable. Participants can pull their
///    own refund, or the organizer's agent can push refunds for them.
///
/// The agent: the organizer may grant an agent a scoped session key for a
/// session. The key carries a cumulative refund cap and an expiry, and its
/// only power is processing refunds to the original contributors. It cannot
/// withdraw to the organizer, change session terms, or move funds anywhere
/// else, and the contract enforces the cap on-chain: once the agent has
/// processed `refundCap` in refunds the key is exhausted, however the agent
/// behaves off-chain. Reminder sending and progress aggregation happen
/// off-chain from the events below; the key exists so the agent can also
/// finish the money movement autonomously when a collection fails.
contract Warikan is ReentrancyGuard {
    IERC3009 public immutable token;

    struct Session {
        address organizer;
        uint256 goalAmount;
        uint256 perPersonAmount;
        uint64 deadline;
        uint256 collected;
        uint32 contributorCount;
        bool withdrawn;
        bool cancelled;
        string title;
    }

    struct AgentKey {
        uint256 refundCap;
        uint256 refundedTotal;
        uint64 expiresAt;
        bool active;
    }

    mapping(uint256 => Session) private _sessions;
    mapping(uint256 => mapping(address => uint256)) public contributions;
    mapping(uint256 => mapping(address => bool)) public refunded;
    mapping(uint256 => mapping(address => AgentKey)) private _agentKeys;

    uint256 public nextSessionId;

    event SessionCreated(
        uint256 indexed sessionId,
        address indexed organizer,
        uint256 goalAmount,
        uint256 perPersonAmount,
        uint64 deadline,
        string title
    );
    event ContributionReceived(uint256 indexed sessionId, address indexed payer, uint256 amount, uint256 collectedTotal);
    event SessionFunded(uint256 indexed sessionId, uint256 collectedTotal);
    event Withdrawn(uint256 indexed sessionId, address indexed organizer, uint256 amount);
    event SessionCancelled(uint256 indexed sessionId);
    event RefundIssued(uint256 indexed sessionId, address indexed payer, uint256 amount, address indexed processedBy);
    event AgentKeyGranted(uint256 indexed sessionId, address indexed agent, uint256 refundCap, uint64 expiresAt);
    event AgentKeyRevoked(uint256 indexed sessionId, address indexed agent);
    event AgentBatchRefund(uint256 indexed sessionId, address indexed agent, uint256 processedCount, uint256 totalAmount);

    error SessionNotFound(uint256 sessionId);
    error InvalidGoalAmount();
    error InvalidPerPersonAmount();
    error InvalidDeadline();
    error NotOrganizer(uint256 sessionId, address caller);
    error SessionClosed(uint256 sessionId);
    error SessionAlreadyFunded(uint256 sessionId);
    error WrongAmount(uint256 expected, uint256 actual);
    error AlreadyContributed(uint256 sessionId, address payer);
    error InvalidAuthorizationNonce(uint256 sessionId, address payer);
    error GoalNotReached(uint256 sessionId);
    error AlreadyWithdrawn(uint256 sessionId);
    error RefundsNotOpen(uint256 sessionId);
    error NothingToRefund(uint256 sessionId, address payer);
    error AlreadyRefunded(uint256 sessionId, address payer);
    error InvalidAgentKey();
    error AgentKeyNotActive(uint256 sessionId, address agent);
    error AgentKeyExpired(uint256 sessionId, address agent);
    error AgentCapExceeded(uint256 sessionId, address agent, uint256 requested, uint256 remaining);
    error TransferFailed();

    constructor(address token_) {
        token = IERC3009(token_);
    }

    // ------------------------------------------------------------------
    // Session lifecycle
    // ------------------------------------------------------------------

    /// @notice Create a collection session. Returns the new session id.
    function createSession(uint256 goalAmount, uint256 perPersonAmount, uint64 deadline, string calldata title)
        external
        returns (uint256 sessionId)
    {
        if (goalAmount == 0) revert InvalidGoalAmount();
        if (perPersonAmount == 0 || perPersonAmount > goalAmount) revert InvalidPerPersonAmount();
        if (deadline <= block.timestamp) revert InvalidDeadline();

        sessionId = nextSessionId++;
        Session storage session = _sessions[sessionId];
        session.organizer = msg.sender;
        session.goalAmount = goalAmount;
        session.perPersonAmount = perPersonAmount;
        session.deadline = deadline;
        session.title = title;

        emit SessionCreated(sessionId, msg.sender, goalAmount, perPersonAmount, deadline, title);
    }

    /// @notice The EIP-3009 nonce a payer must sign for a session. Binding the
    /// nonce to this contract, the session and the payer means a signature
    /// authorizes exactly one share in exactly one session.
    function authorizationNonce(uint256 sessionId, address payer) public view returns (bytes32) {
        return keccak256(abi.encode(address(this), sessionId, payer));
    }

    /// @notice Gasless payment: `from` signs a ReceiveWithAuthorization for
    /// this contract; anyone (typically a relayer) submits it here.
    function payWithAuthorization(
        uint256 sessionId,
        address from,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external nonReentrant {
        Session storage session = _requirePayableSession(sessionId, from, value);
        if (nonce != authorizationNonce(sessionId, from)) revert InvalidAuthorizationNonce(sessionId, from);

        _recordContribution(sessionId, session, from, value);
        token.receiveWithAuthorization(from, address(this), value, validAfter, validBefore, nonce, v, r, s);
        _emitContribution(sessionId, session, from, value);
    }

    /// @notice Standard payment: the payer approves this contract on the
    /// token first, then calls pay. The payer sends (and pays gas for) both
    /// transactions.
    function pay(uint256 sessionId) external nonReentrant {
        Session storage session = _sessions[sessionId];
        uint256 value = session.perPersonAmount;
        session = _requirePayableSession(sessionId, msg.sender, value);

        _recordContribution(sessionId, session, msg.sender, value);
        bool ok = token.transferFrom(msg.sender, address(this), value);
        if (!ok) revert TransferFailed();
        _emitContribution(sessionId, session, msg.sender, value);
    }

    /// @notice Withdraw the collected amount once the goal is reached.
    /// Organizer only.
    function withdraw(uint256 sessionId) external nonReentrant {
        Session storage session = _requireSession(sessionId);
        if (msg.sender != session.organizer) revert NotOrganizer(sessionId, msg.sender);
        if (session.withdrawn) revert AlreadyWithdrawn(sessionId);
        if (session.collected < session.goalAmount) revert GoalNotReached(sessionId);

        uint256 amount = session.collected;
        session.withdrawn = true;
        bool ok = token.transfer(session.organizer, amount);
        if (!ok) revert TransferFailed();
        emit Withdrawn(sessionId, session.organizer, amount);
    }

    /// @notice Cancel a session before the goal is reached, opening refunds
    /// immediately. Organizer only.
    function cancelSession(uint256 sessionId) external {
        Session storage session = _requireSession(sessionId);
        if (msg.sender != session.organizer) revert NotOrganizer(sessionId, msg.sender);
        if (session.withdrawn || session.cancelled) revert SessionClosed(sessionId);
        if (session.collected >= session.goalAmount) revert SessionAlreadyFunded(sessionId);

        session.cancelled = true;
        emit SessionCancelled(sessionId);
    }

    // ------------------------------------------------------------------
    // Refunds
    // ------------------------------------------------------------------

    /// @notice Pull your own refund after a session failed (deadline passed
    /// under the goal, or the organizer cancelled).
    function refund(uint256 sessionId) external nonReentrant {
        Session storage session = _requireSession(sessionId);
        if (!_refundsOpen(session)) revert RefundsNotOpen(sessionId);
        uint256 amount = _requireRefundable(sessionId, msg.sender);
        _issueRefund(sessionId, msg.sender, amount, msg.sender);
    }

    /// @notice Push a refund to a contributor using an agent session key.
    /// The key must be active and unexpired, and the refund must fit in the
    /// key's remaining cumulative cap.
    function agentRefund(uint256 sessionId, address payer) external nonReentrant {
        Session storage session = _requireSession(sessionId);
        AgentKey storage key = _requireActiveAgentKey(sessionId, msg.sender);
        if (!_refundsOpen(session)) revert RefundsNotOpen(sessionId);
        uint256 amount = _requireRefundable(sessionId, payer);
        uint256 remaining = key.refundCap - key.refundedTotal;
        if (amount > remaining) revert AgentCapExceeded(sessionId, msg.sender, amount, remaining);

        key.refundedTotal += amount;
        _issueRefund(sessionId, payer, amount, msg.sender);
    }

    /// @notice Push refunds to many contributors in one transaction, e.g.
    /// the agent sweeping a failed session after its deadline. Payers with
    /// nothing refundable are skipped; processing stops (without reverting)
    /// when the next refund would exceed the key's remaining cap.
    /// @return processedCount How many refunds were issued.
    /// @return totalAmount Sum of the refunds issued.
    function agentRefundBatch(uint256 sessionId, address[] calldata payers)
        external
        nonReentrant
        returns (uint256 processedCount, uint256 totalAmount)
    {
        Session storage session = _requireSession(sessionId);
        AgentKey storage key = _requireActiveAgentKey(sessionId, msg.sender);
        if (!_refundsOpen(session)) revert RefundsNotOpen(sessionId);

        for (uint256 i = 0; i < payers.length; i++) {
            address payer = payers[i];
            uint256 amount = contributions[sessionId][payer];
            if (amount == 0 || refunded[sessionId][payer]) continue;
            if (key.refundedTotal + amount > key.refundCap) break;

            key.refundedTotal += amount;
            _issueRefund(sessionId, payer, amount, msg.sender);
            processedCount++;
            totalAmount += amount;
        }

        emit AgentBatchRefund(sessionId, msg.sender, processedCount, totalAmount);
    }

    // ------------------------------------------------------------------
    // Agent session keys
    // ------------------------------------------------------------------

    /// @notice Grant an agent a scoped session key for a session: it may
    /// process refunds to original contributors, up to `refundCap` in total,
    /// until `expiresAt`. Organizer only. Re-granting replaces the key and
    /// resets its processed total.
    function grantAgentKey(uint256 sessionId, address agent, uint256 refundCap, uint64 expiresAt) external {
        Session storage session = _requireSession(sessionId);
        if (msg.sender != session.organizer) revert NotOrganizer(sessionId, msg.sender);
        if (agent == address(0) || refundCap == 0 || expiresAt <= block.timestamp) revert InvalidAgentKey();

        _agentKeys[sessionId][agent] = AgentKey({refundCap: refundCap, refundedTotal: 0, expiresAt: expiresAt, active: true});
        emit AgentKeyGranted(sessionId, agent, refundCap, expiresAt);
    }

    /// @notice Revoke an agent session key immediately. Organizer only.
    function revokeAgentKey(uint256 sessionId, address agent) external {
        Session storage session = _requireSession(sessionId);
        if (msg.sender != session.organizer) revert NotOrganizer(sessionId, msg.sender);

        _agentKeys[sessionId][agent].active = false;
        emit AgentKeyRevoked(sessionId, agent);
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    function getSession(uint256 sessionId)
        external
        view
        returns (
            address organizer,
            uint256 goalAmount,
            uint256 perPersonAmount,
            uint64 deadline,
            uint256 collected,
            uint32 contributorCount,
            bool withdrawn,
            bool cancelled,
            string memory title
        )
    {
        Session storage session = _requireSession(sessionId);
        return (
            session.organizer,
            session.goalAmount,
            session.perPersonAmount,
            session.deadline,
            session.collected,
            session.contributorCount,
            session.withdrawn,
            session.cancelled,
            session.title
        );
    }

    /// @notice Progress snapshot for dashboards and the agent's off-chain
    /// reminder/aggregation loop.
    function getProgress(uint256 sessionId)
        external
        view
        returns (uint256 collected, uint256 goalAmount, uint32 contributorCount, bool funded, bool refundsOpen)
    {
        Session storage session = _requireSession(sessionId);
        return (
            session.collected,
            session.goalAmount,
            session.contributorCount,
            session.collected >= session.goalAmount,
            _refundsOpen(session)
        );
    }

    function hasContributed(uint256 sessionId, address payer) external view returns (bool) {
        return contributions[sessionId][payer] > 0;
    }

    /// @notice Amount `payer` could refund right now (0 if refunds are not
    /// open, they never paid, or they were already refunded).
    function refundableAmount(uint256 sessionId, address payer) external view returns (uint256) {
        Session storage session = _requireSession(sessionId);
        if (!_refundsOpen(session)) return 0;
        if (refunded[sessionId][payer]) return 0;
        return contributions[sessionId][payer];
    }

    function getAgentKey(uint256 sessionId, address agent)
        external
        view
        returns (uint256 refundCap, uint256 refundedTotal, uint64 expiresAt, bool active)
    {
        AgentKey storage key = _agentKeys[sessionId][agent];
        return (key.refundCap, key.refundedTotal, key.expiresAt, key.active);
    }

    // ------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------

    function _requireSession(uint256 sessionId) private view returns (Session storage session) {
        session = _sessions[sessionId];
        if (session.organizer == address(0)) revert SessionNotFound(sessionId);
    }

    function _requirePayableSession(uint256 sessionId, address payer, uint256 value)
        private
        view
        returns (Session storage session)
    {
        session = _requireSession(sessionId);
        if (session.withdrawn || session.cancelled) revert SessionClosed(sessionId);
        if (block.timestamp >= session.deadline) revert SessionClosed(sessionId);
        if (session.collected >= session.goalAmount) revert SessionAlreadyFunded(sessionId);
        if (value != session.perPersonAmount) revert WrongAmount(session.perPersonAmount, value);
        if (contributions[sessionId][payer] > 0) revert AlreadyContributed(sessionId, payer);
    }

    function _recordContribution(uint256 sessionId, Session storage session, address payer, uint256 value) private {
        contributions[sessionId][payer] = value;
        session.collected += value;
        session.contributorCount += 1;
    }

    function _emitContribution(uint256 sessionId, Session storage session, address payer, uint256 value) private {
        emit ContributionReceived(sessionId, payer, value, session.collected);
        if (session.collected >= session.goalAmount) {
            emit SessionFunded(sessionId, session.collected);
        }
    }

    function _refundsOpen(Session storage session) private view returns (bool) {
        if (session.withdrawn) return false;
        if (session.collected >= session.goalAmount) return false;
        return session.cancelled || block.timestamp >= session.deadline;
    }

    function _requireRefundable(uint256 sessionId, address payer) private view returns (uint256 amount) {
        amount = contributions[sessionId][payer];
        if (amount == 0) revert NothingToRefund(sessionId, payer);
        if (refunded[sessionId][payer]) revert AlreadyRefunded(sessionId, payer);
    }

    function _issueRefund(uint256 sessionId, address payer, uint256 amount, address processedBy) private {
        refunded[sessionId][payer] = true;
        bool ok = token.transfer(payer, amount);
        if (!ok) revert TransferFailed();
        emit RefundIssued(sessionId, payer, amount, processedBy);
    }

    function _requireActiveAgentKey(uint256 sessionId, address agent) private view returns (AgentKey storage key) {
        key = _agentKeys[sessionId][agent];
        if (!key.active) revert AgentKeyNotActive(sessionId, agent);
        if (block.timestamp >= key.expiresAt) revert AgentKeyExpired(sessionId, agent);
    }
}
