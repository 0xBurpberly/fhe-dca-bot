# Privacy-Preserving DCA Bot with Authorized Relayer — Technical Design

## 1. Overview

This project implements a privacy-preserving DCA bot using **Fully Homomorphic Encryption (FHE)** with an **authorized relayer architecture**. The system executes automated token purchases on Uniswap V3 while maintaining complete privacy of individual user strategies through end-to-end encryption and k-anonymity batching.

**Key Innovation**: Uses TEE-secured authorized relayers to decrypt only aggregate sums for DEX execution, while individual user amounts remain encrypted throughout the entire process.

## 2. Architecture Diagram

```
┌─────────────────────────────────────┐
│    User Frontend + Zama SDK         │
│  - Encrypt DCA parameters           │
│  - Submit encrypted intents         │
└──────────────┬──────────────────────┘
               │ Encrypted intents
               ▼
┌─────────────────────────────────────┐
│      FHEVM Smart Contract           │
│  - Store encrypted amounts          │
│  - FHE aggregation operations       │
│  - Batch management logic           │
└──────────────┬──────────────────────┘
               │ Encrypted aggregate
               ▼
┌─────────────────────────────────────┐
│     TEE Authorized Relayer          │
│  - Decrypt ONLY aggregate sum       │
│  - Generate execution proof         │
│  - Trigger DEX swap                 │
└──────────────┬──────────────────────┘
               │ Aggregate amount
               ▼
┌─────────────────────────────────────┐
│        Uniswap V3 DEX               │
│  - Execute USDC → ETH swap          │
│  - Single aggregated transaction    │
└──────────────┬──────────────────────┘
               │ ETH tokens
               ▼
┌─────────────────────────────────────┐
│     FHE Distribution Module         │
│  - Calculate encrypted proportions  │
│  - Distribute without reveals       │
└─────────────────────────────────────┘
```

## 3. Core Components

### 3.1 Frontend Interface

**User Inputs:**

- Budget: Total USDC amount for DCA strategy
- Purchase amount per interval
- Frequency: Time between purchases (e.g., daily, weekly)
- Duration: Total strategy timeframe
- [Optional] Dynamic conditions (e.g., "buy the dip" triggers)

**Encryption Process:**

- All parameters encrypted client-side using Zama JS SDK
- Client generates encryption keys and proofs
- Encrypted data submitted to smart contract
- **Critical**: No plaintext data ever sent to contract

### 3.2 Smart Contract (FHEVM)

**Intent Collection:**

```solidity
function submitDCAIntent(
    bytes32 encryptedAmount,
    bytes32 encryptedIntervals,
    bytes32 encryptedFrequency,
    bytes32 publicKey,
    bytes calldata signature
) external
```

**FHE Aggregation:**

```solidity
// Aggregate all encrypted amounts without revealing individuals
euint64 batchTotal = TFHE.add(userAmount1, userAmount2, ...);
// Only authorized relayer can decrypt this aggregate
```

**Batch Management:**

- **Primary Trigger**: Execute when batch reaches target size (5-10 users)
- **Fallback Trigger**: Execute after 1 block timeout for partial batches
- **Automation**: Chainlink Keepers monitor batch readiness

### 3.3 TEE Authorized Relayer

**Trust Model:**

- Relayer runs in Trusted Execution Environment (TEE)
- Can decrypt ONLY the aggregated batch total
- Cannot access individual user amounts
- Provides cryptographic proof of correct execution

**Execution Flow:**

1. Relayer receives encrypted aggregate from contract
2. Decrypts total amount within TEE
3. Executes Uniswap V3 swap: USDC → ETH
4. Returns execution proof and received ETH amount
5. Contract verifies proof and proceeds with distribution

**Security Properties:**

- Hardware-level protection of decryption keys
- Attestation proofs ensure relayer integrity
- Multiple relayers for redundancy and decentralization

### 3.4 FHE Distribution System

**Proportional Calculation:**

```solidity
// Calculate each user's share using encrypted operations
euint64 userShare = TFHE.div(
    TFHE.mul(userEncryptedAmount, totalETHReceived),
    aggregatedAmount
);
```

**Distribution Process:**

- Uses homomorphic operations to calculate proportions
- Each user receives ETH proportional to their encrypted contribution
- Individual amounts never revealed during distribution
- Users can decrypt their final balance client-side

## 4. Privacy Guarantees

### 4.1 What Remains Private ✓

- **Individual DCA amounts**: Encrypted end-to-end
- **Purchase frequencies**: Hidden in encrypted parameters
- **Total user budgets**: Never revealed on-chain
- **Trading strategies**: Obscured through batching
- **Portfolio compositions**: No linkage between addresses and amounts

### 4.2 What's Visible On-Chain ✕

- **Aggregate swap amounts**: Single DEX transaction visible
- **Batch timing**: When batches execute (but not individual timing)
- **Participant count**: Number of users per batch
- **Contract interactions**: User addresses interacting with contract

### 4.3 k-Anonymity Properties

- Individual trades hidden within batch of k users
- Minimum batch size ensures sufficient anonymity set
- Timing randomization prevents pattern analysis
- MEV protection through encrypted intent submission

## 5. DEX Integration

**Protocol**: Uniswap V3 SwapRouter
**Network**: Sepolia Testnet  
**Trading Pair**: USDC → ETH (direct, not WETH)
**Execution**: Single aggregated swap per batch

**Swap Parameters:**

```solidity
ISwapRouter.ExactInputSingleParams memory params = ISwapRouter.ExactInputSingleParams({
    tokenIn: address(USDC),
    tokenOut: address(ETH),
    fee: 3000, // 0.3%
    recipient: address(this),
    deadline: block.timestamp + 300,
    amountIn: aggregatedAmount, // Decrypted by relayer
    amountOutMinimum: calculateMinOutput(aggregatedAmount),
    sqrtPriceLimitX96: 0
});
```

## 6. Security Considerations

### 6.1 Relayer Security

- **TEE Attestation**: Cryptographic proof of relayer integrity
- **Key Rotation**: Regular updates of decryption keys
- **Multi-Relayer Setup**: Multiple authorized relayers for redundancy
- **Slashing Conditions**: Penalties for malicious behavior

### 6.2 Smart Contract Security

- **Input Validation**: Prevent malicious encrypted inputs
- **Overflow Protection**: Safe math operations on encrypted values
- **Reentrancy Guards**: Protection during DEX interactions
- **Access Control**: Only authorized relayers can execute swaps

### 6.3 MEV Protection

- **Encrypted Intents**: Front-running impossible during submission
- **Batch Aggregation**: Individual trades hidden within group
- **Timing Randomization**: Unpredictable execution schedules

## 7. Gas Optimization

**Batch Processing Benefits:**

- Amortized gas costs across multiple users
- Single DEX transaction instead of many individual swaps
- Efficient FHE operations through batching

**Estimated Costs:**

- Intent submission: ~100k gas per user
- Batch execution: ~200k gas total
- Distribution: ~50k gas per user
- **Total per user**: ~150k gas (vs ~300k for individual DCA)

## 8. Testing Strategy

### 8.1 Unit Tests

- FHE encryption/decryption correctness
- Batch aggregation accuracy
- Distribution proportion calculations
- Access control and security functions

### 8.2 Integration Tests

- End-to-end user flow simulation
- Relayer integration testing
- DEX swap execution validation
- Multi-batch scenarios

### 8.3 Privacy Tests

- Verify no individual data leakage
- Confirm k-anonymity properties
- Test MEV resistance scenarios

## 9. Deployment & Operations

**Testnet Deployment**: Sepolia Ethereum Testnet
**Authorized Relayers**: Initial set of 3-5 TEE-secured relayers
**Monitoring**: Real-time batch status and execution tracking
**Upgradeability**: Proxy pattern for contract improvements

## 10. Future Extensions

### 10.1 Multi-Directional Trading

- Support for ETH → USDC and other pairs
- Cross-pair arbitrage opportunities
- Multi-token portfolio balancing

### 10.2 Advanced Strategies

- Dynamic DCA based on price movements
- Volatility-adjusted purchase amounts
- Cross-chain DCA execution

### 10.3 Enhanced Privacy

- Zero-knowledge proofs for execution verification
- Anonymous credential systems
- Decentralized relayer networks
