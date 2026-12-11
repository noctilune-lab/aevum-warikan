import { parseAbi, type Address } from "viem";

/** tUSD8 on Aevum testnet: a USDC-style token (FiatTokenV2) with 6 decimals, EIP-2612 and EIP-3009. */
export const TUSD8_ADDRESS: Address = "0x456569838f1d43009A91ebA4263147Afd7233483";
export const TUSD8_DECIMALS = 6;

/** EIP-712 domain of tUSD8. MockUSD8 (local) uses the same name and version. */
export function tusd8Domain(chainId: number, verifyingContract: Address) {
  return { name: "tUSD8", version: "2", chainId, verifyingContract } as const;
}

export const erc20Abi = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

export const eip3009Abi = parseAbi([
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
  "function receiveWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
]);

/**
 * ABI of contracts/Warikan.sol (this app's contract): agent-chaired bill-splitting
 * collection. Sessions collect a fixed per-person share in tUSD8; the organizer's
 * agent holds a scoped session key that can only push refunds, up to an on-chain cap.
 */
export const warikanAbi = parseAbi([
  "function token() view returns (address)",
  "function nextSessionId() view returns (uint256)",
  "function createSession(uint256 goalAmount, uint256 perPersonAmount, uint64 deadline, string title) returns (uint256 sessionId)",
  "function authorizationNonce(uint256 sessionId, address payer) view returns (bytes32)",
  "function payWithAuthorization(uint256 sessionId, address from, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
  "function pay(uint256 sessionId)",
  "function withdraw(uint256 sessionId)",
  "function cancelSession(uint256 sessionId)",
  "function refund(uint256 sessionId)",
  "function agentRefund(uint256 sessionId, address payer)",
  "function agentRefundBatch(uint256 sessionId, address[] payers) returns (uint256 processedCount, uint256 totalAmount)",
  "function grantAgentKey(uint256 sessionId, address agent, uint256 refundCap, uint64 expiresAt)",
  "function revokeAgentKey(uint256 sessionId, address agent)",
  "function getSession(uint256 sessionId) view returns (address organizer, uint256 goalAmount, uint256 perPersonAmount, uint64 deadline, uint256 collected, uint32 contributorCount, bool withdrawn, bool cancelled, string title)",
  "function getProgress(uint256 sessionId) view returns (uint256 collected, uint256 goalAmount, uint32 contributorCount, bool funded, bool refundsOpen)",
  "function hasContributed(uint256 sessionId, address payer) view returns (bool)",
  "function contributions(uint256 sessionId, address payer) view returns (uint256)",
  "function refunded(uint256 sessionId, address payer) view returns (bool)",
  "function refundableAmount(uint256 sessionId, address payer) view returns (uint256)",
  "function getAgentKey(uint256 sessionId, address agent) view returns (uint256 refundCap, uint256 refundedTotal, uint64 expiresAt, bool active)",
  "event SessionCreated(uint256 indexed sessionId, address indexed organizer, uint256 goalAmount, uint256 perPersonAmount, uint64 deadline, string title)",
  "event ContributionReceived(uint256 indexed sessionId, address indexed payer, uint256 amount, uint256 collectedTotal)",
  "event SessionFunded(uint256 indexed sessionId, uint256 collectedTotal)",
  "event Withdrawn(uint256 indexed sessionId, address indexed organizer, uint256 amount)",
  "event SessionCancelled(uint256 indexed sessionId)",
  "event RefundIssued(uint256 indexed sessionId, address indexed payer, uint256 amount, address indexed processedBy)",
  "event AgentKeyGranted(uint256 indexed sessionId, address indexed agent, uint256 refundCap, uint64 expiresAt)",
  "event AgentKeyRevoked(uint256 indexed sessionId, address indexed agent)",
  "event AgentBatchRefund(uint256 indexed sessionId, address indexed agent, uint256 processedCount, uint256 totalAmount)",
  "error SessionNotFound(uint256 sessionId)",
  "error InvalidGoalAmount()",
  "error InvalidPerPersonAmount()",
  "error InvalidDeadline()",
  "error NotOrganizer(uint256 sessionId, address caller)",
  "error SessionClosed(uint256 sessionId)",
  "error SessionAlreadyFunded(uint256 sessionId)",
  "error WrongAmount(uint256 expected, uint256 actual)",
  "error AlreadyContributed(uint256 sessionId, address payer)",
  "error InvalidAuthorizationNonce(uint256 sessionId, address payer)",
  "error GoalNotReached(uint256 sessionId)",
  "error AlreadyWithdrawn(uint256 sessionId)",
  "error RefundsNotOpen(uint256 sessionId)",
  "error NothingToRefund(uint256 sessionId, address payer)",
  "error AlreadyRefunded(uint256 sessionId, address payer)",
  "error InvalidAgentKey()",
  "error AgentKeyNotActive(uint256 sessionId, address agent)",
  "error AgentKeyExpired(uint256 sessionId, address agent)",
  "error AgentCapExceeded(uint256 sessionId, address agent, uint256 requested, uint256 remaining)",
  "error TransferFailed()",
]);
