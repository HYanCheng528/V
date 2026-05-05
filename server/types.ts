import type { Address, Hash, Hex } from 'viem'

export type TaskStatus =
  | 'armed'
  | 'paused'
  | 'triggered'
  | 'selling'
  | 'sold'
  | 'dry_run_complete'
  | 'failed'

export type EventType =
  | 'task_created'
  | 'task_updated'
  | 'task_deleted'
  | 'watch_started'
  | 'watch_stopped'
  | 'watch_skipped'
  | 'watch_scheduled'
  | 'pending_watch_started'
  | 'pending_watch_stopped'
  | 'pending_watch_error'
  | 'pending_buyback_detected'
  | 'pending_large_buy_detected'
  | 'large_buy_detected'
  | 'ultra_fast_pending_sell'
  | 'pending_prewarm_ready'
  | 'pending_prewarm_skipped'
  | 'pending_prewarm_used'
  | 'pending_prewarm_failed'
  | 'pending_presign_ready'
  | 'pending_presign_used'
  | 'pending_presign_failed'
  | 'pending_presign_skipped'
  | 'execution_cache_started'
  | 'execution_cache_stopped'
  | 'execution_cache_ready'
  | 'execution_cache_error'
  | 'execution_cache_miss'
  | 'signer_warmup_ready'
  | 'signer_warmup_failed'
  | 'buyback_rejected'
  | 'buyback_detected'
  | 'sell_started'
  | 'sell_finished'
  | 'sell_failed'
  | 'dry_run'
  | 'approval_started'
  | 'approval_finished'
  | 'approval_skipped'

export type SellPhase = 'confirmed' | 'pending' | 'pending_partial' | 'confirmed_remainder'

export interface SellTask {
  id: string
  label: string
  chainIndex: string
  tokenAddress: Address
  toTokenAddress: Address
  buybackAddress?: Address
  sellWalletAddress?: Address
  largeBuyEnabled?: boolean
  largeBuySpendTokenAddress?: Address
  largeBuyPoolAddresses?: Address[]
  largeBuyMinVirtualAmount?: string
  slippagePercent: number
  priceImpactProtectionPercent: number
  gasFeeMultiplierBps?: number
  triggerStartAt?: string
  triggerEndAt?: string
  enabled: boolean
  status: TaskStatus
  executeOnce: boolean
  ultraFastPendingSell?: boolean
  pendingSellPercent?: number
  firstBatchPreSign?: boolean
  advancedRemainderPreSign?: boolean
  notes?: string
  latency?: LatencySnapshot
  sellLegs?: SellLegSnapshot[]
  lastError?: string
  createdAt: string
  updatedAt: string
}

export interface TaskEvent {
  id: string
  taskId?: string
  type: EventType
  message: string
  payload?: Record<string, unknown>
  createdAt: string
}

export interface LatencySnapshot {
  detectedAt?: string
  instructionAt?: string
  okxStartedAt?: string
  okxEndedAt?: string
  balanceReadAt?: string
  allowanceCheckedAt?: string
  swapReadyAt?: string
  transactionHintsAt?: string
  transactionPrepareStartedAt?: string
  transactionPreparedAt?: string
  transactionSignStartedAt?: string
  signedAt?: string
  broadcastStartedAt?: string
  broadcastAt?: string
  receiptAt?: string
  onchainSellBlockTimestamp?: string
  latencyMs?: number
  confirmationLatencyMs?: number
  buybackTxHash?: Hash
  buybackBlockNumber?: string
  buybackTransactionIndex?: number
  buybackBlockTimestamp?: string
  preconfirmedAt?: string
  preconfirmTxHash?: Hash
  prewarmUsed?: boolean
  ultraFastPendingSell?: boolean
  sellPhase?: SellPhase
  sellPercent?: number
  sellTxHash?: Hash
  sellBlockNumber?: string
  sellTransactionIndex?: number
  chainLatencyMs?: number
  chainBlockDelta?: number
  onchainSequence?:
    | 'sell_after_buyback'
    | 'sell_same_block_after_buyback'
    | 'sell_same_block_before_buyback'
    | 'sell_before_buyback'
    | 'same_transaction'
    | 'unknown'
  onchainAnalysisAt?: string
  onchainAnalysisError?: string
  amountIn?: string
  dryRun?: boolean
  triggerKind?: 'buyback' | 'large_buy'
  largeBuy?: {
    poolAddress: Address
    spendTokenAddress: Address
    spendAmount: string
    minSpendAmount: string
    targetAmount?: string
  }
  cache?: {
    balanceSource?: 'cache' | 'live' | 'fixed'
    allowanceSource?: 'cache' | 'live'
    nonceSource?: 'cache'
    feeSource?: 'cache'
    nonce?: number
    gasFeeMultiplierBps?: number
  }
}

export interface SellExecutionContext {
  task: SellTask
  sellWallet: Address
  balance: bigint
  amountToSell: bigint
  sellBps: number
  sellPhase: SellPhase
  sellTxHash?: Hash
  transactionHints?: {
    nonce?: number
    gasPrice?: bigint
    maxFeePerGas?: bigint
    maxPriorityFeePerGas?: bigint
  }
}

export interface SellLegSnapshot {
  phase: SellPhase
  sellPercent?: number
  detectedAt?: string
  instructionAt?: string
  okxStartedAt?: string
  okxEndedAt?: string
  transactionPrepareStartedAt?: string
  transactionPreparedAt?: string
  transactionSignStartedAt?: string
  signedAt?: string
  broadcastStartedAt?: string
  broadcastAt?: string
  receiptAt?: string
  buybackTxHash?: Hash
  buybackBlockNumber?: string
  buybackTransactionIndex?: number
  buybackBlockTimestamp?: string
  preconfirmedAt?: string
  preconfirmTxHash?: Hash
  prewarmUsed?: boolean
  amountIn?: string
  sellTxHash?: Hash
  sellBlockNumber?: string
  sellTransactionIndex?: number
  onchainSellBlockTimestamp?: string
  latencyMs?: number
  confirmationLatencyMs?: number
  chainLatencyMs?: number
  chainBlockDelta?: number
  onchainSequence?: LatencySnapshot['onchainSequence']
  createdAt: string
}

export interface AppState {
  meta: {
    schemaVersion: number
    updatedAt: string
  }
  tasks: SellTask[]
  events: TaskEvent[]
}

export interface DetectedBuyback {
  taskId: string
  tokenAddress: Address
  buybackAddress: Address
  amount: string
  txHash?: Hash
  blockNumber?: bigint
  transactionIndex?: number
  blockTimestamp?: string
  detectedAt: string
  triggerKind?: 'buyback' | 'large_buy'
  largeBuy?: {
    poolAddress: Address
    spendTokenAddress: Address
    spendAmount: string
    minSpendAmount: string
    targetAmount?: string
  }
  source?: 'confirmed' | 'pending_ultra_fast'
  sellBps?: number
  sellPhase?: SellPhase
  fixedAmountIn?: string
  keepTaskOpenAfterSell?: boolean
  forceLiveBalance?: boolean
  forceLiveAllowance?: boolean
  requireExplicitNonce?: boolean
  onAmountReady?: (context: SellExecutionContext) => void
  onTransactionHintsReady?: (context: SellExecutionContext) => void
  onBroadcast?: (context: SellExecutionContext) => void
  validation?: BuybackValidationResult | LargeBuyValidationResult
}

export interface DecodedTransfer {
  token: Address
  from: Address
  to: Address
  value: string
}

export interface BuybackValidationResult {
  accepted: boolean
  reason: string
  txFrom?: Address
  spendTokenAddress: Address
  spendTransfers: DecodedTransfer[]
}

export interface LargeBuyValidationResult {
  accepted: boolean
  reason: string
  poolAddress?: Address
  spendTokenAddress: Address
  minSpendAmount: string
  spendAmount?: string
  targetAmount?: string
  spendTransfers: DecodedTransfer[]
  targetTransfers: DecodedTransfer[]
}

export interface OkxSwapTx {
  from?: Address
  to: Address
  value?: string
  data: Hex
  gas?: string
  gasPrice?: string
  maxFeePerGas?: string
  maxPriorityFeePerGas?: string
}

export interface OkxSwapResponse {
  routerResult: {
    chainIndex: string
    fromTokenAmount: string
    toTokenAmount: string
    priceImpactPercent?: string
    tradeFee?: string
  }
  tx: OkxSwapTx
}

export interface OkxApproveResponse {
  data: Hex
  dexContractAddress: Address
  gasLimit?: string
  gasPrice?: string
}
