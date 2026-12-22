/**
 * What every framework's monitor shares: the event it sends, how it sends it, and how it finds
 * the email domain of a sign-up. The framework files (`next.ts`, `express.ts`) only read their
 * request into this shape.
 */

export const DEFAULT_INGEST_URL = 'https://twoam.sh/v1/events'

/** Paths that look like a sign-up, where the monitor reads the email domain. */
export const SIGN_UP_PATH =
  /(^|\/)(sign-?up|register|registration|create-account|join)(\/|$)|\/auth\/v1\/signup$/i

/** Paths that look like a login. */
export const LOGIN_PATH =
  /(^|\/)(log[-_]?in|sign[-_]?in)(\/|$)|\/api\/auth\/callback\/credentials$/i

const TIMEOUT_MS = 300
/** How long a sign-up or login waits for Safe Auto's answer before going through anyway. */
export const DECIDE_TIMEOUT_MS = 400
export const MAX_FORM_BYTES = 65_536

/** One request, as `POST /v1/events` takes it. Never a body, query string or cookie. */
export interface MonitorEventBody {
  path: string
  method: string
  ip: string | undefined
  userAgent: string | undefined
  userId: string | undefined
  emailDomain: string | undefined
  /** Whether a login worked, when the app said so or the response was a 401. */
  loginResult?: 'failed' | 'succeeded'
  /** A SHA-256 of the email or username a login was tried with: never what was typed. */
  account?: string
  /** A login's result sent on its own: the attempt was already reported with the request. */
  resultOnly?: true
  /** A SHA-256 of the app's own session id (`sessionInput`): never a cookie or token. */
  session?: string
}

/** What the app tells Twoam about one login, through `reportLogin`. */
export interface LoginResult {
  /** True when the login worked, false when the password (or code) was wrong. */
  ok: boolean
  /**
   * The email or username that was tried. Only a SHA-256 of it is sent, so Twoam can tell one
   * person's typos from a list of leaked logins tried one after another.
   */
  account?: string | undefined
  /** The user's id, when the account exists. */
  userId?: string | number | undefined
}

/**
 * The account as it leaves the app: SHA-256 of the trimmed, lower-cased email or username.
 * Twoam hashes it again with a per-site key before keeping it.
 */
export const accountInput = (account: string) => `twoam-account\n${account.trim().toLowerCase()}`

/**
 * A session id as it leaves the app: SHA-256 of this. Twoam's Clerk and Supabase webhooks hash
 * sessions the same way, so the two can be matched.
 */
export const sessionInput = (sessionId: string) => `twoam-session\n${sessionId}`

/** The event for a login's result, sent apart from the request the middleware reported. */
export function loginResultEvent(
  base: { path: string; ip: string | undefined; userAgent: string | undefined },
  result: LoginResult,
  account: string | undefined,
): MonitorEventBody {
  const userId = result.userId
  return {
    path: base.path,
    method: 'POST',
    ip: base.ip,
    userAgent: base.userAgent,
    userId: typeof userId === 'string' || typeof userId === 'number' ? String(userId) : undefined,
    emailDomain: undefined,
    loginResult: result.ok ? 'succeeded' : 'failed',
    ...(account && { account }),
    resultOnly: true,
  }
}

const warned = new Set<string>()

/** One log line per problem and process: enough to find it, never a flood. */
function warnOnce(about: string, message: string): void {
  if (warned.has(about)) return
  warned.add(about)
  console.warn(message)
}

/** The app's key. Without one nothing is sent, so the app's log says so. */
export function apiKey(): string | undefined {
  const key = process.env['TWOAM_API_KEY']
  if (!key) warnOnce('key', "TWOAM_API_KEY isn't set, so Twoam isn't watching this app.")
  return key || undefined
}

/** Says in the app's log why Twoam turned an event away. */
function checkStatus(status: number): void {
  if (status === 401)
    warnOnce('401', "Twoam doesn't recognise TWOAM_API_KEY, so nothing is being reported.")
  else if (status === 402 || status === 429)
    warnOnce(
      String(status),
      `Twoam isn't recording events (${status}). Check your plan at twoam.sh.`,
    )
}

/** Sends one event, giving up after a moment so a slow Twoam never holds anything up. */
export async function sendEvent(key: string, event: MonitorEventBody): Promise<void> {
  const res = await fetch(process.env['TWOAM_URL'] ?? DEFAULT_INGEST_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ ...event, at: Date.now() }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  checkStatus(res.status)
}

/** Safe Auto's answer for one sign-up or login. Anything but throttle or refuse allows it. */
export interface Decision {
  action: 'allow' | 'throttle' | 'refuse'
  /** Seconds until a throttled person may try again. */
  retryAfter?: number
  /** One sentence for the person who was stopped. */
  message?: string
}

const ALLOW: Decision = { action: 'allow' }

/** True for the requests Safe Auto may stop: sign-up and login POSTs. Nothing else waits. */
export const isGuarded = (method: string | undefined, path: string) =>
  method === 'POST' && (SIGN_UP_PATH.test(path) || LOGIN_PATH.test(path))

/**
 * Sends one event and waits briefly for Safe Auto's answer. Fails open: a slow, failed or
 * odd answer allows the request.
 */
export async function askDecision(
  key: string,
  event: MonitorEventBody,
  signal: AbortSignal = AbortSignal.timeout(DECIDE_TIMEOUT_MS),
): Promise<Decision> {
  try {
    const res = await fetch(process.env['TWOAM_URL'] ?? DEFAULT_INGEST_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ ...event, at: Date.now(), decide: true }),
      signal,
    })
    checkStatus(res.status)
    if (res.status !== 202) return ALLOW
    const d = ((await res.json()) as { decision?: Partial<Decision> } | null)?.decision
    if (!d || (d.action !== 'throttle' && d.action !== 'refuse')) return ALLOW
    const retryAfter =
      typeof d.retryAfter === 'number' && Number.isFinite(d.retryAfter) && d.retryAfter > 0
        ? Math.min(Math.ceil(d.retryAfter), 7 * 24 * 3600)
        : undefined
    return {
      action: d.action,
      ...(retryAfter !== undefined && { retryAfter }),
      message:
        typeof d.message === 'string' && d.message.length <= 300
          ? d.message
          : 'This request was blocked. Try again later.',
    }
  } catch {
    return ALLOW
  }
}

/** The decision, or allow once `DECIDE_TIMEOUT_MS` has passed. */
export function withinDeadline(
  work: (deadline: AbortSignal) => Promise<Decision>,
): Promise<Decision> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<Decision>((resolve) => {
    timer = setTimeout(() => {
      controller.abort()
      resolve({ action: 'allow' })
    }, DECIDE_TIMEOUT_MS)
  })
  const done = work(controller.signal).catch((): Decision => ({ action: 'allow' }))
  return Promise.race([done, late]).finally(() => clearTimeout(timer))
}

/**
 * The status, headers and body to answer a stopped request with: 429 with Retry-After for a
 * throttle, 403 for a refusal. JSON when the client asked for JSON, plain text otherwise.
 */
export function blockedReply(
  d: Decision,
  accept: string | undefined,
  contentType: string | undefined,
): { status: number; headers: Record<string, string>; body: string } {
  const json = /json/i.test(accept ?? '') || /json/i.test(contentType ?? '')
  const message = d.message ?? 'This request was blocked. Try again later.'
  return {
    status: d.action === 'throttle' ? 429 : 403,
    headers: {
      'content-type': json ? 'application/json' : 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      ...(d.action === 'throttle' && d.retryAfter && { 'retry-after': String(d.retryAfter) }),
    },
    body: json ? JSON.stringify({ error: message }) : message,
  }
}

/** The part after the @, lower case: the only part of an address Twoam ever sends. */
export const domainOf = (email: string | undefined) =>
  email?.slice(email.lastIndexOf('@') + 1).toLowerCase()

/** Fields named like an email first, then any value that looks like one. */
export function findEmail(value: unknown, depth: number): string | undefined {
  if (typeof value === 'string') {
    const v = value.trim()
    if (/^[^\s@"'<>()[\]{},;:]+@[a-z0-9.-]+\.[a-z0-9-]{2,}$/i.test(v)) return v
    // A server action sends its arguments as JSON, sometimes inside a form field.
    if (/^[[{]/.test(v) && depth <= 4) {
      try {
        return findEmail(JSON.parse(v), depth + 1)
      } catch {
        // not JSON after all
      }
    }
    return undefined
  }
  if (!value || typeof value !== 'object' || depth > 4) return undefined
  const named = (k: string) => (/e-?mail/i.test(k) ? 0 : 1)
  const entries = Object.entries(value).sort(([a], [b]) => named(a) - named(b))
  for (const [, v] of entries) {
    const found = findEmail(v, depth + 1)
    if (found) return found
  }
  return undefined
}

// --- Forced re-login ---------------------------------------------------------------------

/** How long a list of sessions to end is trusted without a fresh one from twoam.sh. */
const LIST_MAX_AGE_MS = 5 * 60_000
/** How long fetching the list may take. Requests never wait for it. */
const LIST_TIMEOUT_MS = 2_000
/** How long ending one session may take before the request goes through anyway. */
export const END_SESSION_TIMEOUT_MS = 1_500
/** How long disabling or enabling one account may take. No request waits for it. */
const SWITCH_TIMEOUT_MS = 5_000
const HEX_SHA256 = /^[0-9a-f]{64}$/

/** Where the list of accounts to sign in again lives, next to the events endpoint. */
export function reloginsUrl(): string {
  const events = process.env['TWOAM_URL'] ?? DEFAULT_INGEST_URL
  return /\/v1\/events\/?$/.test(events)
    ? events.replace(/\/v1\/events\/?$/, '/v1/relogins')
    : new URL('/v1/relogins', events).toString()
}

/** Where the app reports an account it disabled or enabled, next to the events endpoint. */
export function accountsUrl(): string {
  return reloginsUrl().replace(/\/v1\/relogins$/, '/v1/accounts')
}

/**
 * Disabling and enabling accounts the founder chose on twoam.sh, with the app's own keys. Each
 * returns false (or throws) when it couldn't.
 */
/** What the app reports to `POST /v1/accounts` after applying a change. */
interface AccountReport {
  userId: string
  disabled: boolean
  ok: boolean
  error: string | undefined
}

export interface AccountSwitches {
  disableUser?: ((userId: string) => unknown) | undefined
  enableUser?: ((userId: string) => unknown) | undefined
}

/** An account to disable or enable again, as `GET /v1/relogins` lists it. */
interface AccountSwitch {
  userId: string
  disabled: boolean
  changedAt: string
}

const USER_ID = /^[\w.:@|+-]{1,128}$/

/**
 * The sessions Safe Auto wants ended, kept in memory and refreshed in the background from
 * `GET /v1/relogins`, so no request ever waits for twoam.sh to find out. It fails open: a
 * failed refresh keeps the last list, and a list not refreshed for 5 minutes is dropped.
 *
 * With `disableUser` or `enableUser`, each refresh also applies the accounts the founder
 * disabled or enabled again, once per change in this process, and reports how it went.
 */
export class ReloginList {
  private sessions = new Set<string>()
  /** The change this process last applied for each account. */
  private readonly applied = new Map<string, string>()
  /** Changes applied here whose report twoam.sh hasn't accepted yet, by user id. */
  private readonly unreported = new Map<string, { mark: string; report: AccountReport }>()
  private listAt = 0
  private triedAt = -Infinity
  private refreshMs = 30_000
  private inflight: Promise<void> | undefined
  /** Sessions this process already ended, so the app's `endSession` runs once for each. */
  readonly ended = new Set<string>()

  constructor(
    private readonly clock: () => number = Date.now,
    private readonly switches: AccountSwitches = {},
  ) {}

  /** True when the app passed a way to disable or enable accounts. */
  get switching(): boolean {
    return !!(this.switches.disableUser || this.switches.enableUser)
  }

  /** Starts a refresh when the list is due one, and returns it so a runtime can wait for it. */
  refresh(key: string): Promise<void> | undefined {
    const now = this.clock()
    if (this.inflight || now - this.triedAt < this.refreshMs) return undefined
    this.triedAt = now
    this.inflight = fetch(reloginsUrl(), {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
    })
      .then(async (res) => {
        if (res.status !== 200) return
        const body = (await res.json()) as {
          relogins?: Array<{ sessions?: unknown }>
          accounts?: unknown
          refreshIn?: unknown
        } | null
        const next = new Set<string>()
        for (const r of Array.isArray(body?.relogins) ? body.relogins : []) {
          for (const s of Array.isArray(r?.sessions) ? r.sessions : []) {
            if (typeof s === 'string' && HEX_SHA256.test(s)) next.add(s)
          }
        }
        this.sessions = next
        this.listAt = this.clock()
        const every = Number(body?.refreshIn)
        if (Number.isFinite(every)) this.refreshMs = Math.min(Math.max(every, 10), 600) * 1000
        if (this.switching) await this.applyAccounts(key, body?.accounts)
      })
      .catch(() => {
        // fail open: keep the last list
      })
      .finally(() => {
        this.inflight = undefined
      })
    return this.inflight
  }

  /** Disables or enables each listed account whose change this process hasn't applied yet. */
  private async applyAccounts(key: string, raw: unknown): Promise<void> {
    if (!Array.isArray(raw)) return
    const todo: AccountSwitch[] = []
    const retry: Array<{ userId: string; report: AccountReport }> = []
    for (const a of raw.slice(0, 500) as Array<Partial<AccountSwitch>>) {
      if (typeof a?.userId !== 'string' || !USER_ID.test(a.userId)) continue
      if (typeof a.disabled !== 'boolean' || typeof a.changedAt !== 'string') continue
      const mark = `${a.disabled}:${a.changedAt}`
      if (this.applied.get(a.userId) === mark) {
        // Applied already; only the report back is still owed.
        const owed = this.unreported.get(a.userId)
        if (owed?.mark === mark) retry.push({ userId: a.userId, report: owed.report })
        continue
      }
      this.applied.set(a.userId, mark)
      this.unreported.delete(a.userId)
      todo.push({ userId: a.userId, disabled: a.disabled, changedAt: a.changedAt })
    }
    for (const { userId, report } of retry) {
      if (await this.report(key, report)) this.unreported.delete(userId)
    }
    for (const a of todo) {
      const run = a.disabled ? this.switches.disableUser : this.switches.enableUser
      if (!run) continue
      let ok = false
      let error: string | undefined
      try {
        ok = await endWithin(() => run(a.userId), SWITCH_TIMEOUT_MS)
        if (!ok) error = 'The app could not change the account.'
      } catch {
        error = 'The app could not change the account.'
      }
      const report: AccountReport = { userId: a.userId, disabled: a.disabled, ok, error }
      // A failed change is tried again, with its report, on a later refresh.
      if (!ok) this.applied.delete(a.userId)
      const sent = await this.report(key, report)
      // A change that worked isn't made again; only its report is retried.
      if (ok && !sent) {
        this.unreported.set(a.userId, { mark: `${a.disabled}:${a.changedAt}`, report })
      }
    }
  }

  /** Tells twoam.sh what happened to one account; true once it accepted the report. */
  private async report(key: string, report: AccountReport): Promise<boolean> {
    try {
      const res = await fetch(accountsUrl(), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify(report),
        signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
      })
      return res.ok
    } catch {
      return false
    }
  }

  /** True when there is any session to end, so most requests skip hashing theirs. */
  get active(): boolean {
    return this.sessions.size > 0 && this.clock() - this.listAt < LIST_MAX_AGE_MS
  }

  has(sessionHash: string): boolean {
    return this.active && this.sessions.has(sessionHash)
  }
}

/**
 * The app's `sessionIdOf` (or another identity read) on a request that waits for it, or
 * undefined after `DECIDE_TIMEOUT_MS` or on an error: a slow provider never holds up traffic.
 */
export async function readWithin<T>(
  read: () => T | Promise<T>,
  ms: number = DECIDE_TIMEOUT_MS,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms)
  })
  const value = Promise.resolve()
    .then(read)
    .catch(() => undefined)
  return Promise.race([value, late]).finally(() => clearTimeout(timer))
}

/**
 * Runs the app's `endSession`, giving up after `END_SESSION_TIMEOUT_MS`. True only when it
 * finished without throwing and didn't return false: anything else leaves the request alone.
 */
export async function endWithin(
  work: () => unknown,
  ms: number = END_SESSION_TIMEOUT_MS,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms)
  })
  const done = (async () => (await work()) !== false)().catch(() => false)
  return Promise.race([done, late]).finally(() => clearTimeout(timer))
}

/** Paths a re-login never touches: sign-in and sign-up, so a person can always sign back in. */
export function reloginExempt(path: string, signInUrl: string | undefined): boolean {
  if (SIGN_UP_PATH.test(path) || LOGIN_PATH.test(path)) return true
  if (!signInUrl) return false
  try {
    const target = new URL(signInUrl, 'http://x').pathname
    // A sign-in page at the root exempts the root alone, not every path under it.
    if (target === '/') return path === '/'
    return path === target || path.startsWith(`${target.replace(/\/$/, '')}/`)
  } catch {
    return false
  }
}

const SIGNED_OUT = 'Your session has ended. Sign in again.'

/**
 * The answer to a request from a session Safe Auto ended: a page load goes to `signInUrl`
 * (303) when the app gave one; anything else gets 401, in JSON when the client asked for JSON.
 */
export function reloginReply(
  method: string | undefined,
  accept: string | undefined,
  contentType: string | undefined,
  signInUrl: string | undefined,
): { status: number; headers: Record<string, string>; body: string } {
  if (signInUrl && (method === 'GET' || method === 'HEAD') && /text\/html/i.test(accept ?? '')) {
    return { status: 303, headers: { location: signInUrl, 'cache-control': 'no-store' }, body: '' }
  }
  const json = /json/i.test(accept ?? '') || /json/i.test(contentType ?? '')
  return {
    status: 401,
    headers: {
      'content-type': json ? 'application/json' : 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    },
    body: json ? JSON.stringify({ error: SIGNED_OUT }) : SIGNED_OUT,
  }
}

/**
 * Ends a Clerk session through Clerk's Backend API, with the app's own `CLERK_SECRET_KEY`:
 * pass it as `endSession`. Clerk stops refreshing the session at once; the short-lived token
 * the browser holds runs out within a minute. False when the key is missing or Clerk refused,
 * so the request goes through.
 */
export async function endClerkSession(sessionId: string): Promise<boolean> {
  const secret = process.env['CLERK_SECRET_KEY']
  if (!secret || !/^sess_[A-Za-z0-9]+$/.test(sessionId)) return false
  const res = await fetch(
    `https://api.clerk.com/v1/sessions/${encodeURIComponent(sessionId)}/revoke`,
    {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(END_SESSION_TIMEOUT_MS),
    },
  )
  // Only a revoke Clerk accepted counts: otherwise the request goes through, never stuck.
  return res.ok
}

// --- Disabling accounts ------------------------------------------------------------------

const clerkUserCall = async (userId: string, action: 'ban' | 'unban') => {
  const secret = process.env['CLERK_SECRET_KEY']
  if (!secret || !/^user_[A-Za-z0-9]+$/.test(userId)) return false
  const res = await fetch(
    `https://api.clerk.com/v1/users/${encodeURIComponent(userId)}/${action}`,
    {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(SWITCH_TIMEOUT_MS),
    },
  )
  return res.ok
}

/**
 * Bans a Clerk user through Clerk's Backend API with the app's own `CLERK_SECRET_KEY`: pass it
 * as `disableUser`. Clerk ends the user's sessions and refuses new sign-ins until unbanned.
 */
export const disableClerkUser = (userId: string) => clerkUserCall(userId, 'ban')

/** Lifts a Clerk ban: pass it as `enableUser`. */
export const enableClerkUser = (userId: string) => clerkUserCall(userId, 'unban')

const supabaseUserCall = async (userId: string, banDuration: string) => {
  const url = (process.env['SUPABASE_URL'] ?? process.env['NEXT_PUBLIC_SUPABASE_URL'])?.replace(
    /\/+$/,
    '',
  )
  const secret = process.env['SUPABASE_SERVICE_ROLE_KEY'] ?? process.env['SUPABASE_SECRET_KEY']
  if (!url || !/^https:\/\/[^/]+$/.test(url) || !secret) return false
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) return false
  const res = await fetch(`${url}/auth/v1/admin/users/${userId}`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      apikey: secret,
      // A legacy service_role key is a JWT and goes as the bearer too; a sb_secret_ key doesn't.
      ...(secret.startsWith('eyJ') && { authorization: `Bearer ${secret}` }),
    },
    body: JSON.stringify({ ban_duration: banDuration }),
    signal: AbortSignal.timeout(SWITCH_TIMEOUT_MS),
  })
  return res.ok
}

/**
 * Bans a Supabase user through the Auth admin API, with the app's own `SUPABASE_URL` and
 * `SUPABASE_SERVICE_ROLE_KEY` (or `SUPABASE_SECRET_KEY`): pass it as `disableUser`. Supabase
 * refuses the user's sign-ins and token refreshes until the ban is lifted.
 */
export const disableSupabaseUser = (userId: string) => supabaseUserCall(userId, '876000h')

/** Lifts a Supabase ban: pass it as `enableUser`. */
export const enableSupabaseUser = (userId: string) => supabaseUserCall(userId, 'none')
