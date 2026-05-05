import 'dotenv/config'
import path from 'node:path'
import { z } from 'zod'

const booleanFromEnv = z
  .string()
  .optional()
  .transform((value) => {
    if (value === undefined) return undefined
    return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase())
  })

const envSchema = z.object({
  SERVER_PORT: z.coerce.number().int().positive().default(8787),
  SERVER_HOST: z.string().default('127.0.0.1'),
  DATA_DIR: z.string().default('data'),
  CORS_ORIGIN: z.string().default('http://127.0.0.1:5173,http://localhost:5173'),
  ADMIN_TOKEN: z.string().optional(),

  DEFAULT_CHAIN_INDEX: z.string().default('8453'),
  RPC_HTTP_URL: z.string().url().optional(),
  RPC_HTTP_URLS: z.string().optional(),
  RPC_FALLBACK_HTTP_URLS: z.string().optional(),
  RPC_WS_URL: z.string().url().optional(),
  RPC_POLLING_INTERVAL_MS: z.coerce.number().int().positive().default(500),
  ENABLE_FLASHBLOCKS_PENDING_LOGS: booleanFromEnv.default(true),
  FLASHBLOCKS_HTTP_URL: z.string().url().default('https://mainnet-preconf.base.org'),
  FLASHBLOCKS_HTTP_URLS: z.string().optional(),
  FLASHBLOCKS_WSS_URL: z.string().url().optional(),
  FLASHBLOCKS_WSS_URLS: z.string().optional(),
  FLASHBLOCKS_POLLING_INTERVAL_MS: z.coerce.number().int().positive().default(250),
  FLASHBLOCKS_HTTP_FALLBACK_INTERVAL_MS: z.coerce.number().int().positive().default(200),
  USE_FLASHBLOCKS_PREWARM_SWAP: booleanFromEnv.default(true),
  PENDING_SWAP_CACHE_TTL_MS: z.coerce.number().int().positive().default(15_000),
  ENABLE_EXECUTION_CACHE: booleanFromEnv.default(true),
  EXECUTION_CACHE_REFRESH_MS: z.coerce.number().int().positive().default(1_000),
  EXECUTION_CACHE_MAX_AGE_MS: z.coerce.number().int().positive().default(3_000),
  OKX_SPENDER_CACHE_TTL_MS: z.coerce.number().int().positive().default(300_000),
  GAS_FEE_MULTIPLIER_BPS: z.coerce.number().int().min(10_000).default(10_000),

  SELL_WALLET_ADDRESS: z.string().optional(),
  EVM_PRIVATE_KEY: z.string().optional(),

  OKX_API_BASE_URL: z.string().url().default('https://web3.okx.com'),
  OKX_API_KEY: z.string().optional(),
  OKX_SECRET_KEY: z.string().optional(),
  OKX_PASSPHRASE: z.string().optional(),
  OKX_PROJECT_ID: z.string().optional(),

  DRY_RUN: booleanFromEnv.default(true),
  AUTO_APPROVE_ON_SELL: booleanFromEnv.default(false),
  REQUIRE_BUYBACK_TX_VALIDATION: booleanFromEnv.default(true),
  BUYBACK_SPEND_TOKEN_ADDRESS: z
    .string()
    .default('0x0b3e328455c4059EEb9e3f84b5543F74E24e7E1b'),
  DEFAULT_TO_TOKEN_ADDRESS: z
    .string()
    .default('0x0b3e328455c4059EEb9e3f84b5543F74E24e7E1b'),
})

const env = envSchema.parse(process.env)
const rpcHttpUrls = uniqueUrls([env.RPC_HTTP_URL, ...splitCsv(env.RPC_HTTP_URLS)])
const rpcFallbackHttpUrls = uniqueUrls(splitCsv(env.RPC_FALLBACK_HTTP_URLS))
const flashblocksHttpUrls = uniqueUrls([env.FLASHBLOCKS_HTTP_URL, ...splitCsv(env.FLASHBLOCKS_HTTP_URLS)])
const explicitFlashblocksWssUrls = uniqueUrls([env.FLASHBLOCKS_WSS_URL, ...splitCsv(env.FLASHBLOCKS_WSS_URLS)])
const flashblocksWssUrls =
  explicitFlashblocksWssUrls.length > 0
    ? explicitFlashblocksWssUrls
    : flashblocksHttpUrls.map(toWebSocketUrl).filter((value): value is string => Boolean(value))

export const config = {
  port: env.SERVER_PORT,
  host: env.SERVER_HOST,
  dataFile: path.resolve(process.cwd(), env.DATA_DIR, 'state.json'),
  corsOrigins: env.CORS_ORIGIN.split(',').map((origin) => origin.trim()),
  adminToken: env.ADMIN_TOKEN,
  defaultChainIndex: env.DEFAULT_CHAIN_INDEX,
  rpcHttpUrl: rpcHttpUrls[0] ?? env.RPC_HTTP_URL,
  rpcHttpUrls,
  rpcFallbackHttpUrls,
  rpcWsUrl: env.RPC_WS_URL,
  rpcPollingIntervalMs: env.RPC_POLLING_INTERVAL_MS,
  enableFlashblocksPendingLogs: env.ENABLE_FLASHBLOCKS_PENDING_LOGS ?? true,
  flashblocksHttpUrl: flashblocksHttpUrls[0] ?? env.FLASHBLOCKS_HTTP_URL,
  flashblocksHttpUrls,
  flashblocksWssUrl: flashblocksWssUrls[0] ?? env.FLASHBLOCKS_WSS_URL ?? toWebSocketUrl(env.FLASHBLOCKS_HTTP_URL),
  flashblocksWssUrls,
  flashblocksPollingIntervalMs: env.FLASHBLOCKS_POLLING_INTERVAL_MS,
  flashblocksHttpFallbackIntervalMs: env.FLASHBLOCKS_HTTP_FALLBACK_INTERVAL_MS,
  useFlashblocksPrewarmSwap: env.USE_FLASHBLOCKS_PREWARM_SWAP ?? true,
  pendingSwapCacheTtlMs: env.PENDING_SWAP_CACHE_TTL_MS,
  enableExecutionCache: env.ENABLE_EXECUTION_CACHE ?? true,
  executionCacheRefreshMs: env.EXECUTION_CACHE_REFRESH_MS,
  executionCacheMaxAgeMs: env.EXECUTION_CACHE_MAX_AGE_MS,
  okxSpenderCacheTtlMs: env.OKX_SPENDER_CACHE_TTL_MS,
  gasFeeMultiplierBps: env.GAS_FEE_MULTIPLIER_BPS,
  sellWalletAddress: env.SELL_WALLET_ADDRESS,
  privateKey: env.EVM_PRIVATE_KEY,
  dryRun: env.DRY_RUN ?? true,
  autoApproveOnSell: env.AUTO_APPROVE_ON_SELL ?? false,
  requireBuybackTxValidation: env.REQUIRE_BUYBACK_TX_VALIDATION ?? true,
  buybackSpendTokenAddress: env.BUYBACK_SPEND_TOKEN_ADDRESS,
  defaultToTokenAddress: env.DEFAULT_TO_TOKEN_ADDRESS,
  okx: {
    apiBaseUrl: env.OKX_API_BASE_URL,
    apiKey: env.OKX_API_KEY,
    secretKey: env.OKX_SECRET_KEY,
    passphrase: env.OKX_PASSPHRASE,
    projectId: env.OKX_PROJECT_ID,
  },
}

export function okxConfigured() {
  return Boolean(config.okx.apiKey && config.okx.secretKey && config.okx.passphrase)
}

function splitCsv(value?: string) {
  return value
    ? value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    : []
}

function uniqueUrls(values: Array<string | undefined>) {
  const seen = new Set<string>()
  const urls: string[] = []

  for (const value of values) {
    if (!value || seen.has(value)) continue
    new URL(value)
    seen.add(value)
    urls.push(value)
  }

  return urls
}

function toWebSocketUrl(value?: string) {
  if (!value) return undefined
  const url = new URL(value)
  if (url.protocol === 'https:') {
    url.protocol = 'wss:'
    return url.toString()
  }
  if (url.protocol === 'http:') {
    url.protocol = 'ws:'
    return url.toString()
  }
  if (url.protocol === 'wss:' || url.protocol === 'ws:') return url.toString()
  return undefined
}
