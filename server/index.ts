import cors from 'cors'
import express, { type RequestHandler } from 'express'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { getAddress, isAddress, type Address, type Hash } from 'viem'
import { ChainService } from './chain'
import { config, okxConfigured } from './config'
import { logger } from './logger'
import { OkxClient } from './okx'
import { TaskRunner } from './runner'
import { Storage } from './storage'
import type { SellTask } from './types'

const app = express()
const storage = new Storage(config.dataFile)
await storage.init()

const chain = new ChainService({
  chainIndex: config.defaultChainIndex,
  rpcHttpUrl: config.rpcHttpUrl,
  rpcHttpUrls: config.rpcHttpUrls,
  rpcFallbackHttpUrls: config.rpcFallbackHttpUrls,
  rpcWsUrl: config.rpcWsUrl,
  flashblocksHttpUrl: config.enableFlashblocksPendingLogs ? config.flashblocksHttpUrl : undefined,
  flashblocksHttpUrls: config.enableFlashblocksPendingLogs ? config.flashblocksHttpUrls : undefined,
  flashblocksWsUrl: config.enableFlashblocksPendingLogs ? config.flashblocksWssUrl : undefined,
  flashblocksWsUrls: config.enableFlashblocksPendingLogs ? config.flashblocksWssUrls : undefined,
  pollingIntervalMs: config.rpcPollingIntervalMs,
  privateKey: config.privateKey,
})
const okx = new OkxClient(config.okx)
const runner = new TaskRunner(storage, chain, okx)
await runner.start()

const addressSchema = z
  .string()
  .trim()
  .refine((value) => isAddress(value), 'Invalid EVM address')
  .transform((value) => getAddress(value))

const optionalAddressSchema = z.preprocess(
  (value) => (value === '' || value === null ? undefined : value),
  addressSchema.optional(),
)

const addressArraySchema = z.preprocess((value) => {
  if (Array.isArray(value)) return value
  if (typeof value === 'string') {
    return value
      .split(/[\s,]+/)
      .map((item) => item.trim())
      .filter(Boolean)
  }
  return []
}, z.array(addressSchema).default([]))

const optionalVirtualAmountSchema = z.preprocess(
  (value) => (value === '' || value === null ? undefined : value),
  z.string().trim().regex(/^\d+(\.\d{1,18})?$/).optional(),
)

const optionalDateSchema = z.preprocess(
  (value) => (value === '' || value === null ? undefined : value),
  z.string().datetime().optional(),
)

const taskBodySchema = z
  .object({
    label: z.string().trim().min(1).max(80),
    chainIndex: z.string().trim().regex(/^\d+$/).default(config.defaultChainIndex),
    tokenAddress: addressSchema,
    toTokenAddress: addressSchema.default(getAddress(config.defaultToTokenAddress)),
    buybackAddress: optionalAddressSchema,
    sellWalletAddress: optionalAddressSchema,
    largeBuyEnabled: z.coerce.boolean().default(false),
    largeBuySpendTokenAddress: addressSchema.default(getAddress(config.buybackSpendTokenAddress)),
    largeBuyPoolAddresses: addressArraySchema,
    largeBuyMinVirtualAmount: optionalVirtualAmountSchema,
    slippagePercent: z.coerce.number().min(0).max(100).default(1),
    priceImpactProtectionPercent: z.coerce.number().min(0).max(100).default(90),
    gasFeeMultiplierBps: z.coerce.number().int().min(10_000).max(50_000).default(config.gasFeeMultiplierBps),
    triggerStartAt: optionalDateSchema,
    triggerEndAt: optionalDateSchema,
    enabled: z.coerce.boolean().default(true),
    ultraFastPendingSell: z.coerce.boolean().default(false),
    pendingSellPercent: z.coerce.number().min(1).max(100).default(100),
    firstBatchPreSign: z.coerce.boolean().default(false),
    advancedRemainderPreSign: z.coerce.boolean().default(false),
    notes: z.string().trim().max(500).optional(),
  })
  .superRefine((value, ctx) => {
    if (!value.buybackAddress && !value.largeBuyEnabled) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['buybackAddress'], message: 'At least one trigger signal is required.' })
    }
    if (!value.largeBuyEnabled) return
    if (value.largeBuyPoolAddresses.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['largeBuyPoolAddresses'], message: 'Large buy pool address is required.' })
    }
    if (!value.largeBuyMinVirtualAmount) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['largeBuyMinVirtualAmount'], message: 'Large buy threshold is required.' })
    }
  })

const patchTaskSchema = z.object({
  label: z.string().trim().min(1).max(80).optional(),
  chainIndex: z.string().trim().regex(/^\d+$/).optional(),
  tokenAddress: addressSchema.optional(),
  toTokenAddress: addressSchema.optional(),
  buybackAddress: optionalAddressSchema,
  sellWalletAddress: optionalAddressSchema,
  largeBuyEnabled: z.coerce.boolean().optional(),
  largeBuySpendTokenAddress: addressSchema.optional(),
  largeBuyPoolAddresses: addressArraySchema.optional(),
  largeBuyMinVirtualAmount: optionalVirtualAmountSchema,
  slippagePercent: z.coerce.number().min(0).max(100).optional(),
  priceImpactProtectionPercent: z.coerce.number().min(0).max(100).optional(),
  gasFeeMultiplierBps: z.coerce.number().int().min(10_000).max(50_000).optional(),
  triggerStartAt: optionalDateSchema,
  triggerEndAt: optionalDateSchema,
  enabled: z.coerce.boolean().optional(),
  ultraFastPendingSell: z.coerce.boolean().optional(),
  pendingSellPercent: z.coerce.number().min(1).max(100).optional(),
  firstBatchPreSign: z.coerce.boolean().optional(),
  advancedRemainderPreSign: z.coerce.boolean().optional(),
  notes: z.string().trim().max(500).optional(),
  status: z
    .enum(['armed', 'paused', 'triggered', 'selling', 'sold', 'dry_run_complete', 'failed'])
    .optional(),
})

const recoverTriggerSchema = z.object({
  txHash: z
    .string()
    .trim()
    .regex(/^0x[a-fA-F0-9]{64}$/, 'Invalid transaction hash'),
})

const asyncRoute =
  (handler: RequestHandler): RequestHandler =>
  (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next)
  }

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || config.corsOrigins.includes('*') || config.corsOrigins.includes(origin)) {
        callback(null, true)
        return
      }
      callback(new Error(`CORS blocked origin ${origin}`))
    },
  }),
)
app.use(express.json({ limit: '1mb' }))

app.use('/api', (req, res, next) => {
  if (!config.adminToken || req.path === '/health') {
    next()
    return
  }

  const token = req.header('authorization')?.replace(/^Bearer\s+/i, '')
  if (token !== config.adminToken) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  next()
})

app.get('/api/health', (_req, res) => {
  res.json({
    dryRun: config.dryRun,
    autoApproveOnSell: config.autoApproveOnSell,
    requireBuybackTxValidation: config.requireBuybackTxValidation,
    okxConfigured: okxConfigured(),
    rpcConfigured: Boolean(config.rpcHttpUrl || config.rpcWsUrl),
    rpcMode: config.rpcWsUrl ? 'websocket' : 'http-polling',
    rpcBroadcastCount: chain.broadcastRpcCount(),
    rpcReadCount: chain.readRpcCount(),
    rpcFallbackReadCount: chain.fallbackReadRpcCount(),
    flashblocksPendingLogsEnabled: config.enableFlashblocksPendingLogs,
    flashblocksPendingLogWatchers: runner.pendingLogWatcherCount(),
    flashblocksPendingLogMode: runner.pendingLogWatcherMode(),
    flashblocksPendingRpcGroups: chain.flashblocksGroupCount(),
    flashblocksHttpFallbackIntervalMs: config.flashblocksHttpFallbackIntervalMs,
    flashblocksPrewarmSwapEnabled: config.useFlashblocksPrewarmSwap,
    executionCacheEnabled: config.enableExecutionCache,
    executionCacheWatchers: runner.executionCacheCount(),
    walletExecutionCaches: runner.walletExecutionCacheCount(),
    signerWarmup: chain.signerWarmupStatus(),
    gasFeeMultiplierBps: config.gasFeeMultiplierBps,
    defaultChainIndex: config.defaultChainIndex,
    defaultToTokenAddress: getAddress(config.defaultToTokenAddress),
    buybackSpendTokenAddress: getAddress(config.buybackSpendTokenAddress),
    signerAddress: chain.accountAddress,
    sellWalletAddress: config.sellWalletAddress,
    adminTokenRequired: Boolean(config.adminToken),
    activeWatchers: runner.activeWatchers(),
    schedule: {
      council: 'Monday',
      potStarts: 'Tuesday 08:00 SGT',
      seasonLengthDays: 7,
      burnWindow: 'Within 24h after settlement, per Degen Claw docs',
    },
  })
})

app.get('/api/auth/check', (_req, res) => {
  res.json({ authenticated: true })
})

app.get('/api/tasks', (_req, res) => {
  res.json(storage.listTasks())
})

app.post(
  '/api/tasks',
  asyncRoute(async (req, res) => {
    const parsed = taskBodySchema.parse(req.body)
    const task = await storage.createTask({
      ...parsed,
      status: parsed.enabled ? 'armed' : 'paused',
      executeOnce: true,
      ultraFastPendingSell: parsed.ultraFastPendingSell,
      pendingSellPercent: parsed.pendingSellPercent,
      firstBatchPreSign: parsed.firstBatchPreSign,
      advancedRemainderPreSign: parsed.advancedRemainderPreSign,
      tokenAddress: parsed.tokenAddress as Address,
      toTokenAddress: parsed.toTokenAddress as Address,
      buybackAddress: parsed.buybackAddress as Address | undefined,
      sellWalletAddress: parsed.sellWalletAddress as Address | undefined,
      largeBuySpendTokenAddress: parsed.largeBuySpendTokenAddress as Address | undefined,
      largeBuyPoolAddresses: parsed.largeBuyPoolAddresses as Address[] | undefined,
    })
    await runner.refreshTask(task.id)
    res.status(201).json(task)
  }),
)

app.patch(
  '/api/tasks/:id',
  asyncRoute(async (req, res) => {
    const id = param(req, 'id')
    const parsed = patchTaskSchema.parse(req.body)
    const task = await storage.updateTask(id, parsed as Partial<SellTask>)
    if (!task) {
      res.status(404).json({ error: 'Task not found' })
      return
    }
    await runner.refreshTask(task.id)
    res.json(task)
  }),
)

app.delete(
  '/api/tasks/:id',
  asyncRoute(async (req, res) => {
    const id = param(req, 'id')
    const deleted = await storage.deleteTask(id)
    await runner.refreshTask(id)
    res.status(deleted ? 204 : 404).send()
  }),
)

app.post(
  '/api/tasks/:id/arm',
  asyncRoute(async (req, res) => {
    const task = await storage.updateTask(param(req, 'id'), { enabled: true, status: 'armed', lastError: undefined })
    if (!task) {
      res.status(404).json({ error: 'Task not found' })
      return
    }
    await runner.refreshTask(task.id)
    res.json(task)
  }),
)

app.post(
  '/api/tasks/:id/pause',
  asyncRoute(async (req, res) => {
    const task = await storage.updateTask(param(req, 'id'), { enabled: false, status: 'paused' })
    if (!task) {
      res.status(404).json({ error: 'Task not found' })
      return
    }
    await runner.refreshTask(task.id)
    res.json(task)
  }),
)

app.post(
  '/api/tasks/:id/reset',
  asyncRoute(async (req, res) => {
    const task = await storage.updateTask(param(req, 'id'), {
      enabled: true,
      status: 'armed',
      latency: undefined,
      sellLegs: undefined,
      lastError: undefined,
    })
    if (!task) {
      res.status(404).json({ error: 'Task not found' })
      return
    }
    await runner.refreshTask(task.id)
    res.json(task)
  }),
)

app.post(
  '/api/tasks/:id/simulate-trigger',
  asyncRoute(async (req, res) => {
    const id = param(req, 'id')
    await runner.simulateTrigger(id)
    res.json(storage.getTask(id))
  }),
)

app.post(
  '/api/tasks/:id/prepare-approval',
  asyncRoute(async (req, res) => {
    const approveUnlimited = Boolean(req.body?.approveUnlimited)
    const result = await runner.prepareApproval(param(req, 'id'), approveUnlimited)
    res.json(result)
  }),
)

app.post(
  '/api/tasks/:id/recover-trigger',
  asyncRoute(async (req, res) => {
    const parsed = recoverTriggerSchema.parse(req.body)
    const result = await runner.recoverTrigger(param(req, 'id'), parsed.txHash as Hash)
    res.json(result)
  }),
)

app.get('/api/events', (_req, res) => {
  res.json(storage.listEvents())
})

app.get('/api/tasks/:id/events', (req, res) => {
  res.json(storage.listEvents(param(req, 'id')))
})

const distPath = path.resolve(process.cwd(), 'dist')
if (existsSync(distPath)) {
  app.use(express.static(distPath))
  app.get(/^(?!\/api).*/, (_req, res) => {
    res.sendFile(path.join(distPath, 'index.html'))
  })
}

app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  void _next
  const status = error instanceof z.ZodError ? 400 : 500
  const message = error instanceof Error ? error.message : String(error)
  logger.error({ error }, message)
  res.status(status).json({ error: message })
})

const server = app.listen(config.port, config.host, () => {
  logger.info(
    {
      host: config.host,
      port: config.port,
      dryRun: config.dryRun,
      okxConfigured: okxConfigured(),
      signerAddress: chain.accountAddress,
    },
    'Virtual sell bot API started',
  )
})

const shutdown = async () => {
  await runner.stop()
  server.close()
}

process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())

function param(req: express.Request, name: string) {
  const value = req.params[name]
  return Array.isArray(value) ? value[0] : value
}
