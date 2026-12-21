import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clerkFrontendApi, clerkUser, supabaseCookie, supabaseUser } from '../src/auth.js'
import { createMonitor } from '../src/next.js'
import { createMiddleware, type MonitorRequest } from '../src/express.js'
import { EventEmitter } from 'node:events'
import type { ServerResponse } from 'node:http'

const subtle = globalThis.crypto.subtle
const enc = (v: string | Uint8Array) =>
  Buffer.from(typeof v === 'string' ? v : v).toString('base64url')

const CLERK_HOST = 'clerk.example.com'
// Built at run time so the repo holds nothing shaped like a real key.
const PK = ['pk', 'test', Buffer.from(`${CLERK_HOST}$`).toString('base64')].join('_')
const SB_URL = 'https://abcd.supabase.co'

let rsa: CryptoKeyPair
let other: CryptoKeyPair
let jwksCalls: string[] = []
const realFetch = globalThis.fetch

async function sign(
  claims: Record<string, unknown>,
  { kid = 'k1', key = rsa.privateKey }: { kid?: string; key?: CryptoKey } = {},
) {
  const head = enc(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' }))
  const body = enc(JSON.stringify(claims))
  const sig = await subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(`${head}.${body}`),
  )
  return `${head}.${body}.${enc(new Uint8Array(sig))}`
}

async function signHs(claims: Record<string, unknown>, secret: string) {
  const head = enc(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const body = enc(JSON.stringify(claims))
  const key = await subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await subtle.sign('HMAC', key, new TextEncoder().encode(`${head}.${body}`))
  return `${head}.${body}.${enc(new Uint8Array(sig))}`
}

const now = () => Math.floor(Date.now() / 1000)
const req = (headers: Record<string, string>) => ({ headers: new Headers(headers) })

beforeEach(async () => {
  rsa = await subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )
  other = await subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )
  const jwk = { ...(await subtle.exportKey('jwk', rsa.publicKey)), kid: 'k1', use: 'sig' }
  jwksCalls = []
  globalThis.fetch = (async (url: string) => {
    jwksCalls.push(String(url))
    if (String(url).endsWith('/.well-known/jwks.json')) return Response.json({ keys: [jwk] })
    return new Response(null, { status: 202 })
  }) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
  delete process.env['NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY']
  delete process.env['SUPABASE_URL']
  delete process.env['SUPABASE_JWT_SECRET']
  delete process.env['TWOAM_API_KEY']
})

describe('clerkFrontendApi', () => {
  it('reads the host out of a publishable key', () => {
    expect(clerkFrontendApi(PK)).toBe(CLERK_HOST)
    expect(clerkFrontendApi('pk_live_bm90IGEgaG9zdA==')).toBeUndefined()
    expect(clerkFrontendApi(undefined)).toBeUndefined()
  })
})

describe('clerkUser', () => {
  const claims = () => ({
    sub: 'user_1',
    sid: 'sess_1',
    iss: `https://${CLERK_HOST}`,
    exp: now() + 60,
    nbf: now() - 5,
  })

  it('reads the user and session from a signed __session cookie, fetching keys once', async () => {
    const { userIdOf, sessionIdOf } = clerkUser({ publishableKey: PK })
    const r = req({ cookie: `a=b; __session=${await sign(claims())}` })
    expect(await userIdOf(r)).toBe('user_1')
    expect(await sessionIdOf(r)).toBe('sess_1')
    expect(jwksCalls).toEqual([`https://${CLERK_HOST}/.well-known/jwks.json`])
  })

  it('takes the key from the environment and reads a Bearer token', async () => {
    process.env['NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY'] = PK
    const { userIdOf } = clerkUser()
    expect(await userIdOf(req({ authorization: `Bearer ${await sign(claims())}` }))).toBe('user_1')
  })

  it('ignores a forged, expired or foreign token, and never fetches for a foreign issuer', async () => {
    const { userIdOf } = clerkUser({ publishableKey: PK })
    const forged = await sign(claims(), { key: other.privateKey })
    expect(await userIdOf(req({ cookie: `__session=${forged}` }))).toBeUndefined()
    const expired = await sign({ ...claims(), exp: now() - 60 })
    expect(await userIdOf(req({ cookie: `__session=${expired}` }))).toBeUndefined()
    jwksCalls = []
    const foreign = await sign({ ...claims(), iss: 'https://evil.example' })
    expect(await userIdOf(req({ cookie: `__session=${foreign}` }))).toBeUndefined()
    expect(jwksCalls).toEqual([])
    // A token whose payload was rewritten after signing.
    const [h, , s] = (await sign(claims())).split('.')
    const swapped = `${h}.${enc(JSON.stringify({ ...claims(), sub: 'user_2' }))}.${s}`
    expect(await userIdOf(req({ cookie: `__session=${swapped}` }))).toBeUndefined()
    expect(await userIdOf(req({ cookie: '__session=garbage' }))).toBeUndefined()
  })

  it('reports no user without a publishable key or when the keys cannot be fetched', async () => {
    expect(await clerkUser().userIdOf(req({ cookie: `__session=${await sign(claims())}` }))).toBe(
      undefined,
    )
    globalThis.fetch = (async () => new Response('down', { status: 503 })) as typeof fetch
    const { userIdOf } = clerkUser({ publishableKey: PK })
    expect(await userIdOf(req({ cookie: `__session=${await sign(claims())}` }))).toBeUndefined()
  })

  it('works on a Node request in Express', async () => {
    const { userIdOf } = clerkUser({ publishableKey: PK })
    const token = await sign(claims())
    expect(await userIdOf({ headers: { cookie: `__session=${token}` } })).toBe('user_1')
  })
})

describe('supabaseUser', () => {
  const claims = () => ({
    sub: 'uuid-1',
    session_id: 'sid-1',
    role: 'authenticated',
    iss: `${SB_URL}/auth/v1`,
    exp: now() + 3600,
  })
  const cookieOf = (token: string) =>
    `base64-${Buffer.from(JSON.stringify({ access_token: token, refresh_token: 'r' })).toString('base64url')}`

  it('reads a base64 auth cookie, split into chunks', async () => {
    const value = cookieOf(await sign(claims()))
    const half = Math.floor(value.length / 2)
    const r = req({
      cookie: `sb-abcd-auth-token.1=${value.slice(half)}; sb-abcd-auth-token.0=${value.slice(0, half)}`,
    })
    const { userIdOf, sessionIdOf } = supabaseUser({ url: SB_URL })
    expect(await userIdOf(r)).toBe('uuid-1')
    expect(await sessionIdOf(r)).toBe('sid-1')
    expect(jwksCalls).toEqual([`${SB_URL}/auth/v1/.well-known/jwks.json`])
  })

  it('reads the older JSON cookie and a legacy HS256 secret', async () => {
    process.env['SUPABASE_URL'] = SB_URL
    process.env['SUPABASE_JWT_SECRET'] = 'x'.repeat(40)
    const token = await signHs(claims(), 'x'.repeat(40))
    const r = req({
      cookie: `sb-abcd-auth-token=${encodeURIComponent(JSON.stringify([token, 'r']))}`,
    })
    expect(await supabaseUser().userIdOf(r)).toBe('uuid-1')
    expect(jwksCalls).toEqual([])
    const wrong = await signHs(claims(), 'y'.repeat(40))
    expect(await supabaseUser().userIdOf(req({ authorization: `Bearer ${wrong}` }))).toBeUndefined()
  })

  it('needs every chunk', () => {
    expect(supabaseCookie(req({ cookie: 'sb-abcd-auth-token.1=xyz' }))).toBeUndefined()
  })
})

describe('in the monitors', () => {
  const KEY = ['tw', 'test', 'a1B2'.repeat(6)].join('_')

  it('sends the verified user id from Next.js', async () => {
    process.env['TWOAM_API_KEY'] = KEY
    const sent: Array<Record<string, unknown>> = []
    const jwkFetch = globalThis.fetch
    globalThis.fetch = (async (url: string, init: { body?: string } = {}) => {
      if (String(url).includes('jwks')) return jwkFetch(url)
      sent.push(JSON.parse(init.body ?? '{}') as Record<string, unknown>)
      return new Response(null, { status: 202 })
    }) as typeof fetch
    const token = await sign({
      sub: 'user_1',
      sid: 'sess_1',
      iss: `https://${CLERK_HOST}`,
      exp: now() + 60,
    })
    const monitor = createMonitor({ ...clerkUser({ publishableKey: PK }) })
    const waits: Array<Promise<unknown>> = []
    const request = Object.assign(
      new Request('https://app.example/dashboard', { headers: { cookie: `__session=${token}` } }),
      { nextUrl: { pathname: '/dashboard' } },
    )
    monitor(request, { waitUntil: (p) => waits.push(p) })
    await Promise.all(waits)
    expect(sent[0]?.['userId']).toBe('user_1')
    expect(typeof sent[0]?.['session']).toBe('string')
  })

  it('sends the verified user id from Express', async () => {
    process.env['TWOAM_API_KEY'] = KEY
    const sent: Array<Record<string, unknown>> = []
    const jwkFetch = globalThis.fetch
    globalThis.fetch = (async (url: string, init: { body?: string } = {}) => {
      if (String(url).includes('jwks')) return jwkFetch(url)
      sent.push(JSON.parse(init.body ?? '{}') as Record<string, unknown>)
      return new Response(null, { status: 202 })
    }) as typeof fetch
    const token = await sign({ sub: 'uuid-9', iss: `${SB_URL}/auth/v1`, exp: now() + 60 })
    const mw = createMiddleware({ ...supabaseUser({ url: SB_URL }) })
    const response = Object.assign(new EventEmitter(), {
      headersSent: false,
    }) as unknown as ServerResponse
    const request = {
      method: 'GET',
      url: '/api/things',
      headers: { authorization: `Bearer ${token}` },
    } as unknown as MonitorRequest
    await new Promise<void>((resolve) => mw(request, response, () => resolve()))
    response.emit('finish')
    await new Promise((r) => setTimeout(r, 30))
    expect(sent[0]?.['userId']).toBe('uuid-9')
  })
})
