/**
 * EIP-712 types for an EIP-3009 ReceiveWithAuthorization message — what a
 * participant signs to pay a Warikan share gaslessly. The domain is
 * tusd8Domain(chainId, token); the nonce must be
 * Warikan.authorizationNonce(sessionId, payer), which binds the signature to
 * one share in one collection.
 */
export const receiveWithAuthorizationTypes = {
  ReceiveWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

/** A signature window that is valid at once (validAfter = 0, so clock drift can't reject it) and lasts `seconds`. */
export function authorizationWindow(seconds = 600, nowMs = Date.now()) {
  const now = BigInt(Math.floor(nowMs / 1000));
  return { validAfter: 0n, validBefore: now + BigInt(seconds) };
}
