import { createSign } from 'node:crypto'

export const VERSION_PATTERN = /^(major|minor|patch|v\d+\.\d+\.\d+)$/

const MAX_RETRIES = 5
const RETRY_STEP_MS = 30_000

export interface Logger {
  info(message: string): void
  warning(message: string): void
}

export interface InvokeTagReleaseParams {
  repo: string
  version: string
  endpoint: string
  key: string
  channel?: string
  commit?: string
}

export interface InvokeTagReleaseDeps {
  fetch?: typeof globalThis.fetch
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  logger?: Logger
}

export function validateVersion(version: string): void {
  if (!VERSION_PATTERN.test(version)) {
    throw new Error(
      `Requested version (${version}) does not match expected pattern: '${VERSION_PATTERN.source}'`
    )
  }
}

export function normalizePulumiRepo(fullRepo: string): string {
  if (!fullRepo.startsWith('pulumi/') || fullRepo.length <= 'pulumi/'.length) {
    throw new Error(
      `release bot can only operate on repos in the pulumi org; include the 'pulumi/' prefix in the repo name (got '${fullRepo}')`
    )
  }
  return fullRepo.slice('pulumi/'.length)
}

export function normalizeEndpoint(endpoint: string): string {
  const normalized = endpoint.replace(/\/+$/, '')
  if (!normalized) {
    throw new Error('RELEASE_BOT_ENDPOINT is required')
  }
  return normalized
}

export function signPayload(body: string, privateKey: string): string {
  // ESC secrets store PEM keys as single-line strings with literal \n sequences
  const pem = privateKey.replace(/\\n/g, '\n')
  const signer = createSign('RSA-SHA256')
  signer.update(body)
  signer.end()
  return signer.sign(pem, 'hex')
}

const defaultLogger: Logger = {
  info: msg => console.error(msg),
  warning: msg => console.error(msg)
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms))

export async function invokeTagRelease(
  params: InvokeTagReleaseParams,
  deps: InvokeTagReleaseDeps = {}
): Promise<string> {
  const repo = normalizePulumiRepo(params.repo)
  validateVersion(params.version)
  const endpoint = normalizeEndpoint(params.endpoint)

  if (!params.key) {
    throw new Error('RELEASE_BOT_KEY is required')
  }

  const fetchImpl = deps.fetch ?? globalThis.fetch
  const sleep = deps.sleep ?? defaultSleep
  const now = deps.now ?? Date.now
  const logger = deps.logger ?? defaultLogger

  const payload: Record<string, string> = {
    repo,
    version: params.version,
    timestamp: String(Math.floor(now() / 1000)),
    commit: params.commit ?? ''
  }
  if (params.channel) {
    payload.channel = params.channel
  }

  const body = JSON.stringify(payload)
  const signature = signPayload(body, params.key)

  logger.info(`INFO: calling release bot with body: '${body}'`)

  let attempt = 0
  let response: Response
  let responseBody: string

  while (true) {
    response = await fetchImpl(`${endpoint}/tag_release`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': signature
      },
      body
    })
    responseBody = await response.text()

    if (response.status === 429 && attempt < MAX_RETRIES) {
      attempt += 1
      const waitMs = attempt * RETRY_STEP_MS
      logger.warning(
        `Rate limited by GitHub API. Retrying in ${waitMs / 1000}s (attempt ${attempt}/${MAX_RETRIES})...`
      )
      await sleep(waitMs)
      continue
    }
    break
  }

  if (responseBody) {
    logger.info(responseBody)
  }

  if (!response.ok) {
    throw new Error(
      `release-bot returned HTTP ${response.status}${responseBody ? `: ${responseBody}` : ''}`
    )
  }

  return responseBody
}
