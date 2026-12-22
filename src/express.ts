/**
 * The Twoam monitor for Express (and Connect-style servers), imported by the small `twoam.ts`
 * that `npx twoam init` writes. Use it once, early: `app.use(twoam)`.
 *
 * Shadow mode (the default): it reports and blocks nothing. It reports each request once the
 * response has gone out, so your users never wait for Twoam, and by then your auth and body
 * parsers have run: `userIdOf` can read `req.user`, and a sign-up's parsed body gives the
 * email's domain. It reads no body itself, and sends no bodies, query strings or cookies.
 *
 * With `safeAuto: true`, sign-up and login POSTs wait briefly for Safe Auto's answer before
 * your routes run, and a request the rules are sure about gets a 429 or 403 instead; Safe Auto
 * also has to be on for the site in the dashboard (Protect plan). It fails open either way: if
 * Twoam is slow or down, or a request is odd, the app works exactly as before.
 */

import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  LOGIN_PATH,
  ReloginList,
  SIGN_UP_PATH,
  endWithin,
  reloginExempt,
  reloginReply,
  sessionInput,
  accountInput,
  askDecision,
  withinDeadline,
  readWithin,
  blockedReply,
  domainOf,
  findEmail,
  isGuarded,
  loginResultEvent,
  sendEvent,
  apiKey,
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

/** Set on a request once the app reported its login result, so a 401 isn't counted twice. */
const REPORTED = Symbol.for('twoam.loginReported')

/**
 * Tells Twoam whether a login worked, so it can catch password guessing and credential
 * stuffing. Call it in your login route once you know: `reportLogin(req, { ok, account })`.
 * Without it, the middleware still counts a login POST answered with 401 as a failure, but not
 * which account was tried, so neither of those is flagged. It never throws and doesn't need
 * awaiting. Only a SHA-256 of `account` (the email or username tried) is sent, never the
 * address or password.
 */
export function reportLogin(request: MonitorRequest, result: LoginResult): Promise<void> {
  try {
    const key = apiKey()
    ;(request as unknown as Record<symbol, boolean>)[REPORTED] = true
    if (!key) return Promise.resolve()
    const event = loginResultEvent(
      baseOf(request),
      result,
      typeof result.account === 'string' && result.account.trim()
        ? createHash('sha256').update(accountInput(result.account)).digest('hex')
        : undefined,
    )
    return sendEvent(key, event).catch(() => {})
  } catch {
    return Promise.resolve() // fail open
  }
}

const reported = (request: MonitorRequest) =>
  (request as unknown as Record<symbol, boolean>)[REPORTED] === true

/** A login POST the app answered 401 and didn't report itself: a failed login. */
const failedByStatus = (request: MonitorRequest, response: ServerResponse, path: string) =>
  request.method === 'POST' &&
  LOGIN_PATH.test(path) &&
  response.statusCode === 401 &&
  !reported(request)

/** The parts of Express's `Request` the monitor uses, so this package needs no `express`. */
export interface MonitorRequest extends IncomingMessage {
  /** The path as the app received it, before any `app.use('/prefix', …)` trimmed it. */
  originalUrl?: string | undefined
  /** Set by `express.json()`, `express.urlencoded()` or `express.text()`, if the app uses them. */
  body?: unknown
  /** Express's view of the client's address, which follows the app's `trust proxy` setting. */
  ip?: string | undefined
  /** Set by `express-session`: ended with `destroy` when Safe Auto signs the account out. */
  session?: unknown
}

export interface MonitorOptions<R extends MonitorRequest = MonitorRequest> {
  /**
   * Return the signed-in user's id (for example `req.user?.id` with Passport, or from your auth
   * provider's session) so Twoam can spot one account doing too much. Return undefined for
   * signed-out requests. Called once the response is sent, so your auth middleware has run.
   */
  userIdOf?: (request: R) => string | number | undefined | Promise<string | number | undefined>
  /**
   * Let Safe Auto stop sign-ups and logins the rules are sure about. Those POSTs wait up to
   * 400 ms for Twoam's answer before your routes run; every other request is reported after
   * the response as before. It only acts once Safe Auto is also on for the site in the
   * dashboard (Protect plan). It decides before your routes run, so use `app.use(twoam)` after
   * `express.json()`, `express.urlencoded()` and your session or auth middleware: then it sees
   * throwaway emails, and `userIdOf` can find signed-in users, who are never stopped.
   */
  safeAuto?: boolean
  /**
   * Your own answer for a stopped request, such as a redirect. Send a response and return
   * true; return false for the default: 429 (with Retry-After) or 403, with a one-line message.
   */
  onBlock?: (decision: Decision, request: R, response: ServerResponse) => boolean
  /**
   * Return the signed-in session's id, such as `req.sessionID` with express-session. Only a
   * SHA-256 of it is sent. With Safe Auto, it lets twoam.sh end the sessions of an account it
   * asks to sign in again (forced re-login), and no others.
   */
  sessionIdOf?: (request: R) => string | undefined | Promise<string | undefined>
  /**
   * One-click disable: bans an account you disabled on twoam.sh, with your own keys. Pass
   * `disableClerkUser` or `disableSupabaseUser`, or your own; return false if it couldn't. The
   * middleware reads the list in the background, so no request waits for it.
   */
  disableUser?: (userId: string) => unknown
  /** Lifts that ban when you enable the account again: `enableClerkUser`, `enableSupabaseUser`. */
  enableUser?: (userId: string) => unknown
  /**
   * Ends a session Safe Auto asks to end; return false if it couldn't. Unset, it destroys the
   * express-session (`req.session.destroy`), and without one nobody is signed out. With Clerk,
   * pass `endClerkSession`.
   */
  endSession?: (sessionId: string, request: R) => unknown
  /** Where a page load from an ended session is sent (303). Other requests get a 401. */
  signInUrl?: string
  /** Your own answer to a request from an ended session: send a response and return true. */
  onRelogin?: (request: R, response: ServerResponse) => boolean
}

/** Express middleware: `app.use(createMiddleware({ userIdOf }))`, before your routes. */
export function createMiddleware<R extends MonitorRequest = MonitorRequest>(
  options: MonitorOptions<R> = {},
) {
  const relogins = new ReloginList(Date.now, options)
  return function twoam(request: R, response: ServerResponse, next: (err?: unknown) => void) {
    const key = apiKey()
    try {
      if (key && relogins.switching) relogins.refresh(key)
    } catch {
      // fail open
    }
    let ended: Promise<string | undefined> | undefined
    try {
      ended = key ? endedSessionOf(key, request, options, relogins) : undefined
    } catch {
      ended = undefined
    }
    if (!ended || !key) {
      carryOn(key, request, response, next, options)
      return
    }
    ended
      .then((hash) =>
        hash ? relogin(hash, request, response, options, relogins) : Promise.resolve(false),
      )
      .then(
        (answered) => {
          if (!answered) carryOn(key, request, response, next, options)
        },
        () => carryOn(key, request, response, next, options),
      )
  }
}

/** Shadow mode, or Safe Auto's sign-up and login check: what the middleware does otherwise. */
function carryOn<R extends MonitorRequest>(
  key: string | undefined,
  request: R,
  response: ServerResponse,
  next: (err?: unknown) => void,
  options: MonitorOptions<R>,
): void {
  let guarded: boolean
  try {
    guarded =
      options.safeAuto === true &&
      !!key &&
      isGuarded(request.method, pathOf(request.originalUrl ?? request.url ?? '/'))
  } catch {
    guarded = false
  }
  if (guarded && key) {
    guard(key, request, response, next, options)
    return
  }
  try {
    let reported = false
    const onDone = () => {
      if (reported) return
      reported = true
      try {
        report(request, options, response).catch(() => {})
      } catch {
        // fail open
      }
    }
    // finish: the response went out. close: the client left first; still worth reporting.
    response.once('finish', onDone)
    response.once('close', onDone)
  } catch {
    // fail open: never break the request
  }
  next()
}

/**
 * The hash of this request's session when Safe Auto wants it ended, or undefined. Also starts a
 * background refresh of the list when it is due; no request waits for one.
 */
function endedSessionOf<R extends MonitorRequest>(
  key: string,
  request: R,
  options: MonitorOptions<R>,
  list: ReloginList,
): Promise<string | undefined> | undefined {
  const sessionIdOf = options.sessionIdOf
  if (options.safeAuto !== true || !sessionIdOf) return undefined
  list.refresh(key)
  if (!list.active) return undefined
  if (reloginExempt(pathOf(request.originalUrl ?? request.url ?? '/'), options.signInUrl))
    return undefined
  return (async () => {
    const id = await readWithin(() => sessionIdOf(request))
    if (typeof id !== 'string' || !id) return undefined
    const hash = sha256(sessionInput(id))
    return list.has(hash) ? hash : undefined
  })()
}

/** Destroys an express-session, if the app uses one. */
function destroySession(request: MonitorRequest): Promise<boolean> {
  const s = request.session as { destroy?: (cb: (err?: unknown) => void) => void } | undefined
  if (!s || typeof s.destroy !== 'function') return Promise.resolve(false)
  return new Promise((resolve) => s.destroy!((err) => resolve(!err)))
}

/**
 * Ends the session and answers the request. False, letting it through, if the session could
 * not be ended or anything failed.
 */
async function relogin<R extends MonitorRequest>(
  hash: string,
  request: R,
  response: ServerResponse,
  options: MonitorOptions<R>,
  list: ReloginList,
): Promise<boolean> {
  try {
    if (!list.ended.has(hash)) {
      const read = options.sessionIdOf
      const id = read ? await readWithin(() => read(request)) : undefined
      const end = options.endSession
      // A session id that couldn't be read in time: let the request through.
      if (end && !id) return false
      const ok = await endWithin(() => (end && id ? end(id, request) : destroySession(request)))
      if (!ok) return false
      // express-session makes a new session id, so only shared ids (Clerk's) are remembered.
      if (end) list.ended.add(hash)
    }
    if (response.headersSent) return false
    // Reported once the answer goes out, like any other request.
    let reportedOnce = false
    const onDone = () => {
      if (reportedOnce) return
      reportedOnce = true
      report(request, options, response).catch(() => {})
    }
    response.once('finish', onDone)
    response.once('close', onDone)
    try {
      if (options.onRelogin?.(request, response)) return true
    } catch {
      if (response.headersSent) return true
    }
    const header = (name: string) => {
      const v = request.headers[name]
      return Array.isArray(v) ? v[0] : v
    }
    const reply = reloginReply(
      request.method,
      header('accept'),
      header('content-type'),
      options.signInUrl,
    )
    response.writeHead(reply.status, reply.headers)
    response.end(reply.body)
    return true
  } catch {
    return false
  }
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

/** Asks Safe Auto about a sign-up or login, then stops it or calls `next` exactly once. */
function guard<R extends MonitorRequest>(
  key: string,
  request: R,
  response: ServerResponse,
  next: (err?: unknown) => void,
  options: MonitorOptions<R>,
): void {
  let done = false
  const pass = () => {
    if (done) return
    done = true
    // The attempt was sent with the question; a 401 answer is sent after as its result.
    try {
      let checked = false
      const onDone = () => {
        if (checked) return
        checked = true
        try {
          const path = pathOf(request.originalUrl ?? request.url ?? '/')
          if (failedByStatus(request, response, path)) {
            sendEvent(key, {
              ...loginResultEvent(baseOf(request), { ok: false }, undefined),
            }).catch(() => {})
          }
        } catch {
          // fail open
        }
      }
      response.once('finish', onDone)
      response.once('close', onDone)
    } catch {
      // fail open
    }
    next()
  }
  // One deadline for reading the signed-in user and asking, as in Next.js: a slow reader
  // must not hold up a login or sign-up.
  withinDeadline(async (deadline) => {
    const event = await eventOf(request, options)
    // Too late to stop it: report it as a plain event, so nothing counts it as stopped.
    if (deadline.aborted) {
      sendEvent(key, event).catch(() => {})
      return { action: 'allow' as const }
    }
    return askDecision(key, event, deadline)
  })
    .then((decision) => {
      if (decision.action === 'allow' || response.headersSent) return pass()
      done = true
      try {
        if (options.onBlock?.(decision, request, response)) return
      } catch {
        // a bug in the app's onBlock: use the default answer, if it sent nothing yet
        if (response.headersSent) return
      }
      const header = (name: string) => {
        const v = request.headers[name]
        return Array.isArray(v) ? v[0] : v
      }
      const reply = blockedReply(decision, header('accept'), header('content-type'))
      response.writeHead(reply.status, reply.headers)
      response.end(reply.body)
    })
    .catch(() => {
      pass() // fail open
    })
}

async function report<R extends MonitorRequest>(
  request: R,
  options: MonitorOptions<R>,
  response: ServerResponse,
) {
  const key = apiKey()
  if (!key) return
  const event = await eventOf(request, options)
  await sendEvent(
    key,
    failedByStatus(request, response, event.path) ? { ...event, loginResult: 'failed' } : event,
  )
}

/** Where a request came from, for a login result sent on its own. */
function baseOf(request: MonitorRequest) {
  const v = request.headers['x-forwarded-for']
  const ua = request.headers['user-agent']
  return {
    path: pathOf(request.originalUrl ?? request.url ?? '/'),
    ip: clientIp(request, Array.isArray(v) ? v[0] : v),
    userAgent: Array.isArray(ua) ? ua[0] : ua,
  }
}

/** The event for one request: what `POST /v1/events` takes. */
async function eventOf<R extends MonitorRequest>(
  request: R,
  options: MonitorOptions<R>,
): Promise<MonitorEventBody> {
  const path = pathOf(request.originalUrl ?? request.url ?? '/')
  let userId: string | number | undefined
  try {
    userId = await options.userIdOf?.(request)
  } catch {
    // a bug in the app's userIdOf: report without the id
  }
  const header = (name: string) => {
    const v = request.headers[name]
    return Array.isArray(v) ? v[0] : v
  }
  const emailDomain =
    request.method === 'POST' && SIGN_UP_PATH.test(path) ? emailDomainOf(request.body) : undefined
  let sessionId: string | undefined
  try {
    sessionId = await options.sessionIdOf?.(request)
  } catch {
    // a bug in the app's sessionIdOf: report without it
  }
  return {
    ...(typeof sessionId === 'string' && sessionId && { session: sha256(sessionInput(sessionId)) }),
    path,
    method: request.method ?? 'GET',
    ip: clientIp(request, header('x-forwarded-for')),
    userAgent: header('user-agent'),
    userId: typeof userId === 'string' || typeof userId === 'number' ? String(userId) : undefined,
    emailDomain,
  }
}

/**
 * The client's address. Express's `request.ip` follows the app's `trust proxy` setting, so a
 * caller can't pick it. Only when that is a private address with a forwarding header (a proxy
 * in front, but `trust proxy` not set) does the last hop in `X-Forwarded-For` count: that's the
 * one your own proxy added, not one the caller wrote.
 */
function clientIp(request: MonitorRequest, forwarded: string | undefined): string | undefined {
  const ip = request.ip || request.socket?.remoteAddress
  if (forwarded && (!ip || isPrivate(ip))) return forwarded.split(',').at(-1)?.trim() || ip
  return ip
}

const isPrivate = (ip: string) =>
  /^(::ffff:)?(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)|^(::1$|f[cd]|fe80:)/i.test(
    ip,
  )

/** The path alone: a query string can hold tokens, so it never leaves the app. */
function pathOf(url: string): string {
  const end = url.search(/[?#]/)
  return end === -1 ? url : url.slice(0, end)
}

/**
 * The email domain in a body the app's own parser already read. Only parsed objects and text
 * count: a Buffer (from `express.raw()`) or a stream is left alone.
 */
function emailDomainOf(body: unknown): string | undefined {
  try {
    if (typeof body === 'string') return domainOf(findEmail(body, 0))
    if (!body || typeof body !== 'object' || Buffer.isBuffer(body) || ArrayBuffer.isView(body))
      return undefined
    return domainOf(findEmail(body, 0))
  } catch {
    return undefined
  }
}
