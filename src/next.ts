/**
 * The Twoam monitor for Next.js, imported by the small `twoam.ts` that `npx twoam init` writes.
 * Living here, it updates with `npm update twoam` instead of being copied into each app.
 *
 * Shadow mode (the default): it reports and blocks nothing. With `safeAuto: true`, sign-up and
 * login POSTs wait briefly for Safe Auto's answer, and a request the rules are sure about gets a
 * 429 or 403 instead of reaching the app; Safe Auto also has to be on for the site in the
 * dashboard (Protect plan). Either way it fails open: if Twoam is slow or down, or a request is
 * odd, the app works exactly as before. It sends no request bodies, query strings or cookies.
 * On a sign-up it reads a copy of the form, but sends only the email's domain.
 */

import {
  ReloginList,
  endWithin,
  reloginExempt,
  reloginReply,
  sessionInput,
  MAX_FORM_BYTES,
  SIGN_UP_PATH,
  askDecision,
  withinDeadline,
  readWithin,
  blockedReply,
  domainOf,
  findEmail,
  accountInput,
  isGuarded,
  loginResultEvent,
  sendEvent,
  type Decision,
  type LoginResult,
  type MonitorEventBody,
} from './core.js'

export {
  DEFAULT_INGEST_URL,
  disableClerkUser,
  disableSupabaseUser,
  enableClerkUser,
  enableSupabaseUser,
  endClerkSession,
  LOGIN_PATH,
  SIGN_UP_PATH,
  type Decision,
  type LoginResult,
} from './core.js'
export { clerkUser, supabaseUser, type ClerkUserOptions, type SupabaseUserOptions } from './auth.js'

/** The parts of Next.js's `NextRequest` the monitor uses, so this package needs no `next`. */
export interface MonitorRequest extends Request {
  nextUrl: { pathname: string }
}

/** The parts of Next.js's `NextFetchEvent` the monitor uses. */
export interface MonitorEvent {
  waitUntil(promise: Promise<unknown>): void
}

export interface MonitorOptions<R extends MonitorRequest = MonitorRequest> {
  /**
   * Return the signed-in user's id (from your auth provider's session) so Twoam can spot one
   * account doing too much. Return undefined for signed-out requests. With Clerk or Supabase,
   * spread `clerkUser()` or `supabaseUser()` into the options instead: they fill in this and
   * `sessionIdOf` from the provider's signed token.
   */
  userIdOf?: (request: R) => string | undefined | Promise<string | undefined>
  /**
   * Return the signed-in session's id: Clerk's `sessionId` (the `sid` claim), Supabase's
   * `session_id` claim, or your own. Only a SHA-256 of it is sent. With Safe Auto, it lets
   * twoam.sh end the sessions of an account it asks to sign in again, and no others.
   */
  sessionIdOf?: (request: R) => string | undefined | Promise<string | undefined>
  /**
   * One-click disable: bans an account you disabled on twoam.sh, with your own keys. Pass
   * `disableClerkUser` or `disableSupabaseUser`, or your own; return false if it couldn't. The
   * monitor reads the list in the background, so no request waits for it.
   */
  disableUser?: (userId: string) => unknown
  /** Lifts that ban when you enable the account again: `enableClerkUser`, `enableSupabaseUser`. */
  enableUser?: (userId: string) => unknown
}

export interface SafeAutoOptions<
  R extends MonitorRequest = MonitorRequest,
> extends MonitorOptions<R> {
  /**
   * Let Safe Auto stop sign-ups and logins the rules are sure about. Those POSTs wait up to
   * 400 ms for Twoam's answer; every other request is reported in the background as before.
   * It only acts once Safe Auto is also on for the site in the dashboard (Protect plan).
   */
  safeAuto: true
  /**
   * Your own answer for a stopped request, such as a redirect to a page that explains. Return
   * undefined for the default: 429 (with Retry-After) or 403, with a one-line message.
   */
  onBlock?: (decision: Decision, request: R) => Response | undefined
  /**
   * Forced re-login: ends a session Safe Auto asks to end (an account the account rules are
   * sure about, or one you confirmed). Return false if it couldn't. With Clerk, pass
   * `endClerkSession`; with Supabase, the dashboard's SQL ends sessions in your database, so
   * this can stay unset. Needs `sessionIdOf` too. Without it, nobody is signed out.
   */
  endSession?: (sessionId: string, request: R) => unknown
  /** Where a page load from an ended session is sent (303). Other requests get a 401. */
  signInUrl?: string
  /** Your own answer to a request from an ended session. Undefined for the default. */
  onRelogin?: (request: R) => Response | undefined
}

/**
 * A monitor to call from `proxy.ts` (or `middleware.ts`). In Shadow mode it returns nothing:
 * `twoamMonitor(request, event)`. With `safeAuto: true` it returns a Response for a request it
 * stops, which you return: `return (await twoamMonitor(request, event)) ?? NextResponse.next()`.
 */
export function createMonitor<R extends MonitorRequest>(
  options: SafeAutoOptions<R>,
): (request: R, event?: MonitorEvent) => Promise<Response | undefined>
export function createMonitor<R extends MonitorRequest>(
  options?: MonitorOptions<R>,
): (request: R, event?: MonitorEvent) => void
export function createMonitor<R extends MonitorRequest>(
  options: MonitorOptions<R> | SafeAutoOptions<R> = {},
) {
  const relogins = new ReloginList(Date.now, options)
  /** Applies disables and enables when they are due, on every request, guarded ones too. */
  const switches = (event?: MonitorEvent) => {
    try {
      const key = process.env['TWOAM_API_KEY']
      const refreshing = key && relogins.switching ? relogins.refresh(key) : undefined
      if (refreshing) event?.waitUntil(refreshing)
    } catch {
      // fail open: never break the request
    }
  }
  const background = (request: R, event?: MonitorEvent) => {
    try {
      const sent = report(request, options).catch(() => {})
      // Send in the background, so your users never wait for Twoam.
      event?.waitUntil(sent)
    } catch {
      // fail open: never break the request
    }
    switches(event)
  }
  if (!('safeAuto' in options) || options.safeAuto !== true) {
    return function twoamMonitor(request: R, event?: MonitorEvent): void {
      background(request, event)
    }
  }
  const { onBlock } = options
  return async function twoamMonitor(
    request: R,
    event?: MonitorEvent,
  ): Promise<Response | undefined> {
    switches(event)
    try {
      const key = process.env['TWOAM_API_KEY']
      if (key) {
        const ended = await relogin(key, request, event, options, relogins)
        if (ended) {
          background(request, event)
          return ended
        }
      }
      if (!key || !isGuarded(request.method, request.nextUrl.pathname)) {
        background(request, event)
        return undefined
      }
      // One deadline for reading the form and asking: a stalled body must not hold it up.
      const decision = await withinDeadline(async (deadline) => {
        const body = await eventOf(request, options)
        // Too late to stop it: report it as a plain event, so nothing counts it as stopped.
        if (deadline.aborted) {
          const sent = sendEvent(key, body).catch(() => {})
          event?.waitUntil(sent)
          return { action: 'allow' }
        }
        return askDecision(key, body, deadline)
      })
      if (decision.action === 'allow') return undefined
      try {
        const own = onBlock?.(decision, request)
        if (own) return own
      } catch {
        // a bug in the app's onBlock: use the default answer
      }
      const reply = blockedReply(
        decision,
        request.headers.get('accept') ?? undefined,
        request.headers.get('content-type') ?? undefined,
      )
      return new Response(reply.body, { status: reply.status, headers: reply.headers })
    } catch {
      return undefined // fail open: never break the request
    }
  }
}

/**
 * Forced re-login: when this request comes from a session Safe Auto wants ended, ends it with
 * the app's `endSession` and returns the answer. Undefined, letting the request through, in
 * every other case, including any failure.
 */
async function relogin<R extends MonitorRequest>(
  key: string,
  request: R,
  event: MonitorEvent | undefined,
  options: SafeAutoOptions<R>,
  list: ReloginList,
): Promise<Response | undefined> {
  const { sessionIdOf, endSession, signInUrl, onRelogin } = options
  if (!sessionIdOf || !endSession) return undefined
  try {
    const refreshing = list.refresh(key)
    if (refreshing) event?.waitUntil(refreshing)
    if (!list.active || reloginExempt(request.nextUrl.pathname, signInUrl)) return undefined
    const sessionId = await readWithin(() => sessionIdOf(request))
    if (!sessionId) return undefined
    const hash = await sha256(sessionInput(sessionId))
    if (!hash || !list.has(hash)) return undefined
    if (!list.ended.has(hash)) {
      if (!(await endWithin(() => endSession(sessionId, request)))) return undefined
      list.ended.add(hash)
    }
    try {
      const own = onRelogin?.(request)
      if (own) return own
    } catch {
      // a bug in the app's onRelogin: use the default answer
    }
    const reply = reloginReply(
      request.method,
      request.headers.get('accept') ?? undefined,
      request.headers.get('content-type') ?? undefined,
      signInUrl,
    )
    return new Response(reply.body || null, { status: reply.status, headers: reply.headers })
  } catch {
    return undefined // fail open
  }
}

async function report<R extends MonitorRequest>(request: R, options: MonitorOptions<R>) {
  const key = process.env['TWOAM_API_KEY']
  if (!key) return
  await sendEvent(key, await eventOf(request, options))
}

/** The event for one request: what `POST /v1/events` takes. */
async function eventOf<R extends MonitorRequest>(
  request: R,
  options: MonitorOptions<R>,
): Promise<MonitorEventBody> {
  const path = request.nextUrl.pathname
  const signUpForm = copyOfSignUpForm(request, path)
  let userId: string | undefined
  try {
    userId = await options.userIdOf?.(request)
  } catch {
    // a bug in the app's userIdOf: report without the id
  }
  let sessionId: string | undefined
  try {
    sessionId = await options.sessionIdOf?.(request)
  } catch {
    // a bug in the app's sessionIdOf: report without it
  }
  const emailDomain = signUpForm ? await emailDomainOf(signUpForm) : undefined
  const session =
    typeof sessionId === 'string' && sessionId ? await sha256(sessionInput(sessionId)) : undefined
  return {
    path,
    method: request.method,
    ip: request.headers.get('x-forwarded-for')?.split(',')[0]?.trim(),
    userAgent: request.headers.get('user-agent') ?? undefined,
    userId,
    emailDomain,
    ...(session && { session }),
  }
}

const isJson = (type: string) => /json|text\/plain/i.test(type)

/**
 * A copy of a sign-up's body, taken before the route reads the original. Only small JSON or
 * form bodies are copied: a copy left unread would hold the whole upload in memory.
 */
function copyOfSignUpForm(request: Request, path: string): Request | undefined {
  const type = request.headers.get('content-type') ?? ''
  if (
    request.method !== 'POST' ||
    !SIGN_UP_PATH.test(path) ||
    !(isJson(type) || /form/i.test(type)) ||
    Number(request.headers.get('content-length')) > MAX_FORM_BYTES
  )
    return undefined
  try {
    return request.clone()
  } catch {
    return undefined // the body was already read: report without a domain
  }
}

/** The part after the @ of the email in a small JSON or form body, or undefined. */
async function emailDomainOf(form: Request): Promise<string | undefined> {
  try {
    const type = form.headers.get('content-type') ?? ''
    // Reads the copy to the end, or cancels it past the limit: never leaves it half read.
    const body = await readAtMost(form, MAX_FORM_BYTES)
    if (body === undefined) return undefined
    const fields: unknown = isJson(type)
      ? JSON.parse(body)
      : Object.fromEntries(
          await new Response(body, { headers: { 'content-type': type } }).formData(),
        )
    return domainOf(findEmail(fields, 0))
  } catch {
    return undefined
  }
}

/** The body as text, or undefined if it is over `max` bytes (it may have no length header). */
async function readAtMost(form: Request, max: number): Promise<string | undefined> {
  if (!form.body) return undefined
  const reader = form.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return text + decoder.decode()
    size += value.byteLength
    if (size > max) {
      // Not awaited: a copy's cancel settles only once the app's own body is read too.
      reader.cancel().catch(() => {})
      return undefined
    }
    text += decoder.decode(value, { stream: true })
  }
}

/**
 * Tells Twoam whether a login worked, so it can catch password guessing and credential
 * stuffing. Middleware can't see that, so call it where your login is checked: a route handler
 * (pass the `request`) or a server action (pass `await headers()` and the path). It never
 * throws and gives up after 300 ms; in Next.js 15+ wrap it in `after()` so nobody waits:
 *
 * ```ts
 * after(() => reportLogin(request, { ok: !!user, account: email }))
 * ```
 *
 * Only a SHA-256 of `account` (the email or username tried) is sent, never the address or
 * password.
 */
export async function reportLogin(
  source: Request | Headers,
  result: LoginResult,
  path?: string,
): Promise<void> {
  try {
    const key = process.env['TWOAM_API_KEY']
    if (!key) return
    // Duck-typed: the Headers from `next/headers` is Next's own class, not always a Headers.
    const isRequest = (s: Request | Headers): s is Request =>
      typeof (s as Request).url === 'string' && typeof (s as Request).headers?.get === 'function'
    const headers = isRequest(source) ? source.headers : source
    let at = path
    if (at === undefined && isRequest(source)) {
      try {
        at = new URL(source.url).pathname
      } catch {
        // not a full URL: use the default
      }
    }
    const event = loginResultEvent(
      {
        path: at?.startsWith('/') ? at : '/login',
        ip: headers.get('x-forwarded-for')?.split(',')[0]?.trim(),
        userAgent: headers.get('user-agent') ?? undefined,
      },
      result,
      typeof result.account === 'string' && result.account.trim()
        ? await sha256(accountInput(result.account))
        : undefined,
    )
    await sendEvent(key, event)
  } catch {
    // fail open: reporting must never break a login
  }
}

/** Hex SHA-256 with Web Crypto, which both the Node.js and Edge runtimes have. */
async function sha256(text: string): Promise<string | undefined> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) return undefined
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
