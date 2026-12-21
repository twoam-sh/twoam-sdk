import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createMonitor } from '../src/next.js'

// Built at run time so the repo holds nothing shaped like a real key.
const KEY = ['tw', 'test', 'a1B2'.repeat(6)].join('_')

describe('twoam/next', () => {
  let monitor: ReturnType<typeof createMonitor>
  const sent: Array<Record<string, unknown>> = []
  const realFetch = globalThis.fetch

  beforeEach(() => {
    monitor = createMonitor({ userIdOf: (r) => r.headers.get('x-test-user') ?? undefined })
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

  async function send(pathname: string, init: RequestInit = {}) {
    const request = Object.assign(new Request(`https://app.example${pathname}`, init), {
      nextUrl: { pathname },
    })
    let work: Promise<unknown> = Promise.resolve()
    monitor(request, { waitUntil: (p) => (work = p) })
    await work
    return { record: sent.at(-1), request }
  }

  it('sends the request, the user id from userIdOf, and nothing without a key', async () => {
    const { record } = await send('/dashboard', {
      headers: { 'x-test-user': 'user_9', 'x-forwarded-for': '203.0.113.7, 10.0.0.1' },
    })
    expect(record).toMatchObject({
      path: '/dashboard',
      method: 'GET',
      userId: 'user_9',
      ip: '203.0.113.7',
    })
    delete process.env['TWOAM_API_KEY']
    sent.length = 0
    await send('/x')
    expect(sent).toEqual([])
  })

  it('sends only the email domain of a JSON sign-up, and leaves the body for the app', async () => {
    const body = JSON.stringify({ name: 'Ann', user: { Email: 'Ann@Mailinator.com' } })
    const { record, request } = await send('/api/signup', {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json', 'content-length': String(body.length) },
    })
    expect(record?.['emailDomain']).toBe('mailinator.com')
    expect(JSON.stringify(record)).not.toMatch(/Ann/i)
    expect(await request.text()).toBe(body)
  })

  it('finds the email in a form, and in a server action argument list', async () => {
    const form = new URLSearchParams({ username: 'ann', email: 'ann@yopmail.com' }).toString()
    const a = await send('/register', {
      method: 'POST',
      body: form,
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'content-length': String(form.length),
      },
    })
    expect(a.record?.['emailDomain']).toBe('yopmail.com')
    const args = JSON.stringify([{ referrer: 'none' }, 'bob@example.org'])
    const b = await send('/sign-up', {
      method: 'POST',
      body: args,
      headers: {
        'content-type': 'text/plain;charset=UTF-8',
        'content-length': String(args.length),
      },
    })
    expect(b.record?.['emailDomain']).toBe('example.org')
    // A server action with a file: its arguments arrive as JSON inside a multipart field.
    const multi = new FormData()
    multi.set('0', JSON.stringify([{ email: 'ann@mailinator.com', avatar: '$B1' }]))
    multi.set('1_avatar', new Blob(['png']), 'a.png')
    const c = await send('/sign-up', { method: 'POST', body: multi })
    expect(c.record?.['emailDomain']).toBe('mailinator.com')
  })

  it('copies no body it will not read, so nothing is held in memory', async () => {
    let clones = 0
    for (const headers of [
      { 'content-type': 'application/octet-stream', 'content-length': '10' },
      { 'content-type': 'application/json', 'content-length': '70000' },
    ]) {
      const request = Object.assign(
        new Request('https://app.example/signup', { method: 'POST', body: '{}', headers }),
        { nextUrl: { pathname: '/signup' }, clone: () => (clones++, new Request('https://x')) },
      )
      let work: Promise<unknown> = Promise.resolve()
      monitor(request, { waitUntil: (p) => (work = p) })
      await work
    }
    expect(clones).toBe(0)
    expect(sent).toHaveLength(2)
  })

  it('reads nothing outside sign-ups, and still reports when the body is odd', async () => {
    const body = JSON.stringify({ email: 'ann@yopmail.com' })
    const headers = { 'content-type': 'application/json', 'content-length': String(body.length) }
    const login = await send('/api/login', { method: 'POST', body, headers })
    expect(login.record).toMatchObject({ path: '/api/login', method: 'POST' })
    expect(login.record?.['emailDomain']).toBeUndefined()
    const broken = await send('/signup', {
      method: 'POST',
      body: '{not json',
      headers: { 'content-type': 'application/json', 'content-length': '9' },
    })
    expect(broken.record).toMatchObject({ path: '/signup' })
    expect(broken.record?.['emailDomain']).toBeUndefined()
    // No length header (a streamed body) is read too, up to the limit.
    const streamed = await send('/signup', {
      method: 'POST',
      body: new Blob([body]).stream(),
      headers: { 'content-type': 'application/json' },
      duplex: 'half',
    } as RequestInit)
    expect(streamed.record?.['emailDomain']).toBe('yopmail.com')
    const huge = await send('/signup', {
      method: 'POST',
      body: new Blob([
        JSON.stringify({ email: 'ann@yopmail.com', pad: 'x'.repeat(70_000) }),
      ]).stream(),
      headers: { 'content-type': 'application/json' },
      duplex: 'half',
    } as RequestInit)
    expect(huge.record?.['emailDomain']).toBeUndefined()
    // A body the app already read can't be copied; the event still goes out, without a domain.
    const used = new Request('https://app.example/signup', { method: 'POST', body, headers })
    await used.text()
    let work: Promise<unknown> = Promise.resolve()
    expect(() =>
      monitor(Object.assign(used, { nextUrl: { pathname: '/signup' } }), {
        waitUntil: (p) => (work = p),
      }),
    ).not.toThrow()
    await work
    expect(sent.at(-1)).toMatchObject({ path: '/signup' })
    expect(sent.at(-1)?.['emailDomain']).toBeUndefined()
    const big = 'x'.repeat(70_000)
    const large = await send('/signup', {
      method: 'POST',
      body: big,
      headers: { 'content-type': 'application/json', 'content-length': String(big.length) },
    })
    expect(large.record?.['emailDomain']).toBeUndefined()
  })
})
