import { createPublicClient, erc20Abi, getAddress, http, type Address, type Hash } from 'viem'
import { base } from 'viem/chains'
import { validateBuybackTransaction } from '../server/buybackValidation'
import { config } from '../server/config'

const defaultToken = '0xc2BCeB0EE69455da32aBB10A5Ba81C0299a925C8'
const defaultBuyback = '0x9Bda49389B29Fa4E204eD9De8f3d7d06f84dA171'

const args = parseArgs(process.argv.slice(2))
const tokenAddress = getAddress(args.token ?? defaultToken)
const buybackAddress = getAddress(args.buyback ?? defaultBuyback)
const spendTokenAddress = getAddress(args.spendToken ?? args['spend-token'] ?? config.buybackSpendTokenAddress)
const rpcUrl = args.rpc ?? config.rpcHttpUrl ?? 'https://mainnet.base.org'
const chunkSize = BigInt(args.chunk ?? args['chunk-size'] ?? '10000')

const publicClient = createPublicClient({
  chain: base,
  transport: http(rpcUrl),
})

if (args.tx) {
  const validation = await validateBuybackTransaction({
    publicClient,
    txHash: args.tx as Hash,
    buybackAddress,
    spendTokenAddress,
  })
  console.log(
    JSON.stringify(
      {
        tokenAddress,
        buybackAddress,
        spendTokenAddress,
        txHash: args.tx,
        wouldTriggerSellFlow: validation.accepted,
        validation,
      },
      null,
      2,
    ),
  )
  process.exit(0)
}

const latestBlock = await publicClient.getBlockNumber()
const fromBlockArg = args.fromBlock ?? args['from-block']
const toBlockArg = args.toBlock ?? args['to-block']
const fromBlock = fromBlockArg
  ? BigInt(fromBlockArg)
  : latestBlock - BigInt(args.lookback ?? '50000')
const toBlock = toBlockArg ? BigInt(toBlockArg) : latestBlock
const candidates = []

for (let start = fromBlock; start <= toBlock; start += chunkSize) {
  const end = start + chunkSize - 1n > toBlock ? toBlock : start + chunkSize - 1n
  const logs = await publicClient.getContractEvents({
    address: tokenAddress,
    abi: erc20Abi,
    eventName: 'Transfer',
    args: {
      to: buybackAddress,
    },
    fromBlock: start,
    toBlock: end,
  })

  for (const log of logs) {
    if (!log.transactionHash || !log.blockNumber) continue
    const [validation, block] = await Promise.all([
      validateBuybackTransaction({
        publicClient,
        txHash: log.transactionHash,
        buybackAddress,
        spendTokenAddress,
      }),
      publicClient.getBlock({ blockNumber: log.blockNumber }),
    ])

    candidates.push({
      blockNumber: log.blockNumber.toString(),
      blockTimestamp: new Date(Number(block.timestamp) * 1000).toISOString(),
      txHash: log.transactionHash,
      amountIn: log.args.value?.toString(),
      wouldTriggerSellFlow: validation.accepted,
      validation,
    })
  }
}

console.log(
  JSON.stringify(
    {
      tokenAddress,
      buybackAddress,
      spendTokenAddress,
      scanned: {
        fromBlock: fromBlock.toString(),
        toBlock: toBlock.toString(),
      },
      candidateCount: candidates.length,
      acceptedCount: candidates.filter((candidate) => candidate.wouldTriggerSellFlow).length,
      candidates,
    },
    null,
    2,
  ),
)

function parseArgs(argv: string[]) {
  const parsed: Record<string, string> = {}
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]
    if (!item.startsWith('--')) continue
    const key = item.slice(2)
    const value = argv[index + 1]
    if (!value || value.startsWith('--')) {
      parsed[key] = 'true'
      continue
    }
    parsed[key] = value
    index += 1
  }
  return parsed
}
