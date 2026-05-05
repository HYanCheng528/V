import pino from 'pino'

export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  redact: [
    'okx.apiKey',
    'okx.secretKey',
    'okx.passphrase',
    'privateKey',
    'headers.OK-ACCESS-KEY',
    'headers.OK-ACCESS-SIGN',
    'headers.OK-ACCESS-PASSPHRASE',
  ],
})
