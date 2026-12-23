import assert from 'node:assert/strict'
import { createVerify, generateKeyPairSync } from 'node:crypto'
import { describe, it } from 'node:test'
import {
  invokeTagRelease,
  normalizeEndpoint,
  normalizePulumiRepo,
  signPayload,
  validateVersion,
  type Logger
} from './releaseBot.js'

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 1024,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' }
})

// Simulate ESC secrets which store PEM keys as single-line strings with literal \n
const escapedPrivateKey = privateKey.replace(/\n/g, '\\n')

function noopLogger(): Logger & { infos: string[]; warnings: string[] } {
  const infos: string[] = []
  const warnings: string[] = []
  return {
    infos,
    warnings,
    info: msg => infos.push(msg),
    warning: msg => warnings.push(msg)
  }
}

describe('releaseBot helpers', () => {
  it('validates allowed versions and rejects invalid ones', () => {
    for (const valid of ['major', 'minor', 'patch', 'v0.0.1', 'v12.34.56']) {
      assert.doesNotThrow(() => validateVersion(valid))
    }
    for (const invalid of [
      '',
      'impact/no-changelog-required',
      '1.2.3',
      'v1.2',
      'v1.2.3-alpha.1'
    ]) {
      assert.throws(() => validateVersion(invalid))
    }
  })

  it('requires pulumi/ prefix for repo names', () => {
    assert.equal(normalizePulumiRepo('pulumi/foo'), 'foo')
    assert.throws(() => normalizePulumiRepo('other/foo'))
    assert.throws(() => normalizePulumiRepo('pulumi/'))
  })

  it('strips trailing slashes from endpoints', () => {
    assert.equal(
      normalizeEndpoint('https://release-bot.example.com///'),
      'https://release-bot.example.com'
    )
    assert.throws(() => normalizeEndpoint('///'))
  })

  it('signs payloads with both multiline and ESC escaped-newline PEM keys', () => {
    const body = '{"repo":"foo","version":"minor"}'
    const sig1 = signPayload(body, privateKey)
    const sig2 = signPayload(body, escapedPrivateKey)
    assert.equal(sig1, sig2)

    const verifier = createVerify('RSA-SHA256')
    verifier.update(body)
    verifier.end()
    assert.equal(verifier.verify(publicKey, sig1, 'hex'), true)
  })
})

describe('invokeTagRelease', () => {
  it('posts signed JSON body with X-Signature', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const logger = noopLogger()

    const result = await invokeTagRelease(
      {
        repo: 'pulumi/foo',
        version: 'minor',
        commit: 'abc123',
        channel: 'releases',
        endpoint: 'https://release-bot.example.com/prod/',
        key: privateKey
      },
      {
        now: () => 1_700_000_000_000,
        logger,
        fetch: async (input, init = {}) => {
          calls.push({ url: String(input), init })
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        }
      }
    )

    assert.equal(result, '{"ok":true}')
    assert.equal(calls.length, 1)
    assert.equal(
      calls[0].url,
      'https://release-bot.example.com/prod/tag_release'
    )
    assert.equal(calls[0].init.method, 'POST')
    assert.equal(calls[0].init.redirect, 'error')

    const headers = calls[0].init.headers as Record<string, string>
    assert.equal(headers['Content-Type'], 'application/json')
    assert.ok(headers['X-Signature'])

    const body = String(calls[0].init.body)
    assert.deepEqual(JSON.parse(body), {
      repo: 'foo',
      version: 'minor',
      timestamp: '1700000000',
      commit: 'abc123',
      channel: 'releases'
    })

    const verifier = createVerify('RSA-SHA256')
    verifier.update(body)
    verifier.end()
    assert.equal(
      verifier.verify(publicKey, headers['X-Signature'], 'hex'),
      true
    )
  })

  it('handles ESC keys with literal \\n sequences', async () => {
    const logger = noopLogger()
    await assert.rejects(
      invokeTagRelease(
        {
          repo: 'pulumi/foo',
          version: 'minor',
          endpoint: 'https://release-bot.example.com',
          key: escapedPrivateKey
        },
        {
          logger,
          fetch: async () => new Response('not found', { status: 404 })
        }
      ),
      /HTTP 404/
    )
  })

  it('fails fast on invalid versions without making network calls', async () => {
    let called = false
    await assert.rejects(
      invokeTagRelease(
        {
          repo: 'pulumi/foo',
          version: 'impact/no-changelog-required',
          endpoint: 'https://release-bot.example.com',
          key: privateKey
        },
        {
          fetch: async () => {
            called = true
            return new Response('ok', { status: 200 })
          }
        }
      ),
      /does not match expected pattern/
    )
    assert.equal(called, false)
  })

  it('retries on HTTP 429 with linear backoff up to 5 times', async () => {
    const sleeps: number[] = []
    let attempts = 0
    const logger = noopLogger()

    const result = await invokeTagRelease(
      {
        repo: 'pulumi/foo',
        version: 'patch',
        endpoint: 'https://release-bot.example.com',
        key: privateKey
      },
      {
        logger,
        sleep: async ms => {
          sleeps.push(ms)
        },
        fetch: async () => {
          attempts += 1
          if (attempts <= 2) {
            return new Response('rate limited', { status: 429 })
          }
          return new Response('tagged', { status: 200 })
        }
      }
    )

    assert.equal(result, 'tagged')
    assert.equal(attempts, 3)
    assert.deepEqual(sleeps, [30_000, 60_000])
  })

  it('throws after exhausting 429 retries', async () => {
    const sleeps: number[] = []
    const logger = noopLogger()

    await assert.rejects(
      invokeTagRelease(
        {
          repo: 'pulumi/foo',
          version: 'patch',
          endpoint: 'https://release-bot.example.com',
          key: privateKey
        },
        {
          logger,
          sleep: async ms => {
            sleeps.push(ms)
          },
          fetch: async () => new Response('rate limited', { status: 429 })
        }
      ),
      /HTTP 429/
    )

    assert.deepEqual(sleeps, [30_000, 60_000, 90_000, 120_000, 150_000])
  })
})
