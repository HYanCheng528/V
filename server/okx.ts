import { createHmac } from 'node:crypto'
import type { Address } from 'viem'
import type { OkxApproveResponse, OkxSwapResponse } from './types'

interface OkxConfig {
  apiBaseUrl: string
  apiKey?: string
  secretKey?: string
  passphrase?: string
  projectId?: string
}

interface OkxEnvelope<T> {
  code: string
  msg?: string
  data: T[]
}

type QueryValue = string | number | boolean | undefined

export class OkxClient {
  private readonly config: OkxConfig

  constructor(config: OkxConfig) {
    this.config = config
  }

  isConfigured() {
    return Boolean(this.config.apiKey && this.config.secretKey && this.config.passphrase)
  }

  async getSwap(params: {
    chainIndex: string
    amount: string
    fromTokenAddress: Address
    toTokenAddress: Address
    slippagePercent: string
    userWalletAddress: Address
    priceImpactProtectionPercent?: string
    gasLevel?: 'slow' | 'average' | 'fast'
  }) {
    return this.request<OkxSwapResponse>('/api/v6/dex/aggregator/swap', {
      chainIndex: params.chainIndex,
      amount: params.amount,
      swapMode: 'exactIn',
      fromTokenAddress: params.fromTokenAddress,
      toTokenAddress: params.toTokenAddress,
      slippagePercent: params.slippagePercent,
      userWalletAddress: params.userWalletAddress,
      priceImpactProtectionPercent: params.priceImpactProtectionPercent,
      gasLevel: params.gasLevel ?? 'fast',
    })
  }

  async getApproveTransaction(params: {
    chainIndex: string
    tokenContractAddress: Address
    approveAmount: string
  }) {
    return this.request<OkxApproveResponse>('/api/v6/dex/aggregator/approve-transaction', {
      chainIndex: params.chainIndex,
      tokenContractAddress: params.tokenContractAddress,
      approveAmount: params.approveAmount,
    })
  }

  private async request<T>(pathname: string, params: Record<string, QueryValue>) {
    this.assertConfigured()

    const query = new URLSearchParams()
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) query.set(key, String(value))
    }

    const requestPath = `${pathname}?${query.toString()}`
    const timestamp = new Date().toISOString()
    const signature = this.sign(timestamp, 'GET', requestPath, '')
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'OK-ACCESS-KEY': this.config.apiKey!,
      'OK-ACCESS-SIGN': signature,
      'OK-ACCESS-TIMESTAMP': timestamp,
      'OK-ACCESS-PASSPHRASE': this.config.passphrase!,
    }

    if (this.config.projectId) headers['OK-ACCESS-PROJECT'] = this.config.projectId

    const response = await fetch(`${this.config.apiBaseUrl}${requestPath}`, {
      method: 'GET',
      headers,
    })

    if (!response.ok) {
      throw new Error(`OKX HTTP ${response.status}: ${await response.text()}`)
    }

    const envelope = (await response.json()) as OkxEnvelope<T>
    if (envelope.code !== '0' || !envelope.data?.[0]) {
      throw new Error(`OKX API error ${envelope.code}: ${envelope.msg ?? 'empty response'}`)
    }

    return envelope.data[0]
  }

  private sign(timestamp: string, method: string, requestPath: string, body: string) {
    const payload = `${timestamp}${method}${requestPath}${body}`
    return createHmac('sha256', this.config.secretKey!).update(payload).digest('base64')
  }

  private assertConfigured() {
    if (!this.isConfigured()) {
      throw new Error('OKX API is not configured. Fill OKX_API_KEY, OKX_SECRET_KEY, and OKX_PASSPHRASE.')
    }
  }
}
