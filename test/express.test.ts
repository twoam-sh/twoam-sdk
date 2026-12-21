import { EventEmitter } from 'node:events'
import type { ServerResponse } from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createMiddleware, type MonitorRequest } from '../src/express.js'

// Built at run time so the repo holds nothing shaped like a real key.
const KEY = ['tw', 'test', 'a1B2'.repeat(6)].join('_')

type TestRequest = MonitorRequest & { user?: { id: number } }

describe('twoam/express', () => {
  const sent: Array<Record<string, unknown>> = []
  const realFetch = globalThis.fetch
  const middleware = createMiddleware<TestRequest>({ userIdOf: (r) => r.user?.id })

  beforeEach(() => {
    process.env['TWOAM_API_KEY'] = KEY
    sent.length = 0
    globalThis.fetch = (async (_url: string, init: { body: string }) => {
      sent.push(JSON.parse(init.body) as Record<string, unknown>)
      return new Response(null, { status: 202 })
    }) as typeof fetch
  })
  afterEach(() => {
    globalThis.fetch = realFetch
    delete process.env['TWOAM_API_KEY']
  })

  /**
   * Runs a request through the middleware the way Express does: it calls next at once, the
   * app's own handlers then run (`handle`), and the response finishes.
   */
  async function send(
    req: Partial<TestRequest> & { url: string },
    handle: (req: TestRequest) => void = () => {},
    m = middleware,
  ) {
    const request = {
      method: 'GET',
      headers: {},
      socket: { remoteAddress: '198.51.100.4' },
      ...req,
    } as unknown as TestRequest
    const response = new EventEmitter() as unknown as ServerResponse
    let nexted = false
    const before = sent.length
    m(request, response, () => (nexted = true))
    expect(nexted).toBe(true)
    // Nothing goes out before the response does.
    await Promise.resolve()
    expect(sent).toHaveLength(before)
    handle(request)
    response.emit('finish')
    response.emit('close')
    await new Promise((r) => setTimeout(r, 0))
    return sent.at(-1)
  }

  it('sends the request once the response is out, with the user id set by auth', async () => {
    const record = await send(
      {
        url: '/api/projects?token=secret',
        originalUrl: '/v2/api/projects?token=secret',
        ip: '203.0.113.7',
        headers: { 'x-forwarded-for': '6.6.6.6', 'user-agent': 'curl/8' },
      },
      (req) => (req.user = { id: 42 }),
    )
    expect(sent).toHaveLength(1)
    expect(record).toMatchObject({
      path: '/v2/api/projects',
      method: 'GET',
      ip: '203.0.113.7',
      userAgent: 'curl/8',
      userId: '42',
    })
    expect(JSON.stringify(record)).not.toContain('secret')
  })

  it("never takes a caller's own X-Forwarded-For over the app's view of the IP", async () => {
    // Behind a proxy without trust proxy: the hop the proxy appended, not the caller's first.
    const proxied = await send({
      url: '/',
      ip: '10.0.0.2',
      headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.7' },
    })
    expect(proxied?.['ip']).toBe('203.0.113.7')
    // Exposed directly: the header is ignored.
    const direct = await send({
      url: '/',
      ip: '198.51.100.9',
      headers: { 'x-forwarded-for': '6.6.6.6' },
    })
    expect(direct?.['ip']).toBe('198.51.100.9')
  })

  it('falls back to the socket address, and sends nothing without a key', async () => {
    expect((await send({ url: '/' }))?.['ip']).toBe('198.51.100.4')
    delete process.env['TWOAM_API_KEY']
    sent.length = 0
    await send({ url: '/' })
    expect(sent).toEqual([])
  })

  it("sends only the email domain of a sign-up, from the app's parsed body", async () => {
    const record = await send(
      { url: '/auth/register', method: 'POST' },
      (req) => (req.body = { name: 'Ann', user: { Email: 'Ann@Mailinator.com' }, password: 'x' }),
    )
    expect(record?.['emailDomain']).toBe('mailinator.com')
    expect(JSON.stringify(record)).not.toMatch(/Ann|password/i)
    const text = await send({ url: '/signup', method: 'POST', body: 'bob@example.org' })
    expect(text?.['emailDomain']).toBe('example.org')
  })

  it('reads no body outside sign-ups, nor a raw or missing one', async () => {
    const other = await send({ url: '/api/profile', method: 'POST', body: { email: 'a@b.co' } })
    expect(other?.['emailDomain']).toBeUndefined()
    const raw = await send({ url: '/signup', method: 'POST', body: Buffer.from('a@b.co') })
    expect(raw?.['emailDomain']).toBeUndefined()
    const none = await send({ url: '/signup', method: 'POST' })
    expect(none).toMatchObject({ path: '/signup' })
    expect(none?.['emailDomain']).toBeUndefined()
  })

  it('fails open: a throwing userIdOf or a down Twoam never breaks the app', async () => {
    const broken = createMiddleware({
      userIdOf: () => {
        throw new Error('bug')
      },
    })
    const record = await send({ url: '/x' }, () => {}, broken)
    expect(record?.['path']).toBe('/x')
    expect(record).not.toHaveProperty('userId')
    globalThis.fetch = (() => Promise.reject(new Error('down'))) as typeof fetch
    await send({ url: '/x' })
  })
})
