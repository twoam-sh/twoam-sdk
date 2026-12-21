import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { ServerResponse } from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { reportLogin } from '../src/next.js'
import {
  createMiddleware,
  reportLogin as reportExpressLogin,
  type MonitorRequest,
} from '../src/express.js'

// Built at run time so the repo holds nothing shaped like a real key.
const KEY = ['tw', 'test', 'a1B2'.repeat(6)].join('_')

let sent: Array<Record<string, unknown>> = []
let answer: () => Promise<Response> = async () => new Response(null, { status: 202 })
const realFetch = globalThis.fetch

beforeEach(() => {
  process.env['TWOAM_API_KEY'] = KEY
  sent = []
  answer = async () => new Response(null, { status: 202 })
  globalThis.fetch = (async (_url: string, init: { body: string }) => {
    sent.push(JSON.parse(init.body) as Record<string, unknown>)
    return answer()
  }) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
  delete process.env['TWOAM_API_KEY']
})

const hashOf = (account: string) =>
  createHash('sha256').update(`twoam-account\n${account}`).digest('hex')

describe('twoam/next reportLogin', () => {
  it('sends the result on its own, with only a hash of the account', async () => {
    const request = new Request('https://app.example/api/login', {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.7, 10.0.0.1', 'user-agent': 'ua' },
    })
    await reportLogin(request, { ok: false, account: '  Ada@Example.com ' })
    expect(sent).toEqual([
      expect.objectContaining({
        path: '/api/login',
        method: 'POST',
        ip: '203.0.113.7',
        userAgent: 'ua',
        loginResult: 'failed',
        account: hashOf('ada@example.com'),
        resultOnly: true,
      }),
    ])
    expect(JSON.stringify(sent)).not.toMatch(/ada/i)
  })

  it('takes headers and a path from a server action, and a user id on success', async () => {
    await reportLogin(new Headers({ 'x-forwarded-for': '198.51.100.1' }), { ok: true, userId: 7 })
    expect(sent[0]).toMatchObject({
      path: '/login',
      ip: '198.51.100.1',
      loginResult: 'succeeded',
      userId: '7',
    })
    expect(sent[0]).not.toHaveProperty('account')
    await reportLogin(new Headers(), { ok: false }, '/en/sign-in')
    expect(sent[1]).toMatchObject({ path: '/en/sign-in', loginResult: 'failed' })
  })

  it('never throws: no key, a down Twoam, or junk input', async () => {
    globalThis.fetch = (() => Promise.reject(new Error('down'))) as typeof fetch
    await expect(reportLogin(new Headers(), { ok: false })).resolves.toBeUndefined()
    await expect(reportLogin(null as unknown as Headers, { ok: false })).resolves.toBeUndefined()
    delete process.env['TWOAM_API_KEY']
    sent = []
    await reportLogin(new Headers(), { ok: false })
    expect(sent).toEqual([])
  })
})

describe('twoam/express login results', () => {
  const request = (url: string, method = 'POST') =>
    ({
      method,
      url,
      headers: {},
      socket: { remoteAddress: '198.51.100.4' },
    }) as unknown as MonitorRequest

  async function run(
    m: ReturnType<typeof createMiddleware>,
    req: MonitorRequest,
    handle: (req: MonitorRequest, res: ServerResponse) => void,
  ) {
    const response = new EventEmitter() as unknown as ServerResponse & { statusCode: number }
    response.statusCode = 200
    await new Promise<void>((next) => m(req, response, () => next()))
    handle(req, response)
    response.emit('finish')
    response.emit('close')
    await new Promise((r) => setTimeout(r, 0))
  }

  it('counts a 401 on a login POST as a failed login, in the same event', async () => {
    await run(createMiddleware(), request('/login'), (_q, r) => (r.statusCode = 401))
    expect(sent).toEqual([expect.objectContaining({ path: '/login', loginResult: 'failed' })])
    expect(sent[0]).not.toHaveProperty('resultOnly')
  })

  it('claims nothing from other answers, other paths or GETs', async () => {
    await run(createMiddleware(), request('/login'), (_q, r) => (r.statusCode = 302))
    await run(createMiddleware(), request('/api/data'), (_q, r) => (r.statusCode = 401))
    await run(createMiddleware(), request('/login', 'GET'), (_q, r) => (r.statusCode = 401))
    expect(sent).toHaveLength(3)
    for (const e of sent) expect(e).not.toHaveProperty('loginResult')
  })

  it('takes the app’s own report over the status, and counts it once', async () => {
    await run(createMiddleware(), request('/login'), (q, r) => {
      void reportExpressLogin(q, { ok: false, account: 'ada@example.com' })
      r.statusCode = 401
    })
    expect(sent).toHaveLength(2)
    expect(sent[0]).toMatchObject({
      loginResult: 'failed',
      resultOnly: true,
      account: hashOf('ada@example.com'),
    })
    expect(sent[1]).not.toHaveProperty('loginResult')
  })

  it('with safeAuto, sends a 401 after the question as a result of its own', async () => {
    answer = async () => Response.json({ accepted: 1, decision: { action: 'allow' } })
    await run(createMiddleware({ safeAuto: true }), request('/login'), (_q, r) => {
      r.statusCode = 401
    })
    expect(sent).toHaveLength(2)
    expect(sent[0]).toMatchObject({ decide: true })
    expect(sent[1]).toMatchObject({ loginResult: 'failed', resultOnly: true, path: '/login' })
  })
})
