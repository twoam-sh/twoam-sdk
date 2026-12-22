import { EventEmitter } from 'node:events'
import type { ServerResponse } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MonitorRequest } from '../src/express.js'

// Built at run time so the repo holds nothing shaped like a real key.
const KEY = ['tw', 'test', 'a1B2'.repeat(6)].join('_')

describe('what the app log says when nothing is being recorded', () => {
  const warn = vi.spyOn(console, 'warn')

  beforeEach(() => {
    vi.resetModules() // each problem is logged once per process
    warn.mockReset().mockImplementation(() => {})
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  async function visitTwice(status: number, body: Partial<MonitorRequest> = {}, safeAuto = false) {
    vi.stubGlobal('fetch', async () => new Response('{}', { status }))
    const { createMiddleware } = await import('../src/express.js')
    const middleware = createMiddleware({ safeAuto })
    let passed = 0
    for (let i = 0; i < 2; i++) {
      const request = { method: 'GET', url: '/', headers: {}, socket: {}, ...body }
      const response = Object.assign(new EventEmitter(), { statusCode: 200 })
      middleware(request as MonitorRequest, response as unknown as ServerResponse, () => passed++)
      await new Promise((r) => setTimeout(r, 5))
      response.emit('finish')
      await new Promise((r) => setTimeout(r, 5))
    }
    expect(passed).toBe(2)
    return warn.mock.calls.map(([line]) => String(line))
  }

  it('says once that the key is missing', async () => {
    vi.stubEnv('TWOAM_API_KEY', '')
    expect(await visitTwice(202)).toEqual([
      "TWOAM_API_KEY isn't set, so Twoam isn't watching this app.",
    ])
  })

  it('says once that the key is wrong, without printing it', async () => {
    vi.stubEnv('TWOAM_API_KEY', KEY)
    const lines = await visitTwice(401)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain("doesn't recognise TWOAM_API_KEY")
    expect(lines[0]).not.toContain(KEY)
  })

  it('says so when Safe Auto asked the question, and lets the request through', async () => {
    vi.stubEnv('TWOAM_API_KEY', KEY)
    const lines = await visitTwice(402, { method: 'POST', url: '/api/signup' }, true)
    expect(lines).toEqual(["Twoam isn't recording events (402). Check your plan at twoam.sh."])
  })

  it('logs nothing when all is well', async () => {
    vi.stubEnv('TWOAM_API_KEY', KEY)
    expect(await visitTwice(202)).toEqual([])
  })
})
