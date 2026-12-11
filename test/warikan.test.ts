import { expect } from "chai";
import { ethers } from "hardhat";
import { time, loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import type { SignerWithAddress } from "@nomicfoundation/hardhat-ethers/signers";
import type { MockUSD8, Warikan } from "../typechain-types";

const SHARE = 10_000_000n; // 10 tUSD8 (6 decimals)
const GOAL = 30_000_000n; // 3 shares
const ONE_DAY = 24 * 60 * 60;

const RECEIVE_TYPES = {
  ReceiveWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};

describe("Warikan", function () {
  async function deployFixture() {
    const [organizer, alice, bob, carol, agent, relayer, stranger] = await ethers.getSigners();

    const MockUSD8Factory = await ethers.getContractFactory("MockUSD8");
    const token = (await MockUSD8Factory.deploy()) as unknown as MockUSD8;

    const WarikanFactory = await ethers.getContractFactory("Warikan");
    const warikan = (await WarikanFactory.deploy(await token.getAddress())) as unknown as Warikan;

    for (const payer of [alice, bob, carol, stranger]) {
      await token.mint(payer.address, 100_000_000n);
    }

    return { token, warikan, organizer, alice, bob, carol, agent, relayer, stranger };
  }

  async function createSession(warikan: Warikan, organizer: SignerWithAddress, deadlineOffset = ONE_DAY) {
    const deadline = (await time.latest()) + deadlineOffset;
    const tx = await warikan.connect(organizer).createSession(GOAL, SHARE, deadline, "Team dinner");
    await tx.wait();
    return { sessionId: 0n, deadline };
  }

  async function signReceive(
    token: MockUSD8,
    warikan: Warikan,
    payer: SignerWithAddress,
    sessionId: bigint,
    value: bigint = SHARE,
    overrides: { nonce?: string; validBefore?: number; validAfter?: number } = {}
  ) {
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const domain = {
      name: "tUSD8",
      version: "2",
      chainId,
      verifyingContract: await token.getAddress(),
    };
    const now = await time.latest();
    const message = {
      from: payer.address,
      to: await warikan.getAddress(),
      value,
      validAfter: overrides.validAfter ?? now - 60,
      validBefore: overrides.validBefore ?? now + 3600,
      nonce: overrides.nonce ?? (await warikan.authorizationNonce(sessionId, payer.address)),
    };
    const signature = await payer.signTypedData(domain, RECEIVE_TYPES, message);
    const { v, r, s } = ethers.Signature.from(signature);
    return { ...message, v, r, s };
  }

  async function payGasless(
    token: MockUSD8,
    warikan: Warikan,
    payer: SignerWithAddress,
    relayer: SignerWithAddress,
    sessionId: bigint
  ) {
    const auth = await signReceive(token, warikan, payer, sessionId);
    return warikan
      .connect(relayer)
      .payWithAuthorization(sessionId, auth.from, auth.value, auth.validAfter, auth.validBefore, auth.nonce, auth.v, auth.r, auth.s);
  }

  describe("session creation", function () {
    it("creates a session and emits SessionCreated", async function () {
      const { warikan, organizer } = await loadFixture(deployFixture);
      const deadline = (await time.latest()) + ONE_DAY;
      await expect(warikan.connect(organizer).createSession(GOAL, SHARE, deadline, "Team dinner"))
        .to.emit(warikan, "SessionCreated")
        .withArgs(0n, organizer.address, GOAL, SHARE, deadline, "Team dinner");

      const session = await warikan.getSession(0n);
      expect(session.organizer).to.equal(organizer.address);
      expect(session.goalAmount).to.equal(GOAL);
      expect(session.perPersonAmount).to.equal(SHARE);
      expect(session.collected).to.equal(0n);
      expect(session.contributorCount).to.equal(0n);
    });

    it("rejects invalid parameters", async function () {
      const { warikan, organizer } = await loadFixture(deployFixture);
      const deadline = (await time.latest()) + ONE_DAY;
      await expect(warikan.connect(organizer).createSession(0n, SHARE, deadline, "x")).to.be.revertedWithCustomError(
        warikan,
        "InvalidGoalAmount"
      );
      await expect(warikan.connect(organizer).createSession(GOAL, 0n, deadline, "x")).to.be.revertedWithCustomError(
        warikan,
        "InvalidPerPersonAmount"
      );
      await expect(
        warikan.connect(organizer).createSession(GOAL, GOAL + 1n, deadline, "x")
      ).to.be.revertedWithCustomError(warikan, "InvalidPerPersonAmount");
      await expect(
        warikan.connect(organizer).createSession(GOAL, SHARE, await time.latest(), "x")
      ).to.be.revertedWithCustomError(warikan, "InvalidDeadline");
    });

    it("reverts for unknown sessions", async function () {
      const { warikan } = await loadFixture(deployFixture);
      await expect(warikan.getSession(99n)).to.be.revertedWithCustomError(warikan, "SessionNotFound");
    });
  });

  describe("gasless payment (payWithAuthorization)", function () {
    it("accepts a signed share submitted by a relayer and updates progress", async function () {
      const { token, warikan, organizer, alice, relayer } = await loadFixture(deployFixture);
      const { sessionId } = await createSession(warikan, organizer);

      const aliceBefore = await token.balanceOf(alice.address);
      await expect(payGasless(token, warikan, alice, relayer, sessionId))
        .to.emit(warikan, "ContributionReceived")
        .withArgs(sessionId, alice.address, SHARE, SHARE);

      expect(await token.balanceOf(alice.address)).to.equal(aliceBefore - SHARE);
      expect(await token.balanceOf(await warikan.getAddress())).to.equal(SHARE);
      expect(await warikan.hasContributed(sessionId, alice.address)).to.equal(true);

      const progress = await warikan.getProgress(sessionId);
      expect(progress.collected).to.equal(SHARE);
      expect(progress.contributorCount).to.equal(1n);
      expect(progress.funded).to.equal(false);
      expect(progress.refundsOpen).to.equal(false);
    });

    it("rejects a wrong amount", async function () {
      const { token, warikan, organizer, alice, relayer } = await loadFixture(deployFixture);
      const { sessionId } = await createSession(warikan, organizer);
      const auth = await signReceive(token, warikan, alice, sessionId, SHARE - 1n);
      await expect(
        warikan
          .connect(relayer)
          .payWithAuthorization(sessionId, auth.from, auth.value, auth.validAfter, auth.validBefore, auth.nonce, auth.v, auth.r, auth.s)
      ).to.be.revertedWithCustomError(warikan, "WrongAmount");
    });

    it("rejects a second share from the same payer", async function () {
      const { token, warikan, organizer, alice, relayer } = await loadFixture(deployFixture);
      const { sessionId } = await createSession(warikan, organizer);
      await payGasless(token, warikan, alice, relayer, sessionId);
      await expect(payGasless(token, warikan, alice, relayer, sessionId)).to.be.revertedWithCustomError(
        warikan,
        "AlreadyContributed"
      );
    });

    it("rejects a signature whose nonce is not bound to the session and payer", async function () {
      const { token, warikan, organizer, alice, relayer } = await loadFixture(deployFixture);
      const { sessionId } = await createSession(warikan, organizer);
      const randomNonce = ethers.hexlify(ethers.randomBytes(32));
      const auth = await signReceive(token, warikan, alice, sessionId, SHARE, { nonce: randomNonce });
      await expect(
        warikan
          .connect(relayer)
          .payWithAuthorization(sessionId, auth.from, auth.value, auth.validAfter, auth.validBefore, auth.nonce, auth.v, auth.r, auth.s)
      ).to.be.revertedWithCustomError(warikan, "InvalidAuthorizationNonce");
    });

    it("cannot replay a signature into a different session", async function () {
      const { token, warikan, organizer, alice, relayer } = await loadFixture(deployFixture);
      const { sessionId } = await createSession(warikan, organizer);
      // Second session by the same organizer.
      const deadline = (await time.latest()) + ONE_DAY;
      await warikan.connect(organizer).createSession(GOAL, SHARE, deadline, "Second");
      const auth = await signReceive(token, warikan, alice, sessionId);
      await expect(
        warikan
          .connect(relayer)
          .payWithAuthorization(1n, auth.from, auth.value, auth.validAfter, auth.validBefore, auth.nonce, auth.v, auth.r, auth.s)
      ).to.be.revertedWithCustomError(warikan, "InvalidAuthorizationNonce");
    });

    it("rejects an expired authorization", async function () {
      const { token, warikan, organizer, alice, relayer } = await loadFixture(deployFixture);
      const { sessionId } = await createSession(warikan, organizer);
      const auth = await signReceive(token, warikan, alice, sessionId, SHARE, {
        validBefore: (await time.latest()) - 10,
      });
      await expect(
        warikan
          .connect(relayer)
          .payWithAuthorization(sessionId, auth.from, auth.value, auth.validAfter, auth.validBefore, auth.nonce, auth.v, auth.r, auth.s)
      ).to.be.revertedWithCustomError(token, "AuthorizationExpired");
    });

    it("rejects payments after the deadline", async function () {
      const { token, warikan, organizer, alice, relayer } = await loadFixture(deployFixture);
      const { sessionId, deadline } = await createSession(warikan, organizer, 3600);
      await time.increaseTo(deadline + 1);
      await expect(payGasless(token, warikan, alice, relayer, sessionId)).to.be.revertedWithCustomError(
        warikan,
        "SessionClosed"
      );
    });
  });

  describe("standard payment (pay)", function () {
    it("accepts a share via approve + pay", async function () {
      const { token, warikan, organizer, alice } = await loadFixture(deployFixture);
      const { sessionId } = await createSession(warikan, organizer);
      await token.connect(alice).approve(await warikan.getAddress(), SHARE);
      await expect(warikan.connect(alice).pay(sessionId))
        .to.emit(warikan, "ContributionReceived")
        .withArgs(sessionId, alice.address, SHARE, SHARE);
      expect(await warikan.contributions(sessionId, alice.address)).to.equal(SHARE);
    });
  });

  describe("funding and withdrawal", function () {
    it("emits SessionFunded at the goal and lets the organizer withdraw", async function () {
      const { token, warikan, organizer, alice, bob, carol, relayer } = await loadFixture(deployFixture);
      const { sessionId } = await createSession(warikan, organizer);
      await payGasless(token, warikan, alice, relayer, sessionId);
      await payGasless(token, warikan, bob, relayer, sessionId);
      await expect(payGasless(token, warikan, carol, relayer, sessionId)).to.emit(warikan, "SessionFunded").withArgs(sessionId, GOAL);

      const organizerBefore = await token.balanceOf(organizer.address);
      await expect(warikan.connect(organizer).withdraw(sessionId))
        .to.emit(warikan, "Withdrawn")
        .withArgs(sessionId, organizer.address, GOAL);
      expect(await token.balanceOf(organizer.address)).to.equal(organizerBefore + GOAL);
      expect(await token.balanceOf(await warikan.getAddress())).to.equal(0n);
    });

    it("rejects payments once funded", async function () {
      const { token, warikan, organizer, alice, bob, carol, stranger, relayer } = await loadFixture(deployFixture);
      const { sessionId } = await createSession(warikan, organizer);
      await payGasless(token, warikan, alice, relayer, sessionId);
      await payGasless(token, warikan, bob, relayer, sessionId);
      await payGasless(token, warikan, carol, relayer, sessionId);
      await expect(payGasless(token, warikan, stranger, relayer, sessionId)).to.be.revertedWithCustomError(
        warikan,
        "SessionAlreadyFunded"
      );
    });

    it("only the organizer can withdraw, and only once", async function () {
      const { token, warikan, organizer, alice, bob, carol, relayer } = await loadFixture(deployFixture);
      const { sessionId } = await createSession(warikan, organizer);
      await expect(warikan.connect(organizer).withdraw(sessionId)).to.be.revertedWithCustomError(warikan, "GoalNotReached");
      await payGasless(token, warikan, alice, relayer, sessionId);
      await payGasless(token, warikan, bob, relayer, sessionId);
      await payGasless(token, warikan, carol, relayer, sessionId);
      await expect(warikan.connect(alice).withdraw(sessionId)).to.be.revertedWithCustomError(warikan, "NotOrganizer");
      await warikan.connect(organizer).withdraw(sessionId);
      await expect(warikan.connect(organizer).withdraw(sessionId)).to.be.revertedWithCustomError(warikan, "AlreadyWithdrawn");
    });
  });

  describe("refunds", function () {
    it("lets contributors pull refunds after the deadline passes under the goal", async function () {
      const { token, warikan, organizer, alice, bob, relayer } = await loadFixture(deployFixture);
      const { sessionId, deadline } = await createSession(warikan, organizer, 3600);
      await payGasless(token, warikan, alice, relayer, sessionId);
      await payGasless(token, warikan, bob, relayer, sessionId);

      await expect(warikan.connect(alice).refund(sessionId)).to.be.revertedWithCustomError(warikan, "RefundsNotOpen");

      await time.increaseTo(deadline + 1);
      expect(await warikan.refundableAmount(sessionId, alice.address)).to.equal(SHARE);

      const aliceBefore = await token.balanceOf(alice.address);
      await expect(warikan.connect(alice).refund(sessionId))
        .to.emit(warikan, "RefundIssued")
        .withArgs(sessionId, alice.address, SHARE, alice.address);
      expect(await token.balanceOf(alice.address)).to.equal(aliceBefore + SHARE);
      expect(await warikan.refundableAmount(sessionId, alice.address)).to.equal(0n);

      await expect(warikan.connect(alice).refund(sessionId)).to.be.revertedWithCustomError(warikan, "AlreadyRefunded");
      await expect(warikan.connect(organizer).refund(sessionId)).to.be.revertedWithCustomError(warikan, "NothingToRefund");
    });

    it("opens refunds immediately when the organizer cancels", async function () {
      const { token, warikan, organizer, alice, relayer } = await loadFixture(deployFixture);
      const { sessionId } = await createSession(warikan, organizer);
      await payGasless(token, warikan, alice, relayer, sessionId);

      await expect(warikan.connect(alice).cancelSession(sessionId)).to.be.revertedWithCustomError(warikan, "NotOrganizer");
      await expect(warikan.connect(organizer).cancelSession(sessionId)).to.emit(warikan, "SessionCancelled").withArgs(sessionId);

      const aliceBefore = await token.balanceOf(alice.address);
      await warikan.connect(alice).refund(sessionId);
      expect(await token.balanceOf(alice.address)).to.equal(aliceBefore + SHARE);
    });

    it("cannot cancel a funded session", async function () {
      const { token, warikan, organizer, alice, bob, carol, relayer } = await loadFixture(deployFixture);
      const { sessionId } = await createSession(warikan, organizer);
      await payGasless(token, warikan, alice, relayer, sessionId);
      await payGasless(token, warikan, bob, relayer, sessionId);
      await payGasless(token, warikan, carol, relayer, sessionId);
      await expect(warikan.connect(organizer).cancelSession(sessionId)).to.be.revertedWithCustomError(
        warikan,
        "SessionAlreadyFunded"
      );
    });
  });

  describe("agent session keys", function () {
    it("lets the agent push refunds after expiry, within the cap", async function () {
      const { token, warikan, organizer, alice, bob, agent, relayer } = await loadFixture(deployFixture);
      const { sessionId, deadline } = await createSession(warikan, organizer, 3600);
      await payGasless(token, warikan, alice, relayer, sessionId);
      await payGasless(token, warikan, bob, relayer, sessionId);

      const keyExpiry = deadline + ONE_DAY;
      await expect(warikan.connect(organizer).grantAgentKey(sessionId, agent.address, 2n * SHARE, keyExpiry))
        .to.emit(warikan, "AgentKeyGranted")
        .withArgs(sessionId, agent.address, 2n * SHARE, keyExpiry);

      // Refunds are not open before the deadline, even for the agent.
      await expect(warikan.connect(agent).agentRefund(sessionId, alice.address)).to.be.revertedWithCustomError(
        warikan,
        "RefundsNotOpen"
      );

      await time.increaseTo(deadline + 1);
      const aliceBefore = await token.balanceOf(alice.address);
      await expect(warikan.connect(agent).agentRefund(sessionId, alice.address))
        .to.emit(warikan, "RefundIssued")
        .withArgs(sessionId, alice.address, SHARE, agent.address);
      expect(await token.balanceOf(alice.address)).to.equal(aliceBefore + SHARE);

      const key = await warikan.getAgentKey(sessionId, agent.address);
      expect(key.refundedTotal).to.equal(SHARE);
      expect(key.active).to.equal(true);
    });

    it("enforces the cumulative cap on single refunds", async function () {
      const { token, warikan, organizer, alice, bob, agent, relayer } = await loadFixture(deployFixture);
      const { sessionId, deadline } = await createSession(warikan, organizer, 3600);
      await payGasless(token, warikan, alice, relayer, sessionId);
      await payGasless(token, warikan, bob, relayer, sessionId);
      // Cap covers only one of the two shares.
      await warikan.connect(organizer).grantAgentKey(sessionId, agent.address, SHARE, deadline + ONE_DAY);
      await time.increaseTo(deadline + 1);

      await warikan.connect(agent).agentRefund(sessionId, alice.address);
      await expect(warikan.connect(agent).agentRefund(sessionId, bob.address)).to.be.revertedWithCustomError(
        warikan,
        "AgentCapExceeded"
      );
      // Bob can still pull his own refund; the cap binds the agent, not him.
      await warikan.connect(bob).refund(sessionId);
    });

    it("batch refund processes up to the cap and skips settled payers", async function () {
      const { token, warikan, organizer, alice, bob, carol, agent, relayer } = await loadFixture(deployFixture);
      // Goal of 4 shares so 3 contributions still fail.
      const deadline = (await time.latest()) + 3600;
      await warikan.connect(organizer).createSession(4n * SHARE, SHARE, deadline, "Trip");
      const sessionId = 0n;
      await payGasless(token, warikan, alice, relayer, sessionId);
      await payGasless(token, warikan, bob, relayer, sessionId);
      await payGasless(token, warikan, carol, relayer, sessionId);
      // Cap covers two shares.
      await warikan.connect(organizer).grantAgentKey(sessionId, agent.address, 2n * SHARE, deadline + ONE_DAY);
      await time.increaseTo(deadline + 1);

      // Alice already pulled her own refund; the batch must skip her.
      await warikan.connect(alice).refund(sessionId);

      const bobBefore = await token.balanceOf(bob.address);
      const carolBefore = await token.balanceOf(carol.address);
      await expect(warikan.connect(agent).agentRefundBatch(sessionId, [alice.address, bob.address, carol.address]))
        .to.emit(warikan, "AgentBatchRefund")
        .withArgs(sessionId, agent.address, 2n, 2n * SHARE);
      expect(await token.balanceOf(bob.address)).to.equal(bobBefore + SHARE);
      expect(await token.balanceOf(carol.address)).to.equal(carolBefore + SHARE);

      const key = await warikan.getAgentKey(sessionId, agent.address);
      expect(key.refundedTotal).to.equal(2n * SHARE);
    });

    it("rejects expired, revoked and missing keys", async function () {
      const { token, warikan, organizer, alice, agent, stranger, relayer } = await loadFixture(deployFixture);
      const { sessionId, deadline } = await createSession(warikan, organizer, 3600);
      await payGasless(token, warikan, alice, relayer, sessionId);

      await expect(warikan.connect(stranger).agentRefund(sessionId, alice.address)).to.be.revertedWithCustomError(
        warikan,
        "AgentKeyNotActive"
      );

      await warikan.connect(organizer).grantAgentKey(sessionId, agent.address, SHARE, deadline + 600);
      await time.increaseTo(deadline + 601);
      await expect(warikan.connect(agent).agentRefund(sessionId, alice.address)).to.be.revertedWithCustomError(
        warikan,
        "AgentKeyExpired"
      );

      await warikan.connect(organizer).grantAgentKey(sessionId, agent.address, SHARE, deadline + ONE_DAY);
      await warikan.connect(organizer).revokeAgentKey(sessionId, agent.address);
      await expect(warikan.connect(agent).agentRefund(sessionId, alice.address)).to.be.revertedWithCustomError(
        warikan,
        "AgentKeyNotActive"
      );
    });

    it("only the organizer can grant or revoke keys, and keys cannot withdraw", async function () {
      const { token, warikan, organizer, alice, bob, carol, agent, relayer } = await loadFixture(deployFixture);
      const { sessionId, deadline } = await createSession(warikan, organizer);
      await expect(
        warikan.connect(alice).grantAgentKey(sessionId, agent.address, SHARE, deadline + ONE_DAY)
      ).to.be.revertedWithCustomError(warikan, "NotOrganizer");
      await expect(
        warikan.connect(organizer).grantAgentKey(sessionId, ethers.ZeroAddress, SHARE, deadline + ONE_DAY)
      ).to.be.revertedWithCustomError(warikan, "InvalidAgentKey");
      await expect(
        warikan.connect(organizer).grantAgentKey(sessionId, agent.address, 0n, deadline + ONE_DAY)
      ).to.be.revertedWithCustomError(warikan, "InvalidAgentKey");

      await warikan.connect(organizer).grantAgentKey(sessionId, agent.address, GOAL, deadline + ONE_DAY);
      await payGasless(token, warikan, alice, relayer, sessionId);
      await payGasless(token, warikan, bob, relayer, sessionId);
      await payGasless(token, warikan, carol, relayer, sessionId);
      // Even with a key, the agent has no path to the collected funds.
      await expect(warikan.connect(agent).withdraw(sessionId)).to.be.revertedWithCustomError(warikan, "NotOrganizer");
    });
  });

  describe("MockUSD8 fidelity", function () {
    it("exposes the tUSD8 EIP-712 domain (name tUSD8, version 2)", async function () {
      const { token } = await loadFixture(deployFixture);
      const chainId = (await ethers.provider.getNetwork()).chainId;
      const expected = ethers.TypedDataEncoder.hashDomain({
        name: "tUSD8",
        version: "2",
        chainId,
        verifyingContract: await token.getAddress(),
      });
      expect(await token.DOMAIN_SEPARATOR()).to.equal(expected);
      expect(await token.decimals()).to.equal(6n);
    });

    it("supports EIP-2612 permit under the same domain", async function () {
      const { token, alice, bob } = await loadFixture(deployFixture);
      const chainId = (await ethers.provider.getNetwork()).chainId;
      const deadline = (await time.latest()) + 3600;
      const signature = await alice.signTypedData(
        { name: "tUSD8", version: "2", chainId, verifyingContract: await token.getAddress() },
        {
          Permit: [
            { name: "owner", type: "address" },
            { name: "spender", type: "address" },
            { name: "value", type: "uint256" },
            { name: "nonce", type: "uint256" },
            { name: "deadline", type: "uint256" },
          ],
        },
        { owner: alice.address, spender: bob.address, value: SHARE, nonce: 0n, deadline }
      );
      const { v, r, s } = ethers.Signature.from(signature);
      await token.permit(alice.address, bob.address, SHARE, deadline, v, r, s);
      expect(await token.allowance(alice.address, bob.address)).to.equal(SHARE);
    });
  });
});
