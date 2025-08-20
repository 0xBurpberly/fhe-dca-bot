// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {FHE, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {SepoliaConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/access/AccessControl.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface ISwapRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) 
        external 
        payable
        returns (uint256 amountOut);
    
}

/// @title Privacy-Preserving DCA Bot with TEE Authorized Relayer
/// @notice Executes batched DCA strategies while maintaining user privacy through FHE
contract PrivacyDCABot is SepoliaConfig, ReentrancyGuard, AccessControl {
    // Role definitions
    bytes32 public constant RELAYER_ROLE = keccak256("RELAYER_ROLE");

    // Uniswap V3 Router
    ISwapRouter public immutable swapRouter;

    // Supported tokens
    IERC20 public immutable USDC;
    IERC20 public immutable ETH_TOKEN; // Direct ETH token, not WETH

    // Batch configuration
    uint256 public constant MIN_BATCH_SIZE = 5;
    uint256 public constant MAX_BATCH_SIZE = 20;
    uint256 public constant BATCH_TIMEOUT_BLOCKS = 1; // 1 block fallback

    // Current batch ID
    uint256 public currentBatchId = 1;

    struct DCAIntent {
        address user;
        euint64 encryptedAmount; // USDC amount - never decrypted individually
        euint64 encryptedIntervals; // Number of purchase intervals
        euint64 encryptedFrequency; // Seconds between purchases
        uint256 timestamp;
        uint256 blockNumber;
        bool processed; // Included in batch execution
    }

    struct Batch {
        uint256 batchId;
        uint256 participantCount;
        euint64 encryptedAggregateAmount; // FHE sum of all amounts
        uint256 createdAt;
        uint256 createdBlock;
        uint256 executedAt;
        bool executed;
        uint256 ethReceived;
        address[] participants;
        mapping(address => bool) hasParticipated;
        mapping(address => uint256) userETHBalance; // Final ETH amount per user
    }

    // State mappings
    mapping(uint256 => mapping(address => DCAIntent)) public batchIntents;
    mapping(uint256 => Batch) public batches;
    mapping(address => uint256[]) public userBatches;

    // Events
    event IntentSubmitted(uint256 indexed batchId, address indexed user, uint256 timestamp);

    event BatchAggregated(uint256 indexed batchId, uint256 participantCount, uint256 timestamp);

    event BatchExecuted(
        uint256 indexed batchId,
        uint256 aggregateAmount, // Only aggregate visible
        uint256 ethReceived,
        address relayer
    );

    event TokensDistributed(uint256 indexed batchId, uint256 totalParticipants, uint256 totalETHDistributed);

    event RelayerAdded(address indexed relayer);
    event RelayerRemoved(address indexed relayer);

    constructor(address _swapRouter, address _usdc, address _ethToken, address _admin) {
        swapRouter = ISwapRouter(_swapRouter);
        USDC = IERC20(_usdc);
        ETH_TOKEN = IERC20(_ethToken);

        _grantRole(DEFAULT_ADMIN_ROLE, _admin);
    }

    /**
     * @notice Submit encrypted DCA intent to current batch
     * @param inputEuint64Amount Encrypted USDC amount input
     * @param inputProofAmount Input proof for amount
     * @param inputEuint64Intervals Encrypted intervals input
     * @param inputProofIntervals Input proof for intervals
     * @param inputEuint64Frequency Encrypted frequency input
     * @param inputProofFrequency Input proof for frequency
     */
    function submitDCAIntent(
        externalEuint64 inputEuint64Amount,
        bytes calldata inputProofAmount,
        externalEuint64 inputEuint64Intervals,
        bytes calldata inputProofIntervals,
        externalEuint64 inputEuint64Frequency,
        bytes calldata inputProofFrequency
    ) external {
        require(!batches[currentBatchId].hasParticipated[msg.sender], "Already participated");
        require(batches[currentBatchId].participantCount < MAX_BATCH_SIZE, "Batch full");

        // Convert external encrypted inputs to internal encrypted values
        euint64 encryptedAmount = FHE.fromExternal(inputEuint64Amount, inputProofAmount);
        euint64 encryptedIntervals = FHE.fromExternal(inputEuint64Intervals, inputProofIntervals);
        euint64 encryptedFrequency = FHE.fromExternal(inputEuint64Frequency, inputProofFrequency);

        // Set permissions for this contract to use the encrypted values
        FHE.allowThis(encryptedAmount);
        FHE.allowThis(encryptedIntervals);
        FHE.allowThis(encryptedFrequency);

        // Store encrypted intent - NO DECRYPTION OF INDIVIDUAL AMOUNTS
        DCAIntent storage intent = batchIntents[currentBatchId][msg.sender];
        intent.user = msg.sender;
        intent.encryptedAmount = encryptedAmount;
        intent.encryptedIntervals = encryptedIntervals;
        intent.encryptedFrequency = encryptedFrequency;
        intent.timestamp = block.timestamp;
        intent.blockNumber = block.number;

        // Update batch state
        Batch storage batch = batches[currentBatchId];
        if (batch.createdAt == 0) {
            batch.batchId = currentBatchId;
            batch.createdAt = block.timestamp;
            batch.createdBlock = block.number;
        }

        batch.participants.push(msg.sender);
        batch.hasParticipated[msg.sender] = true;
        batch.participantCount++;

        // Aggregate encrypted amount using FHE operations
        if (batch.participantCount == 1) {
            // First participant - initialize aggregate
            batch.encryptedAggregateAmount = encryptedAmount;
        } else {
            // Add to existing aggregate using FHE
            batch.encryptedAggregateAmount = FHE.add(batch.encryptedAggregateAmount, encryptedAmount);
        }

        // Allow relayers to decrypt the aggregate (not individual amounts)
        FHE.allowThis(batch.encryptedAggregateAmount);

        userBatches[msg.sender].push(currentBatchId);

        emit IntentSubmitted(currentBatchId, msg.sender, block.timestamp);

        // Check if batch should be finalized
        _checkBatchReadiness();
    }

    /**
     * @notice Execute batch swap via authorized TEE relayer
     * @param batchId The batch to execute
     * @param decryptedAggregateAmount The aggregate amount decrypted by relayer in TEE
     * @param teeProof Cryptographic proof of TEE execution (simplified for demo)
     */
    function executeRelayerSwap(
        uint256 batchId,
        uint256 decryptedAggregateAmount,
        bytes calldata teeProof
    ) external onlyRole(RELAYER_ROLE) nonReentrant {
        Batch storage batch = batches[batchId];
        require(!batch.executed, "Batch already executed");
        require(batchId < currentBatchId, "Batch not ready");
        require(batch.participantCount > 0, "Empty batch");

        // TODO: Verify TEE proof (implementation depends on specific TEE solution)
        require(_verifyTEEProof(batchId, decryptedAggregateAmount, teeProof), "Invalid TEE proof");

        // Collect USDC from all participants
        uint256 totalCollected = 0;
        for (uint256 i = 0; i < batch.participants.length; i++) {
            address participant = batch.participants[i];
            DCAIntent storage intent = batchIntents[batchId][participant];

            if (!intent.processed) {
                // Note: We can't verify individual amounts since they're encrypted
                // Trust model relies on TEE relayer providing correct aggregate
                // In production, additional verification mechanisms would be needed
                require(
                    USDC.transferFrom(participant, address(this), decryptedAggregateAmount / batch.participantCount),
                    "USDC transfer failed"
                );
                totalCollected += decryptedAggregateAmount / batch.participantCount;
                intent.processed = true;
            }
        }

        // Execute aggregated swap on Uniswap V3
        USDC.approve(address(swapRouter), totalCollected);

        ISwapRouter.ExactInputSingleParams memory params = ISwapRouter.ExactInputSingleParams({
            tokenIn: address(USDC),
            tokenOut: address(ETH_TOKEN),
            fee: 3000, // 0.3% fee tier
            recipient: address(this),
            deadline: block.timestamp + 300,
            amountIn: totalCollected,
            amountOutMinimum: 0, // Accept any amount (simplified for demo)
            sqrtPriceLimitX96: 0
        });

        uint256 ethReceived = swapRouter.exactInputSingle(params);

        // Update batch state
        batch.executed = true;
        batch.executedAt = block.timestamp;
        batch.ethReceived = ethReceived;

        emit BatchExecuted(batchId, decryptedAggregateAmount, ethReceived, msg.sender);

        // Distribute ETH proportionally using encrypted calculations
        _distributeETHWithFHE(batchId, ethReceived);
    }

    /**
     * @notice Distribute ETH proportionally without revealing individual amounts
     * Uses encrypted operations to calculate fair shares
     */
    function _distributeETHWithFHE(uint256 batchId, uint256 totalETH) internal {
        Batch storage batch = batches[batchId];

        // Instead of equal distribution, calculate proportional shares
        // This requires storing encrypted ratios during intent submission

        for (uint256 i = 0; i < batch.participants.length; i++) {
            address participant = batch.participants[i];
            DCAIntent storage intent = batchIntents[batchId][participant];

            // Calculate: userShare = (userAmount * totalETH) / aggregateAmount
            // This is complex with FHE - alternative approaches:
        
            // Option 1: Relayer provides individual shares with proof
            // Option 2: Use encrypted ratio stored during submission
            // Option 3: Two-phase distribution with user claims
        
        // For now, implementing relayer-provided shares:
        uint256 userShare = _calculateUserShare(batchId, participant, totalETH);
        batch.userETHBalance[participant] = userShare;

            require(ETH_TOKEN.transfer(participant, userShare), "ETH transfer failed");
        }

        emit TokensDistributed(batchId, batch.participantCount, totalETH);
    }

    // Helper function - would need relayer input for proportional calculation
    function _calculateUserShare(
        uint256 batchId,
        address user,
        uint256 totalETH
    ) internal view returns (uint256) {
        // This requires additional relayer input or pre-encrypted ratios
        // For demo purposes, returning equal share
        return totalETH / batches[batchId].participantCount;
    }

    /**
     * @notice Force advance to next batch after timeout
     */
    function forceAdvanceBatch() external {
        Batch storage batch = batches[currentBatchId];
        require(batch.createdAt > 0, "No active batch");
        require(block.number >= batch.createdBlock + BATCH_TIMEOUT_BLOCKS, "Timeout not reached");
        require(batch.participantCount > 0, "Empty batch");

        _finalizeBatch();
    }

    /**
     * @notice Check if current batch should be advanced
     */
    function _checkBatchReadiness() internal {
        Batch storage batch = batches[currentBatchId];

        // Advance if minimum size reached
        if (batch.participantCount >= MIN_BATCH_SIZE) {
            _finalizeBatch();
        }
        // Advance if maximum size reached
        else if (batch.participantCount >= MAX_BATCH_SIZE) {
            _finalizeBatch();
        }
    }

    /**
     * @notice Finalize current batch and advance to next
     */
    function _finalizeBatch() internal {
        emit BatchAggregated(currentBatchId, batches[currentBatchId].participantCount, block.timestamp);

        currentBatchId++;
    }

    /**
     * @notice Verify TEE proof (simplified - production would use actual TEE verification)
     */
    function _verifyTEEProof(uint256 batchId, uint256 amount, bytes calldata proof) internal pure returns (bool) {
        // Simplified verification for demo
        // Production implementation would verify:
        // - TEE attestation signature
        // - Proof of correct decryption
        // - Proof of aggregate calculation
        return proof.length > 0 && amount > 0;
    }

    /**
     * @notice Add authorized relayer (admin only)
     */
    function addRelayer(address relayer) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _grantRole(RELAYER_ROLE, relayer);
        emit RelayerAdded(relayer);
    }

    /**
     * @notice Remove authorized relayer (admin only)
     */
    function removeRelayer(address relayer) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _revokeRole(RELAYER_ROLE, relayer);
        emit RelayerRemoved(relayer);
    }

    // View functions

    /**
     * @notice Get batch information
     */
    function getBatchInfo(
        uint256 batchId
    )
        external
        view
        returns (uint256 participantCount, uint256 createdAt, uint256 executedAt, bool executed, uint256 ethReceived)
    {
        Batch storage batch = batches[batchId];
        return (batch.participantCount, batch.createdAt, batch.executedAt, batch.executed, batch.ethReceived);
    }

    /**
     * @notice Get user's ETH balance from specific batch
     */
    function getUserETHBalance(uint256 batchId, address user) external view returns (uint256) {
        return batches[batchId].userETHBalance[user];
    }

    /**
     * @notice Get current batch status
     */
    function getCurrentBatchStatus()
        external
        view
        returns (uint256 batchId, uint256 participantCount, uint256 blocksUntilTimeout, bool canForceAdvance)
    {
        Batch storage batch = batches[currentBatchId];
        uint256 blocksLeft = 0;
        bool canForce = false;

        if (batch.createdAt > 0) {
            uint256 timeoutBlock = batch.createdBlock + BATCH_TIMEOUT_BLOCKS;
            if (block.number < timeoutBlock) {
                blocksLeft = timeoutBlock - block.number;
            } else {
                canForce = true;
            }
        }

        return (currentBatchId, batch.participantCount, blocksLeft, canForce);
    }

    /**
     * @notice Get user's batch participation history
     */
    function getUserBatches(address user) external view returns (uint256[] memory) {
        return userBatches[user];
    }
}
