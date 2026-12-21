import { EventEmitter } from 'node:events'
import type { ServerResponse } from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createMonitor } from '../src/next.js'
import { createMiddleware, type MonitorRequest } from '../src/express.js'
import { DECIDE_TIMEOUT_MS } from '../src/core.js'

// Built at run time so the repo holds nothing shaped like a real key.
const KEY = ['tw', 'test', 'a1B2'.repeat(6)].join('_')

let sent: Array<Record<string, unknown>> = []
let answer: () => Promise<Response> = async () => new Response(null, { status: 202 })
const realFetch = globalThis.fetch

const decision =
  (d: Record<string, unknown>, status = 202) =>
  async () =>
    Response.json({ accepted: 1, decision: d }, { status })

const THROTTLE = { action: 'throttle', retryAfter: 1800, message: 'Too many sign-ups. Wait.' }

beforeEach(() => {
  process.env['TWOAM_API_KEY'] = KEY
  sent = []
  answer = async () => new Response(null, { status: 202 })
  globalThis.fetch = (async (_url: string, init: { body: string; signal?: AbortSignal }) => {
    sent.push(JSON.parse(init.body) as Record<string, unknown>)
    return answer()
  }) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
  delete process.env['TWOAM_API_KEY']
})

describe('twoam/next with safeAuto', () => {
  const guard = createMonitor({ safeAuto: true })

  const req = (pathname: string, init: RequestInit = {}) =>
    Object.assign(new Request(`https://app.example${pathname}`, init), { nextUrl: { pathname } })

  const signUp = (headers: Record<string, string> = {}) =>
    req('/signup', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ email: 'x@mailinator.com', password: 'hunter2' }),
    })

  it('asks on a sign-up and answers a throttle with 429 and Retry-After', async () => {
    answer = decision(THROTTLE)
    const res = await guard(signUp({ accept: 'application/json' }))
    expect(sent[0]).toMatchObject({ path: '/signup', decide: true, emailDomain: 'mailinator.com' })
    expect(JSON.stringify(sent[0])).not.toContain('hunter2')
    expect(res?.status).toBe(429)
    expect(res?.headers.get('retry-after')).toBe('1800')
    expect(await res?.json()).toEqual({ error: 'Too many sign-ups. Wait.' })
  })

  it('answers a refusal with 403 in plain text for a form', async () => {
    answer = decision({ action: 'refuse', message: 'Use a permanent email.' })
    const res = await guard(
      req('/login', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'email=a%40b.co',
      }),
    )
    expect(res?.status).toBe(403)
    expect(res?.headers.get('content-type')).toContain('text/plain')
    expect(await res?.text()).toBe('Use a permanent email.')
  })

  it('lets onBlock answer instead', async () => {
    answer = decision(THROTTLE)
    const own = createMonitor({
      safeAuto: true,
      onBlock: (d) => Response.redirect(`https://app.example/slow-down?s=${d.retryAfter}`, 303),
    })
    const res = await own(signUp())
    expect(res?.status).toBe(303)
  })

  it('fails open: allow, errors, odd answers, other statuses, timeouts', async () => {
    for (const a of [
      decision({ action: 'allow' }),
      decision({ action: 'ban-everyone' }),
      decision(THROTTLE, 402),
      async () => new Response('not json', { status: 202 }),
      async () => {
        throw new Error('network down')
      },
    ]) {
      answer = a
      expect(await guard(signUp())).toBeUndefined()
    }
  })

  it('gives up after the timeout and lets the request through', async () => {
    globalThis.fetch = ((_url: string, init: { signal: AbortSignal }) =>
      new Promise((_, reject) =>
        init.signal.addEventListener('abort', () => reject(init.signal.reason)),
      )) as unknown as typeof fetch
    const started = Date.now()
    expect(await guard(signUp())).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(DECIDE_TIMEOUT_MS + 300)
  })

  it('fails open in time when the sign-up body stalls', async () => {
    answer = decision(THROTTLE)
    const stalled = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"email":"x@mailinator.com"'))
      },
    })
    const request = req('/signup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: stalled,
      duplex: 'half',
    } as RequestInit)
    const started = Date.now()
    expect(await guard(request)).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(DECIDE_TIMEOUT_MS + 300)
  })

  it('reports a body that finishes after the deadline without asking for a decision', async () => {
    answer = decision(THROTTLE)
    const enc = new TextEncoder()
    const late = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode('{"email":"x@mailinator.com"'))
        setTimeout(() => {
          c.enqueue(enc.encode('}'))
          c.close()
        }, DECIDE_TIMEOUT_MS + 150)
      },
    })
    const request = req('/signup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: late,
      duplex: 'half',
    } as RequestInit)
    let work: Promise<unknown> = Promise.resolve()
    expect(await guard(request, { waitUntil: (p) => (work = p) })).toBeUndefined()
    await new Promise((r) => setTimeout(r, 300))
    await work
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ emailDomain: 'mailinator.com' })
    expect(sent[0]).not.toHaveProperty('decide')
  })

  it('still reports a late body when the app passes no NextFetchEvent', async () => {
    answer = decision(THROTTLE)
    const enc = new TextEncoder()
    const late = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode('{"email":"x@mailinator.com"'))
        setTimeout(() => {
          c.enqueue(enc.encode('}'))
          c.close()
        }, DECIDE_TIMEOUT_MS + 150)
      },
    })
    const request = req('/signup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: late,
      duplex: 'half',
    } as RequestInit)
    expect(await guard(request)).toBeUndefined()
    await new Promise((r) => setTimeout(r, 400))
    expect(sent).toHaveLength(1)
    expect(sent[0]).not.toHaveProperty('decide')
  })

  it('never waits on pages or GETs: they are reported in the background', async () => {
    answer = decision(THROTTLE)
    let work: Promise<unknown> = Promise.resolve()
    const res = await guard(req('/signup'), { waitUntil: (p) => (work = p) })
    expect(res).toBeUndefined()
    await work
    expect(sent[0]).toMatchObject({ path: '/signup', method: 'GET' })
    expect(sent[0]).not.toHaveProperty('decide')
  })

  it('does nothing without a key', async () => {
    delete process.env['TWOAM_API_KEY']
    answer = decision(THROTTLE)
    expect(await guard(signUp())).toBeUndefined()
    expect(sent).toHaveLength(0)
  })
})

describe('twoam/express with safeAuto', () => {
  const middleware = createMiddleware({ safeAuto: true })

  function run(
    req: Partial<MonitorRequest> & { url: string },
    m: ReturnType<typeof createMiddleware> = middleware,
  ) {
    const request = {
      method: 'POST',
      headers: { accept: 'application/json' },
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
      // A stopped request never calls next; give the answer a moment.
      setTimeout(() => resolve({ nexted: false, out }), 50)
    })
  }

  it('stops a throttled sign-up before the routes run, with the parsed body’s domain', async () => {
    answer = decision(THROTTLE)
    const { nexted, out } = await run({
      url: '/api/signup',
      body: { email: 'x@mailinator.com', password: 'hunter2' },
    })
    expect(nexted).toBe(false)
    expect(out.status).toBe(429)
    expect(out.headers?.['retry-after']).toBe('1800')
    expect(JSON.parse(out.body ?? '')).toEqual({ error: 'Too many sign-ups. Wait.' })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ decide: true, emailDomain: 'mailinator.com' })
    expect(JSON.stringify(sent[0])).not.toContain('hunter2')
  })

  it('calls next once when allowed or when Twoam fails, and reports it only once', async () => {
    for (const a of [
      decision({ action: 'allow' }),
      async () => {
        throw new Error('down')
      },
    ]) {
      answer = a
      sent = []
      const { nexted } = await run({ url: '/login' })
      expect(nexted).toBe(true)
      expect(sent).toHaveLength(1)
    }
  })

  it('lets a login through in time when reading the user stalls', async () => {
    answer = decision(THROTTLE)
    sent = []
    const stalled = createMiddleware({ safeAuto: true, userIdOf: () => new Promise(() => {}) })
    const started = Date.now()
    const request = {
      method: 'POST',
      url: '/login',
      headers: {},
      socket: { remoteAddress: '198.51.100.4' },
    } as unknown as MonitorRequest
    const response = Object.assign(new EventEmitter(), {
      headersSent: false,
    }) as unknown as ServerResponse
    await new Promise<void>((resolve) => stalled(request, response, () => resolve()))
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(sent).toEqual([])
  })

  it('lets onBlock answer instead, and falls back if it throws before sending', async () => {
    answer = decision(THROTTLE)
    let called = 0
    const own = createMiddleware({
      safeAuto: true,
      onBlock: (_d, _req, res) => {
        called++
        res.writeHead(303, { location: '/slow-down' })
        res.end()
        return true
      },
    })
    expect((await run({ url: '/signup' }, own)).out.status).toBe(303)
    const broken = createMiddleware({
      safeAuto: true,
      onBlock: () => {
        throw new Error('bug')
      },
    })
    expect((await run({ url: '/signup' }, broken)).out.status).toBe(429)
    expect(called).toBe(1)
  })

  it('leaves other requests to the usual report after the response', async () => {
    answer = decision(THROTTLE)
    const { nexted } = await run({ url: '/api/projects' })
    expect(nexted).toBe(true)
    expect(sent).toHaveLength(0)
  })
})
