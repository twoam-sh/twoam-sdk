import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { ServerResponse } from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createMonitor,
  disableClerkUser,
  disableSupabaseUser,
  enableClerkUser,
  enableSupabaseUser,
  endClerkSession,
} from '../src/next.js'
import { createMiddleware, type MonitorRequest } from '../src/express.js'
import { ReloginList, reloginExempt, reloginsUrl, sessionInput } from '../src/core.js'

// Built at run time so the repo holds nothing shaped like a real key.
const KEY = ['tw', 'test', 'a1B2'.repeat(6)].join('_')
const hash = (id: string) => createHash('sha256').update(sessionInput(id)).digest('hex')

let events: Array<Record<string, unknown>> = []
let listCalls = 0
let clerkCalls: string[] = []
let list: () => Promise<Response> = async () => Response.json({ relogins: [], refreshIn: 30 })
const realFetch = globalThis.fetch

const listing =
  (...sessions: string[]) =>
  async () =>
    Response.json({
      relogins: [
        { userId: 'user_1', before: '2026-12-18T12:00:00Z', sessions: sessions.map(hash) },
      ],
      refreshIn: 30,
    })

beforeEach(() => {
  process.env['TWOAM_API_KEY'] = KEY
  events = []
  listCalls = 0
  clerkCalls = []
  list = async () => Response.json({ relogins: [], refreshIn: 30 })
  globalThis.fetch = (async (url: string, init: { body?: string; method?: string } = {}) => {
    if (String(url).endsWith('/v1/relogins')) {
      listCalls++
      return list()
    }
    if (String(url).startsWith('https://api.clerk.com/')) {
      clerkCalls.push(String(url))
      return new Response('{}', { status: 200 })
    }
    events.push(JSON.parse(init.body ?? '{}') as Record<string, unknown>)
    return new Response(null, { status: 202 })
  }) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
  delete process.env['TWOAM_API_KEY']
  delete process.env['CLERK_SECRET_KEY']
  delete process.env['TWOAM_URL']
})

/** Lets the background list refresh land. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

describe('ReloginList', () => {
  it('reads the list in the background, at most every refreshIn, and keeps it on errors', async () => {
    let now = 0
    const l = new ReloginList(() => now)
    list = listing('sess_1')
    await l.refresh(KEY)
    expect(l.has(hash('sess_1'))).toBe(true)
    expect(l.refresh(KEY)).toBeUndefined()
    now = 31_000
    list = async () => {
      throw new Error('down')
    }
    await l.refresh(KEY)
    expect(l.has(hash('sess_1'))).toBe(true)
    // A list nobody could refresh for 5 minutes is dropped: fail open.
    now = 5 * 60_000 + 1
    expect(l.has(hash('sess_1'))).toBe(false)
    expect(listCalls).toBe(2)
  })

  it('ignores anything that isn’t a session hash', async () => {
    const l = new ReloginList()
    list = async () =>
      Response.json({ relogins: [{ sessions: ['sess_1', 42, 'A'.repeat(64)] }, null] })
    await l.refresh(KEY)
    expect(l.active).toBe(false)
  })

  it('lives next to the events endpoint', () => {
    expect(reloginsUrl()).toBe('https://twoam.sh/v1/relogins')
    process.env['TWOAM_URL'] = 'http://localhost:3000/v1/events'
    expect(reloginsUrl()).toBe('http://localhost:3000/v1/relogins')
  })
})

describe('reloginExempt', () => {
  it('exempts sign-in and sign-up paths, and a root sign-in page only at the root', () => {
    expect(reloginExempt('/login', undefined)).toBe(true)
    expect(reloginExempt('/register', undefined)).toBe(true)
    expect(reloginExempt('/sign-in/factor-one', '/sign-in')).toBe(true)
    expect(reloginExempt('/dashboard', '/sign-in')).toBe(false)
    expect(reloginExempt('/', '/')).toBe(true)
    expect(reloginExempt('/dashboard', '/')).toBe(false)
    expect(reloginExempt('/dashboard', 'https://auth.example.com/')).toBe(false)
  })
})

describe('twoam/next forced re-login', () => {
  const req = (pathname: string, init: RequestInit = {}) =>
    Object.assign(new Request(`https://app.example${pathname}`, init), { nextUrl: { pathname } })
  const page = (pathname = '/dashboard') => req(pathname, { headers: { accept: 'text/html' } })

  it('ends a listed session once, sends a page load to sign in, and leaves others alone', async () => {
    const ended: string[] = []
    let sid = 'sess_1'
    const monitor = createMonitor({
      safeAuto: true,
      sessionIdOf: () => sid,
      endSession: (id) => void ended.push(id),
      signInUrl: '/sign-in',
    })
    list = listing('sess_1')
    expect(await monitor(page())).toBeUndefined() // the first request only starts the refresh
    await settle()
    const res = await monitor(page())
    expect(res?.status).toBe(303)
    expect(res?.headers.get('location')).toBe('/sign-in')
    const api = await monitor(req('/api/data', { headers: { accept: 'application/json' } }))
    expect(api?.status).toBe(401)
    expect(await api?.json()).toEqual({ error: 'Your session has ended. Sign in again.' })
    expect(ended).toEqual(['sess_1'])
    // The sign-in page itself, and a new session, go through.
    expect(await monitor(page('/sign-in'))).toBeUndefined()
    expect(await monitor(page('/login'))).toBeUndefined()
    sid = 'sess_2'
    expect(await monitor(page())).toBeUndefined()
  })

  it('sends the session only as a hash with every event', async () => {
    const monitor = createMonitor({ sessionIdOf: () => 'sess_1', userIdOf: () => 'user_1' })
    monitor(req('/dashboard'))
    await settle()
    expect(events.find((e) => e['userId'] === 'user_1')).toMatchObject({ session: hash('sess_1') })
    expect(JSON.stringify(events)).not.toContain('sess_1"')
  })

  it('fails open: no endSession, endSession fails or throws, or no list', async () => {
    list = listing('sess_1')
    for (const endSession of [undefined, () => false, () => Promise.reject(new Error('x'))]) {
      const monitor = createMonitor({
        safeAuto: true,
        sessionIdOf: () => 'sess_1',
        ...(endSession && { endSession }),
      })
      await monitor(page())
      await settle()
      expect(await monitor(page())).toBeUndefined()
    }
    list = async () => new Response('nope', { status: 503 })
    const monitor = createMonitor({
      safeAuto: true,
      sessionIdOf: () => 'sess_1',
      endSession: () => true,
    })
    await monitor(page())
    await settle()
    expect(await monitor(page())).toBeUndefined()
  })

  it('lets onRelogin answer instead', async () => {
    list = listing('sess_1')
    const monitor = createMonitor({
      safeAuto: true,
      sessionIdOf: () => 'sess_1',
      endSession: () => true,
      onRelogin: () => Response.redirect('https://app.example/bye', 307),
    })
    await monitor(page())
    await settle()
    expect((await monitor(page()))?.status).toBe(307)
  })

  it('ends a Clerk session through Clerk’s API with the app’s own key', async () => {
    expect(await endClerkSession('sess_abc')).toBe(false)
    process.env['CLERK_SECRET_KEY'] = 'sk_test_x'
    expect(await endClerkSession('../users')).toBe(false)
    expect(await endClerkSession('sess_abc')).toBe(true)
    expect(clerkCalls).toEqual(['https://api.clerk.com/v1/sessions/sess_abc/revoke'])
  })
})

describe('a stalled sessionIdOf in twoam/next', () => {
  it('lets the request through in time', async () => {
    const req = (pathname: string) =>
      Object.assign(new Request(`https://app.example${pathname}`), { nextUrl: { pathname } })
    const monitor = createMonitor({
      safeAuto: true,
      sessionIdOf: () => new Promise<string>(() => {}),
      endSession: () => true,
    })
    list = listing('sess_1')
    await monitor(req('/dashboard'))
    await settle()
    const started = Date.now()
    expect(await monitor(req('/dashboard'))).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(1_000)
  })
})

describe('twoam/express forced re-login', () => {
  function run(
    m: ReturnType<typeof createMiddleware>,
    req: Partial<MonitorRequest> & { url: string },
  ) {
    const request = {
      method: 'GET',
      headers: { accept: 'text/html' },
      socket: { remoteAddress: '198.51.100.4' },
      ...req,
    } as unknown as MonitorRequest
    const out: { status?: number; headers?: Record<string, string>; body?: string } = {}
    const response = Object.assign(new EventEmitter(), {
      headersSent: false,
      writeHead(status: number, headers: Record<string, string>) {
        out.status = status
        out.headers = headers
        this.headersSent = true
      },
      end(body: string) {
        out.body = body
      },
    }) as unknown as ServerResponse
    return new Promise<{ nexted: boolean; out: typeof out }>((resolve) => {
      m(request, response, () => resolve({ nexted: true, out }))
      setTimeout(() => resolve({ nexted: false, out }), 50)
    })
  }

  it('destroys a listed express-session and sends the page load to sign in', async () => {
    list = listing('sid_1')
    const m = createMiddleware<MonitorRequest & { sessionID?: string }>({
      safeAuto: true,
      sessionIdOf: (r) => r.sessionID,
      signInUrl: '/login',
    })
    await run(m, { url: '/app' })
    await settle()
    let destroyed = 0
    const session = { destroy: (cb: (err?: unknown) => void) => cb(void destroyed++) }
    const r = await run(m, { url: '/app', sessionID: 'sid_1', session } as never)
    expect(r).toMatchObject({
      nexted: false,
      out: { status: 303, headers: { location: '/login' } },
    })
    expect(destroyed).toBe(1)
    // Another session, and one without express-session to destroy, go through.
    expect((await run(m, { url: '/app', sessionID: 'sid_2', session } as never)).nexted).toBe(true)
    expect((await run(m, { url: '/app', sessionID: 'sid_1' } as never)).nexted).toBe(true)
  })

  it('lets traffic through in time when reading the session stalls', async () => {
    list = listing('sess_1')
    const m = createMiddleware({
      safeAuto: true,
      sessionIdOf: () => new Promise<string>(() => {}),
      endSession: () => true,
    })
    await run(m, { url: '/app' })
    await settle()
    const request = {
      method: 'GET',
      url: '/dashboard',
      headers: { accept: 'text/html' },
      socket: { remoteAddress: '198.51.100.4' },
    } as unknown as MonitorRequest
    const response = Object.assign(new EventEmitter(), {
      headersSent: false,
    }) as unknown as ServerResponse
    const started = Date.now()
    await new Promise<void>((resolve) => m(request, response, () => resolve()))
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it('does nothing without safeAuto, and uses the app’s endSession when given', async () => {
    list = listing('sess_1')
    const shadow = createMiddleware({ sessionIdOf: () => 'sess_1' })
    await run(shadow, { url: '/app' })
    await settle()
    expect((await run(shadow, { url: '/app' })).nexted).toBe(true)
    expect(listCalls).toBe(0)

    const ended: string[] = []
    const m = createMiddleware({
      safeAuto: true,
      sessionIdOf: () => 'sess_1',
      endSession: (id) => void ended.push(id),
    })
    await run(m, { url: '/app' })
    await settle()
    const r = await run(m, { url: '/api/x', headers: { accept: 'application/json' } } as never)
    expect(r.out.status).toBe(401)
    expect(ended).toEqual(['sess_1'])
  })
})

describe('one-click disable', () => {
  const req = (pathname: string) =>
    Object.assign(new Request(`https://app.example${pathname}`), { nextUrl: { pathname } })
  const accounts =
    (...a: Array<{ userId: string; disabled: boolean; changedAt: string }>) =>
    async () =>
      Response.json({ relogins: [], accounts: a, refreshIn: 30 })

  it('bans and unbans each listed change once, in Shadow mode too, and reports it', async () => {
    const calls: string[] = []
    const monitor = createMonitor({
      disableUser: (id) => void calls.push(`off:${id}`),
      enableUser: (id) => {
        calls.push(`on:${id}`)
        return false
      },
    })
    list = accounts(
      { userId: 'user_1', disabled: true, changedAt: '2026-12-21T10:00:00Z' },
      { userId: 'user_2', disabled: false, changedAt: '2026-12-21T10:00:00Z' },
      { userId: 'not ok!', disabled: true, changedAt: '2026-12-21T10:00:00Z' },
    )
    const waits: Array<Promise<unknown>> = []
    monitor(req('/'), { waitUntil: (p) => waits.push(p) })
    await Promise.all(waits)
    expect(calls).toEqual(['off:user_1', 'on:user_2'])
    expect(events.filter((e) => 'disabled' in e)).toEqual([
      { userId: 'user_1', disabled: true, ok: true },
      {
        userId: 'user_2',
        disabled: false,
        ok: false,
        error: 'The app could not change the account.',
      },
    ])
  })

  it('retries a report twoam.sh refused without changing the account again', async () => {
    let now = 0
    const calls: string[] = []
    const l = new ReloginList(() => now, { disableUser: (id) => void calls.push(id) })
    list = accounts({ userId: 'user_1', disabled: true, changedAt: '2026-12-21T10:00:00Z' })
    const tried: string[] = []
    const stub = globalThis.fetch
    let accepting = false
    globalThis.fetch = (async (url: string, init?: { body?: string }) => {
      if (String(url).endsWith('/v1/accounts')) {
        tried.push(init?.body ?? '')
        return new Response(null, { status: accepting ? 202 : 503 })
      }
      return stub(url, init as RequestInit)
    }) as typeof fetch
    await l.refresh(KEY)
    now = 31_000
    accepting = true
    await l.refresh(KEY)
    now = 62_000
    await l.refresh(KEY)
    expect(calls).toEqual(['user_1'])
    expect(tried).toHaveLength(2)
    expect(JSON.parse(tried[1]!)).toEqual({ userId: 'user_1', disabled: true, ok: true })
  })

  it('applies changes when the only traffic is guarded logins', async () => {
    const calls: string[] = []
    const monitor = createMonitor({ safeAuto: true, disableUser: (id) => void calls.push(id) })
    list = accounts({ userId: 'user_1', disabled: true, changedAt: '2026-12-21T10:00:00Z' })
    const login = () =>
      Object.assign(new Request('https://app.example/login', { method: 'POST' }), {
        nextUrl: { pathname: '/login' },
      })
    const waits: Array<Promise<unknown>> = []
    await monitor(login(), { waitUntil: (p) => waits.push(p) })
    await Promise.all(waits)
    expect(listCalls).toBe(1)
    expect(calls).toEqual(['user_1'])
  })

  it('needs a key and a disableUser, and Express reads the list too', async () => {
    const calls: string[] = []
    list = accounts({ userId: 'user_1', disabled: true, changedAt: '2026-12-21T10:00:00Z' })
    createMonitor()(req('/'))
    await settle()
    expect(listCalls).toBe(0)
    const mw = createMiddleware({ disableUser: (id) => void calls.push(id) })
    const response = Object.assign(new EventEmitter(), {
      headersSent: false,
    }) as unknown as ServerResponse
    mw({ method: 'GET', url: '/', headers: {} } as unknown as MonitorRequest, response, () => {})
    await settle()
    expect(calls).toEqual(['user_1'])
  })

  it('bans through Clerk with the app’s own secret key, and only Clerk user ids', async () => {
    process.env['CLERK_SECRET_KEY'] = ['sk', 'test', 'x'.repeat(20)].join('_')
    expect(await disableClerkUser('user_2abc')).toBe(true)
    expect(await enableClerkUser('user_2abc')).toBe(true)
    expect(await disableClerkUser('../evil')).toBe(false)
    expect(clerkCalls).toEqual([
      'https://api.clerk.com/v1/users/user_2abc/ban',
      'https://api.clerk.com/v1/users/user_2abc/unban',
    ])
  })
  it('bans through Supabase’s admin API with the app’s own secret, and only user UUIDs', async () => {
    process.env['SUPABASE_URL'] = 'https://abcd.supabase.co/'
    process.env['SUPABASE_SECRET_KEY'] = ['sb', 'secret', 'y'.repeat(20)].join('_')
    const seen: Array<{
      url: string
      method?: string
      headers: Record<string, string>
      body?: string
    }> = []
    globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
      seen.push({
        url: String(url),
        ...(init.method && { method: init.method }),
        headers: init.headers as Record<string, string>,
        ...(typeof init.body === 'string' && { body: init.body }),
      })
      return new Response('{}', { status: 200 })
    }) as typeof fetch
    const id = '11111111-1111-4111-8111-111111111111'
    expect(await disableSupabaseUser(id)).toBe(true)
    expect(await enableSupabaseUser(id)).toBe(true)
    expect(await disableSupabaseUser('user_1')).toBe(false)
    expect(seen.map((r) => [r.method, r.url, r.body])).toEqual([
      ['PUT', `https://abcd.supabase.co/auth/v1/admin/users/${id}`, '{"ban_duration":"876000h"}'],
      ['PUT', `https://abcd.supabase.co/auth/v1/admin/users/${id}`, '{"ban_duration":"none"}'],
    ])
    expect(seen[0]?.headers['apikey']).toMatch(/^sb_secret_/)
    expect(seen[0]?.headers['authorization']).toBeUndefined()
    delete process.env['SUPABASE_URL']
    delete process.env['SUPABASE_SECRET_KEY']
  })
})
