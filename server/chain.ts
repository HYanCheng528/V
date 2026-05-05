import {
  createPublicClient,
  createWalletClient,
  defineChain,
  erc20Abi,
  http,
  keccak256,
  parseAbiItem,
  webSocket,
  type Address,
  type Chain,
  type Hash,
  type Hex,
  type Log,
  type PublicClient,
  type Transport,
  type WalletClient,
} from 'viem'
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import type { OkxSwapTx } from './types'

interface ChainServiceConfig {
  chainIndex: string
  rpcHttpUrl?: string
  rpcHttpUrls?: string[]
  rpcFallbackHttpUrls?: string[]
  rpcWsUrl?: string
  flashblocksHttpUrl?: string
  flashblocksHttpUrls?: string[]
  flashblocksWsUrl?: string
  flashblocksWsUrls?: string[]
  pollingIntervalMs: number
  privateKey?: string
}

type LocalWalletClient = WalletClient<Transport, Chain, PrivateKeyAccount>
type PrepareRequest = Parameters<LocalWalletClient['prepareTransactionRequest']>[0]
type SignRequest = Parameters<LocalWalletClient['signTransaction']>[0]

export interface TransactionHints {
  nonce?: number
  gasPrice?: bigint
  maxFeePerGas?: bigint
  maxPriorityFeePerGas?: bigint
}

export interface TransactionTiming {
  transactionPrepareStartedAt?: string
  transactionPreparedAt?: string
  transactionSignStartedAt?: string
  signedAt?: string
  broadcastStartedAt?: string
  broadcastAt?: string
}

export interface SignedRawTransaction {
  hash: Hash
  nonce?: number
  serializedTransaction: Hex
}

export interface SignerWarmupStatus {
  attempted: boolean
  ready: boolean
  startedAt?: string
  finishedAt?: string
  durationMs?: number
  error?: string
}

export interface FlashblocksRoute {
  groupIndex: number
  groupCount: number
  hasHttp: boolean
  hasWs: boolean
}

interface FlashblocksGroup {
  index: number
  httpUrl?: string
  wsUrl?: string
  client?: PublicClient<Transport, Chain>
}

const nativeCurrency = {
  name: 'Ether',
  symbol: 'ETH',
  decimals: 18,
}

const transferEvent = parseAbiItem(
  'event Transfer(address indexed from, address indexed to, uint256 value)',
)
const transferEventTopic =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef' as Hex

export class ChainService {
  readonly publicClient: PublicClient<Transport, Chain>
  readonly walletClient?: WalletClient<Transport, Chain, PrivateKeyAccount>
  readonly accountAddress?: Address
  private readonly account?: PrivateKeyAccount
  private readonly rpcHttpUrls: string[]
  private readonly rpcFallbackHttpUrls: string[]
  private readonly broadcastClients: PublicClient<Transport, Chain>[]
  private readonly fallbackReadClients: PublicClient<Transport, Chain>[]
  private readonly walletClients: LocalWalletClient[]
  private readonly flashblocksGroups: FlashblocksGroup[]
  private readonly chain: Chain
  private readCursor = 0
  private signerWarmup: SignerWarmupStatus = {
    attempted: false,
    ready: false,
  }

  constructor(config: ChainServiceConfig) {
    const chainId = Number(config.chainIndex)
    const rpcHttpUrls = uniqueUrls(config.rpcHttpUrls ?? [config.rpcHttpUrl].filter(Boolean))
    const rpcFallbackHttpUrls = uniqueUrls(config.rpcFallbackHttpUrls ?? []).filter(
      (url) => !rpcHttpUrls.includes(url),
    )
    this.rpcHttpUrls = rpcHttpUrls
    this.rpcFallbackHttpUrls = rpcFallbackHttpUrls
    const primaryHttpUrl = rpcHttpUrls[0] ?? config.rpcHttpUrl
    const rpcUrl = config.rpcWsUrl ?? primaryHttpUrl ?? 'http://127.0.0.1:8545'
    const chain = defineChain({
      id: chainId,
      name: `Chain ${chainId}`,
      nativeCurrency,
      rpcUrls: {
        default: {
          http: [primaryHttpUrl ?? rpcUrl],
          webSocket: config.rpcWsUrl ? [config.rpcWsUrl] : undefined,
        },
      },
    })
    this.chain = chain

    this.publicClient = createPublicClient({
      chain,
      transport: config.rpcWsUrl ? webSocket(config.rpcWsUrl) : http(primaryHttpUrl),
      pollingInterval: config.pollingIntervalMs,
    })
    this.broadcastClients = (rpcHttpUrls.length > 0 ? rpcHttpUrls : [primaryHttpUrl])
      .filter((url): url is string => Boolean(url))
      .map((url) =>
        createPublicClient({
          chain,
          transport: http(url),
          pollingInterval: config.pollingIntervalMs,
        }),
      )
    this.fallbackReadClients = rpcFallbackHttpUrls.map((url) =>
      createPublicClient({
        chain,
        transport: http(url),
        pollingInterval: config.pollingIntervalMs,
      }),
    )
    const flashblocksHttpUrls = uniqueUrls(
      config.flashblocksHttpUrls ?? [config.flashblocksHttpUrl].filter(Boolean),
    )
    const flashblocksWsUrls = uniqueUrls(
      config.flashblocksWsUrls ?? [config.flashblocksWsUrl].filter(Boolean),
    )
    const flashblocksGroupCount = Math.max(flashblocksHttpUrls.length, flashblocksWsUrls.length)
    this.flashblocksGroups = Array.from({ length: flashblocksGroupCount }, (_, index) => {
      const httpUrl = pickIndexed(flashblocksHttpUrls, index)
      return {
        index,
        httpUrl,
        wsUrl: pickIndexed(flashblocksWsUrls, index),
        client: httpUrl
          ? createPublicClient({
              chain,
              transport: http(httpUrl),
              pollingInterval: config.pollingIntervalMs,
            })
          : undefined,
      }
    })

    if (config.privateKey) {
      const privateKey = config.privateKey.startsWith('0x')
        ? config.privateKey
        : `0x${config.privateKey}`
      const account = privateKeyToAccount(privateKey as Hex)
      this.account = account
      this.accountAddress = account.address
      this.walletClient = createWalletClient({
        account,
        chain,
        transport: http(primaryHttpUrl),
      })
      this.walletClients = (rpcHttpUrls.length > 0 ? rpcHttpUrls : [primaryHttpUrl])
        .filter((url): url is string => Boolean(url))
        .map((url) =>
          createWalletClient({
            account,
            chain,
            transport: http(url),
          }),
        )
    } else {
      this.walletClients = []
    }
  }

  async getTokenBalance(tokenAddress: Address, owner: Address, taskId?: string) {
    return this.readFromClients((client) => client.readContract({
      address: tokenAddress,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [owner],
    }), taskId)
  }

  async getTokenAllowance(tokenAddress: Address, owner: Address, spender: Address, taskId?: string) {
    return this.readFromClients((client) => client.readContract({
      address: tokenAddress,
      abi: erc20Abi,
      functionName: 'allowance',
      args: [owner, spender],
    }), taskId)
  }

  async getTokenMeta(tokenAddress: Address, taskId?: string) {
    const [symbol, decimals] = await Promise.all([
      this.readFromClients((client) => client.readContract({
        address: tokenAddress,
        abi: erc20Abi,
        functionName: 'symbol',
      }), taskId),
      this.readFromClients((client) => client.readContract({
        address: tokenAddress,
        abi: erc20Abi,
        functionName: 'decimals',
      }), taskId),
    ])

    return { symbol, decimals }
  }

  async sendApproveTransaction(params: {
    tokenAddress: Address
    data: Hex
    gasLimit?: string
    gasPrice?: string
    taskId?: string
  }) {
    this.assertWallet()
    const gas = toOptionalBigInt(params.gasLimit)
    const gasPrice = toOptionalBigInt(params.gasPrice)
    return this.signAndBroadcast({
      to: params.tokenAddress,
      data: params.data,
      ...(gas ? { gas } : {}),
      ...(gasPrice ? { gasPrice, type: 'legacy' as const } : {}),
    }, undefined, params.taskId)
  }

  async sendSwapTransaction(
    tx: OkxSwapTx,
    hints: TransactionHints = {},
    timing?: TransactionTiming,
    taskId?: string,
  ) {
    this.assertWallet()
    const signed = await this.signSwapTransaction(tx, hints, timing, taskId)
    return this.broadcastSignedTransaction(signed, timing)
  }

  async signSwapTransaction(
    tx: OkxSwapTx,
    hints: TransactionHints = {},
    timing?: TransactionTiming,
    taskId?: string,
  ): Promise<SignedRawTransaction> {
    this.assertWallet()
    const gas = toOptionalBigInt(tx.gas)
    const gasPrice = hints.gasPrice ?? toOptionalBigInt(tx.gasPrice)
    const maxFeePerGas = hints.maxFeePerGas ?? toOptionalBigInt(tx.maxFeePerGas)
    const maxPriorityFeePerGas =
      hints.maxPriorityFeePerGas ?? toOptionalBigInt(tx.maxPriorityFeePerGas)
    const common = {
      to: tx.to,
      data: tx.data,
      value: toOptionalBigInt(tx.value) ?? 0n,
      ...(gas ? { gas } : {}),
      ...(hints.nonce !== undefined ? { nonce: hints.nonce } : {}),
    }

    if (maxFeePerGas || maxPriorityFeePerGas) {
      return this.signTransactionRequest({
        ...common,
        ...(maxFeePerGas ? { maxFeePerGas } : {}),
        ...(maxPriorityFeePerGas ? { maxPriorityFeePerGas } : {}),
      }, timing, taskId)
    }

    return this.signTransactionRequest({
      ...common,
      ...(gasPrice ? { gasPrice, type: 'legacy' as const } : {}),
    }, timing, taskId)
  }

  async broadcastSignedTransaction(signed: SignedRawTransaction, timing?: TransactionTiming) {
    if (timing) timing.broadcastStartedAt = new Date().toISOString()
    const hash = await this.broadcastRawTransaction(signed.serializedTransaction)
    if (timing) timing.broadcastAt = new Date().toISOString()
    return hash
  }

  async waitForReceipt(hash: Hash) {
    return this.publicClient.waitForTransactionReceipt({ hash })
  }

  async getTransactionReceipt(hash: Hash, taskId?: string) {
    return this.readFromClients((client) => client.getTransactionReceipt({ hash }), taskId)
  }

  async getTransaction(hash: Hash, taskId?: string) {
    return this.readFromClients((client) => client.getTransaction({ hash }), taskId)
  }

  async getPendingNonce(address: Address, taskId?: string) {
    return this.readFromClients((client) => client.getTransactionCount({ address, blockTag: 'pending' }), taskId)
  }

  async estimateFees(taskId?: string) {
    return this.readFromClients((client) => client.estimateFeesPerGas(), taskId)
  }

  async getBlockTimestamp(blockNumber: bigint, taskId?: string) {
    const block = await retry(
      () => this.readFromClients((client) => client.getBlock({ blockNumber }), taskId),
      (error) => isBlockNotFoundError(error),
    )
    return new Date(Number(block.timestamp) * 1000).toISOString()
  }

  watchTransfersTo(params: {
    tokenAddress: Address
    to: Address
    onLogs: (logs: Log[]) => void
    onError: (error: Error) => void
  }) {
    return this.publicClient.watchContractEvent({
      address: params.tokenAddress,
      abi: erc20Abi,
      eventName: 'Transfer',
      args: {
        to: params.to,
      },
      onLogs: params.onLogs,
      onError: params.onError,
    })
  }

  async getPendingTransferLogs(params: {
    tokenAddress: Address
    to: Address
    groupIndex?: number
  }) {
    const group = this.flashblocksGroup(params.groupIndex)
    if (!group?.client) return []
    return group.client.getLogs({
      address: params.tokenAddress,
      event: transferEvent,
      args: {
        to: params.to,
      },
      fromBlock: 'pending',
      toBlock: 'pending',
      strict: true,
    })
  }

  watchPendingTransferLogs(params: {
    tokenAddress: Address
    to: Address
    groupIndex?: number
    onLogs: (logs: Log[]) => void
    onError: (error: Error) => void
  }) {
    const group = this.flashblocksGroup(params.groupIndex)
    if (!group?.wsUrl) return undefined
    const watcher = new PendingLogsWatcher({
      url: group.wsUrl,
      tokenAddress: params.tokenAddress,
      to: params.to,
      onLogs: params.onLogs,
      onError: params.onError,
    })
    watcher.start()
    return () => watcher.stop()
  }

  assertWallet() {
    if (!this.walletClient || !this.accountAddress || !this.account) {
      throw new Error('EVM_PRIVATE_KEY is not configured; cannot sign transactions.')
    }
  }

  async warmSigner() {
    if (this.signerWarmup.ready) return this.signerWarmupStatus()
    if (!this.walletClient || !this.accountAddress || !this.account) return this.signerWarmupStatus()

    const startedAt = new Date().toISOString()
    const startedMs = Date.now()
    this.signerWarmup = {
      attempted: true,
      ready: false,
      startedAt,
    }

    try {
      await this.walletClient.signTransaction({
        account: this.account,
        chain: this.chain,
        to: this.accountAddress,
        value: 0n,
        data: '0x',
        gas: 21_000n,
        nonce: 0,
        maxFeePerGas: 1n,
        maxPriorityFeePerGas: 0n,
      } as SignRequest)

      this.signerWarmup = {
        attempted: true,
        ready: true,
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startedMs,
      }
    } catch (error) {
      this.signerWarmup = {
        attempted: true,
        ready: false,
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startedMs,
        error: errorMessage(error),
      }
    }

    return this.signerWarmupStatus()
  }

  signerWarmupStatus() {
    return { ...this.signerWarmup }
  }

  broadcastRpcCount() {
    return this.broadcastClients.length
  }

  readRpcCount() {
    return this.broadcastClients.length > 0 ? this.broadcastClients.length : 1
  }

  fallbackReadRpcCount() {
    return this.fallbackReadClients.length
  }

  flashblocksConfigured() {
    return this.flashblocksGroups.some((group) => group.client || group.wsUrl)
  }

  flashblocksHttpConfigured(groupIndex?: number) {
    return Boolean(this.flashblocksGroup(groupIndex)?.client)
  }

  flashblocksWsConfigured(groupIndex?: number) {
    return Boolean(this.flashblocksGroup(groupIndex)?.wsUrl)
  }

  flashblocksGroupCount() {
    return this.flashblocksGroups.length
  }

  selectFlashblocksRoute(seed: string): FlashblocksRoute {
    const groupCount = Math.max(this.flashblocksGroups.length, 1)
    const groupIndex = this.flashblocksGroups.length > 0 ? stableIndex(seed, groupCount) : 0
    const group = this.flashblocksGroup(groupIndex)
    return {
      groupIndex,
      groupCount: this.flashblocksGroups.length,
      hasHttp: Boolean(group?.client),
      hasWs: Boolean(group?.wsUrl),
    }
  }

  private async signAndBroadcast(
    request: {
      to: Address
      data: Hex
      value?: bigint
      gas?: bigint
      gasPrice?: bigint
      maxFeePerGas?: bigint
      maxPriorityFeePerGas?: bigint
      nonce?: number
      type?: 'legacy'
    },
    timing?: TransactionTiming,
    taskId?: string,
  ) {
    this.assertWallet()
    const signed = await this.signTransactionRequest(request, timing, taskId)
    return this.broadcastSignedTransaction(signed, timing)
  }

  private async signTransactionRequest(
    request: {
      to: Address
      data: Hex
      value?: bigint
      gas?: bigint
      gasPrice?: bigint
      maxFeePerGas?: bigint
      maxPriorityFeePerGas?: bigint
      nonce?: number
      type?: 'legacy'
    },
    timing?: TransactionTiming,
    taskId?: string,
  ): Promise<SignedRawTransaction> {
    this.assertWallet()
    const walletClient = this.selectWalletClient(taskId)

    try {
      return await this.signTransactionRequestWith(walletClient, request, timing, taskId)
    } catch (error) {
      if (is429Error(error) && this.walletClients.length > 1) {
        const primaryIndex = taskId ? stableIndex(taskId, this.walletClients.length) : 0
        const fallbackClient = this.walletClients[(primaryIndex + 1) % this.walletClients.length]
        return this.signTransactionRequestWith(fallbackClient, request, timing, taskId)
      }
      throw error
    }
  }

  private async signTransactionRequestWith(
    walletClient: LocalWalletClient,
    request: {
      to: Address
      data: Hex
      value?: bigint
      gas?: bigint
      gasPrice?: bigint
      maxFeePerGas?: bigint
      maxPriorityFeePerGas?: bigint
      nonce?: number
      type?: 'legacy'
    },
    timing?: TransactionTiming,
    taskId?: string,
  ): Promise<SignedRawTransaction> {
    if (timing) timing.transactionPrepareStartedAt = new Date().toISOString()
    const enrichedRequest = await this.withTransactionDefaults(request, taskId)
    const prepared = await walletClient.prepareTransactionRequest({
      account: this.account!,
      chain: this.chain,
      ...enrichedRequest,
    } as PrepareRequest)
    if (timing) timing.transactionPreparedAt = new Date().toISOString()
    if (timing) timing.transactionSignStartedAt = new Date().toISOString()
    const serializedTransaction = await walletClient.signTransaction(prepared as SignRequest)
    if (timing) timing.signedAt = new Date().toISOString()
    return {
      hash: keccak256(serializedTransaction) as Hash,
      nonce: enrichedRequest.nonce,
      serializedTransaction,
    }
  }

  private selectWalletClient(taskId?: string): LocalWalletClient {
    if (!taskId || this.walletClients.length <= 1) return this.walletClient!
    return this.walletClients[stableIndex(taskId, this.walletClients.length)]
  }

  private async withTransactionDefaults(
    request: {
      to: Address
      data: Hex
      value?: bigint
      gas?: bigint
      gasPrice?: bigint
      maxFeePerGas?: bigint
      maxPriorityFeePerGas?: bigint
      nonce?: number
      type?: 'legacy'
    },
    taskId?: string,
  ) {
    const next = { ...request }

    if (next.nonce === undefined) {
      next.nonce = await this.getPendingNonce(this.account!.address, taskId)
    }

    if (!next.gasPrice && !next.maxFeePerGas && !next.maxPriorityFeePerGas) {
      const fees = await this.estimateFees(taskId)
      if ('maxFeePerGas' in fees && fees.maxFeePerGas) next.maxFeePerGas = fees.maxFeePerGas
      if ('maxPriorityFeePerGas' in fees && fees.maxPriorityFeePerGas) {
        next.maxPriorityFeePerGas = fees.maxPriorityFeePerGas
      }
      if (!next.maxFeePerGas && !next.maxPriorityFeePerGas && 'gasPrice' in fees && fees.gasPrice) {
        next.gasPrice = fees.gasPrice
        next.type = 'legacy'
      }
    }

    return next
  }

  private async broadcastRawTransaction(serializedTransaction: Hex) {
    const transactionHash = keccak256(serializedTransaction) as Hash
    const clients = this.broadcastClients.length > 0 ? this.broadcastClients : [this.publicClient]
    const broadcasts = clients.map((client) =>
      client.sendRawTransaction({ serializedTransaction }),
    )

    try {
      return await Promise.any(broadcasts)
    } catch (error) {
      if (isAlreadyKnownError(error)) return transactionHash
      throw error
    }
  }

  private async readFromClients<T>(action: (client: PublicClient<Transport, Chain>) => Promise<T>, taskId?: string) {
    const clients = this.readClients(true, taskId)
    let lastError: unknown

    for (const client of clients) {
      try {
        return await action(client)
      } catch (error) {
        lastError = error
      }
    }

    throw lastError
  }

  private readClients(rotate = true, taskId?: string) {
    const primaryClients = this.broadcastClients.length > 0 ? [...this.broadcastClients] : [this.publicClient]
    const fallbackClients = [...this.fallbackReadClients]
    if (
      this.flashblocksGroups.length > 0
    ) {
      for (const group of this.flashblocksGroups) {
        if (
          group.client &&
          group.httpUrl &&
          !this.rpcHttpUrls.includes(group.httpUrl) &&
          !this.rpcFallbackHttpUrls.includes(group.httpUrl)
        ) {
          fallbackClients.push(group.client)
        }
      }
    }
    if (!rotate || primaryClients.length <= 1) return [...primaryClients, ...fallbackClients]

    if (taskId) {
      const start = stableIndex(taskId, primaryClients.length)
      return [...primaryClients.slice(start), ...primaryClients.slice(0, start), ...fallbackClients]
    }

    const start = this.readCursor % primaryClients.length
    this.readCursor = (this.readCursor + 1) % primaryClients.length
    return [...primaryClients.slice(start), ...primaryClients.slice(0, start), ...fallbackClients]
  }

  private flashblocksGroup(groupIndex = 0) {
    if (this.flashblocksGroups.length === 0) return undefined
    const index = Math.abs(groupIndex) % this.flashblocksGroups.length
    return this.flashblocksGroups[index]
  }
}

interface PendingLogsWatcherConfig {
  url: string
  tokenAddress: Address
  to: Address
  onLogs: (logs: Log[]) => void
  onError: (error: Error) => void
}

interface RpcSubscriptionMessage {
  id?: number
  result?: unknown
  error?: {
    code?: number
    message?: string
  }
  method?: string
  params?: {
    subscription?: string
    result?: unknown
  }
}

type RpcLog = {
  address?: Address
  topics?: Hex[]
  data?: Hex
  blockHash?: Hex | null
  block_hash?: Hex | null
  blockNumber?: Hex | null
  block_number?: Hex | null
  transactionHash?: Hash | null
  transaction_hash?: Hash | null
  transactionIndex?: Hex | null
  transaction_index?: Hex | null
  logIndex?: Hex | null
  log_index?: Hex | null
  removed?: boolean
}

class PendingLogsWatcher {
  private readonly config: PendingLogsWatcherConfig
  private ws?: WebSocket
  private stopped = false
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private reconnectDelayMs = 500
  private nextId = 1
  private subscribeRequestId?: number

  constructor(config: PendingLogsWatcherConfig) {
    this.config = config
  }

  start() {
    this.connect()
  }

  stop() {
    this.stopped = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
    try {
      this.ws?.close()
    } catch {
      // Ignore close errors during shutdown.
    }
    this.ws = undefined
  }

  private connect() {
    if (this.stopped) return
    const WebSocketCtor = globalThis.WebSocket
    if (!WebSocketCtor) {
      this.config.onError(new Error('Runtime does not provide WebSocket support.'))
      return
    }

    try {
      const ws = new WebSocketCtor(this.config.url)
      this.ws = ws
      ws.addEventListener('open', () => this.subscribe())
      ws.addEventListener('message', (event) => {
        void this.handleMessage(event.data)
      })
      ws.addEventListener('error', () => {
        this.config.onError(new Error('Flashblocks WSS connection error.'))
      })
      ws.addEventListener('close', () => {
        this.ws = undefined
        this.scheduleReconnect()
      })
    } catch (error) {
      this.config.onError(error instanceof Error ? error : new Error(String(error)))
      this.scheduleReconnect()
    }
  }

  private subscribe() {
    const ws = this.ws
    if (!ws || ws.readyState !== 1) return
    const id = this.nextId
    this.nextId += 1
    this.subscribeRequestId = id
    ws.send(
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'eth_subscribe',
        params: [
          'pendingLogs',
          {
            address: this.config.tokenAddress,
            topics: [transferEventTopic, null, addressToTopic(this.config.to)],
          },
        ],
      }),
    )
  }

  private async handleMessage(data: unknown) {
    const text = await messageToText(data)
    if (!text) return

    let message: RpcSubscriptionMessage
    try {
      message = JSON.parse(text) as RpcSubscriptionMessage
    } catch {
      return
    }

    if (message.id === this.subscribeRequestId) {
      if (message.error) {
        this.config.onError(
          new Error(
            `Flashblocks pendingLogs subscribe failed: ${message.error.message ?? message.error.code ?? 'unknown error'}`,
          ),
        )
      } else {
        this.reconnectDelayMs = 500
      }
      return
    }

    if (message.method !== 'eth_subscription') return
    const result = message.params?.result
    const rawLogs = Array.isArray(result) ? result : [result]
    const logs = rawLogs.map(toViemLog).filter((log): log is Log => Boolean(log))
    if (logs.length > 0) this.config.onLogs(logs)
  }

  private scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return
    const delay = this.reconnectDelayMs
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 5_000)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      this.connect()
    }, delay)
  }
}

function toOptionalBigInt(value?: string) {
  if (!value || value === '0') return undefined
  return BigInt(value)
}

function uniqueUrls(values: Array<string | undefined>) {
  return [...new Set(values.filter((value): value is string => Boolean(value)))]
}

function pickIndexed(values: string[], index: number) {
  if (values.length === 0) return undefined
  return values[index] ?? values[index % values.length]
}

function stableIndex(seed: string, modulo: number) {
  let hash = 2166136261
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return Math.abs(hash >>> 0) % modulo
}

function isAlreadyKnownError(error: unknown) {
  if (!(error instanceof AggregateError)) return false
  return error.errors.some((item) => {
    const message = item instanceof Error ? item.message.toLowerCase() : String(item).toLowerCase()
    return message.includes('already known') || message.includes('already imported')
  })
}

function is429Error(error: unknown): boolean {
  if (error && typeof error === 'object' && 'status' in error && (error as { status?: number }).status === 429) {
    return true
  }
  const message = error instanceof Error ? error.message : String(error)
  return message.includes('429') || message.toLowerCase().includes('rate limit')
}

async function retry<T>(action: () => Promise<T>, shouldRetry: (error: unknown) => boolean) {
  let lastError: unknown

  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      return await action()
    } catch (error) {
      lastError = error
      if (!shouldRetry(error)) break
      await sleep(250 * (attempt + 1))
    }
  }

  throw lastError
}

function isBlockNotFoundError(error: unknown) {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase()
  return message.includes('block') && message.includes('could not be found')
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function addressToTopic(address: Address) {
  return `0x${address.toLowerCase().replace(/^0x/, '').padStart(64, '0')}` as Hex
}

async function messageToText(data: unknown) {
  if (typeof data === 'string') return data
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data)
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
  }
  if (data instanceof Blob) return data.text()
  return undefined
}

function toViemLog(value: unknown): Log | undefined {
  if (!value || typeof value !== 'object') return undefined
  const log = value as RpcLog
  if (!log.address || !log.data || !log.topics) return undefined

  return {
    address: log.address,
    data: log.data,
    topics: log.topics,
    blockHash: log.blockHash ?? log.block_hash ?? null,
    blockNumber: quantityToBigInt(log.blockNumber ?? log.block_number),
    transactionHash: log.transactionHash ?? log.transaction_hash ?? null,
    transactionIndex: quantityToNumber(log.transactionIndex ?? log.transaction_index),
    logIndex: quantityToNumber(log.logIndex ?? log.log_index),
    removed: log.removed ?? false,
  } as Log
}

function quantityToBigInt(value?: Hex | null) {
  return value ? BigInt(value) : null
}

function quantityToNumber(value?: Hex | null) {
  return value ? Number(BigInt(value)) : null
}
