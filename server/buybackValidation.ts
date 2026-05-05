import type { Address, Hash, Hex, Log, PublicClient } from 'viem'
import type { BuybackValidationResult, DecodedTransfer, LargeBuyValidationResult } from './types'

const transferTopic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'

export async function validateBuybackTransaction(params: {
  publicClient: PublicClient
  txHash: Hash
  buybackAddress: Address
  spendTokenAddress: Address
  receipt?: { logs: Log[] }
}): Promise<BuybackValidationResult> {
  const [tx, receipt] = await Promise.all([
    params.publicClient.getTransaction({ hash: params.txHash }),
    params.receipt ?? params.publicClient.getTransactionReceipt({ hash: params.txHash }),
  ])

  const buybackAddress = normalize(params.buybackAddress)
  const spendTokenAddress = normalize(params.spendTokenAddress)
  const spendTransfers = receipt.logs
    .map(decodeTransferLog)
    .filter(
      (transfer): transfer is DecodedTransfer =>
        Boolean(transfer) &&
        normalize(transfer!.token) === spendTokenAddress &&
        normalize(transfer!.from) === buybackAddress &&
        BigInt(transfer!.value) > 0n,
    )

  if (normalize(tx.from) !== buybackAddress) {
    return {
      accepted: false,
      reason: 'tx.from is not the configured buyback address',
      txFrom: tx.from,
      spendTokenAddress: params.spendTokenAddress,
      spendTransfers,
    }
  }

  if (spendTransfers.length === 0) {
    return {
      accepted: false,
      reason: 'no spend-token transfer from buyback address in the same transaction',
      txFrom: tx.from,
      spendTokenAddress: params.spendTokenAddress,
      spendTransfers,
    }
  }

  return {
    accepted: true,
    reason: 'tx.from matches buyback address and spend token flowed out in the same transaction',
    txFrom: tx.from,
    spendTokenAddress: params.spendTokenAddress,
    spendTransfers,
  }
}

export function decodeTransferLog(log: Log): DecodedTransfer | undefined {
  if (normalize(log.topics[0]) !== transferTopic || !log.topics[1] || !log.topics[2] || !log.data) {
    return undefined
  }

  return {
    token: log.address,
    from: topicToAddress(log.topics[1]),
    to: topicToAddress(log.topics[2]),
    value: BigInt(log.data).toString(),
  }
}

export async function validateLargeBuyTransaction(params: {
  publicClient: PublicClient
  txHash: Hash
  tokenAddress: Address
  spendTokenAddress: Address
  poolAddresses: Address[]
  minSpendAmount: bigint
  receipt?: { logs: Log[] }
}): Promise<LargeBuyValidationResult> {
  const receipt =
    params.receipt ?? (await params.publicClient.getTransactionReceipt({ hash: params.txHash }))
  return validateLargeBuyTransfers({
    logs: receipt.logs,
    tokenAddress: params.tokenAddress,
    spendTokenAddress: params.spendTokenAddress,
    poolAddresses: params.poolAddresses,
    minSpendAmount: params.minSpendAmount,
  })
}

export function validateLargeBuyTransfers(params: {
  logs: Log[]
  tokenAddress: Address
  spendTokenAddress: Address
  poolAddresses: Address[]
  minSpendAmount: bigint
}): LargeBuyValidationResult {
  const tokenAddress = normalize(params.tokenAddress)
  const spendTokenAddress = normalize(params.spendTokenAddress)
  const poolSet = new Set(params.poolAddresses.map(normalize))
  const transfers = params.logs
    .map(decodeTransferLog)
    .filter((transfer): transfer is DecodedTransfer => Boolean(transfer))

  for (const poolAddress of poolSet) {
    const spendTransfers = transfers.filter(
      (transfer) =>
        normalize(transfer.token) === spendTokenAddress &&
        normalize(transfer.to) === poolAddress &&
        BigInt(transfer.value) > 0n,
    )
    const targetTransfers = transfers.filter(
      (transfer) =>
        normalize(transfer.token) === tokenAddress &&
        normalize(transfer.from) === poolAddress &&
        BigInt(transfer.value) > 0n,
    )
    const spendAmount = sumTransfers(spendTransfers)
    const targetAmount = sumTransfers(targetTransfers)

    if (spendAmount >= params.minSpendAmount && targetAmount > 0n) {
      return {
        accepted: true,
        reason: 'spend token flowed into pool and target token flowed out in the same transaction',
        poolAddress: restorePoolAddress(poolAddress, params.poolAddresses),
        spendTokenAddress: params.spendTokenAddress,
        minSpendAmount: params.minSpendAmount.toString(),
        spendAmount: spendAmount.toString(),
        targetAmount: targetAmount.toString(),
        spendTransfers,
        targetTransfers,
      }
    }
  }

  return {
    accepted: false,
    reason: 'no configured pool has enough spend-token inflow and target-token outflow in the same transaction',
    spendTokenAddress: params.spendTokenAddress,
    minSpendAmount: params.minSpendAmount.toString(),
    spendTransfers: transfers.filter(
      (transfer) =>
        normalize(transfer.token) === spendTokenAddress &&
        poolSet.has(normalize(transfer.to)) &&
        BigInt(transfer.value) > 0n,
    ),
    targetTransfers: transfers.filter(
      (transfer) =>
        normalize(transfer.token) === tokenAddress &&
        poolSet.has(normalize(transfer.from)) &&
        BigInt(transfer.value) > 0n,
    ),
  }
}

function topicToAddress(topic: Hex) {
  return `0x${topic.slice(-40)}` as Address
}

function normalize(value?: string) {
  return value?.toLowerCase() ?? ''
}

function sumTransfers(transfers: DecodedTransfer[]) {
  return transfers.reduce((total, transfer) => total + BigInt(transfer.value), 0n)
}

function restorePoolAddress(poolAddress: string, poolAddresses: Address[]) {
  return poolAddresses.find((address) => normalize(address) === poolAddress)
}
