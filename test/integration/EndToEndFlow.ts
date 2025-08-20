import { PrivacyDCABot, PrivacyDCABot__factory } from "../types";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { expect } from "chai";
import { ethers, fhevm } from "hardhat";

describe("PrivacyDCABot - Integration Tests", function () {
  let signers: any;
  let dcaBot: PrivacyDCABot;
  let dcaBotAddress: string;

  // Mock token contracts (would be actual ERC20s in full integration)
  let mockUSDC: any;
  let mockETH: any;
  let mockSwapRouter: any;

  beforeEach(async function () {
    const ethSigners: HardhatEthersSigner[] = await ethers.getSigners();
    signers = {
      deployer: ethSigners[0],
      admin: ethSigners[1],
      relayer: ethSigners[2],
      alice: ethSigners[3],
      bob: ethSigners[4],
      charlie: ethSigners[5],
      david: ethSigners[6],
      eve: ethSigners[7],
    };

    // Deploy mock contracts (simplified for demo)
    const MockERC20 = await ethers.getContractFactory("MockERC20");
    mockUSDC = await MockERC20.deploy("USDC", "USDC", 6);
    mockETH = await MockERC20.deploy("ETH", "ETH", 18);
    
    const MockSwapRouter = await ethers.getContractFactory("MockSwapRouter");
    mockSwapRouter = await MockSwapRouter.deploy();

    // Deploy main contract
    const factory = (await ethers.getContractFactory("PrivacyDCABot")) as PrivacyDCABot__factory;
    dcaBot = (await factory.deploy(
      await mockSwapRouter.getAddress(),
      await mockUSDC.getAddress(),
      await mockETH.getAddress(),
      signers.admin.address
    )) as PrivacyDCABot;
    dcaBotAddress = await dcaBot.getAddress();
    
    // Setup roles and initial balances
    await dcaBot.connect(signers.admin).addRelayer(signers.relayer.address);
    
    // Give users USDC for testing
    const userBalance = ethers.parseUnits("10000", 6); // 10,000 USDC
    for (const user of [signers.alice, signers.bob, signers.charlie, signers.david, signers.eve]) {
      await mockUSDC.mint(user.address, userBalance);
      await mockUSDC.connect(user).approve(dcaBotAddress, userBalance);
    }
    
    // Setup mock swap router with ETH
    await mockETH.mint(await mockSwapRouter.getAddress(), ethers.parseEther("1000"));
  });

  describe("End-to-End DCA Flow", function () {
    it("should execute complete DCA batch with 5 users", async function () {
      const users = [signers.alice, signers.bob, signers.charlie, signers.david, signers.eve];
      const amounts = [1000, 2000, 1500, 3000, 2500]; // USDC amounts
      const totalExpected = amounts.reduce((sum, amount) => sum + amount, 0);

      // Phase 1: Users submit encrypted intents
      for (let i = 0; i < users.length; i++) {
        const encryptedAmount = await fhevm
          .createEncryptedInput(dcaBotAddress, users[i].address)
          .add64(amounts[i])
          .encrypt();

        const encryptedIntervals = await fhevm
          .createEncryptedInput(dcaBotAddress, users[i].address)
          .add64(10) // 10 intervals
          .encrypt();

        const encryptedFrequency = await fhevm
          .createEncryptedInput(dcaBotAddress, users[i].address)
          .add64(86400) // Daily
          .encrypt();

        const tx = await dcaBot.connect(users[i]).submitDCAIntent(
          encryptedAmount.handles[0],
          encryptedAmount.inputProof,
          encryptedIntervals.handles[0],
          encryptedIntervals.inputProof,
          encryptedFrequency.handles[0],
          encryptedFrequency.inputProof
        );

        await expect(tx)
          .to.emit(dcaBot, "IntentSubmitted")
          .withArgs(1, users[i].address, await ethers.provider.getBlock("latest").then(b => b?.timestamp));
      }

      // Verify batch auto-advanced (MIN_BATCH_SIZE reached)
      expect(await dcaBot.currentBatchId()).to.equal(2);
      
      const batchInfo = await dcaBot.getBatchInfo(1);
      expect(batchInfo.participantCount).to.equal(5);
      expect(batchInfo.executed).to.be.false;

      // Phase 2: Relayer executes batch
      const teeProof = ethers.randomBytes(64); // Mock TEE proof
      
      await expect(
        dcaBot.connect(signers.relayer).executeRelayerSwap(
          1,
          totalExpected,
          teeProof
        )
      ).to.emit(dcaBot, "BatchExecuted")
        .withArgs(1, totalExpected, ethers.parseEther("10"), signers.relayer.address);

      // Phase 3: Verify execution results
      const finalBatchInfo = await dcaBot.getBatchInfo(1);
      expect(finalBatchInfo.executed).to.be.true;
      expect(finalBatchInfo.ethReceived).to.equal(ethers.parseEther("10"));

      // Phase 4: Verify users received ETH
      for (const user of users) {
        const ethBalance = await dcaBot.getUserETHBalance(1, user.address);
        expect(ethBalance).to.equal(ethers.parseEther("2")); // Equal distribution
      }
    });

    it("should handle partial batch with timeout", async function () {
      // Submit only 2 intents (below MIN_BATCH_SIZE)
      const users = [signers.alice, signers.bob];
      
      for (const user of users) {
        const encryptedInput = await fhevm
          .createEncryptedInput(dcaBotAddress, user.address)
          .add64(1000)
          .encrypt();

        await dcaBot.connect(user).submitDCAIntent(
          encryptedInput.handles[0],
          encryptedInput.inputProof,
          encryptedInput.handles[0],
          encryptedInput.inputProof,
          encryptedInput.handles[0],
          encryptedInput.inputProof
        );
      }

      // Batch should not auto-advance
      expect(await dcaBot.currentBatchId()).to.equal(1);

      // Mine blocks to trigger timeout
      await ethers.provider.send("hardhat_mine", ["0x2"]);

      // Force advance batch
      await expect(dcaBot.forceAdvanceBatch())
        .to.emit(dcaBot, "BatchAggregated")
        .withArgs(1, 2, await ethers.provider.getBlock("latest").then(b => b?.timestamp));

      expect(await dcaBot.currentBatchId()).to.equal(2);

      // Relayer can execute partial batch
      await expect(
        dcaBot.connect(signers.relayer).executeRelayerSwap(
          1,
          2000, // Total of both users
          ethers.randomBytes(32)
        )
      ).to.emit(dcaBot, "BatchExecuted");
    });
  });

  describe("Multi-Batch Scenarios", function () {
    it("should handle multiple sequential batches", async function () {
      const users = [signers.alice, signers.bob, signers.charlie, signers.david, signers.eve];
      
      // Execute first batch
      for (const user of users) {
        const encryptedInput = await fhevm
          .createEncryptedInput(dcaBotAddress, user.address)
          .add64(1000)
          .encrypt();

        await dcaBot.connect(user).submitDCAIntent(
          encryptedInput.handles[0],
          encryptedInput.inputProof,
          encryptedInput.handles[0],
          encryptedInput.inputProof,
          encryptedInput.handles[0],
          encryptedInput.inputProof
        );
      }

      expect(await dcaBot.currentBatchId()).to.equal(2);

      // Execute second batch with same users
      for (const user of users) {
        const encryptedInput = await fhevm
          .createEncryptedInput(dcaBotAddress, user.address)
          .add64(2000)
          .encrypt();

        await dcaBot.connect(user).submitDCAIntent(
          encryptedInput.handles[0],
          encryptedInput.inputProof,
          encryptedInput.handles[0],
          encryptedInput.inputProof,
          encryptedInput.handles[0],
          encryptedInput.inputProof
        );
      }

      expect(await dcaBot.currentBatchId()).to.equal(3);

      // Execute both batches
      await dcaBot.connect(signers.relayer).executeRelayerSwap(1, 5000, ethers.randomBytes(32));
      await dcaBot.connect(signers.relayer).executeRelayerSwap(2, 10000, ethers.randomBytes(32));

      // Verify both batches executed
      expect((await dcaBot.getBatchInfo(1)).executed).to.be.true;
      expect((await dcaBot.getBatchInfo(2)).executed).to.be.true;

      // Verify user participation history
      const aliceBatches = await dcaBot.getUserBatches(signers.alice.address);
      expect(aliceBatches).to.deep.equal([1n, 2n]);
    });
  });

  describe("Error Handling", function () {
    it("should revert on invalid TEE proof", async function () {
      // Submit valid intent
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

      // Force advance to make batch ready
      await ethers.provider.send("hardhat_mine", ["0x2"]);
      await dcaBot.forceAdvanceBatch();

      // Try to execute with invalid proof (empty bytes)
      await expect(
        dcaBot.connect(signers.relayer).executeRelayerSwap(1, 1000, "0x")
      ).to.be.revertedWith("Invalid TEE proof");
    });

    it("should prevent double execution", async function () {
      const users = [signers.alice, signers.bob, signers.charlie, signers.david, signers.eve];
      
      // Submit intents
      for (const user of users) {
        const encryptedInput = await fhevm
          .createEncryptedInput(dcaBotAddress, user.address)
          .add64(1000)
          .encrypt();

        await dcaBot.connect(user).submitDCAIntent(
          encryptedInput.handles[0],
          encryptedInput.inputProof,
          encryptedInput.handles[0],
          encryptedInput.inputProof,
          encryptedInput.handles[0],
          encryptedInput.inputProof
        );
      }

      // Execute once
      await dcaBot.connect(signers.relayer).executeRelayerSwap(
        1, 
        5000, 
        ethers.randomBytes(32)
      );

      // Try to execute again
      await expect(
        dcaBot.connect(signers.relayer).executeRelayerSwap(
          1,
          5000,
          ethers.randomBytes(32)
        )
      ).to.be.revertedWith("Batch already executed");
    });

    it("should handle insufficient USDC allowance", async function () {
      // Remove allowance for one user
      await mockUSDC.connect(signers.alice).approve(dcaBotAddress, 0);

      const users = [signers.alice, signers.bob, signers.charlie, signers.david, signers.eve];
      
      for (const user of users) {
        const encryptedInput = await fhevm
          .createEncryptedInput(dcaBotAddress, user.address)
          .add64(1000)
          .encrypt();

        await dcaBot.connect(user).submitDCAIntent(
          encryptedInput.handles[0],
          encryptedInput.inputProof,
          encryptedInput.handles[0],
          encryptedInput.inputProof,
          encryptedInput.handles[0],
          encryptedInput.inputProof
        );
      }

      // Execution should fail due to insufficient allowance
      await expect(
        dcaBot.connect(signers.relayer).executeRelayerSwap(
          1,
          5000,
          ethers.randomBytes(32)
        )
      ).to.be.revertedWith("USDC transfer failed");
    });
  });

  describe("Gas Optimization", function () {
    it("should demonstrate gas savings through batching", async function () {
      const users = [signers.alice, signers.bob, signers.charlie, signers.david, signers.eve];
      
      // Measure gas for batch submission
      const gasUsed = [];
      
      for (const user of users) {
        const encryptedInput = await fhevm
          .createEncryptedInput(dcaBotAddress, user.address)
          .add64(1000)
          .encrypt();

        const tx = await dcaBot.connect(user).submitDCAIntent(
          encryptedInput.handles[0],
          encryptedInput.inputProof,
          encryptedInput.handles[0],
          encryptedInput.inputProof,
          encryptedInput.handles[0],
          encryptedInput.inputProof
        );
        
        const receipt = await tx.wait();
        gasUsed.push(receipt?.gasUsed || 0n);
      }

      // Measure gas for batch execution
      const execTx = await dcaBot.connect(signers.relayer).executeRelayerSwap(
        1,
        5000,
        ethers.randomBytes(32)
      );
      const execReceipt = await execTx.wait();

      console.log(`Average intent submission gas: ${gasUsed.reduce((a, b) => a + b, 0n) / BigInt(users.length)}`);
      console.log(`Batch execution gas: ${execReceipt?.gasUsed}`);
      console.log(`Total gas per user: ${(gasUsed.reduce((a, b) => a + b, 0n) + (execReceipt?.gasUsed || 0n)) / BigInt(users.length)}`);
    });
  });
});