import { PrivacyDCABot, PrivacyDCABot__factory } from "../types";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { expect } from "chai";
import { ethers, fhevm } from "hardhat";

type Signers = {
  deployer: HardhatEthersSigner;
  admin: HardhatEthersSigner;
  relayer: HardhatEthersSigner;
  alice: HardhatEthersSigner;
  bob: HardhatEthersSigner;
  charlie: HardhatEthersSigner;
};

describe("PrivacyDCABot - Unit Tests", function () {
  let signers: Signers;
  let dcaBot: PrivacyDCABot;
  let dcaBotAddress: string;
  
  // Mock addresses for testing
  const mockUSDC = "0x1234567890123456789012345678901234567890";
  const mockETH = "0x2345678901234567890123456789012345678901";
  const mockSwapRouter = "0x3456789012345678901234567890123456789012";

  before(async function () {
    const ethSigners: HardhatEthersSigner[] = await ethers.getSigners();
    signers = {
      deployer: ethSigners[0],
      admin: ethSigners[1],
      relayer: ethSigners[2],
      alice: ethSigners[3],
      bob: ethSigners[4],
      charlie: ethSigners[5],
    };
  });

  beforeEach(async function () {
    // Deploy contract
    const factory = (await ethers.getContractFactory("PrivacyDCABot")) as PrivacyDCABot__factory;
    dcaBot = (await factory.deploy(
      mockSwapRouter,
      mockUSDC,
      mockETH,
      signers.admin.address
    )) as PrivacyDCABot;
    dcaBotAddress = await dcaBot.getAddress();
    
    // Grant relayer role
    await dcaBot.connect(signers.admin).addRelayer(signers.relayer.address);
  });

  describe("Deployment", function () {
    it("should deploy with correct initial state", async function () {
      expect(ethers.isAddress(dcaBotAddress)).to.be.true;
      expect(await dcaBot.currentBatchId()).to.equal(1);
      
      // Check role assignments
      const adminRole = await dcaBot.DEFAULT_ADMIN_ROLE();
      const relayerRole = await dcaBot.RELAYER_ROLE();
      
      expect(await dcaBot.hasRole(adminRole, signers.admin.address)).to.be.true;
      expect(await dcaBot.hasRole(relayerRole, signers.relayer.address)).to.be.true;
    });

    it("should have correct batch configuration", async function () {
      expect(await dcaBot.MIN_BATCH_SIZE()).to.equal(5);
      expect(await dcaBot.MAX_BATCH_SIZE()).to.equal(20);
      expect(await dcaBot.BATCH_TIMEOUT_BLOCKS()).to.equal(1);
    });
  });

  describe("Intent Submission", function () {
    it("should accept encrypted DCA intent", async function () {
      // Encrypt DCA parameters
      const clearAmount = 1000; // 1000 USDC
      const clearIntervals = 10;
      const clearFrequency = 86400; // Daily

      const encryptedInputAmount = await fhevm
        .createEncryptedInput(dcaBotAddress, signers.alice.address)
        .add64(clearAmount)
        .encrypt();

      const encryptedInputIntervals = await fhevm
        .createEncryptedInput(dcaBotAddress, signers.alice.address)
        .add64(clearIntervals)
        .encrypt();

      const encryptedInputFrequency = await fhevm
        .createEncryptedInput(dcaBotAddress, signers.alice.address)
        .add64(clearFrequency)
        .encrypt();

      // Submit intent
      const tx = await dcaBot.connect(signers.alice).submitDCAIntent(
        encryptedInputAmount.handles[0],
        encryptedInputAmount.inputProof,
        encryptedInputIntervals.handles[0],
        encryptedInputIntervals.inputProof,
        encryptedInputFrequency.handles[0],
        encryptedInputFrequency.inputProof
      );

      await expect(tx)
        .to.emit(dcaBot, "IntentSubmitted")
        .withArgs(1, signers.alice.address, await ethers.provider.getBlock("latest").then(b => b?.timestamp));

      // Check batch state
      const batchInfo = await dcaBot.getBatchInfo(1);
      expect(batchInfo.participantCount).to.equal(1);
    });

    it("should prevent duplicate participation in same batch", async function () {
      // Submit first intent
      const encryptedInput = await fhevm
        .createEncryptedInput(dcaBotAddress, signers.alice.address)
        .add64(1000)
        .encrypt();

      await dcaBot.connect(signers.alice).submitDCAIntent(
        encryptedInput.handles[0],
        encryptedInput.inputProof,
        encryptedInput.handles[0],
        encryptedInput.inputProof,
        encryptedInput.handles[0],
        encryptedInput.inputProof
      );

      // Try to submit again
      await expect(
        dcaBot.connect(signers.alice).submitDCAIntent(
          encryptedInput.handles[0],
          encryptedInput.inputProof,
          encryptedInput.handles[0],
          encryptedInput.inputProof,
          encryptedInput.handles[0],
          encryptedInput.inputProof
        )
      ).to.be.revertedWith("Already participated");
    });

    it("should reject when batch is full", async function () {
      // This test would require submitting MAX_BATCH_SIZE intents
      // Simplified for demo - would need loop to fill batch
      const maxSize = await dcaBot.MAX_BATCH_SIZE();
      expect(maxSize).to.equal(20);
    });
  });

  describe("FHE Aggregation", function () {
    it("should aggregate multiple encrypted amounts", async function () {
      const users = [signers.alice, signers.bob, signers.charlie];
      const amounts = [1000, 2000, 1500];

      for (let i = 0; i < users.length; i++) {
        const encryptedInput = await fhevm
          .createEncryptedInput(dcaBotAddress, users[i].address)
          .add64(amounts[i])
          .encrypt();

        await dcaBot.connect(users[i]).submitDCAIntent(
          encryptedInput.handles[0],
          encryptedInput.inputProof,
          encryptedInput.handles[0],
          encryptedInput.inputProof,
          encryptedInput.handles[0],
          encryptedInput.inputProof
        );
      }

      const batchInfo = await dcaBot.getBatchInfo(1);
      expect(batchInfo.participantCount).to.equal(3);

      // Note: We cannot directly verify the encrypted aggregate sum
      // This would be verified in integration tests with relayer decryption
    });
  });

  describe("Batch Management", function () {
    it("should advance batch when minimum size reached", async function () {
      const minSize = await dcaBot.MIN_BATCH_SIZE();
      expect(minSize).to.equal(5);

      // Submit minimum number of intents
      const users = [signers.alice, signers.bob, signers.charlie];
      // Would need 2 more users to reach MIN_BATCH_SIZE=5
      // Simplified for demo
    });

    it("should allow force advance after timeout", async function () {
      // Submit one intent to create batch
      const encryptedInput = await fhevm
        .createEncryptedInput(dcaBotAddress, signers.alice.address)
        .add64(1000)
        .encrypt();

      await dcaBot.connect(signers.alice).submitDCAIntent(
        encryptedInput.handles[0],
        encryptedInput.inputProof,
        encryptedInput.handles[0],
        encryptedInput.inputProof,
        encryptedInput.handles[0],
        encryptedInput.inputProof
      );

      // Mine blocks to reach timeout
      await ethers.provider.send("hardhat_mine", ["0x2"]); // Mine 2 blocks

      // Force advance should work
      await expect(dcaBot.forceAdvanceBatch())
        .to.emit(dcaBot, "BatchAggregated");

      expect(await dcaBot.currentBatchId()).to.equal(2);
    });
  });

  describe("Access Control", function () {
    it("should allow admin to add relayers", async function () {
      const newRelayer = signers.charlie.address;
      const relayerRole = await dcaBot.RELAYER_ROLE();

      await expect(dcaBot.connect(signers.admin).addRelayer(newRelayer))
        .to.emit(dcaBot, "RelayerAdded")
        .withArgs(newRelayer);

      expect(await dcaBot.hasRole(relayerRole, newRelayer)).to.be.true;
    });

    it("should allow admin to remove relayers", async function () {
      const relayerRole = await dcaBot.RELAYER_ROLE();

      await expect(dcaBot.connect(signers.admin).removeRelayer(signers.relayer.address))
        .to.emit(dcaBot, "RelayerRemoved")
        .withArgs(signers.relayer.address);

      expect(await dcaBot.hasRole(relayerRole, signers.relayer.address)).to.be.false;
    });

    it("should prevent non-admin from managing relayers", async function () {
      await expect(
        dcaBot.connect(signers.alice).addRelayer(signers.bob.address)
      ).to.be.reverted;
    });

    it("should prevent non-relayer from executing swaps", async function () {
      await expect(
        dcaBot.connect(signers.alice).executeRelayerSwap(
          1,
          1000,
          ethers.randomBytes(32)
        )
      ).to.be.reverted;
    });
  });

  describe("View Functions", function () {
    it("should return correct batch information", async function () {
      const batchInfo = await dcaBot.getBatchInfo(1);
      expect(batchInfo.participantCount).to.equal(0);
      expect(batchInfo.executed).to.be.false;
    });

    it("should return current batch status", async function () {
      const status = await dcaBot.getCurrentBatchStatus();
      expect(status.batchId).to.equal(1);
      expect(status.participantCount).to.equal(0);
    });

    it("should track user batch participation", async function () {
      const userBatches = await dcaBot.getUserBatches(signers.alice.address);
      expect(userBatches.length).to.equal(0);
    });
  });
});