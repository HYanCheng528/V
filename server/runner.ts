import type { Address, Hash, Hex, Log } from 'viem'
import { decodeTransferLog, validateBuybackTransaction, validateLargeBuyTransaction } from './buybackValidation'
import { config } from './config'
import type { ChainService, SignedRawTransaction, TransactionHints, TransactionTiming } from './chain'
import type { OkxClient } from './okx'
import type { Storage } from './storage'
import type {
  DetectedBuyback,
  LatencySnapshot,
  OkxApproveResponse,
  OkxSwapTx,
  OkxSwapResponse,
  SellTask,
  SellPhase,
} from './types'

const maxUint256 = ((1n << 256n) - 1n).toString()
const rollingPresignTxHash =
  '0x0000000000000000000000000000000000000000000000000000000000000000' as Hash
const explicitNonceRefreshTimeoutMs = 800
const bestEffortTransactionHintMaxAgeMs = 30_000
const maxScheduleTimeoutMs = 2_147_483_647

interface PrewarmedSwap {
  taskId: string
  pendingTxHash: Hash
  sellPhase: SellPhase
  amountIn: string
  swap: OkxSwapResponse
  detectedAt: string
  okxStartedAt: string
  okxEndedAt: string
  createdAtMs: number
}

interface PresignedSwap extends PrewarmedSwap {
  source: 'pending' | 'rolling'
  signed: SignedRawTransaction
  timing: TransactionTiming
  transactionHints: TransactionHints
}

interface ExecutionCache {
  taskId: string
  tokenAddress: Address
  sellWallet: Address
  spender?: Address
  approval?: OkxApproveResponse
  spenderAtMs?: number
  allowance?: bigint
  allowanceAtMs?: number
  balance?: bigint
  balanceAtMs?: number
  nonce?: number
  nonceAtMs?: number
  maxFeePerGas?: bigint
  maxPriorityFeePerGas?: bigint
  gasPrice?: bigint
  feeAtMs?: number
}

interface WalletTransactionCache {
  sellWallet: Address
  nonce?: number
  nonceAtMs?: number
  maxFeePerGas?: bigint
  maxPriorityFeePerGas?: bigint
  gasPrice?: bigint
  feeAtMs?: number
}

interface AllowanceState {
  spender: Address
  allowance: bigint
  approval?: OkxApproveResponse
  source: 'cache' | 'live'
}

interface BalanceState {
  balance: bigint
  source: 'cache' | 'live' | 'fixed'
}

interface TransactionHintState {
  hints: TransactionHints
  nonceSource?: 'cache'
  feeSource?: 'cache'
}

interface ConfirmedPendingBuyback {
  task: SellTask
  detection: DetectedBuyback
}

interface PendingTrigger {
  taskId: string
  txHash: Hash
  amount: string
  detectedAt: string
  triggerKind: 'buyback' | 'large_buy'
  poolAddress?: Address
  spendTokenAddress?: Address
  minSpendAmount?: string
}

export class TaskRunner {
  private readonly unwatchers = new Map<string, () => void>()
  private readonly pendingLogUnwatchers = new Map<string, () => void>()
  private readonly pendingLogTimers = new Map<string, ReturnType<typeof setInterval>>()
  private readonly largeBuyUnwatchers = new Map<string, () => void>()
  private readonly largeBuyPendingLogUnwatchers = new Map<string, () => void>()
  private readonly largeBuyPendingLogTimers = new Map<string, ReturnType<typeof setInterval>>()
  private readonly executionCacheTimers = new Map<string, ReturnType<typeof setInterval>>()
  private readonly scheduledRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly pendingLogPollsInFlight = new Set<string>()
  private readonly largeBuyPendingLogPollsInFlight = new Set<string>()
  private readonly executionCacheRefreshesInFlight = new Set<string>()
  private readonly pendingLogErrorTimestamps = new Map<string, number>()
  private readonly largeBuyPendingLogErrorTimestamps = new Map<string, number>()
  private readonly executionCacheErrorTimestamps = new Map<string, number>()
  private readonly executionCacheEventSignatures = new Map<string, string>()
  private readonly executionCacheEventTimestamps = new Map<string, number>()
  private readonly preconfirmedLogKeys = new Set<string>()
  private readonly preconfirmedLogOrder: string[] = []
  private readonly executedSellTriggerKeys = new Set<string>()
  private readonly executedSellTriggerOrder: string[] = []
  private readonly prewarmedSwaps = new Map<string, PrewarmedSwap>()
  private readonly presignedSwaps = new Map<string, PresignedSwap>()
  private readonly presigningSwaps = new Map<string, Promise<PresignedSwap | undefined>>()
  private readonly presignInvalidatedAt = new Map<string, number>()
  private readonly executionCaches = new Map<string, ExecutionCache>()
  private readonly walletTransactionCaches = new Map<string, WalletTransactionCache>()
  private readonly walletTransactionRefreshesInFlight = new Map<string, Promise<WalletTransactionCache>>()
  private readonly prewarmingTasks = new Set<string>()
  private readonly pendingConfirmations = new Set<string>()
  private readonly lockedTasks = new Set<string>()
  private readonly storage: Storage
  private readonly chain: ChainService
  private readonly okx: OkxClient

  constructor(storage: Storage, chain: ChainService, okx: OkxClient) {
    this.storage = storage
    this.chain = chain
    this.okx = okx
  }

  async start() {
    const warmup = await this.chain.warmSigner()
    if (warmup.attempted) {
      await this.storage.addEvent(
        warmup.ready ? 'signer_warmup_ready' : 'signer_warmup_failed',
        warmup.ready ? 'Signer warmup completed' : 'Signer warmup failed',
        undefined,
        {
          durationMs: warmup.durationMs,
          error: warmup.error,
        },
      )
      await this.storage.persistOnly()
    }

    for (const task of this.storage.listTasks()) {
      await this.refreshTask(task.id)
    }
  }

  async stop() {
    for (const taskId of [...this.scheduledRefreshTimers.keys()]) {
      this.stopScheduledRefresh(taskId)
    }
    for (const taskId of [...this.unwatchers.keys()]) {
      this.stopTask(taskId)
    }
    for (const taskId of this.largeBuyTaskIds()) {
      this.stopLargeBuyWatchers(taskId)
    }
    for (const taskId of [...this.pendingLogUnwatchers.keys()]) {
      this.stopPendingLogPolling(taskId)
    }
    for (const taskId of [...this.pendingLogTimers.keys()]) {
      this.stopPendingLogPolling(taskId)
    }
    for (const taskId of this.largeBuyPendingTaskIds()) {
      this.stopLargeBuyPendingLogPolling(taskId)
    }
    for (const taskId of [...this.executionCacheTimers.keys()]) {
      this.stopExecutionCache(taskId)
    }
  }

  activeWatchers() {
    return (
      this.unwatchers.size +
      this.pendingLogUnwatchers.size +
      this.pendingLogTimers.size +
      this.largeBuyUnwatchers.size +
      this.largeBuyPendingLogUnwatchers.size +
      this.largeBuyPendingLogTimers.size +
      this.executionCacheTimers.size
    )
  }

  pendingLogWatcherCount() {
    return (
      this.pendingLogUnwatchers.size +
      this.pendingLogTimers.size +
      this.largeBuyPendingLogUnwatchers.size +
      this.largeBuyPendingLogTimers.size
    )
  }

  pendingLogWatcherMode() {
    const wssCount = this.pendingLogUnwatchers.size + this.largeBuyPendingLogUnwatchers.size
    const timerCount = this.pendingLogTimers.size + this.largeBuyPendingLogTimers.size
    if (wssCount > 0 && timerCount > 0) return 'wss+http-fallback'
    if (wssCount > 0) return 'wss'
    if (timerCount > 0) return 'http-polling'
    return 'idle'
  }

  executionCacheCount() {
    return this.executionCacheTimers.size
  }

  walletExecutionCacheCount() {
    return this.walletTransactionCaches.size
  }

  async refreshTask(taskId: string) {
    this.stopScheduledRefresh(taskId)
    this.stopTask(taskId)
    this.stopPendingLogPolling(taskId)
    this.stopLargeBuyWatchers(taskId)
    this.stopLargeBuyPendingLogPolling(taskId)
    this.stopExecutionCache(taskId)
    const task = this.storage.getTask(taskId)
    if (!task || !this.shouldWatch(task)) return

    const now = Date.now()
    const startsAtMs = this.taskTimeMs(task.triggerStartAt)
    const endsAtMs = this.taskTimeMs(task.triggerEndAt)

    if (startsAtMs && now < startsAtMs) {
      const delayMs = this.scheduleTaskRefresh(task, startsAtMs, 'start')
      await this.storage.addEvent('watch_scheduled', 'Task watcher is waiting for trigger start time', task.id, {
        startsAt: task.triggerStartAt,
        delayMs,
      })
      await this.storage.persistOnly()
      return
    }

    if (endsAtMs && now > endsAtMs) {
      await this.storage.addEvent('watch_skipped', 'Task trigger window has already ended', task.id, {
        endedAt: task.triggerEndAt,
      })
      await this.storage.persistOnly()
      return
    }

    if (endsAtMs && now < endsAtMs) {
      this.scheduleTaskRefresh(task, endsAtMs, 'end')
    }

    if (task.buybackAddress) {
      const unwatch = this.chain.watchTransfersTo({
        tokenAddress: task.tokenAddress,
        to: task.buybackAddress,
        onLogs: (logs) => {
          void this.handleLogs(task.id, logs)
        },
        onError: (error) => {
          void this.storage.addEvent('watch_skipped', `Watcher error: ${error.message}`, task.id)
        },
      })

      this.unwatchers.set(taskId, unwatch)
    }
    this.startLargeBuyWatchers(task)
    this.startPendingLogPolling(task)
    this.startLargeBuyPendingLogPolling(task)
    this.startExecutionCache(task)
    await this.storage.addEvent('watch_started', `Watching buyback inflows for ${task.label}`, task.id, {
      tokenAddress: task.tokenAddress,
      buybackAddress: task.buybackAddress,
      largeBuyEnabled: task.largeBuyEnabled,
      largeBuyPoolAddresses: task.largeBuyPoolAddresses,
      largeBuyMinVirtualAmount: task.largeBuyMinVirtualAmount,
    })
    await this.storage.persistOnly()
  }

  private scheduleTaskRefresh(task: SellTask, targetMs: number, reason: 'start' | 'end') {
    this.stopScheduledRefresh(task.id)
    const delayMs = Math.max(0, targetMs - Date.now())
    const timer = setTimeout(() => {
      this.scheduledRefreshTimers.delete(task.id)
      if (reason === 'end' && this.lockedTasks.has(task.id)) {
        this.scheduleTaskRefresh(task, Date.now() + 1_000, reason)
        return
      }
      void this.refreshTask(task.id)
    }, Math.min(delayMs, maxScheduleTimeoutMs))
    this.scheduledRefreshTimers.set(task.id, timer)
    return delayMs
  }

  private stopScheduledRefresh(taskId: string) {
    const timer = this.scheduledRefreshTimers.get(taskId)
    if (!timer) return
    clearTimeout(timer)
    this.scheduledRefreshTimers.delete(taskId)
  }

  private stopTask(taskId: string) {
    const unwatch = this.unwatchers.get(taskId)
    if (!unwatch) return
    unwatch()
    this.unwatchers.delete(taskId)
    void this.storage.addEvent('watch_stopped', 'Stopped watcher', taskId).then(() =>
      this.storage.persistOnly(),
    )
  }

  private startLargeBuyWatchers(task: SellTask) {
    const config = this.largeBuyConfig(task)
    if (!config) return

    for (const poolAddress of config.poolAddresses) {
      const key = this.largeBuyWatcherKey(task.id, poolAddress)
      if (this.largeBuyUnwatchers.has(key)) continue

      const unwatch = this.chain.watchTransfersTo({
        tokenAddress: config.spendTokenAddress,
        to: poolAddress,
        onLogs: (logs) => {
          void this.handleLargeBuyLogs(task.id, poolAddress, logs)
        },
        onError: (error) => {
          void this.storage.addEvent('watch_skipped', `Large buy watcher error: ${error.message}`, task.id, {
            poolAddress,
          })
        },
      })

      this.largeBuyUnwatchers.set(key, unwatch)
    }
  }

  private stopLargeBuyWatchers(taskId: string) {
    for (const [key, unwatch] of [...this.largeBuyUnwatchers.entries()]) {
      if (!this.isTaskScopedKey(key, taskId)) continue
      unwatch()
      this.largeBuyUnwatchers.delete(key)
    }
  }

  private startPendingLogPolling(task: SellTask) {
    if (!config.enableFlashblocksPendingLogs || !this.chain.flashblocksConfigured()) return
    if (
      !task.buybackAddress ||
      this.pendingLogTimers.has(task.id) ||
      this.pendingLogUnwatchers.has(task.id)
    ) {
      return
    }

    const route = this.chain.selectFlashblocksRoute(task.id)
    const started: Array<'wss' | 'http-fallback' | 'http-polling'> = []
    if (this.chain.flashblocksWsConfigured(route.groupIndex)) {
      const unwatch = this.chain.watchPendingTransferLogs({
        tokenAddress: task.tokenAddress,
        to: task.buybackAddress,
        groupIndex: route.groupIndex,
        onLogs: (logs) => {
          void this.handlePendingLogs(task.id, logs)
        },
        onError: (error) => {
          void this.recordPendingLogError(task.id, error)
        },
      })
      if (unwatch) {
        this.pendingLogUnwatchers.set(task.id, unwatch)
        started.push('wss')
      }
    }

    if (this.chain.flashblocksHttpConfigured(route.groupIndex)) {
      const intervalMs =
        started.includes('wss') ? config.flashblocksHttpFallbackIntervalMs : config.flashblocksPollingIntervalMs
      const poll = () => {
        void this.pollPendingLogs(task.id)
      }
      const timer = setInterval(poll, intervalMs)
      this.pendingLogTimers.set(task.id, timer)
      poll()
      started.push(started.includes('wss') ? 'http-fallback' : 'http-polling')
    }

    if (started.length === 0) return

    void this.storage
      .addEvent('pending_watch_started', 'Watching Flashblocks pending logs for early buyback signal', task.id, {
        tokenAddress: task.tokenAddress,
        buybackAddress: task.buybackAddress,
        mode: started.join('+'),
        pendingRpcGroup: route.groupIndex + 1,
        pendingRpcGroups: route.groupCount,
        pendingRpcHasWs: route.hasWs,
        pendingRpcHasHttp: route.hasHttp,
        pollingIntervalMs: started.includes('http-polling') ? config.flashblocksPollingIntervalMs : undefined,
        fallbackIntervalMs: started.includes('http-fallback')
          ? config.flashblocksHttpFallbackIntervalMs
          : undefined,
      })
      .then(() => this.storage.persistOnly())
  }

  private stopPendingLogPolling(taskId: string) {
    const unwatch = this.pendingLogUnwatchers.get(taskId)
    if (unwatch) {
      unwatch()
      this.pendingLogUnwatchers.delete(taskId)
    }

    const timer = this.pendingLogTimers.get(taskId)
    if (timer) {
      clearInterval(timer)
      this.pendingLogTimers.delete(taskId)
    }
    this.pendingLogPollsInFlight.delete(taskId)
    if (unwatch || timer) {
      void this.storage.addEvent('pending_watch_stopped', 'Stopped Flashblocks pending log watcher', taskId).then(() =>
        this.storage.persistOnly(),
      )
    }
  }

  private startLargeBuyPendingLogPolling(task: SellTask) {
    const largeBuy = this.largeBuyConfig(task)
    if (!largeBuy || !config.enableFlashblocksPendingLogs || !this.chain.flashblocksConfigured()) return

    const route = this.chain.selectFlashblocksRoute(task.id)
    for (const poolAddress of largeBuy.poolAddresses) {
      const key = this.largeBuyWatcherKey(task.id, poolAddress)
      const started: Array<'wss' | 'http-fallback' | 'http-polling'> = []

      if (!this.largeBuyPendingLogUnwatchers.has(key) && this.chain.flashblocksWsConfigured(route.groupIndex)) {
        const unwatch = this.chain.watchPendingTransferLogs({
          tokenAddress: largeBuy.spendTokenAddress,
          to: poolAddress,
          groupIndex: route.groupIndex,
          onLogs: (logs) => {
            void this.handleLargeBuyPendingLogs(task.id, poolAddress, logs)
          },
          onError: (error) => {
            void this.recordLargeBuyPendingLogError(task.id, poolAddress, error)
          },
        })
        if (unwatch) {
          this.largeBuyPendingLogUnwatchers.set(key, unwatch)
          started.push('wss')
        }
      }

      if (!this.largeBuyPendingLogTimers.has(key) && this.chain.flashblocksHttpConfigured(route.groupIndex)) {
        const intervalMs =
          started.includes('wss') ? config.flashblocksHttpFallbackIntervalMs : config.flashblocksPollingIntervalMs
        const poll = () => {
          void this.pollLargeBuyPendingLogs(task.id, poolAddress)
        }
        const timer = setInterval(poll, intervalMs)
        this.largeBuyPendingLogTimers.set(key, timer)
        poll()
        started.push(started.includes('wss') ? 'http-fallback' : 'http-polling')
      }

      if (started.length === 0) continue
      void this.storage
        .addEvent('pending_watch_started', 'Watching Flashblocks pending logs for large buy signal', task.id, {
          tokenAddress: largeBuy.spendTokenAddress,
          poolAddress,
          mode: started.join('+'),
          pendingRpcGroup: route.groupIndex + 1,
          pendingRpcGroups: route.groupCount,
          largeBuyMinVirtualAmount: task.largeBuyMinVirtualAmount,
          minSpendAmount: largeBuy.minSpendAmount.toString(),
          fallbackIntervalMs: started.includes('http-fallback')
            ? config.flashblocksHttpFallbackIntervalMs
            : undefined,
          pollingIntervalMs: started.includes('http-polling') ? config.flashblocksPollingIntervalMs : undefined,
        })
        .then(() => this.storage.persistOnly())
    }
  }

  private stopLargeBuyPendingLogPolling(taskId: string) {
    let stopped = false
    for (const [key, unwatch] of [...this.largeBuyPendingLogUnwatchers.entries()]) {
      if (!this.isTaskScopedKey(key, taskId)) continue
      unwatch()
      this.largeBuyPendingLogUnwatchers.delete(key)
      stopped = true
    }

    for (const [key, timer] of [...this.largeBuyPendingLogTimers.entries()]) {
      if (!this.isTaskScopedKey(key, taskId)) continue
      clearInterval(timer)
      this.largeBuyPendingLogTimers.delete(key)
      this.largeBuyPendingLogPollsInFlight.delete(key)
      stopped = true
    }

    if (stopped) {
      void this.storage.addEvent('pending_watch_stopped', 'Stopped large buy Flashblocks pending watcher', taskId).then(() =>
        this.storage.persistOnly(),
      )
    }
  }

  private startExecutionCache(task: SellTask) {
    if (!config.enableExecutionCache || this.executionCacheTimers.has(task.id)) return

    const refresh = () => {
      void this.refreshExecutionCache(task.id)
    }
    const timer = setInterval(refresh, config.executionCacheRefreshMs)
    this.executionCacheTimers.set(task.id, timer)
    refresh()

    void this.storage
      .addEvent('execution_cache_started', 'Started periodic execution cache refresh', task.id, {
        refreshMs: config.executionCacheRefreshMs,
        maxAgeMs: config.executionCacheMaxAgeMs,
      })
      .then(() => this.storage.persistOnly())
  }

  private stopExecutionCache(taskId: string) {
    const timer = this.executionCacheTimers.get(taskId)
    if (!timer) return
    const sellWallet = this.executionCaches.get(taskId)?.sellWallet
    clearInterval(timer)
    this.executionCacheTimers.delete(taskId)
    this.executionCacheRefreshesInFlight.delete(taskId)
    this.executionCaches.delete(taskId)
    this.prewarmedSwaps.delete(taskId)
    this.clearPresignedSwaps(taskId, true)
    if (sellWallet && !this.hasExecutionCacheForWallet(sellWallet)) {
      const key = this.walletCacheKey(sellWallet)
      this.walletTransactionCaches.delete(key)
      this.walletTransactionRefreshesInFlight.delete(key)
    }
    this.executionCacheEventSignatures.delete(taskId)
    this.executionCacheEventTimestamps.delete(taskId)
    void this.storage.addEvent('execution_cache_stopped', 'Stopped execution cache refresh', taskId).then(() =>
      this.storage.persistOnly(),
    )
  }

  private async refreshExecutionCache(taskId: string) {
    if (this.executionCacheRefreshesInFlight.has(taskId)) return
    const task = this.storage.getTask(taskId)
    if (!task || !this.shouldWatch(task)) {
      if (this.lockedTasks.has(taskId)) return
      this.stopExecutionCache(taskId)
      return
    }

    this.executionCacheRefreshesInFlight.add(taskId)
    try {
      const sellWallet = this.resolveSellWallet(task)
      const existing = this.executionCaches.get(taskId)
      const cache =
        existing &&
        existing.tokenAddress.toLowerCase() === task.tokenAddress.toLowerCase() &&
        existing.sellWallet.toLowerCase() === sellWallet.toLowerCase()
          ? existing
          : {
              taskId,
              tokenAddress: task.tokenAddress,
              sellWallet,
            }

      const [transactionCache, balance] = await Promise.all([
        this.refreshWalletTransactionCache(sellWallet),
        this.chain.getTokenBalance(task.tokenAddress, sellWallet, taskId),
      ])
      this.copyTransactionCache(cache, transactionCache)
      cache.balance = balance
      cache.balanceAtMs = Date.now()

      if (this.okx.isConfigured() && this.shouldRefreshSpender(cache)) {
        const approval = await this.okx.getApproveTransaction({
          chainIndex: task.chainIndex,
          tokenContractAddress: task.tokenAddress,
          approveAmount: '1',
        })
        cache.approval = approval
        cache.spender = approval.dexContractAddress
        cache.spenderAtMs = Date.now()
      }

      if (cache.spender) {
        cache.allowance = await this.chain.getTokenAllowance(
          task.tokenAddress,
          sellWallet,
          cache.spender,
          taskId,
        )
        cache.allowanceAtMs = Date.now()
      }

      this.executionCaches.set(taskId, cache)
      await this.emitExecutionCacheSnapshot(taskId, sellWallet, cache)
      void this.refreshRollingFirstBatchPresign(task, sellWallet, cache)
      void this.refreshRollingRemainderPresign(task, sellWallet, cache)
    } catch (error) {
      await this.recordExecutionCacheError(taskId, error)
    } finally {
      this.executionCacheRefreshesInFlight.delete(taskId)
    }
  }

  private async emitExecutionCacheSnapshot(
    taskId: string,
    sellWallet: Address,
    cache: ExecutionCache,
    force = false,
  ) {
    const signature = [
      sellWallet.toLowerCase(),
      cache.spender?.toLowerCase() ?? '',
      cache.nonce ?? '',
      Boolean(cache.maxFeePerGas || cache.gasPrice),
      cache.balance?.toString() ?? '',
      cache.allowance?.toString() ?? '',
    ].join('|')
    const now = Date.now()
    const lastSignature = this.executionCacheEventSignatures.get(taskId)
    const lastAt = this.executionCacheEventTimestamps.get(taskId) ?? 0
    if (!force && lastSignature === signature && now - lastAt < 10_000) return

    this.executionCacheEventSignatures.set(taskId, signature)
    this.executionCacheEventTimestamps.set(taskId, now)
    await this.storage.addEvent('execution_cache_ready', 'Execution cache is warm', taskId, {
      sellWallet,
      spender: cache.spender,
      nonce: cache.nonce,
      hasFee: Boolean(cache.maxFeePerGas || cache.gasPrice),
      balance: cache.balance?.toString(),
      allowance: cache.allowance?.toString(),
    })
    await this.storage.persistOnly()
  }

  private async emitCurrentExecutionCacheSnapshot(
    task: SellTask,
    sellWallet: Address,
    force = false,
  ) {
    const cache = this.executionCaches.get(task.id)
    if (!cache) return
    await this.emitExecutionCacheSnapshot(task.id, sellWallet, cache, force)
  }

  private refreshRollingRemainderPresign(
    task: SellTask,
    sellWallet: Address,
    cache: ExecutionCache,
  ) {
    if (!this.shouldMaintainRollingPresign(task, cache)) {
      this.clearRollingPresignIfPresent(task.id, 'confirmed_remainder')
      return
    }

    const pendingSellBps = pendingPercentToBps(task.pendingSellPercent)
    const balance = cache.balance ?? 0n
    const firstLegAmount = selectSellAmount(balance, pendingSellBps)
    const remainder = balance > firstLegAmount ? balance - firstLegAmount : 0n
    if (remainder === 0n || !cache.allowance || cache.allowance < remainder) {
      this.clearRollingPresignIfPresent(task.id, 'confirmed_remainder')
      return
    }

    const nextHints = nextNonceHints(this.getTransactionHints(task.id).hints)
    if (!nextHints) {
      this.clearRollingPresignIfPresent(task.id, 'confirmed_remainder')
      return
    }

    const key = this.presignKey(task.id, 'confirmed_remainder')
    const cached = this.presignedSwaps.get(key)
    if (cached?.source === 'pending') {
      return
    }
    if (
      cached?.source === 'rolling' &&
      cached.amountIn === remainder.toString() &&
      cached.signed.nonce === nextHints.nonce &&
      Date.now() - cached.createdAtMs <= config.pendingSwapCacheTtlMs
    ) {
      return
    }

    if (cached?.source === 'rolling') this.presignedSwaps.delete(key)

    void this.presignKnownAmountSell({
      task,
      sellWallet,
      pendingTxHash: rollingPresignTxHash,
      detectedAt: new Date().toISOString(),
      amountIn: remainder,
      sellPhase: 'confirmed_remainder',
      transactionHints: nextHints,
      source: 'rolling',
    })
  }

  private refreshRollingFirstBatchPresign(
    task: SellTask,
    sellWallet: Address,
    cache: ExecutionCache,
  ) {
    const pendingSellBps = pendingPercentToBps(task.pendingSellPercent)
    const sellPhase: SellPhase = pendingSellBps >= 10_000 ? 'pending' : 'pending_partial'

    if (!this.shouldMaintainRollingFirstBatchPresign(task, cache)) {
      this.clearRollingPresignIfPresent(task.id, 'pending')
      this.clearRollingPresignIfPresent(task.id, 'pending_partial')
      return
    }

    const balance = cache.balance ?? 0n
    const amountIn = selectSellAmount(balance, pendingSellBps)
    if (amountIn === 0n || !cache.allowance || cache.allowance < amountIn) {
      this.clearRollingPresignIfPresent(task.id, sellPhase)
      return
    }

    const transactionHints = this.getTransactionHints(task.id).hints
    if (transactionHints.nonce === undefined) {
      this.clearRollingPresignIfPresent(task.id, sellPhase)
      return
    }

    const otherPhase: SellPhase = sellPhase === 'pending' ? 'pending_partial' : 'pending'
    this.clearRollingPresignIfPresent(task.id, otherPhase)

    const key = this.presignKey(task.id, sellPhase)
    const cached = this.presignedSwaps.get(key)
    if (
      cached?.source === 'rolling' &&
      cached.amountIn === amountIn.toString() &&
      cached.signed.nonce === transactionHints.nonce &&
      Date.now() - cached.createdAtMs <= config.pendingSwapCacheTtlMs
    ) {
      return
    }

    if (cached?.source === 'rolling') this.presignedSwaps.delete(key)

    void this.presignKnownAmountSell({
      task,
      sellWallet,
      pendingTxHash: rollingPresignTxHash,
      detectedAt: new Date().toISOString(),
      amountIn,
      sellPhase,
      transactionHints,
      source: 'rolling',
    })
  }

  private shouldMaintainRollingPresign(task: SellTask, cache: ExecutionCache) {
    if (!task.ultraFastPendingSell || !task.advancedRemainderPreSign) return false
    if (pendingPercentToBps(task.pendingSellPercent) >= 10_000) return false
    if (config.dryRun || !config.useFlashblocksPrewarmSwap || !this.okx.isConfigured()) return false
    if (!cache.balance || cache.balance === 0n) return false
    if (!cache.allowance || cache.allowance === 0n) return false
    if (!this.isFresh(cache.balanceAtMs) || !this.isFresh(cache.allowanceAtMs)) return false
    if (!this.isFresh(cache.nonceAtMs) || !this.isFresh(cache.feeAtMs)) return false
    return true
  }

  private shouldMaintainRollingFirstBatchPresign(task: SellTask, cache: ExecutionCache) {
    if (!task.ultraFastPendingSell || !task.firstBatchPreSign) return false
    if (config.dryRun || !config.useFlashblocksPrewarmSwap || !this.okx.isConfigured()) return false
    if (!cache.balance || cache.balance === 0n) return false
    if (!cache.allowance || cache.allowance === 0n) return false
    if (!this.isFresh(cache.balanceAtMs) || !this.isFresh(cache.allowanceAtMs)) return false
    if (!this.isFresh(cache.nonceAtMs) || !this.isFresh(cache.feeAtMs)) return false
    return true
  }

  private shouldRefreshSpender(cache: ExecutionCache) {
    return !cache.spenderAtMs || Date.now() - cache.spenderAtMs > config.okxSpenderCacheTtlMs
  }

  private async recordExecutionCacheError(taskId: string, error: unknown) {
    const now = Date.now()
    const last = this.executionCacheErrorTimestamps.get(taskId) ?? 0
    if (now - last < 30_000) return
    this.executionCacheErrorTimestamps.set(taskId, now)
    await this.storage.addEvent('execution_cache_error', errorMessage(error), taskId)
    await this.storage.persistOnly()
  }

  private async refreshWalletTransactionCache(sellWallet: Address) {
    const key = this.walletCacheKey(sellWallet)
    const cached = this.walletTransactionCaches.get(key)
    if (cached && this.isRecentlyRefreshed(cached.nonceAtMs) && this.isRecentlyRefreshed(cached.feeAtMs)) {
      return cached
    }

    const inFlight = this.walletTransactionRefreshesInFlight.get(key)
    if (inFlight) return inFlight

    const refresh = this.refreshWalletTransactionCacheDirect(sellWallet)

    this.walletTransactionRefreshesInFlight.set(key, refresh)
    try {
      return await refresh
    } finally {
      this.walletTransactionRefreshesInFlight.delete(key)
    }
  }

  private async refreshWalletTransactionCacheDirect(sellWallet: Address) {
    const key = this.walletCacheKey(sellWallet)
    const previous = this.walletTransactionCaches.get(key)
    const now = Date.now()
    const [nonceResult, feesResult] = await Promise.allSettled([
      this.chain.getPendingNonce(sellWallet),
      this.chain.estimateFees(),
    ])
    const next: WalletTransactionCache = {
      sellWallet,
      nonce: nonceResult.status === 'fulfilled' ? nonceResult.value : previous?.nonce,
      nonceAtMs: nonceResult.status === 'fulfilled' ? now : previous?.nonceAtMs,
      maxFeePerGas: previous?.maxFeePerGas,
      maxPriorityFeePerGas: previous?.maxPriorityFeePerGas,
      gasPrice: previous?.gasPrice,
      feeAtMs: previous?.feeAtMs,
    }

    if (feesResult.status === 'fulfilled') {
      next.maxFeePerGas = 'maxFeePerGas' in feesResult.value ? feesResult.value.maxFeePerGas : undefined
      next.maxPriorityFeePerGas =
        'maxPriorityFeePerGas' in feesResult.value ? feesResult.value.maxPriorityFeePerGas : undefined
      next.gasPrice = 'gasPrice' in feesResult.value ? feesResult.value.gasPrice : undefined
      next.feeAtMs = now
    }

    if (nonceResult.status === 'rejected' && feesResult.status === 'rejected' && !previous) {
      throw new Error(
        `Transaction cache refresh failed: ${errorMessage(nonceResult.reason)}; ${errorMessage(feesResult.reason)}`,
      )
    }

    this.walletTransactionCaches.set(key, next)
    return next
  }

  private copyTransactionCache(cache: ExecutionCache, transactionCache: WalletTransactionCache) {
    cache.nonce = transactionCache.nonce
    cache.nonceAtMs = transactionCache.nonceAtMs
    cache.maxFeePerGas = transactionCache.maxFeePerGas
    cache.maxPriorityFeePerGas = transactionCache.maxPriorityFeePerGas
    cache.gasPrice = transactionCache.gasPrice
    cache.feeAtMs = transactionCache.feeAtMs
  }

  private hasExecutionCacheForWallet(sellWallet: Address) {
    return [...this.executionCaches.values()].some(
      (cache) => cache.sellWallet.toLowerCase() === sellWallet.toLowerCase(),
    )
  }

  private walletCacheKey(sellWallet: Address) {
    return sellWallet.toLowerCase()
  }

  private shouldWatch(task: SellTask) {
    return task.enabled && task.status === 'armed' && this.hasTriggerSignal(task)
  }

  private hasTriggerSignal(task: SellTask) {
    return Boolean(task.buybackAddress || this.largeBuyConfig(task))
  }

  private largeBuyConfig(task: SellTask) {
    if (!task.largeBuyEnabled) return undefined
    const poolAddresses = (task.largeBuyPoolAddresses ?? []).filter(Boolean)
    if (poolAddresses.length === 0) return undefined
    const minSpendAmount = parseVirtualAmount(task.largeBuyMinVirtualAmount)
    if (minSpendAmount <= 0n) return undefined
    return {
      spendTokenAddress: (task.largeBuySpendTokenAddress ?? config.buybackSpendTokenAddress) as Address,
      poolAddresses,
      minSpendAmount,
    }
  }

  private largeBuyWatcherKey(taskId: string, poolAddress: Address) {
    return `${taskId}:large-buy:${poolAddress.toLowerCase()}`
  }

  private isTaskScopedKey(key: string, taskId: string) {
    return key === taskId || key.startsWith(`${taskId}:`)
  }

  private largeBuyTaskIds() {
    return uniqueTaskIds(this.largeBuyUnwatchers.keys())
  }

  private largeBuyPendingTaskIds() {
    return uniqueTaskIds([
      ...this.largeBuyPendingLogUnwatchers.keys(),
      ...this.largeBuyPendingLogTimers.keys(),
    ])
  }

  private pendingTriggerDetection(task: SellTask, trigger: PendingTrigger): DetectedBuyback {
    if (trigger.triggerKind === 'large_buy') {
      return this.largeBuyDetection({
        task,
        poolAddress: trigger.poolAddress!,
        spendTokenAddress: trigger.spendTokenAddress!,
        minSpendAmount: trigger.minSpendAmount!,
        spendAmount: trigger.amount,
        txHash: trigger.txHash,
        detectedAt: trigger.detectedAt,
        source: 'pending_ultra_fast',
      })
    }

    return {
      taskId: task.id,
      tokenAddress: task.tokenAddress,
      buybackAddress: task.buybackAddress!,
      amount: trigger.amount,
      txHash: trigger.txHash,
      detectedAt: trigger.detectedAt,
      source: 'pending_ultra_fast',
      triggerKind: 'buyback',
    }
  }

  private largeBuyDetection(params: {
    task: SellTask
    poolAddress: Address
    spendTokenAddress: Address
    minSpendAmount: string
    spendAmount: string
    targetAmount?: string
    txHash: Hash
    blockNumber?: bigint
    transactionIndex?: number
    detectedAt: string
    source: 'confirmed' | 'pending_ultra_fast'
    validation?: DetectedBuyback['validation']
  }): DetectedBuyback {
    return {
      taskId: params.task.id,
      tokenAddress: params.task.tokenAddress,
      buybackAddress: params.poolAddress,
      amount: params.targetAmount ?? params.spendAmount,
      txHash: params.txHash,
      blockNumber: params.blockNumber,
      transactionIndex: params.transactionIndex,
      detectedAt: params.detectedAt,
      source: params.source,
      triggerKind: 'large_buy',
      largeBuy: {
        poolAddress: params.poolAddress,
        spendTokenAddress: params.spendTokenAddress,
        spendAmount: params.spendAmount,
        minSpendAmount: params.minSpendAmount,
        targetAmount: params.targetAmount,
      },
      validation: params.validation,
    }
  }

  private async pollPendingLogs(taskId: string) {
    if (this.pendingLogPollsInFlight.has(taskId)) return
    const task = this.storage.getTask(taskId)
    if (!task || !this.shouldWatch(task)) {
      if (this.lockedTasks.has(taskId)) return
      this.stopPendingLogPolling(taskId)
      return
    }

    this.pendingLogPollsInFlight.add(taskId)
    try {
      const logs = await this.chain.getPendingTransferLogs({
        tokenAddress: task.tokenAddress,
        to: task.buybackAddress!,
        groupIndex: this.chain.selectFlashblocksRoute(task.id).groupIndex,
      })
      if (logs.length > 0) await this.handlePendingLogs(task.id, logs)
    } catch (error) {
      await this.recordPendingLogError(taskId, error)
    } finally {
      this.pendingLogPollsInFlight.delete(taskId)
    }
  }

  private async pollLargeBuyPendingLogs(taskId: string, poolAddress: Address) {
    const key = this.largeBuyWatcherKey(taskId, poolAddress)
    if (this.largeBuyPendingLogPollsInFlight.has(key)) return
    const task = this.storage.getTask(taskId)
    const largeBuy = task ? this.largeBuyConfig(task) : undefined
    if (!task || !this.shouldWatch(task) || !largeBuy) {
      if (this.lockedTasks.has(taskId)) return
      this.stopLargeBuyPendingLogPolling(taskId)
      return
    }

    this.largeBuyPendingLogPollsInFlight.add(key)
    try {
      const logs = await this.chain.getPendingTransferLogs({
        tokenAddress: largeBuy.spendTokenAddress,
        to: poolAddress,
        groupIndex: this.chain.selectFlashblocksRoute(task.id).groupIndex,
      })
      if (logs.length > 0) await this.handleLargeBuyPendingLogs(task.id, poolAddress, logs)
    } catch (error) {
      await this.recordLargeBuyPendingLogError(taskId, poolAddress, error)
    } finally {
      this.largeBuyPendingLogPollsInFlight.delete(key)
    }
  }

  private async recordPendingLogError(taskId: string, error: unknown) {
    const now = Date.now()
    const last = this.pendingLogErrorTimestamps.get(taskId) ?? 0
    if (now - last < 30_000) return
    this.pendingLogErrorTimestamps.set(taskId, now)
    const message = error instanceof Error ? error.message : String(error)
    await this.storage.addEvent('pending_watch_error', `Flashblocks pending log error: ${message}`, taskId)
    await this.storage.persistOnly()
  }

  private async recordLargeBuyPendingLogError(taskId: string, poolAddress: Address, error: unknown) {
    const key = this.largeBuyWatcherKey(taskId, poolAddress)
    const now = Date.now()
    const last = this.largeBuyPendingLogErrorTimestamps.get(key) ?? 0
    if (now - last < 30_000) return
    this.largeBuyPendingLogErrorTimestamps.set(key, now)
    const message = error instanceof Error ? error.message : String(error)
    await this.storage.addEvent('pending_watch_error', `Large buy Flashblocks pending log error: ${message}`, taskId, {
      poolAddress,
    })
    await this.storage.persistOnly()
  }

  private async handleLogs(taskId: string, logs: Log[]) {
    if (this.lockedTasks.has(taskId)) return

    const task = this.storage.getTask(taskId)
    if (!task || !this.shouldWatch(task)) return

    const log = logs[0]
    if (!log) return

    this.lockedTasks.add(taskId)

    try {
      const typedLog = log as Log & {
        args?: { value?: bigint }
        transactionHash?: `0x${string}` | null
        blockNumber?: bigint | null
        transactionIndex?: number | null
      }
      const detectedAt = new Date().toISOString()
      const amount = String(typedLog.args?.value ?? 0n)

      if (!this.isInsideWindow(task, detectedAt)) {
        await this.storage.addEvent('watch_skipped', 'Detected buyback transfer outside trigger window', taskId, {
          detectedAt,
          txHash: typedLog.transactionHash,
        })
        await this.storage.persistOnly()
        return
      }

      if (!typedLog.transactionHash) {
        await this.storage.addEvent('buyback_rejected', 'Buyback transfer has no transaction hash', taskId, {
          detectedAt,
        })
        await this.storage.persistOnly()
        return
      }

      const validation = config.requireBuybackTxValidation
        ? await validateBuybackTransaction({
            publicClient: this.chain.publicClient,
            txHash: typedLog.transactionHash,
            buybackAddress: task.buybackAddress!,
            spendTokenAddress: config.buybackSpendTokenAddress as Address,
          })
        : undefined

      if (validation && !validation.accepted) {
        this.prewarmedSwaps.delete(taskId)
        await this.storage.addEvent('buyback_rejected', validation.reason, taskId, {
          txHash: typedLog.transactionHash,
          txFrom: validation.txFrom,
          spendTokenAddress: validation.spendTokenAddress,
          spendTransfers: validation.spendTransfers,
        })
        await this.storage.persistOnly()
        return
      }

      const detection: DetectedBuyback = {
        taskId,
        tokenAddress: task.tokenAddress,
        buybackAddress: task.buybackAddress!,
        amount,
        txHash: typedLog.transactionHash ?? undefined,
        blockNumber: typedLog.blockNumber ?? undefined,
        transactionIndex: typedLog.transactionIndex ?? undefined,
        detectedAt,
        source: 'confirmed',
        validation,
      }

      await this.executeSell(detection)
    } finally {
      this.lockedTasks.delete(taskId)
      await this.refreshTask(taskId)
    }
  }

  private async handleLargeBuyLogs(taskId: string, poolAddress: Address, logs: Log[]) {
    if (this.lockedTasks.has(taskId)) return

    const task = this.storage.getTask(taskId)
    const largeBuy = task ? this.largeBuyConfig(task) : undefined
    if (!task || !this.shouldWatch(task) || !largeBuy) return

    const candidates = logs.filter((log) => BigInt(readTransferValue(log)) >= largeBuy.minSpendAmount)
    const log = candidates[0]
    if (!log) return

    this.lockedTasks.add(taskId)

    try {
      const typedLog = log as Log & {
        transactionHash?: Hash | null
        blockNumber?: bigint | null
        transactionIndex?: number | null
      }
      const detectedAt = new Date().toISOString()
      const spendAmount = readTransferValue(typedLog)

      if (!this.isInsideWindow(task, detectedAt)) {
        await this.storage.addEvent('watch_skipped', 'Detected large buy outside trigger window', taskId, {
          detectedAt,
          txHash: typedLog.transactionHash,
          poolAddress,
        })
        await this.storage.persistOnly()
        return
      }

      if (!typedLog.transactionHash) {
        await this.storage.addEvent('buyback_rejected', 'Large buy transfer has no transaction hash', taskId, {
          detectedAt,
          poolAddress,
        })
        await this.storage.persistOnly()
        return
      }

      const validation = await validateLargeBuyTransaction({
        publicClient: this.chain.publicClient,
        txHash: typedLog.transactionHash,
        tokenAddress: task.tokenAddress,
        spendTokenAddress: largeBuy.spendTokenAddress,
        poolAddresses: [poolAddress],
        minSpendAmount: largeBuy.minSpendAmount,
      })

      if (!validation.accepted) {
        await this.storage.addEvent('buyback_rejected', validation.reason, taskId, {
          txHash: typedLog.transactionHash,
          poolAddress,
          spendTokenAddress: validation.spendTokenAddress,
          minSpendAmount: validation.minSpendAmount,
          spendTransfers: validation.spendTransfers,
          targetTransfers: validation.targetTransfers,
        })
        await this.storage.persistOnly()
        return
      }

      const detection = this.largeBuyDetection({
        task,
        poolAddress: validation.poolAddress ?? poolAddress,
        spendTokenAddress: largeBuy.spendTokenAddress,
        minSpendAmount: largeBuy.minSpendAmount.toString(),
        spendAmount: validation.spendAmount ?? spendAmount,
        targetAmount: validation.targetAmount,
        txHash: typedLog.transactionHash,
        blockNumber: typedLog.blockNumber ?? undefined,
        transactionIndex: typedLog.transactionIndex ?? undefined,
        detectedAt,
        source: 'confirmed',
        validation,
      })

      await this.executeSell(detection)
    } finally {
      this.lockedTasks.delete(taskId)
      await this.refreshTask(taskId)
    }
  }

  private async handlePendingLogs(taskId: string, logs: Log[]) {
    const task = this.storage.getTask(taskId)
    if (!task || !this.shouldWatch(task)) return
    const route = this.chain.selectFlashblocksRoute(task.id)

    for (const log of logs) {
      const typedLog = log as Log & {
        args?: { value?: bigint }
        transactionHash?: Hash | null
        logIndex?: number | null
        transactionIndex?: number | null
      }
      if (!typedLog.transactionHash) continue

      const key = this.pendingLogKey(task, typedLog)
      if (!this.rememberPreconfirmedLog(key)) continue

      const detectedAt = new Date().toISOString()
      if (!this.isInsideWindow(task, detectedAt)) {
        await this.storage.addEvent('pending_prewarm_skipped', 'Preconfirmed buyback is outside trigger window', taskId, {
          txHash: typedLog.transactionHash,
          detectedAt,
        })
        await this.storage.persistOnly()
        continue
      }

      const amount = readTransferValue(typedLog)
      await this.storage.addEvent('pending_buyback_detected', 'Preconfirmed buyback token inflow detected', taskId, {
        amount,
        txHash: typedLog.transactionHash,
        source: 'flashblocks_pending_logs',
        pendingRpcGroup: route.groupIndex + 1,
        pendingRpcGroups: route.groupCount,
        detectedAt,
      })
      await this.storage.persistOnly()
      if (task.ultraFastPendingSell) {
        void this.executeUltraFastPendingSell(task.id, typedLog.transactionHash, amount, detectedAt)
      } else {
        void this.confirmPendingBuyback(task.id, typedLog.transactionHash, amount)
        void this.prewarmSell(task, typedLog.transactionHash, detectedAt)
      }
    }
  }

  private async handleLargeBuyPendingLogs(taskId: string, poolAddress: Address, logs: Log[]) {
    const task = this.storage.getTask(taskId)
    const largeBuy = task ? this.largeBuyConfig(task) : undefined
    if (!task || !this.shouldWatch(task) || !largeBuy) return
    const route = this.chain.selectFlashblocksRoute(task.id)

    for (const log of logs) {
      const typedLog = log as Log & {
        transactionHash?: Hash | null
        logIndex?: number | null
        transactionIndex?: number | null
      }
      if (!typedLog.transactionHash) continue

      const spendAmount = readTransferValue(typedLog)
      if (BigInt(spendAmount) < largeBuy.minSpendAmount) continue

      const key = this.pendingLogKey(task, typedLog, `large-buy:${poolAddress.toLowerCase()}`)
      if (!this.rememberPreconfirmedLog(key)) continue

      const detectedAt = new Date().toISOString()
      if (!this.isInsideWindow(task, detectedAt)) {
        await this.storage.addEvent('pending_prewarm_skipped', 'Preconfirmed large buy is outside trigger window', taskId, {
          txHash: typedLog.transactionHash,
          poolAddress,
          detectedAt,
        })
        await this.storage.persistOnly()
        continue
      }

      await this.storage.addEvent('pending_large_buy_detected', 'Preconfirmed large VIRTUAL buy detected', taskId, {
        amount: spendAmount,
        txHash: typedLog.transactionHash,
        poolAddress,
        spendTokenAddress: largeBuy.spendTokenAddress,
        minSpendAmount: largeBuy.minSpendAmount.toString(),
        source: 'flashblocks_pending_logs',
        pendingRpcGroup: route.groupIndex + 1,
        pendingRpcGroups: route.groupCount,
        detectedAt,
      })
      await this.storage.persistOnly()

      const trigger: PendingTrigger = {
        taskId: task.id,
        txHash: typedLog.transactionHash,
        amount: spendAmount,
        detectedAt,
        triggerKind: 'large_buy',
        poolAddress,
        spendTokenAddress: largeBuy.spendTokenAddress,
        minSpendAmount: largeBuy.minSpendAmount.toString(),
      }

      if (task.ultraFastPendingSell && trigger.triggerKind === 'buyback') {
        void this.executeUltraFastPendingSell(trigger)
      } else {
        void this.confirmPendingBuyback(trigger)
        void this.prewarmSell(task, typedLog.transactionHash, detectedAt)
      }
    }
  }

  private async executeUltraFastPendingSell(
    triggerOrTaskId: PendingTrigger | string,
    legacyPendingTxHash?: Hash,
    legacyPendingAmount?: string,
    legacyDetectedAt?: string,
  ) {
    const trigger =
      typeof triggerOrTaskId === 'string'
        ? {
            taskId: triggerOrTaskId,
            txHash: legacyPendingTxHash!,
            amount: legacyPendingAmount!,
            detectedAt: legacyDetectedAt!,
            triggerKind: 'buyback' as const,
          }
        : triggerOrTaskId
    const taskId = trigger.taskId
    const pendingTxHash = trigger.txHash
    const pendingAmount = trigger.amount
    const detectedAt = trigger.detectedAt

    if (this.lockedTasks.has(taskId)) return
    this.lockedTasks.add(taskId)

    try {
      const task = this.storage.getTask(taskId)
      if (!task || !this.shouldWatch(task) || !task.ultraFastPendingSell) return
      if (trigger.triggerKind === 'buyback' && !task.buybackAddress) return
      const pendingSellBps = pendingPercentToBps(task.pendingSellPercent)
      const isSplitSell = pendingSellBps < 10_000
      const useAdvancedPresign = isSplitSell && Boolean(task.advancedRemainderPreSign)
      let pendingRemainderAmount: bigint | undefined
      let presignNonce: number | undefined
      let presignSkipRecorded = false
      const startRemainderPresign = (
        sellWallet: Address,
        amountIn: bigint,
        transactionHints?: TransactionHints,
      ) => {
        const nextHints = nextNonceHints(transactionHints)
        if (!nextHints) {
          if (!presignSkipRecorded) {
            presignSkipRecorded = true
            void this.recordPresignSkipped(
              task.id,
              pendingTxHash,
              'Second batch pre-sign skipped because cached nonce is not ready',
              'confirmed_remainder',
            )
          }
          return false
        }
        if (presignNonce === nextHints.nonce) return true
        presignNonce = nextHints.nonce
        void this.presignKnownAmountSell({
          task,
          sellWallet,
          pendingTxHash,
          detectedAt,
          amountIn,
          sellPhase: 'confirmed_remainder',
          transactionHints: nextHints,
          source: 'pending',
        })
        return true
      }
      const refreshAndStartRemainderPresign = (sellWallet: Address, amountIn: bigint) => {
        void (async () => {
          try {
            const hintState = await this.getRequiredTransactionHints(task, sellWallet)
            startRemainderPresign(sellWallet, amountIn, hintState.hints)
          } catch (error) {
            await this.storage.addEvent('pending_presign_failed', errorMessage(error), task.id, {
              txHash: pendingTxHash,
              amount: amountIn.toString(),
              sellPhase: 'confirmed_remainder',
              source: 'pending_signal',
            })
            await this.storage.persistOnly()
          }
        })()
      }
      const confirmationPromise = isSplitSell
        ? this.waitForPendingBuybackConfirmation(trigger, undefined, undefined, {
            allowActiveTask: true,
          })
        : undefined
      const triggerLabel = trigger.triggerKind === 'large_buy' ? 'large buy' : 'buyback'

      await this.storage.addEvent(
        'ultra_fast_pending_sell',
        isSplitSell
          ? `Ultra-fast split mode is selling part of the balance from pending ${triggerLabel} signal`
          : `Ultra-fast mode is selling immediately from pending ${triggerLabel} signal`,
        taskId,
        {
          txHash: pendingTxHash,
          amount: pendingAmount,
          detectedAt,
          source: 'flashblocks_pending_logs',
          triggerKind: trigger.triggerKind,
          poolAddress: trigger.poolAddress,
          spendTokenAddress: trigger.spendTokenAddress,
          minSpendAmount: trigger.minSpendAmount,
          sellPhase: isSplitSell ? 'pending_partial' : 'pending',
          sellPercent: bpsToPercent(pendingSellBps),
        },
      )
      await this.storage.persistOnly()

      const soldPendingLeg = await this.executeSell({
        ...this.pendingTriggerDetection(task, trigger),
        sellBps: pendingSellBps,
        sellPhase: isSplitSell ? 'pending_partial' : 'pending',
        keepTaskOpenAfterSell: isSplitSell,
        onAmountReady: isSplitSell
          ? ({ amountToSell, balance, sellWallet }) => {
              const remainder = balance > amountToSell ? balance - amountToSell : 0n
              if (remainder === 0n) return
              pendingRemainderAmount = remainder
              if (useAdvancedPresign) {
                refreshAndStartRemainderPresign(sellWallet, remainder)
                return
              }
              void this.prewarmKnownAmountSell({
                task,
                sellWallet,
                pendingTxHash,
                detectedAt,
                amountIn: remainder,
                sellPhase: 'confirmed_remainder',
              })
            }
          : undefined,
        onTransactionHintsReady: useAdvancedPresign
          ? (context) => {
              if (!pendingRemainderAmount || pendingRemainderAmount === 0n) return
              startRemainderPresign(context.sellWallet, pendingRemainderAmount, context.transactionHints)
            }
          : undefined,
      })

      if (!isSplitSell || !soldPendingLeg) return

      const confirmed = await confirmationPromise
      if (!confirmed) return

      const refreshedTask = this.storage.getTask(taskId)
      if (!refreshedTask || !this.shouldWatch(refreshedTask)) return

      await this.executeSell({
        ...confirmed.detection,
        tokenAddress: refreshedTask.tokenAddress,
        buybackAddress: confirmed.detection.buybackAddress,
        fixedAmountIn: pendingRemainderAmount?.toString(),
        sellPhase: 'confirmed_remainder',
        forceLiveBalance: pendingRemainderAmount === undefined,
        forceLiveAllowance: false,
        requireExplicitNonce: true,
      })
    } finally {
      this.lockedTasks.delete(taskId)
      await this.refreshTask(taskId)
    }
  }

  private async confirmPendingBuyback(
    triggerOrTaskId: PendingTrigger | string,
    legacyTxHash?: Hash,
    legacyPendingAmount?: string,
    options: {
      assumeLocked?: boolean
      sellPhase?: SellPhase
      forceLiveBalance?: boolean
      forceLiveAllowance?: boolean
    } = {},
  ) {
    const trigger =
      typeof triggerOrTaskId === 'string'
        ? {
            taskId: triggerOrTaskId,
            txHash: legacyTxHash!,
            amount: legacyPendingAmount!,
            detectedAt: new Date().toISOString(),
            triggerKind: 'buyback' as const,
          }
        : triggerOrTaskId
    const taskId = trigger.taskId
    const confirmed = await this.waitForPendingBuybackConfirmation(trigger)
    if (!confirmed) return

    if (!options.assumeLocked) {
      if (this.lockedTasks.has(taskId)) return
      this.lockedTasks.add(taskId)
    }

    try {
      const refreshedTask = this.storage.getTask(taskId)
      if (!refreshedTask || !this.shouldWatch(refreshedTask)) return

      await this.executeSell({
        ...confirmed.detection,
        tokenAddress: refreshedTask.tokenAddress,
        buybackAddress: confirmed.detection.buybackAddress,
        sellPhase: options.sellPhase ?? 'confirmed',
        forceLiveBalance: options.forceLiveBalance,
        forceLiveAllowance: options.forceLiveAllowance,
      })
    } finally {
      if (!options.assumeLocked) {
        this.lockedTasks.delete(taskId)
        await this.refreshTask(taskId)
      }
    }
  }

  private async waitForPendingBuybackConfirmation(
    triggerOrTaskId: PendingTrigger | string,
    legacyTxHash?: Hash,
    legacyPendingAmount?: string,
    options: { allowActiveTask?: boolean } = {},
  ): Promise<ConfirmedPendingBuyback | undefined> {
    const trigger =
      typeof triggerOrTaskId === 'string'
        ? {
            taskId: triggerOrTaskId,
            txHash: legacyTxHash!,
            amount: legacyPendingAmount!,
            detectedAt: new Date().toISOString(),
            triggerKind: 'buyback' as const,
          }
        : triggerOrTaskId
    const taskId = trigger.taskId
    const txHash = trigger.txHash
    const pendingAmount = trigger.amount
    const confirmationKey = `${taskId}:${txHash.toLowerCase()}:${trigger.triggerKind}:${trigger.poolAddress?.toLowerCase() ?? 'buyback'}`
    if (this.pendingConfirmations.has(confirmationKey)) return undefined
    this.pendingConfirmations.add(confirmationKey)

    try {
      const receipt = await this.chain.waitForReceipt(txHash)
      const task = this.storage.getTask(taskId)
      if (!task || !this.canUsePendingConfirmation(task, options.allowActiveTask)) return undefined

      const refreshedTask = this.storage.getTask(taskId)
      if (!refreshedTask || !this.canUsePendingConfirmation(refreshedTask, options.allowActiveTask)) {
        return undefined
      }

      if (receipt.status !== 'success') {
        await this.storage.addEvent('buyback_rejected', 'Preconfirmed buyback transaction failed on-chain', taskId, {
          txHash,
        })
        await this.storage.persistOnly()
        return undefined
      }

      const validation =
        trigger.triggerKind === 'large_buy'
          ? await validateLargeBuyTransaction({
              publicClient: this.chain.publicClient,
              txHash,
              tokenAddress: refreshedTask.tokenAddress,
              spendTokenAddress: trigger.spendTokenAddress!,
              poolAddresses: [trigger.poolAddress!],
              minSpendAmount: BigInt(trigger.minSpendAmount!),
              receipt,
            })
          : config.requireBuybackTxValidation
            ? await validateBuybackTransaction({
                publicClient: this.chain.publicClient,
                txHash,
                buybackAddress: refreshedTask.buybackAddress!,
                spendTokenAddress: config.buybackSpendTokenAddress as Address,
                receipt,
              })
            : undefined

      if (validation && !validation.accepted) {
        this.prewarmedSwaps.delete(taskId)
        await this.storage.addEvent('buyback_rejected', validation.reason, taskId, {
          txHash,
          spendTokenAddress: validation.spendTokenAddress,
          spendTransfers: validation.spendTransfers,
          targetTransfers: 'targetTransfers' in validation ? validation.targetTransfers : undefined,
        })
        await this.storage.persistOnly()
        return undefined
      }

      const transfer =
        trigger.triggerKind === 'large_buy'
          ? undefined
          : this.findBuybackTransfer(refreshedTask, receipt.logs)
      if (!transfer) {
        if (trigger.triggerKind === 'large_buy' && validation && 'targetAmount' in validation) {
          // Large-buy validation already proved target token flowed out of the pool.
        } else {
          await this.storage.addEvent(
            'buyback_rejected',
            'Confirmed pending transaction has no target token transfer into buyback address',
            taskId,
            { txHash },
          )
          await this.storage.persistOnly()
          return undefined
        }
      }

      const confirmedAt = new Date().toISOString()
      if (!this.isInsideWindow(refreshedTask, confirmedAt)) {
        await this.storage.addEvent('watch_skipped', 'Confirmed pending buyback is outside trigger window', taskId, {
          confirmedAt,
          txHash,
        })
        await this.storage.persistOnly()
        return undefined
      }

      return {
        task: refreshedTask,
        detection:
          trigger.triggerKind === 'large_buy' && validation && 'targetTransfers' in validation
            ? this.largeBuyDetection({
                task: refreshedTask,
                poolAddress: validation.poolAddress ?? trigger.poolAddress!,
                spendTokenAddress: trigger.spendTokenAddress!,
                minSpendAmount: trigger.minSpendAmount!,
                spendAmount: validation.spendAmount ?? pendingAmount,
                targetAmount: validation.targetAmount,
                txHash,
                blockNumber: receipt.blockNumber,
                transactionIndex: receiptTransactionIndex(receipt.transactionIndex),
                detectedAt: confirmedAt,
                source: 'confirmed',
                validation,
              })
            : {
                taskId,
                tokenAddress: refreshedTask.tokenAddress,
                buybackAddress: refreshedTask.buybackAddress!,
                amount: transfer?.value || pendingAmount,
                txHash,
                blockNumber: receipt.blockNumber,
                transactionIndex: receiptTransactionIndex(receipt.transactionIndex),
                detectedAt: confirmedAt,
                source: 'confirmed',
                triggerKind: 'buyback',
                validation,
              },
      }
    } catch (error) {
      await this.storage.addEvent('pending_prewarm_failed', `Pending confirmation failed: ${errorMessage(error)}`, taskId, {
        txHash,
      })
      await this.storage.persistOnly()
    } finally {
      this.pendingConfirmations.delete(confirmationKey)
    }
  }

  private canUsePendingConfirmation(task: SellTask, allowActiveTask = false) {
    if (!task.enabled || !this.hasTriggerSignal(task)) return false
    if (!allowActiveTask) return this.shouldWatch(task)
    return ['armed', 'triggered', 'selling'].includes(task.status)
  }

  private async prewarmSell(task: SellTask, pendingTxHash: Hash, detectedAt: string) {
    if (!config.useFlashblocksPrewarmSwap) {
      await this.storage.addEvent('pending_prewarm_skipped', 'Flashblocks prewarm swap cache is disabled', task.id, {
        txHash: pendingTxHash,
      })
      await this.storage.persistOnly()
      return
    }

    if (config.dryRun) {
      await this.storage.addEvent('pending_prewarm_skipped', 'DRY_RUN=true; OKX swap was not prewarmed', task.id, {
        txHash: pendingTxHash,
      })
      await this.storage.persistOnly()
      return
    }

    if (!this.okx.isConfigured()) {
      await this.storage.addEvent('pending_prewarm_skipped', 'OKX API is not configured; cannot prewarm swap', task.id, {
        txHash: pendingTxHash,
      })
      await this.storage.persistOnly()
      return
    }

    if (this.prewarmingTasks.has(task.id)) return
    this.prewarmingTasks.add(task.id)

    try {
      const sellWallet = this.resolveSellWallet(task)
      const balanceState = await this.getBalanceState(task, sellWallet)
      const balance = balanceState.balance
      if (balance === 0n) {
        await this.storage.addEvent('pending_prewarm_skipped', 'Token balance is 0; no swap to prewarm', task.id, {
          txHash: pendingTxHash,
          sellWallet,
          source: balanceState.source,
        })
        return
      }

      const allowanceState = await this.getAllowanceState(task, sellWallet, balance)

      if (allowanceState.allowance < balance) {
        await this.storage.addEvent(
          'pending_prewarm_skipped',
          'Allowance is too low; run prepare approval before relying on pending prewarm',
          task.id,
          {
            txHash: pendingTxHash,
            spender: allowanceState.spender,
            allowance: allowanceState.allowance.toString(),
            required: balance.toString(),
            source: allowanceState.source,
          },
        )
        return
      }

      const okxStartedAt = new Date().toISOString()
      const swap = await this.okx.getSwap({
        chainIndex: task.chainIndex,
        amount: balance.toString(),
        fromTokenAddress: task.tokenAddress,
        toTokenAddress: task.toTokenAddress,
        slippagePercent: String(task.slippagePercent),
        priceImpactProtectionPercent: String(task.priceImpactProtectionPercent),
        userWalletAddress: sellWallet,
        gasLevel: 'fast',
      })
      const okxEndedAt = new Date().toISOString()

      this.prewarmedSwaps.set(task.id, {
        taskId: task.id,
        pendingTxHash,
        sellPhase: 'confirmed',
        amountIn: balance.toString(),
        swap,
        detectedAt,
        okxStartedAt,
        okxEndedAt,
        createdAtMs: Date.now(),
      })

      await this.storage.addEvent('pending_prewarm_ready', 'OKX swap quote prewarmed for confirmed trigger', task.id, {
        txHash: pendingTxHash,
        amount: balance.toString(),
        balanceSource: balanceState.source,
        sellPhase: 'confirmed',
        estimatedOutput: swap.routerResult.toTokenAmount,
        priceImpactPercent: swap.routerResult.priceImpactPercent,
      })
    } catch (error) {
      await this.storage.addEvent('pending_prewarm_failed', errorMessage(error), task.id, {
        txHash: pendingTxHash,
      })
    } finally {
      this.prewarmingTasks.delete(task.id)
      await this.storage.persistOnly()
    }
  }

  private async prewarmKnownAmountSell(params: {
    task: SellTask
    sellWallet: Address
    pendingTxHash: Hash
    detectedAt: string
    amountIn: bigint
    sellPhase: SellPhase
  }): Promise<PrewarmedSwap | undefined> {
    const { amountIn, detectedAt, pendingTxHash, sellPhase, sellWallet, task } = params
    if (!config.useFlashblocksPrewarmSwap || config.dryRun || !this.okx.isConfigured()) return undefined
    if (amountIn === 0n) return undefined

    const prewarmKey = `${task.id}:${sellPhase}`
    const cached = this.prewarmedSwaps.get(task.id)
    if (
      cached &&
      cached.pendingTxHash.toLowerCase() === pendingTxHash.toLowerCase() &&
      cached.sellPhase === sellPhase &&
      cached.amountIn === amountIn.toString() &&
      Date.now() - cached.createdAtMs <= config.pendingSwapCacheTtlMs
    ) {
      return cached
    }
    if (this.prewarmingTasks.has(prewarmKey)) {
      return this.waitForPrewarmedSwap(task.id, pendingTxHash, amountIn.toString(), sellPhase, 750)
    }
    this.prewarmingTasks.add(prewarmKey)

    try {
      const allowanceState = await this.getAllowanceState(task, sellWallet, amountIn)
      if (allowanceState.allowance < amountIn) {
        await this.storage.addEvent(
          'pending_prewarm_skipped',
          `Allowance is too low; ${preSignPhaseLabel(sellPhase).toLowerCase()} prewarm skipped`,
          task.id,
          {
            txHash: pendingTxHash,
            spender: allowanceState.spender,
            allowance: allowanceState.allowance.toString(),
            required: amountIn.toString(),
            sellPhase,
            source: allowanceState.source,
          },
        )
        return undefined
      }

      const okxStartedAt = new Date().toISOString()
      const swap = await this.okx.getSwap({
        chainIndex: task.chainIndex,
        amount: amountIn.toString(),
        fromTokenAddress: task.tokenAddress,
        toTokenAddress: task.toTokenAddress,
        slippagePercent: String(task.slippagePercent),
        priceImpactProtectionPercent: String(task.priceImpactProtectionPercent),
        userWalletAddress: sellWallet,
        gasLevel: 'fast',
      })
      const okxEndedAt = new Date().toISOString()

      const currentTask = this.storage.getTask(task.id)
      if (!currentTask || ['sold', 'dry_run_complete', 'failed'].includes(currentTask.status)) {
        return undefined
      }

      const prewarmed: PrewarmedSwap = {
        taskId: task.id,
        pendingTxHash,
        sellPhase,
        amountIn: amountIn.toString(),
        swap,
        detectedAt,
        okxStartedAt,
        okxEndedAt,
        createdAtMs: Date.now(),
      }
      this.prewarmedSwaps.set(task.id, prewarmed)

      await this.storage.addEvent('pending_prewarm_ready', `OKX swap quote prewarmed for ${preSignPhaseLabel(sellPhase).toLowerCase()}`, task.id, {
        txHash: pendingTxHash,
        amount: amountIn.toString(),
        sellPhase,
        estimatedOutput: swap.routerResult.toTokenAmount,
        priceImpactPercent: swap.routerResult.priceImpactPercent,
      })
      return prewarmed
    } catch (error) {
      await this.storage.addEvent('pending_prewarm_failed', errorMessage(error), task.id, {
        txHash: pendingTxHash,
        sellPhase,
      })
      return undefined
    } finally {
      this.prewarmingTasks.delete(prewarmKey)
      await this.storage.persistOnly()
    }
  }

  private async presignKnownAmountSell(params: {
    task: SellTask
    sellWallet: Address
    pendingTxHash: Hash
    detectedAt: string
    amountIn: bigint
    sellPhase: SellPhase
    transactionHints: TransactionHints
    source?: 'pending' | 'rolling'
  }): Promise<PresignedSwap | undefined> {
    const {
      amountIn,
      detectedAt,
      pendingTxHash,
      sellPhase,
      sellWallet,
      source = 'pending',
      task,
      transactionHints,
    } = params
    if (!this.canPresignSellPhase(task, sellPhase) || config.dryRun || !this.okx.isConfigured()) return undefined
    if (amountIn === 0n) return undefined
    if (transactionHints.nonce === undefined) {
      await this.recordPresignSkipped(
        task.id,
        pendingTxHash,
        `${preSignPhaseLabel(sellPhase)} pre-sign skipped because cached nonce is not ready`,
        sellPhase,
      )
      return undefined
    }

    const key = this.presignKey(task.id, sellPhase)
    const cached = this.presignedSwaps.get(key)
    if (this.presignedSwapMatchesRequest(cached, pendingTxHash, amountIn.toString(), transactionHints, source)) {
      return cached
    }

    const requestKey = this.presignRequestKey(task.id, sellPhase, amountIn.toString(), transactionHints.nonce)
    const inFlight = this.presigningSwaps.get(requestKey)
    if (inFlight) return inFlight

    const startedAtMs = Date.now()
    const promise = (async () => {
      try {
        const prewarmed =
          source === 'rolling'
            ? await this.getRollingPresignSwap({
                task,
                sellWallet,
                pendingTxHash,
                detectedAt,
                amountIn,
                sellPhase,
              })
            : await this.prewarmKnownAmountSell({
                task,
                sellWallet,
                pendingTxHash,
                detectedAt,
                amountIn,
                sellPhase,
              })
        if (!prewarmed) {
          if (source === 'pending') {
            await this.recordPresignSkipped(
              task.id,
              pendingTxHash,
              `${preSignPhaseLabel(sellPhase)} pre-sign skipped because OKX prewarm quote is not ready`,
              sellPhase,
            )
          }
          return undefined
        }

        const invalidatedAt = this.presignInvalidatedAt.get(task.id) ?? 0
        if (invalidatedAt > startedAtMs) return undefined

        const timing: TransactionTiming = {}
        const signed = await this.chain.signSwapTransaction(
          this.applyTaskGasMultiplierToSwapTx(prewarmed.swap.tx, task),
          transactionHints,
          timing,
          task.id,
        )
        const currentTask = this.storage.getTask(task.id)
        if (!currentTask || ['sold', 'dry_run_complete', 'failed'].includes(currentTask.status)) {
          return undefined
        }
        if ((this.presignInvalidatedAt.get(task.id) ?? 0) > startedAtMs) return undefined

        const presigned: PresignedSwap = {
          ...prewarmed,
          source,
          signed,
          timing,
          transactionHints,
        }
        const existingPresign = this.presignedSwaps.get(key)
        if (existingPresign?.source === 'pending' && source === 'rolling') {
          return existingPresign
        }
        this.presignedSwaps.set(key, presigned)
        await this.storage.addEvent('pending_presign_ready', source === 'rolling'
          ? `Rolling ${preSignPhaseLabel(sellPhase).toLowerCase()} swap transaction pre-signed`
          : `${preSignPhaseLabel(sellPhase)} swap transaction pre-signed`, task.id, {
          txHash: pendingTxHash,
          signedTxHash: signed.hash,
          amount: amountIn.toString(),
          nonce: signed.nonce ?? transactionHints.nonce,
          sellPhase,
          source: source === 'rolling' ? 'rolling_cache' : 'pending_signal',
          estimatedOutput: prewarmed.swap.routerResult.toTokenAmount,
          priceImpactPercent: prewarmed.swap.routerResult.priceImpactPercent,
          prepareMs: durationMs(timing.transactionPrepareStartedAt, timing.transactionPreparedAt),
          signMs: durationMs(timing.transactionSignStartedAt, timing.signedAt),
        })
        await this.storage.persistOnly()
        return presigned
      } catch (error) {
        await this.storage.addEvent('pending_presign_failed', errorMessage(error), task.id, {
          txHash: pendingTxHash,
          amount: amountIn.toString(),
          nonce: transactionHints.nonce,
          sellPhase,
          source: source === 'rolling' ? 'rolling_cache' : 'pending_signal',
        })
        await this.storage.persistOnly()
        return undefined
      } finally {
        this.presigningSwaps.delete(requestKey)
      }
    })()

    this.presigningSwaps.set(requestKey, promise)
    return promise
  }

  private async getRollingPresignSwap(params: {
    task: SellTask
    sellWallet: Address
    pendingTxHash: Hash
    detectedAt: string
    amountIn: bigint
    sellPhase: SellPhase
  }): Promise<PrewarmedSwap | undefined> {
    const { amountIn, detectedAt, pendingTxHash, sellPhase, sellWallet, task } = params
    const currentTask = this.storage.getTask(task.id)
    if (!currentTask || !this.shouldWatch(currentTask)) return undefined

    const cache = this.executionCaches.get(task.id)
    if (!cache || !cache.allowance || cache.allowance < amountIn) return undefined

    const okxStartedAt = new Date().toISOString()
    const swap = await this.okx.getSwap({
      chainIndex: task.chainIndex,
      amount: amountIn.toString(),
      fromTokenAddress: task.tokenAddress,
      toTokenAddress: task.toTokenAddress,
      slippagePercent: String(task.slippagePercent),
      priceImpactProtectionPercent: String(task.priceImpactProtectionPercent),
      userWalletAddress: sellWallet,
      gasLevel: 'fast',
    })
    const okxEndedAt = new Date().toISOString()

    return {
      taskId: task.id,
      pendingTxHash,
      sellPhase,
      amountIn: amountIn.toString(),
      swap,
      detectedAt,
      okxStartedAt,
      okxEndedAt,
      createdAtMs: Date.now(),
    }
  }

  async simulateTrigger(taskId: string) {
    if (!config.dryRun) {
      throw new Error('Manual simulation is only allowed while DRY_RUN=true.')
    }

    const task = this.storage.getTask(taskId)
    if (!task) throw new Error('Task not found.')
    if (!task.buybackAddress) throw new Error('Task has no buyback address.')

    await this.executeSell({
      taskId,
      tokenAddress: task.tokenAddress,
      buybackAddress: task.buybackAddress,
      amount: '0',
      detectedAt: new Date().toISOString(),
    })
    await this.refreshTask(taskId)
  }

  async prepareApproval(taskId: string, approveUnlimited: boolean) {
    const task = this.storage.getTask(taskId)
    if (!task) throw new Error('Task not found.')

    const sellWallet = this.resolveSellWallet(task)
    const amount = approveUnlimited
      ? maxUint256
      : (await this.chain.getTokenBalance(task.tokenAddress, sellWallet, taskId)).toString()
    if (amount === '0') throw new Error('Token balance is 0; nothing to approve.')

    const approval = await this.okx.getApproveTransaction({
      chainIndex: task.chainIndex,
      tokenContractAddress: task.tokenAddress,
      approveAmount: amount,
    })

    const allowance = await this.chain.getTokenAllowance(
      task.tokenAddress,
      sellWallet,
      approval.dexContractAddress,
      taskId,
    )

    if (allowance >= BigInt(amount)) {
      this.updateAllowanceCache(task, sellWallet, approval, allowance)
      await this.storage.addEvent('approval_skipped', 'Allowance is already sufficient', taskId, {
        spender: approval.dexContractAddress,
        allowance: allowance.toString(),
      })
      await this.emitCurrentExecutionCacheSnapshot(task, sellWallet, true)
      await this.storage.persistOnly()
      return { status: 'already_approved', spender: approval.dexContractAddress, allowance: allowance.toString() }
    }

    if (config.dryRun) {
      await this.storage.addEvent('approval_skipped', 'DRY_RUN=true; approval transaction was not broadcast', taskId, {
        spender: approval.dexContractAddress,
        approveAmount: amount,
      })
      await this.storage.persistOnly()
      return { status: 'dry_run', spender: approval.dexContractAddress, approveAmount: amount }
    }

    this.assertSignerMatches(sellWallet)
    await this.storage.addEvent('approval_started', 'Broadcasting approval transaction', taskId, {
      spender: approval.dexContractAddress,
      approveAmount: amount,
    })
    await this.storage.persistOnly()

    const hash = await this.chain.sendApproveTransaction({
      tokenAddress: task.tokenAddress,
      data: approval.data,
      gasLimit: approval.gasLimit,
      gasPrice: approval.gasPrice,
      taskId,
    })
    const receipt = await this.chain.waitForReceipt(hash)
    this.updateAllowanceCache(task, sellWallet, approval, BigInt(amount))

    await this.storage.addEvent('approval_finished', 'Approval transaction confirmed', taskId, {
      txHash: hash,
      blockNumber: receipt.blockNumber.toString(),
    })
    await this.emitCurrentExecutionCacheSnapshot(task, sellWallet, true)
    await this.storage.persistOnly()
    return { status: 'approved', hash, blockNumber: receipt.blockNumber.toString() }
  }

  async recoverTrigger(taskId: string, txHash: Hash) {
    const task = this.storage.getTask(taskId)
    if (!task) throw new Error('Task not found.')
    if (!this.shouldWatch(task)) throw new Error('Task must be armed before recovery.')
    if (!task.buybackAddress) throw new Error('Task has no buyback address.')
    if (this.lockedTasks.has(taskId)) throw new Error('Task is already processing a trigger.')

    const receipt = await this.chain.waitForReceipt(txHash)
    if (receipt.status !== 'success') throw new Error('Recovery transaction failed on-chain.')

    const validation = config.requireBuybackTxValidation
      ? await validateBuybackTransaction({
        publicClient: this.chain.publicClient,
        txHash,
        buybackAddress: task.buybackAddress,
        spendTokenAddress: config.buybackSpendTokenAddress as Address,
        receipt,
      })
      : undefined

    if (validation && !validation.accepted) {
      throw new Error(`Recovery transaction rejected: ${validation.reason}`)
    }

    const transfer = this.findBuybackTransfer(task, receipt.logs)
    if (!transfer) {
      throw new Error('Recovery transaction has no target token transfer into buyback address.')
    }

    const blockTimestamp = await this.chain.getBlockTimestamp(receipt.blockNumber, taskId)
    if (!this.isInsideWindow(task, blockTimestamp)) {
      throw new Error('Recovery transaction is outside the task trigger window.')
    }

    this.lockedTasks.add(taskId)
    try {
      await this.executeSell({
        taskId,
        tokenAddress: task.tokenAddress,
        buybackAddress: task.buybackAddress,
        amount: transfer.value,
        txHash,
        blockNumber: receipt.blockNumber,
        blockTimestamp,
        detectedAt: new Date().toISOString(),
        source: 'confirmed',
        validation,
      })
      await this.refreshTask(taskId)
    } finally {
      this.lockedTasks.delete(taskId)
    }

    return this.storage.getTask(taskId)
  }

  private async executeSell(detection: DetectedBuyback) {
    const task = this.storage.getTask(detection.taskId)
    if (!task) throw new Error('Task not found.')
    if (!['armed', 'triggered'].includes(task.status)) return false
    const isAllowedUltraFast =
      detection.source === 'pending_ultra_fast' && Boolean(task.ultraFastPendingSell)
    if (!config.dryRun && detection.source !== 'confirmed' && !isAllowedUltraFast) {
      await this.storage.addEvent(
        'buyback_rejected',
        'Sell blocked because buyback is not confirmed on-chain',
        task.id,
        {
          txHash: detection.txHash,
          source: detection.source,
        },
      )
      await this.storage.persistOnly()
      return false
    }
    const sellBps = clampSellBps(detection.sellBps)
    const sellPhase = detection.sellPhase ?? (detection.source === 'pending_ultra_fast' ? 'pending' : 'confirmed')
    if (detection.txHash && !this.rememberSellTrigger(task.id, detection.txHash, sellPhase)) {
      await this.storage.addEvent('watch_skipped', 'Duplicate trigger transaction ignored', task.id, {
        txHash: detection.txHash,
        sellPhase,
        triggerKind: detection.triggerKind ?? 'buyback',
      })
      await this.storage.persistOnly()
      return false
    }

    const latency: LatencySnapshot = {
      detectedAt: detection.detectedAt,
      buybackTxHash: detection.txHash,
      buybackBlockNumber: detection.blockNumber?.toString(),
      buybackTransactionIndex: detection.transactionIndex,
      buybackBlockTimestamp: detection.blockTimestamp,
      preconfirmedAt: detection.source === 'pending_ultra_fast' ? detection.detectedAt : undefined,
      preconfirmTxHash: detection.source === 'pending_ultra_fast' ? detection.txHash : undefined,
      ultraFastPendingSell: detection.source === 'pending_ultra_fast',
      sellPhase,
      sellPercent: bpsToPercent(sellBps),
      triggerKind: detection.triggerKind,
      largeBuy: detection.largeBuy,
    }

    await this.storage.addEvent(
      detection.triggerKind === 'large_buy' ? 'large_buy_detected' : 'buyback_detected',
      detection.triggerKind === 'large_buy' ? 'Large VIRTUAL buy signal detected' : 'Buyback token inflow detected',
      task.id,
      {
      amount: detection.amount,
      txHash: detection.txHash,
      blockNumber: detection.blockNumber?.toString(),
      blockTimestamp: detection.blockTimestamp,
      source: detection.source ?? 'confirmed',
      triggerKind: detection.triggerKind ?? 'buyback',
      largeBuy: detection.largeBuy,
      poolAddress: detection.largeBuy?.poolAddress,
      spendTokenAddress: detection.largeBuy?.spendTokenAddress,
      spendAmount: detection.largeBuy?.spendAmount,
      minSpendAmount: detection.largeBuy?.minSpendAmount,
      targetAmount: detection.largeBuy?.targetAmount,
      ultraFastPendingSell: detection.source === 'pending_ultra_fast',
      sellPhase,
      sellPercent: bpsToPercent(sellBps),
      validation: detection.validation,
      },
    )
    await this.storage.updateTask(task.id, { status: 'triggered', latency, lastError: undefined })

    const sellWallet = this.resolveSellWallet(task)
    const fixedAmountIn = parseAmountIn(detection.fixedAmountIn)
    const balanceState = fixedAmountIn
      ? { balance: fixedAmountIn, source: 'fixed' as const }
      : await this.getBalanceState(task, sellWallet, detection.forceLiveBalance)
    const balance = balanceState.balance
    const amountToSell = fixedAmountIn ?? selectSellAmount(balance, sellBps)
    latency.amountIn = amountToSell.toString()
    latency.balanceReadAt = new Date().toISOString()
    latency.instructionAt = new Date().toISOString()
    latency.cache = {
      ...latency.cache,
      balanceSource: balanceState.source,
    }

    if (balance === 0n) {
      await this.failTask(task, latency, 'Token balance is 0; sell skipped.')
      return false
    }

    if (amountToSell === 0n) {
      await this.failTask(task, latency, 'Selected sell amount is 0; sell skipped.')
      return false
    }
    detection.onAmountReady?.({
      task,
      sellWallet,
      balance,
      amountToSell,
      sellBps,
      sellPhase,
    })

    await this.storage.updateTask(task.id, { status: 'selling', latency })
    await this.storage.addEvent('sell_started', 'Sell execution started', task.id, {
      amount: amountToSell.toString(),
      sellWallet,
      dryRun: config.dryRun,
      sellPhase,
      sellPercent: bpsToPercent(sellBps),
    })

    if (config.dryRun) {
      latency.dryRun = true
      await this.storage.updateTask(task.id, {
        status: 'dry_run_complete',
        latency,
        enabled: false,
      })
      await this.storage.addEvent('dry_run', 'DRY_RUN=true; sell transaction was not broadcast', task.id, {
        amount: amountToSell.toString(),
        sellPhase,
        sellPercent: bpsToPercent(sellBps),
      })
      await this.storage.persistOnly()
      return true
    }

    try {
      this.assertSignerMatches(sellWallet)
      let swap: OkxSwapResponse | undefined
      let hash: Hash | undefined
      const presigned = this.canPresignSellPhase(task, sellPhase)
        ? this.consumePresignedSwap(task.id, detection.txHash, amountToSell.toString(), sellPhase)
        : undefined

      if (presigned) {
        swap = presigned.swap
        this.applyPresignedLatency(latency, presigned, this.gasFeeMultiplierBps(task), detection.txHash)
        latency.swapReadyAt = new Date().toISOString()
        try {
          hash = await this.chain.broadcastSignedTransaction(presigned.signed, latency)
          this.consumeNonceHint(task.id, presigned.signed.nonce)
          await this.storage.addEvent('pending_presign_used', `Broadcasted pre-signed ${preSignPhaseLabel(sellPhase).toLowerCase()} transaction`, task.id, {
            txHash: hash,
            signedTxHash: presigned.signed.hash,
            pendingTxHash: presigned.pendingTxHash,
            amount: presigned.amountIn,
            nonce: presigned.signed.nonce ?? presigned.transactionHints.nonce,
            sellPhase,
            source: presigned.source === 'rolling' ? 'rolling_cache' : 'pending_signal',
            estimatedOutput: presigned.swap.routerResult.toTokenAmount,
            priceImpactPercent: presigned.swap.routerResult.priceImpactPercent,
            ageMs: Date.now() - presigned.createdAtMs,
          })
        } catch (error) {
          this.invalidateTransactionCache(task.id)
          await this.storage.addEvent(
            'pending_presign_failed',
            `Pre-signed ${preSignPhaseLabel(sellPhase).toLowerCase()} broadcast failed; falling back to live sell: ${errorMessage(error)}`,
            task.id,
            {
              signedTxHash: presigned.signed.hash,
              pendingTxHash: presigned.pendingTxHash,
              amount: presigned.amountIn,
              nonce: presigned.signed.nonce ?? presigned.transactionHints.nonce,
              sellPhase,
            },
          )
          await this.storage.persistOnly()
        }
      }

      if (!hash) {
        const allowanceState = await this.getAllowanceState(
          task,
          sellWallet,
          amountToSell,
          detection.forceLiveAllowance,
        )
        latency.allowanceCheckedAt = new Date().toISOString()
        latency.cache = {
          ...latency.cache,
          allowanceSource: allowanceState.source,
        }

        if (allowanceState.allowance < amountToSell) {
          if (!config.autoApproveOnSell) {
            throw new Error(
              `Allowance is too low for OKX spender ${allowanceState.spender}. Run prepare approval first or set AUTO_APPROVE_ON_SELL=true.`,
            )
          }

          await this.storage.addEvent('approval_started', 'Allowance too low; auto approving before sell', task.id, {
            spender: allowanceState.spender,
            allowance: allowanceState.allowance.toString(),
            required: amountToSell.toString(),
          })
          const approval =
            allowanceState.approval ??
            (await this.okx.getApproveTransaction({
              chainIndex: task.chainIndex,
              tokenContractAddress: task.tokenAddress,
              approveAmount: amountToSell.toString(),
            }))
          const approveHash = await this.chain.sendApproveTransaction({
            tokenAddress: task.tokenAddress,
            data: approval.data,
            gasLimit: approval.gasLimit,
            gasPrice: approval.gasPrice,
            taskId: task.id,
          })
          await this.chain.waitForReceipt(approveHash)
          this.invalidateTransactionCache(task.id)
          this.updateAllowanceCache(task, sellWallet, approval, amountToSell)
          await this.storage.addEvent('approval_finished', 'Auto approval confirmed', task.id, {
            txHash: approveHash,
          })
        }

        const prewarmed = this.consumePrewarmedSwap(
          task.id,
          detection.txHash,
          amountToSell.toString(),
          sellPhase,
        )
        swap = prewarmed?.swap ?? (await this.getFreshSwap(task, sellWallet, amountToSell.toString(), latency))
        if (prewarmed) {
          latency.preconfirmedAt = prewarmed.detectedAt
          latency.preconfirmTxHash = prewarmed.pendingTxHash
          latency.prewarmUsed = true
          latency.okxStartedAt = prewarmed.okxStartedAt
          latency.okxEndedAt = prewarmed.okxEndedAt
          await this.storage.addEvent('pending_prewarm_used', 'Using prewarmed OKX swap quote', task.id, {
            pendingTxHash: prewarmed.pendingTxHash,
            amount: prewarmed.amountIn,
            estimatedOutput: prewarmed.swap.routerResult.toTokenAmount,
            ageMs: Date.now() - prewarmed.createdAtMs,
          })
        }
        latency.swapReadyAt = new Date().toISOString()

        const requireExplicitNonce = detection.source === 'pending_ultra_fast' || Boolean(detection.requireExplicitNonce)
        const hintState = requireExplicitNonce
          ? await this.getRequiredTransactionHints(task, sellWallet)
          : this.getTransactionHints(task.id)
        if (hintState.nonceSource || hintState.feeSource) {
          latency.transactionHintsAt = new Date().toISOString()
          latency.cache = {
            ...latency.cache,
            nonceSource: hintState.nonceSource,
            feeSource: hintState.feeSource,
            nonce: hintState.hints.nonce,
            gasFeeMultiplierBps: hintState.feeSource ? this.gasFeeMultiplierBps(task) : undefined,
          }
        }

        const announcedNonce = hintState.hints.nonce
        detection.onTransactionHintsReady?.({
          task,
          sellWallet,
          balance,
          amountToSell,
          sellBps,
          sellPhase,
          transactionHints: hintState.hints,
        })

        hash = await this.sendSwapWithCacheRetry(
          task,
          sellWallet,
          this.applyTaskGasMultiplierToSwapTx(swap.tx, task),
          hintState,
          latency,
          { requireExplicitNonce },
        )
        if (hintState.hints.nonce !== announcedNonce) {
          detection.onTransactionHintsReady?.({
            task,
            sellWallet,
            balance,
            amountToSell,
            sellBps,
            sellPhase,
            transactionHints: hintState.hints,
          })
        }
      }

      if (!hash || !swap) throw new Error('Sell transaction was not prepared.')
      this.consumeAmountAndAllowanceHint(task.id, amountToSell)
      latency.sellTxHash = hash
      detection.onBroadcast?.({
        task,
        sellWallet,
        balance,
        amountToSell,
        sellBps,
        sellPhase,
        sellTxHash: hash,
      })

      await this.storage.updateTask(task.id, { latency })
      await this.storage.addEvent('sell_started', 'Sell transaction broadcast', task.id, {
        txHash: hash,
        estimatedOutput: swap.routerResult.toTokenAmount,
        priceImpactPercent: swap.routerResult.priceImpactPercent,
        sellPhase,
        sellPercent: bpsToPercent(sellBps),
        okxMs: durationMs(latency.okxStartedAt, latency.okxEndedAt),
        prepareMs: durationMs(latency.transactionPrepareStartedAt, latency.transactionPreparedAt),
        signMs: durationMs(latency.transactionSignStartedAt, latency.signedAt),
        broadcastRpcMs: durationMs(latency.broadcastStartedAt, latency.broadcastAt),
        sendMs: durationMs(latency.transactionPrepareStartedAt, latency.broadcastAt),
      })

      if (detection.keepTaskOpenAfterSell) {
        void this.finalizeSellReceipt(task.id, latency, hash, {
          keepTaskOpenAfterSell: true,
          sellPhase,
          sellPercent: bpsToPercent(sellBps),
        })
        await this.storage.updateTask(task.id, {
          status: 'armed',
          enabled: true,
          latency,
          lastError: undefined,
        })
        await this.storage.persistOnly()
        return true
      }

      const receipt = await this.chain.waitForReceipt(hash)
      latency.receiptAt = new Date().toISOString()
      const timestampError = await this.populateOnchainAnalysis(latency, receipt, task.id)
      latency.latencyMs = durationMs(latency.instructionAt, latency.broadcastAt)
      latency.confirmationLatencyMs = durationMs(latency.instructionAt, latency.receiptAt)
      const sellLegs = this.appendSellLegSnapshot(task.id, latency)
      this.invalidateAmountCache(task.id)
      if (!detection.keepTaskOpenAfterSell) {
        this.prewarmedSwaps.delete(task.id)
        this.clearPresignedSwaps(task.id)
      }

      await this.storage.updateTask(task.id, {
        status: detection.keepTaskOpenAfterSell ? 'armed' : 'sold',
        enabled: detection.keepTaskOpenAfterSell ? true : false,
        latency,
        sellLegs,
        lastError: undefined,
      })
      await this.storage.addEvent(
        'sell_finished',
        detection.keepTaskOpenAfterSell
          ? 'Pending partial sell confirmed; waiting for buyback confirmation'
          : 'Sell transaction confirmed; task disabled permanently',
        task.id,
        {
        txHash: hash,
        blockNumber: receipt.blockNumber.toString(),
        latencyMs: latency.latencyMs,
        confirmationLatencyMs: latency.confirmationLatencyMs,
        onchainSellBlockTimestamp: latency.onchainSellBlockTimestamp,
        buybackBlockNumber: latency.buybackBlockNumber,
        buybackTransactionIndex: latency.buybackTransactionIndex,
        sellTransactionIndex: latency.sellTransactionIndex,
        chainLatencyMs: latency.chainLatencyMs,
        chainBlockDelta: latency.chainBlockDelta,
        onchainSequence: latency.onchainSequence,
        sellPhase,
        sellPercent: bpsToPercent(sellBps),
        timestampError,
        },
      )
      await this.storage.persistOnly()
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await this.failTask(task, latency, message)
      return false
    }
  }

  private async finalizeSellReceipt(
    taskId: string,
    latency: LatencySnapshot,
    hash: Hash,
    options: {
      keepTaskOpenAfterSell: boolean
      sellPhase: SellPhase
      sellPercent: number
    },
  ) {
    try {
      const receipt = await this.chain.waitForReceipt(hash)
      latency.receiptAt = new Date().toISOString()
      const timestampError = await this.populateOnchainAnalysis(latency, receipt, taskId)
      latency.latencyMs = durationMs(latency.instructionAt, latency.broadcastAt)
      latency.confirmationLatencyMs = durationMs(latency.instructionAt, latency.receiptAt)
      const sellLegs = this.appendSellLegSnapshot(taskId, latency)
      this.invalidateAmountCache(taskId)

      await this.storage.updateTask(taskId, {
        sellLegs,
        lastError: undefined,
      })
      await this.storage.addEvent(
        'sell_finished',
        options.keepTaskOpenAfterSell
          ? 'Pending partial sell confirmed; waiting for buyback confirmation'
          : 'Sell transaction confirmed',
        taskId,
        {
          txHash: hash,
          blockNumber: receipt.blockNumber.toString(),
          latencyMs: latency.latencyMs,
          confirmationLatencyMs: latency.confirmationLatencyMs,
          onchainSellBlockTimestamp: latency.onchainSellBlockTimestamp,
          buybackBlockNumber: latency.buybackBlockNumber,
          buybackTransactionIndex: latency.buybackTransactionIndex,
          sellTransactionIndex: latency.sellTransactionIndex,
          chainLatencyMs: latency.chainLatencyMs,
          chainBlockDelta: latency.chainBlockDelta,
          onchainSequence: latency.onchainSequence,
          sellPhase: options.sellPhase,
          sellPercent: options.sellPercent,
          timestampError,
        },
      )
      await this.storage.persistOnly()
    } catch (error) {
      await this.storage.addEvent('sell_failed', `Sell receipt finalization failed: ${errorMessage(error)}`, taskId, {
        txHash: hash,
        sellPhase: options.sellPhase,
      })
      await this.storage.persistOnly()
    }
  }

  private async failTask(task: SellTask, latency: LatencySnapshot, message: string) {
    this.prewarmedSwaps.delete(task.id)
    this.clearPresignedSwaps(task.id)
    await this.storage.updateTask(task.id, {
      status: 'failed',
      enabled: false,
      latency,
      lastError: message,
    })
    await this.storage.addEvent('sell_failed', message, task.id)
    await this.storage.persistOnly()
  }

  private appendSellLegSnapshot(taskId: string, latency: LatencySnapshot) {
    const task = this.storage.getTask(taskId)
    const phase = latency.sellPhase ?? (latency.ultraFastPendingSell ? 'pending' : 'confirmed')
    return [
      ...(task?.sellLegs ?? []),
      {
        phase,
        sellPercent: latency.sellPercent,
        detectedAt: latency.detectedAt,
        instructionAt: latency.instructionAt,
        okxStartedAt: latency.okxStartedAt,
        okxEndedAt: latency.okxEndedAt,
        transactionPrepareStartedAt: latency.transactionPrepareStartedAt,
        transactionPreparedAt: latency.transactionPreparedAt,
        transactionSignStartedAt: latency.transactionSignStartedAt,
        signedAt: latency.signedAt,
        broadcastStartedAt: latency.broadcastStartedAt,
        broadcastAt: latency.broadcastAt,
        receiptAt: latency.receiptAt,
        buybackTxHash: latency.buybackTxHash,
        buybackBlockNumber: latency.buybackBlockNumber,
        buybackTransactionIndex: latency.buybackTransactionIndex,
        buybackBlockTimestamp: latency.buybackBlockTimestamp,
        preconfirmedAt: latency.preconfirmedAt,
        preconfirmTxHash: latency.preconfirmTxHash,
        prewarmUsed: latency.prewarmUsed,
        amountIn: latency.amountIn,
        sellTxHash: latency.sellTxHash,
        sellBlockNumber: latency.sellBlockNumber,
        sellTransactionIndex: latency.sellTransactionIndex,
        onchainSellBlockTimestamp: latency.onchainSellBlockTimestamp,
        latencyMs: latency.latencyMs,
        confirmationLatencyMs: latency.confirmationLatencyMs,
        chainLatencyMs: latency.chainLatencyMs,
        chainBlockDelta: latency.chainBlockDelta,
        onchainSequence: latency.onchainSequence,
        createdAt: new Date().toISOString(),
      },
    ]
      .sort((left, right) => legSortTime(left) - legSortTime(right))
      .slice(-8)
  }

  private async getFreshSwap(
    task: SellTask,
    sellWallet: Address,
    amount: string,
    latency: LatencySnapshot,
  ) {
    latency.okxStartedAt = new Date().toISOString()
    const swap = await this.okx.getSwap({
      chainIndex: task.chainIndex,
      amount,
      fromTokenAddress: task.tokenAddress,
      toTokenAddress: task.toTokenAddress,
      slippagePercent: String(task.slippagePercent),
      priceImpactProtectionPercent: String(task.priceImpactProtectionPercent),
      userWalletAddress: sellWallet,
      gasLevel: 'fast',
    })
    latency.okxEndedAt = new Date().toISOString()
    return swap
  }

  private async populateOnchainAnalysis(
    latency: LatencySnapshot,
    sellReceipt: { blockNumber: bigint; transactionIndex?: unknown },
    taskId?: string,
  ) {
    const errors: string[] = []
    latency.sellBlockNumber = sellReceipt.blockNumber.toString()
    latency.sellTransactionIndex = receiptTransactionIndex(sellReceipt.transactionIndex)

    const sellTimestamp = await this.safeBlockTimestamp(sellReceipt.blockNumber, taskId)
    if (sellTimestamp.timestamp) latency.onchainSellBlockTimestamp = sellTimestamp.timestamp
    if (sellTimestamp.error) errors.push(`sell block timestamp: ${sellTimestamp.error}`)

    if (latency.buybackTxHash) {
      try {
        const buybackReceipt = await this.chain.getTransactionReceipt(latency.buybackTxHash, taskId)
        latency.buybackBlockNumber = buybackReceipt.blockNumber.toString()
        latency.buybackTransactionIndex = receiptTransactionIndex(buybackReceipt.transactionIndex)

        const buybackTimestamp = await this.safeBlockTimestamp(buybackReceipt.blockNumber, taskId)
        if (buybackTimestamp.timestamp) latency.buybackBlockTimestamp = buybackTimestamp.timestamp
        if (buybackTimestamp.error) errors.push(`buyback block timestamp: ${buybackTimestamp.error}`)
      } catch (error) {
        errors.push(`buyback receipt: ${errorMessage(error)}`)
      }
    }

    this.computeOnchainSequence(latency)
    latency.onchainAnalysisAt = new Date().toISOString()
    latency.onchainAnalysisError = errors.length > 0 ? errors.join('; ') : undefined
    return latency.onchainAnalysisError
  }

  private computeOnchainSequence(latency: LatencySnapshot) {
    const buybackBlock = parseBlockNumber(latency.buybackBlockNumber)
    const sellBlock = parseBlockNumber(latency.sellBlockNumber)
    if (buybackBlock === undefined || sellBlock === undefined) {
      latency.onchainSequence = 'unknown'
      return
    }

    latency.chainBlockDelta = Number(sellBlock - buybackBlock)

    const buybackTimestamp = Date.parse(latency.buybackBlockTimestamp ?? '')
    const sellTimestamp = Date.parse(latency.onchainSellBlockTimestamp ?? '')
    if (!Number.isNaN(buybackTimestamp) && !Number.isNaN(sellTimestamp)) {
      latency.chainLatencyMs = sellTimestamp - buybackTimestamp
    }

    if (sellBlock > buybackBlock) {
      latency.onchainSequence = 'sell_after_buyback'
      return
    }
    if (sellBlock < buybackBlock) {
      latency.onchainSequence = 'sell_before_buyback'
      return
    }

    if (latency.sellTxHash && latency.buybackTxHash && latency.sellTxHash === latency.buybackTxHash) {
      latency.onchainSequence = 'same_transaction'
      return
    }

    if (latency.sellTransactionIndex === undefined || latency.buybackTransactionIndex === undefined) {
      latency.onchainSequence = 'unknown'
      return
    }

    if (latency.sellTransactionIndex > latency.buybackTransactionIndex) {
      latency.onchainSequence = 'sell_same_block_after_buyback'
      return
    }
    if (latency.sellTransactionIndex < latency.buybackTransactionIndex) {
      latency.onchainSequence = 'sell_same_block_before_buyback'
      return
    }
    latency.onchainSequence = 'same_transaction'
  }

  private async safeBlockTimestamp(blockNumber: bigint, taskId?: string) {
    try {
      return {
        timestamp: await this.chain.getBlockTimestamp(blockNumber, taskId),
        error: undefined,
      }
    } catch (error) {
      return {
        timestamp: undefined,
        error: errorMessage(error),
      }
    }
  }

  private async getBalanceState(
    task: SellTask,
    sellWallet: Address,
    forceLive = false,
  ): Promise<BalanceState> {
    const cached = this.executionCaches.get(task.id)
    if (
      !forceLive &&
      cached &&
      cached.tokenAddress.toLowerCase() === task.tokenAddress.toLowerCase() &&
      cached.sellWallet.toLowerCase() === sellWallet.toLowerCase() &&
      cached.balance !== undefined &&
      this.isFresh(cached.balanceAtMs)
    ) {
      return {
        balance: cached.balance,
        source: 'cache',
      }
    }

    const balance = await this.chain.getTokenBalance(task.tokenAddress, sellWallet, task.id)
    this.updateBalanceCache(task, sellWallet, balance)
    return {
      balance,
      source: 'live',
    }
  }

  private async getAllowanceState(
    task: SellTask,
    sellWallet: Address,
    requiredAmount: bigint,
    forceLive = false,
  ): Promise<AllowanceState> {
    const cached = this.executionCaches.get(task.id)
    if (
      !forceLive &&
      cached &&
      cached.tokenAddress.toLowerCase() === task.tokenAddress.toLowerCase() &&
      cached.sellWallet.toLowerCase() === sellWallet.toLowerCase() &&
      cached.spender &&
      cached.allowance !== undefined &&
      this.isFresh(cached.allowanceAtMs)
    ) {
      return {
        spender: cached.spender,
        allowance: cached.allowance,
        approval: cached.approval,
        source: 'cache',
      }
    }

    const approval = await this.okx.getApproveTransaction({
      chainIndex: task.chainIndex,
      tokenContractAddress: task.tokenAddress,
      approveAmount: requiredAmount.toString(),
    })
    const allowance = await this.chain.getTokenAllowance(
      task.tokenAddress,
      sellWallet,
      approval.dexContractAddress,
      task.id,
    )
    this.updateAllowanceCache(task, sellWallet, approval, allowance)

    return {
      spender: approval.dexContractAddress,
      allowance,
      approval,
      source: 'live',
    }
  }

  private updateBalanceCache(task: SellTask, sellWallet: Address, balance: bigint) {
    if (!config.enableExecutionCache) return
    const cache = this.executionCaches.get(task.id) ?? {
      taskId: task.id,
      tokenAddress: task.tokenAddress,
      sellWallet,
    }
    cache.tokenAddress = task.tokenAddress
    cache.sellWallet = sellWallet
    cache.balance = balance
    cache.balanceAtMs = Date.now()
    this.executionCaches.set(task.id, cache)
  }

  private updateAllowanceCache(
    task: SellTask,
    sellWallet: Address,
    approval: OkxApproveResponse,
    allowance: bigint,
  ) {
    if (!config.enableExecutionCache) return
    const cache = this.executionCaches.get(task.id) ?? {
      taskId: task.id,
      tokenAddress: task.tokenAddress,
      sellWallet,
    }
    cache.tokenAddress = task.tokenAddress
    cache.sellWallet = sellWallet
    cache.spender = approval.dexContractAddress
    cache.approval = approval
    cache.spenderAtMs = Date.now()
    cache.allowance = allowance
    cache.allowanceAtMs = Date.now()
    this.executionCaches.set(task.id, cache)
  }

  private getTransactionHints(taskId: string): TransactionHintState {
    const cache = this.executionCaches.get(taskId)
    const hintState: TransactionHintState = { hints: {} }
    if (!cache) return hintState
    const transactionCache = this.walletTransactionCaches.get(this.walletCacheKey(cache.sellWallet))
    const multiplierBps = this.gasFeeMultiplierBps(this.storage.getTask(taskId))

    if (transactionCache?.nonce !== undefined && this.isFresh(transactionCache.nonceAtMs)) {
      hintState.hints.nonce = transactionCache.nonce
      hintState.nonceSource = 'cache'
    }

    if (transactionCache && this.isFresh(transactionCache.feeAtMs)) {
      this.copyFeeHints(hintState, transactionCache, multiplierBps)
    }

    return hintState
  }

  private async getRequiredTransactionHints(
    task: SellTask,
    sellWallet: Address,
  ): Promise<TransactionHintState> {
    let hintState = this.getTransactionHints(task.id)
    if (hintState.hints.nonce !== undefined && hintState.feeSource) return hintState

    const cache = this.executionCaches.get(task.id) ?? {
      taskId: task.id,
      tokenAddress: task.tokenAddress,
      sellWallet,
    }
    cache.tokenAddress = task.tokenAddress
    cache.sellWallet = sellWallet

    try {
      const transactionCache = await withTimeout(
        this.refreshWalletTransactionCacheDirect(sellWallet),
        explicitNonceRefreshTimeoutMs,
        `Explicit nonce refresh timed out after ${explicitNonceRefreshTimeoutMs} ms.`,
      )
      this.copyTransactionCache(cache, transactionCache)
      this.executionCaches.set(task.id, cache)
    } catch {
      this.executionCaches.set(task.id, cache)
    }
    hintState = this.getTransactionHints(task.id)

    if (hintState.hints.nonce === undefined) {
      hintState = this.getBestEffortTransactionHints(task, sellWallet)
    }

    if (hintState.hints.nonce === undefined) {
      throw new Error('Explicit nonce is not ready; transaction was not broadcast.')
    }
    return hintState
  }

  private getBestEffortTransactionHints(task: SellTask, sellWallet: Address): TransactionHintState {
    const cache = this.executionCaches.get(task.id) ?? {
      taskId: task.id,
      tokenAddress: task.tokenAddress,
      sellWallet,
    }
    cache.tokenAddress = task.tokenAddress
    cache.sellWallet = sellWallet
    this.executionCaches.set(task.id, cache)

    const transactionCache = this.walletTransactionCaches.get(this.walletCacheKey(sellWallet))
    const maxAgeMs = Math.max(config.executionCacheMaxAgeMs, config.pendingSwapCacheTtlMs, bestEffortTransactionHintMaxAgeMs)
    const hintState: TransactionHintState = { hints: {} }

    if (transactionCache?.nonce !== undefined && this.isFreshEnough(transactionCache.nonceAtMs, maxAgeMs)) {
      hintState.hints.nonce = transactionCache.nonce
      hintState.nonceSource = 'cache'
    }

    if (transactionCache && this.isFreshEnough(transactionCache.feeAtMs, maxAgeMs)) {
      this.copyFeeHints(hintState, transactionCache, this.gasFeeMultiplierBps(task))
    }

    if (hintState.hints.nonce === undefined) {
      const presigned = this.presignedSwaps.get(this.presignKey(task.id, 'confirmed_remainder'))
      const presignedNonce = presigned?.signed.nonce ?? presigned?.transactionHints.nonce
      if (
        presigned &&
        presignedNonce !== undefined &&
        presignedNonce > 0 &&
        Date.now() - presigned.createdAtMs <= config.pendingSwapCacheTtlMs
      ) {
        hintState.hints = {
          ...presigned.transactionHints,
          nonce: presignedNonce - 1,
        }
        hintState.nonceSource = 'cache'
        if (
          hintState.hints.gasPrice !== undefined ||
          hintState.hints.maxFeePerGas !== undefined ||
          hintState.hints.maxPriorityFeePerGas !== undefined
        ) {
          hintState.feeSource = 'cache'
        }
      }
    }

    return hintState
  }

  private copyFeeHints(
    hintState: TransactionHintState,
    transactionCache: WalletTransactionCache,
    multiplierBps: number,
  ) {
    if (transactionCache.maxFeePerGas && transactionCache.maxPriorityFeePerGas) {
      hintState.hints.maxFeePerGas = applyBps(
        transactionCache.maxFeePerGas,
        multiplierBps,
      )
      hintState.hints.maxPriorityFeePerGas = applyBps(
        transactionCache.maxPriorityFeePerGas,
        multiplierBps,
      )
      hintState.feeSource = 'cache'
    } else if (transactionCache.gasPrice) {
      hintState.hints.gasPrice = applyBps(transactionCache.gasPrice, multiplierBps)
      hintState.feeSource = 'cache'
    }
  }

  private async sendSwapWithCacheRetry(
    task: SellTask,
    sellWallet: Address,
    tx: OkxSwapTx,
    hintState: TransactionHintState,
    timing?: TransactionTiming,
    options: {
      requireExplicitNonce?: boolean
    } = {},
  ) {
    try {
      const hash = await this.chain.sendSwapTransaction(tx, hintState.hints, timing, task.id)
      this.consumeNonceHint(task.id, hintState.hints.nonce)
      return hash
    } catch (error) {
      if (!this.shouldRetryWithoutCachedHints(error, hintState)) throw error

      this.invalidateTransactionCache(task.id)
      this.clearPresignedSwaps(task.id, true)
      await this.storage.addEvent(
        'execution_cache_miss',
        options.requireExplicitNonce
          ? 'Cached nonce or fee was rejected; refreshing explicit nonce and retrying'
          : 'Cached nonce or fee was rejected; retrying with live transaction preparation',
        task.id,
        { error: errorMessage(error) },
      )
      await this.storage.persistOnly()
      if (options.requireExplicitNonce) {
        const refreshed = await this.getRequiredTransactionHints(task, sellWallet)
        hintState.hints = refreshed.hints
        hintState.nonceSource = refreshed.nonceSource
        hintState.feeSource = refreshed.feeSource
        const hash = await this.chain.sendSwapTransaction(tx, hintState.hints, timing, task.id)
        this.consumeNonceHint(task.id, hintState.hints.nonce)
        return hash
      }
      return this.chain.sendSwapTransaction(tx, {}, timing, task.id)
    }
  }

  private shouldRetryWithoutCachedHints(error: unknown, hintState: TransactionHintState) {
    const usedHints = Boolean(hintState.nonceSource || hintState.feeSource)
    if (!usedHints) return false
    const message = errorMessage(error).toLowerCase()
    return (
      message.includes('nonce') ||
      message.includes('underpriced') ||
      message.includes('max fee') ||
      message.includes('fee too low') ||
      message.includes('replacement')
    )
  }

  private consumeNonceHint(taskId: string, nonce?: number) {
    if (nonce === undefined) return
    const cache = this.executionCaches.get(taskId)
    if (!cache) return
    const walletCache = this.walletTransactionCaches.get(this.walletCacheKey(cache.sellWallet))
    if (!walletCache || walletCache.nonce !== nonce) return
    walletCache.nonce += 1
    walletCache.nonceAtMs = Date.now()
    this.copyTransactionCache(cache, walletCache)
  }

  private consumeAmountAndAllowanceHint(taskId: string, amount: bigint) {
    if (amount <= 0n) return
    const cache = this.executionCaches.get(taskId)
    if (!cache) return
    const now = Date.now()
    if (cache.balance !== undefined) {
      cache.balance = cache.balance > amount ? cache.balance - amount : 0n
      cache.balanceAtMs = now
    }
    if (cache.allowance !== undefined) {
      cache.allowance = cache.allowance > amount ? cache.allowance - amount : 0n
      cache.allowanceAtMs = now
    }
  }

  private invalidateTransactionCache(taskId: string) {
    const cache = this.executionCaches.get(taskId)
    if (!cache) return
    const walletCache = this.walletTransactionCaches.get(this.walletCacheKey(cache.sellWallet))
    if (walletCache) {
      walletCache.nonceAtMs = undefined
      walletCache.feeAtMs = undefined
    }
    cache.nonceAtMs = undefined
    cache.feeAtMs = undefined
  }

  private invalidateAmountCache(taskId: string) {
    const cache = this.executionCaches.get(taskId)
    if (!cache) return
    cache.balance = undefined
    cache.balanceAtMs = undefined
    cache.allowance = undefined
    cache.allowanceAtMs = undefined
  }

  private isFresh(timestamp?: number) {
    return Boolean(timestamp && Date.now() - timestamp <= config.executionCacheMaxAgeMs)
  }

  private isFreshEnough(timestamp: number | undefined, maxAgeMs: number) {
    return Boolean(timestamp && Date.now() - timestamp <= maxAgeMs)
  }

  private isRecentlyRefreshed(timestamp?: number) {
    return Boolean(timestamp && Date.now() - timestamp < config.executionCacheRefreshMs)
  }

  private applyPresignedLatency(
    latency: LatencySnapshot,
    presigned: PresignedSwap,
    gasFeeMultiplierBps: number,
    actualPendingTxHash?: Hash,
  ) {
    if (presigned.source === 'rolling') {
      latency.preconfirmedAt = latency.preconfirmedAt ?? presigned.detectedAt
      latency.preconfirmTxHash = latency.preconfirmTxHash ?? actualPendingTxHash
    } else {
      latency.preconfirmedAt = presigned.detectedAt
      latency.preconfirmTxHash = presigned.pendingTxHash
    }
    latency.prewarmUsed = true
    latency.okxStartedAt = presigned.okxStartedAt
    latency.okxEndedAt = presigned.okxEndedAt
    latency.transactionHintsAt = presigned.timing.transactionPrepareStartedAt
    latency.transactionPrepareStartedAt = presigned.timing.transactionPrepareStartedAt
    latency.transactionPreparedAt = presigned.timing.transactionPreparedAt
    latency.transactionSignStartedAt = presigned.timing.transactionSignStartedAt
    latency.signedAt = presigned.timing.signedAt
    latency.cache = {
      ...latency.cache,
      nonceSource: presigned.transactionHints.nonce !== undefined ? 'cache' : undefined,
      feeSource:
        presigned.transactionHints.gasPrice !== undefined ||
        presigned.transactionHints.maxFeePerGas !== undefined ||
        presigned.transactionHints.maxPriorityFeePerGas !== undefined
          ? 'cache'
          : undefined,
      nonce: presigned.signed.nonce ?? presigned.transactionHints.nonce,
      gasFeeMultiplierBps:
        presigned.transactionHints.gasPrice !== undefined ||
        presigned.transactionHints.maxFeePerGas !== undefined ||
        presigned.transactionHints.maxPriorityFeePerGas !== undefined
          ? gasFeeMultiplierBps
          : undefined,
    }
  }

  private async recordPresignSkipped(
    taskId: string,
    txHash: Hash,
    message: string,
    sellPhase: SellPhase,
  ) {
    await this.storage.addEvent('pending_presign_skipped', message, taskId, {
      txHash,
      sellPhase,
    })
    await this.storage.persistOnly()
  }

  private consumePresignedSwap(
    taskId: string,
    txHash: Hash | undefined,
    amount: string,
    sellPhase: SellPhase,
  ) {
    const key = this.presignKey(taskId, sellPhase)
    const cached = this.presignedSwaps.get(key)
    if (!cached) return undefined

    const invalidatedAt = this.presignInvalidatedAt.get(taskId) ?? 0
    const isExpired = Date.now() - cached.createdAtMs > config.pendingSwapCacheTtlMs
    const txMatches =
      cached.source === 'rolling' ||
      !txHash ||
      cached.pendingTxHash.toLowerCase() === txHash.toLowerCase()
    const phaseMatches = cached.sellPhase === sellPhase
    if (isExpired || invalidatedAt > cached.createdAtMs || !txMatches) {
      this.presignedSwaps.delete(key)
      return undefined
    }
    if (!phaseMatches) return undefined
    if (cached.amountIn !== amount) {
      this.presignedSwaps.delete(key)
      return undefined
    }
    if (!this.presignedNonceStillCurrent(taskId, cached)) {
      this.presignedSwaps.delete(key)
      return undefined
    }
    this.presignedSwaps.delete(key)
    return cached
  }

  private async waitForPrewarmedSwap(
    taskId: string,
    txHash: Hash,
    amount: string,
    sellPhase: SellPhase,
    timeoutMs: number,
  ) {
    const startedAt = Date.now()
    while (Date.now() - startedAt <= timeoutMs) {
      const cached = this.prewarmedSwaps.get(taskId)
      if (
        cached &&
        cached.pendingTxHash.toLowerCase() === txHash.toLowerCase() &&
        cached.sellPhase === sellPhase &&
        cached.amountIn === amount &&
        Date.now() - cached.createdAtMs <= config.pendingSwapCacheTtlMs
      ) {
        return cached
      }
      await sleep(25)
    }
    return undefined
  }

  private consumePrewarmedSwap(
    taskId: string,
    txHash: Hash | undefined,
    amount: string,
    sellPhase: SellPhase,
  ) {
    const cached = this.prewarmedSwaps.get(taskId)
    if (!cached) return undefined

    const isExpired = Date.now() - cached.createdAtMs > config.pendingSwapCacheTtlMs
    const txMatches = !txHash || cached.pendingTxHash.toLowerCase() === txHash.toLowerCase()
    const phaseMatches = cached.sellPhase === sellPhase
    if (isExpired || !txMatches) {
      this.prewarmedSwaps.delete(taskId)
      return undefined
    }
    if (!phaseMatches) return undefined
    if (cached.amountIn !== amount) {
      this.prewarmedSwaps.delete(taskId)
      return undefined
    }
    this.prewarmedSwaps.delete(taskId)
    return cached
  }

  private presignKey(taskId: string, sellPhase: SellPhase) {
    return `${taskId}:${sellPhase}`
  }

  private presignRequestKey(
    taskId: string,
    sellPhase: SellPhase,
    amount: string,
    nonce?: number,
  ) {
    return `${taskId}:${sellPhase}:${amount}:${nonce ?? 'no-nonce'}`
  }

  private presignedSwapMatchesRequest(
    cached: PresignedSwap | undefined,
    pendingTxHash: Hash,
    amount: string,
    transactionHints: TransactionHints,
    source: 'pending' | 'rolling',
  ) {
    if (!cached) return false
    if (Date.now() - cached.createdAtMs > config.pendingSwapCacheTtlMs) return false
    if (cached.amountIn !== amount) return false
    if (cached.signed.nonce !== undefined && transactionHints.nonce !== undefined) {
      if (cached.signed.nonce !== transactionHints.nonce) return false
    }
    if (source === 'rolling') return cached.source === 'rolling'
    return (
      cached.source === 'rolling' ||
      cached.pendingTxHash.toLowerCase() === pendingTxHash.toLowerCase()
    )
  }

  private presignedNonceStillCurrent(taskId: string, cached: PresignedSwap) {
    const nonce = cached.signed.nonce ?? cached.transactionHints.nonce
    if (nonce === undefined) return false
    const hintState = this.getTransactionHints(taskId)
    if (hintState.hints.nonce === nonce) return true
    const task = this.storage.getTask(taskId)
    const sellWallet = this.executionCaches.get(taskId)?.sellWallet
    if (!task || !sellWallet) return false
    return this.getBestEffortTransactionHints(task, sellWallet).hints.nonce === nonce
  }

  private clearRollingPresignIfPresent(taskId: string, sellPhase: SellPhase) {
    const key = this.presignKey(taskId, sellPhase)
    const cached = this.presignedSwaps.get(key)
    if (cached?.source === 'rolling') this.presignedSwaps.delete(key)
  }

  private clearPresignedSwaps(taskId: string, invalidate = false) {
    for (const key of this.presignedSwaps.keys()) {
      if (key.startsWith(`${taskId}:`)) this.presignedSwaps.delete(key)
    }
    for (const key of this.presigningSwaps.keys()) {
      if (key.startsWith(`${taskId}:`)) this.presigningSwaps.delete(key)
    }
    if (invalidate) this.presignInvalidatedAt.set(taskId, Date.now())
  }

  private pendingLogKey(
    task: SellTask,
    log: Log & { transactionHash?: Hash | null },
    scope = 'buyback',
  ) {
    return [
      task.id,
      scope,
      task.tokenAddress.toLowerCase(),
      task.buybackAddress?.toLowerCase() ?? 'no-buyback',
      log.transactionHash?.toLowerCase() ?? 'no-tx',
      log.address.toLowerCase(),
      ...(log.topics ?? []).map((topic) => topic.toLowerCase()),
      log.data.toLowerCase(),
    ].join(':')
  }

  private rememberPreconfirmedLog(key: string) {
    if (this.preconfirmedLogKeys.has(key)) return false
    this.preconfirmedLogKeys.add(key)
    this.preconfirmedLogOrder.push(key)

    while (this.preconfirmedLogOrder.length > 5_000) {
      const oldest = this.preconfirmedLogOrder.shift()
      if (oldest) this.preconfirmedLogKeys.delete(oldest)
    }

    return true
  }

  private rememberSellTrigger(taskId: string, txHash: Hash, sellPhase: SellPhase) {
    const key = `${taskId}:${txHash.toLowerCase()}:${sellPhase}`
    if (this.executedSellTriggerKeys.has(key)) return false
    this.executedSellTriggerKeys.add(key)
    this.executedSellTriggerOrder.push(key)

    while (this.executedSellTriggerOrder.length > 2_000) {
      const oldest = this.executedSellTriggerOrder.shift()
      if (oldest) this.executedSellTriggerKeys.delete(oldest)
    }

    return true
  }

  private findBuybackTransfer(task: SellTask, logs: Log[]) {
    return logs
      .map(decodeTransferLog)
      .find(
        (transfer) =>
          transfer &&
          transfer.token.toLowerCase() === task.tokenAddress.toLowerCase() &&
          transfer.to.toLowerCase() === task.buybackAddress?.toLowerCase(),
      )
  }

  private resolveSellWallet(task: SellTask) {
    const address = task.sellWalletAddress ?? config.sellWalletAddress ?? this.chain.accountAddress
    if (!address) {
      throw new Error('No sell wallet address configured. Fill task sell wallet, SELL_WALLET_ADDRESS, or EVM_PRIVATE_KEY.')
    }
    return address as Address
  }

  private assertSignerMatches(sellWallet: Address) {
    this.chain.assertWallet()
    if (this.chain.accountAddress?.toLowerCase() !== sellWallet.toLowerCase()) {
      throw new Error(
        `Configured private key signs ${this.chain.accountAddress}, but task sell wallet is ${sellWallet}.`,
      )
    }
  }

  private gasFeeMultiplierBps(task?: SellTask) {
    return task?.gasFeeMultiplierBps ?? config.gasFeeMultiplierBps
  }

  private canPresignSellPhase(task: SellTask, sellPhase: SellPhase) {
    if (sellPhase === 'confirmed_remainder') return Boolean(task.advancedRemainderPreSign)
    if (sellPhase === 'pending' || sellPhase === 'pending_partial') return Boolean(task.firstBatchPreSign)
    return false
  }

  private applyTaskGasMultiplierToSwapTx(tx: OkxSwapTx, task: SellTask): OkxSwapTx {
    const multiplierBps = this.gasFeeMultiplierBps(task)
    if (multiplierBps <= 10_000) return tx
    return {
      ...tx,
      gasPrice: applyBpsString(tx.gasPrice, multiplierBps),
      maxFeePerGas: applyBpsString(tx.maxFeePerGas, multiplierBps),
      maxPriorityFeePerGas: applyBpsString(tx.maxPriorityFeePerGas, multiplierBps),
    }
  }

  private isInsideWindow(task: SellTask, timestamp: string) {
    const time = Date.parse(timestamp)
    const startsAtMs = this.taskTimeMs(task.triggerStartAt)
    const endsAtMs = this.taskTimeMs(task.triggerEndAt)
    if (startsAtMs && time < startsAtMs) return false
    if (endsAtMs && time > endsAtMs) return false
    return true
  }

  private taskTimeMs(value?: string) {
    if (!value) return undefined
    const time = Date.parse(value)
    return Number.isNaN(time) ? undefined : time
  }
}

function readTransferValue(log: Log & { args?: { value?: bigint }; data?: Hex }) {
  if (typeof log.args?.value === 'bigint') return log.args.value.toString()
  if (log.data && log.data !== '0x') return BigInt(log.data).toString()
  return '0'
}

function parseVirtualAmount(value?: string) {
  if (!value) return 0n
  const trimmed = value.trim()
  if (!trimmed) return 0n
  if (!/^\d+(\.\d{1,18})?$/.test(trimmed)) return 0n
  const [whole, fraction = ''] = trimmed.split('.')
  return BigInt(`${whole}${fraction.padEnd(18, '0')}`)
}

function uniqueTaskIds(keys: Iterable<string>) {
  const taskIds = new Set<string>()
  for (const key of keys) {
    const [taskId] = key.split(':')
    if (taskId) taskIds.add(taskId)
  }
  return [...taskIds]
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function durationMs(start?: string, end?: string) {
  if (!start || !end) return undefined
  const startMs = Date.parse(start)
  const endMs = Date.parse(end)
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) return undefined
  return Math.max(0, endMs - startMs)
}

function parseBlockNumber(value?: string) {
  if (!value || !/^\d+$/.test(value)) return undefined
  return BigInt(value)
}

function parseAmountIn(value?: string) {
  if (!value || !/^\d+$/.test(value)) return undefined
  const amount = BigInt(value)
  return amount > 0n ? amount : undefined
}

function legSortTime(leg: { instructionAt?: string; detectedAt?: string; createdAt: string }) {
  const value = leg.instructionAt ?? leg.detectedAt ?? leg.createdAt
  const timestamp = Date.parse(value)
  return Number.isNaN(timestamp) ? 0 : timestamp
}

function receiptTransactionIndex(value: unknown) {
  if (typeof value === 'number') return value
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value)
  if (typeof value === 'string' && value.startsWith('0x')) return Number(BigInt(value))
  return undefined
}

function pendingPercentToBps(value?: number) {
  return clampSellBps(Math.round((value ?? 100) * 100))
}

function clampSellBps(value?: number) {
  const next = value ?? 10_000
  if (!Number.isFinite(next)) return 10_000
  return Math.min(10_000, Math.max(1, Math.round(next)))
}

function bpsToPercent(bps: number) {
  return Math.round((bps / 100) * 100) / 100
}

function preSignPhaseLabel(sellPhase: SellPhase) {
  if (sellPhase === 'confirmed_remainder') return 'Second batch'
  if (sellPhase === 'pending_partial') return 'First batch'
  if (sellPhase === 'pending') return 'Pending batch'
  return 'Sell'
}

function selectSellAmount(balance: bigint, sellBps: number) {
  if (sellBps >= 10_000) return balance
  const amount = (balance * BigInt(sellBps)) / 10_000n
  return amount > 0n || balance === 0n ? amount : 1n
}

function applyBps(value: bigint, bps: number) {
  return (value * BigInt(bps) + 9_999n) / 10_000n
}

function applyBpsString(value: string | undefined, bps: number) {
  if (!value || value === '0') return value
  return applyBps(BigInt(value), bps).toString()
}

function nextNonceHints(hints?: TransactionHints) {
  if (!hints || hints.nonce === undefined) return undefined
  return {
    ...hints,
    nonce: hints.nonce + 1,
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<T>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
