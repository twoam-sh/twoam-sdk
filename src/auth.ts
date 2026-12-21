/**
 * Reads the signed-in user and session from Clerk's or Supabase's own token, so an app can fill
 * in `userIdOf` and `sessionIdOf` with one line:
 *
 *   createMonitor({ ...clerkUser() })      // or supabaseUser()
 *
 * A token counts only once its signature checks out against the auth provider's published keys
 * (or the app's own Supabase JWT secret), its issuer is the app's own, and it hasn't run out.
 * Anything else is a signed-out request: a caller can't write someone else's id into a cookie and
 * have Twoam's account rules blame them. It fails open: no keys yet, a slow provider or an odd
 * token all report the request without a user.
 *
 * It works wherever Web Crypto does (Node 19+, Next.js proxy and Edge middleware, Bun, Deno).
 */

/** A request in any framework: Fetch's `Headers`, or Node's header object. */
export interface RequestWithHeaders {
  headers: { get(name: string): string | null } | Record<string, string | string[] | undefined>
}

/** What `clerkUser()` and `supabaseUser()` give, to spread into the monitor's options. */
export interface UserReaders<R> {
  userIdOf: (request: R) => Promise<string | undefined>
  sessionIdOf: (request: R) => Promise<string | undefined>
}

export interface ClerkUserOptions {
  /**
   * The app's publishable key (`pk_live_…` or `pk_test_…`). It names the Clerk Frontend API the
   * tokens come from, and so where to fetch the keys that sign them. Defaults to
   * `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` or `CLERK_PUBLISHABLE_KEY`.
   */
  publishableKey?: string
}

export interface SupabaseUserOptions {
  /**
   * The project's URL, such as `https://abcd.supabase.co`. Defaults to `NEXT_PUBLIC_SUPABASE_URL`
   * or `SUPABASE_URL`. Tokens must have been issued by `<url>/auth/v1`.
   */
  url?: string
  /**
   * The legacy JWT secret, for a project that still signs with it (HS256). Defaults to
   * `SUPABASE_JWT_SECRET`. Projects on signing keys need nothing: their public keys are fetched.
   */
  jwtSecret?: string
}

/** The claims Twoam reads. */
interface Claims {
  sub?: unknown
  sid?: unknown
  session_id?: unknown
  iss?: unknown
  exp?: unknown
  nbf?: unknown
}

const KEYS_TIMEOUT_MS = 500
/** How long fetched keys are used before fetching again. */
const KEYS_TTL_MS = 60 * 60 * 1000
/** A token signed by a key we don't have yet fetches again, but not more often than this. */
const KEYS_RETRY_MS = 5 * 60 * 1000
/** Clock difference allowed between the app and the auth provider. */
const LEEWAY_S = 10
const MAX_TOKEN_CHARS = 16_384
const MAX_REMEMBERED = 1000

/** Clerk's session token, read from its `__session` cookie or an `Authorization: Bearer` header. */
export function clerkUser<R extends RequestWithHeaders = RequestWithHeaders>(
  options: ClerkUserOptions = {},
): UserReaders<R> {
  const reader = new TokenReader(() => {
    const host = clerkFrontendApi(
      options.publishableKey ??
        env('NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY') ??
        env('CLERK_PUBLISHABLE_KEY'),
    )
    if (!host) return undefined
    const issuer = `https://${host}`
    return { issuer, jwksUrl: `${issuer}/.well-known/jwks.json`, secret: undefined }
  })
  const claims = (request: R) => reader.read(bearer(request) ?? clerkCookie(request))
  return {
    userIdOf: async (request) => text((await claims(request))?.sub),
    sessionIdOf: async (request) => text((await claims(request))?.sid),
  }
}

/** Supabase's access token, read from its `sb-<ref>-auth-token` cookie or a Bearer header. */
export function supabaseUser<R extends RequestWithHeaders = RequestWithHeaders>(
  options: SupabaseUserOptions = {},
): UserReaders<R> {
  const reader = new TokenReader(() => {
    const url = (options.url ?? env('NEXT_PUBLIC_SUPABASE_URL') ?? env('SUPABASE_URL'))?.replace(
      /\/+$/,
      '',
    )
    if (!url || !/^https?:\/\/[^/]+$/i.test(url)) return undefined
    const issuer = `${url}/auth/v1`
    return {
      issuer,
      jwksUrl: `${issuer}/.well-known/jwks.json`,
      secret: options.jwtSecret ?? env('SUPABASE_JWT_SECRET'),
    }
  })
  const claims = (request: R) => reader.read(bearer(request) ?? supabaseCookie(request))
  return {
    userIdOf: async (request) => text((await claims(request))?.sub),
    sessionIdOf: async (request) => text((await claims(request))?.session_id),
  }
}

/** `pk_live_<base64 of "clerk.example.com$">` → `clerk.example.com`. */
export function clerkFrontendApi(publishableKey: string | undefined): string | undefined {
  const m = /^pk_(?:live|test)_([A-Za-z0-9+/=_-]+)$/.exec(publishableKey?.trim() ?? '')
  if (!m?.[1]) return undefined
  const decoded = decodeBase64(m[1])
  if (!decoded) return undefined
  const host = new TextDecoder().decode(decoded).replace(/\$$/, '')
  return /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host) ? host.toLowerCase() : undefined
}

// --- Reading the token -------------------------------------------------------------------

function header(request: RequestWithHeaders, name: string): string | undefined {
  const h = request.headers
  if (typeof (h as { get?: unknown }).get === 'function') {
    return (h as { get(name: string): string | null }).get(name) ?? undefined
  }
  const v = (h as Record<string, string | string[] | undefined>)[name]
  return Array.isArray(v) ? v[0] : v
}

function bearer(request: RequestWithHeaders): string | undefined {
  const m = /^Bearer\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\s*$/i.exec(
    header(request, 'authorization') ?? '',
  )
  return m?.[1]
}

export function cookies(request: RequestWithHeaders): Map<string, string> {
  const out = new Map<string, string>()
  for (const part of (header(request, 'cookie') ?? '').split(';')) {
    const eq = part.indexOf('=')
    if (eq < 0) continue
    const name = part.slice(0, eq).trim()
    if (!name || out.has(name)) continue
    let value = part.slice(eq + 1).trim()
    try {
      value = decodeURIComponent(value)
    } catch {
      // not encoded after all
    }
    out.set(name, value)
  }
  return out
}

/** Clerk's `__session`, or the `__session_<suffix>` it sets when several apps share a domain. */
function clerkCookie(request: RequestWithHeaders): string | undefined {
  const jar = cookies(request)
  const exact = jar.get('__session')
  if (exact) return exact
  for (const [name, value] of jar) if (/^__session_[A-Za-z0-9_-]+$/.test(name)) return value
  return undefined
}

/**
 * The access token in Supabase's auth cookie. `@supabase/ssr` writes the session as JSON, often
 * as `base64-<base64url>`, split into `.0`, `.1`… cookies when it is long.
 */
export function supabaseCookie(request: RequestWithHeaders): string | undefined {
  const jar = cookies(request)
  const groups = new Map<string, string[]>()
  for (const [name, value] of jar) {
    const m = /^(sb-[A-Za-z0-9-]+-auth-token)(?:\.(\d{1,2}))?$/.exec(name)
    if (!m?.[1]) continue
    const parts = groups.get(m[1]) ?? []
    parts[m[2] === undefined ? 0 : Number(m[2])] = value
    groups.set(m[1], parts)
  }
  for (const parts of groups.values()) {
    if (parts.some((p) => p === undefined)) continue
    const token = accessTokenOf(parts.join(''))
    if (token) return token
  }
  return undefined
}

function accessTokenOf(raw: string): string | undefined {
  let json = raw
  if (raw.startsWith('base64-')) {
    const bytes = decodeBase64(raw.slice(7))
    if (!bytes) return undefined
    json = new TextDecoder().decode(bytes)
  }
  try {
    const session: unknown = JSON.parse(json)
    const token = Array.isArray(session)
      ? session[0]
      : (session as { access_token?: unknown } | null)?.access_token
    return typeof token === 'string' ? token : undefined
  } catch {
    return undefined
  }
}

// --- Checking the token ------------------------------------------------------------------

interface Source {
  issuer: string
  jwksUrl: string
  secret: string | undefined
}

interface KeySet {
  keys: Map<string, CryptoKey>
  /** Keys with no `kid`, tried in turn. */
  unnamed: CryptoKey[]
  fetchedAt: number
}

class TokenReader {
  private keySet: KeySet | undefined
  private fetching: Promise<KeySet | undefined> | undefined
  private lastTry = 0
  private hmac: { secret: string; key: Promise<CryptoKey> } | undefined
  /** Tokens already checked, until they run out: both readers check the same token. */
  private readonly checked = new Map<string, { claims: Claims; exp: number }>()

  constructor(private readonly source: () => Source | undefined) {}

  async read(token: string | undefined): Promise<Claims | undefined> {
    try {
      if (!token || token.length > MAX_TOKEN_CHARS) return undefined
      const now = Date.now() / 1000
      const known = this.checked.get(token)
      if (known) return known.exp + LEEWAY_S > now ? known.claims : undefined
      const source = this.source()
      if (!source) return undefined
      const claims = await this.verify(token, source, now)
      if (!claims) return undefined
      if (this.checked.size >= MAX_REMEMBERED) {
        for (const [t, c] of this.checked) if (c.exp + LEEWAY_S <= now) this.checked.delete(t)
        if (this.checked.size >= MAX_REMEMBERED) this.checked.clear()
      }
      this.checked.set(token, { claims, exp: claims.exp as number })
      return claims
    } catch {
      return undefined // fail open: report without a user
    }
  }

  private async verify(token: string, source: Source, now: number): Promise<Claims | undefined> {
    const subtle = globalThis.crypto?.subtle
    if (!subtle) return undefined
    const [h, p, s] = token.split('.')
    if (!h || !p || !s) return undefined
    const head = parseJson(h) as { alg?: unknown; kid?: unknown } | undefined
    const claims = parseJson(p) as Claims | undefined
    const signature = decodeBase64(s)
    if (!head || !claims || !signature) return undefined
    // Checked before any key is fetched: a token from elsewhere never makes us fetch.
    if (claims.iss !== source.issuer) return undefined
    if (typeof claims.exp !== 'number' || claims.exp + LEEWAY_S <= now) return undefined
    if (typeof claims.nbf === 'number' && claims.nbf - LEEWAY_S > now) return undefined
    const data = new TextEncoder().encode(`${h}.${p}`)
    const alg = head.alg
    if (alg === 'HS256') {
      if (!source.secret) return undefined
      const key = await this.hmacKey(source.secret)
      return (await subtle.verify('HMAC', key, signature, data)) ? claims : undefined
    }
    const params = verifyParams(alg)
    if (!params) return undefined
    const kid = typeof head.kid === 'string' ? head.kid : undefined
    for (const key of await this.keysFor(source.jwksUrl, kid)) {
      if (key.algorithm.name !== params.name) continue
      if (await subtle.verify(params, key, signature, data)) return claims
    }
    return undefined
  }

  private hmacKey(secret: string): Promise<CryptoKey> {
    if (this.hmac?.secret !== secret) {
      this.hmac = {
        secret,
        key: globalThis.crypto.subtle.importKey(
          'raw',
          new TextEncoder().encode(secret),
          { name: 'HMAC', hash: 'SHA-256' },
          false,
          ['verify'],
        ),
      }
    }
    return this.hmac.key
  }

  /** The keys that may have signed a token with this `kid`, fetching them when due. */
  private async keysFor(url: string, kid: string | undefined): Promise<CryptoKey[]> {
    const now = Date.now()
    let set = this.keySet
    const stale = !set || now - set.fetchedAt > KEYS_TTL_MS
    const missing = !!set && kid !== undefined && !set.keys.has(kid)
    if (stale || (missing && now - this.lastTry > KEYS_RETRY_MS)) {
      set = (await this.fetchKeys(url)) ?? set
    }
    if (!set) return []
    if (kid !== undefined) {
      const key = set.keys.get(kid)
      return key ? [key] : []
    }
    return [...set.keys.values(), ...set.unnamed]
  }

  private fetchKeys(url: string): Promise<KeySet | undefined> {
    if (this.fetching) return this.fetching
    this.lastTry = Date.now()
    this.fetching = loadKeys(url)
      .then((set) => {
        if (set) this.keySet = set
        return set
      })
      .catch(() => undefined)
      .finally(() => {
        this.fetching = undefined
      })
    return this.fetching
  }
}

type VerifyParams = { name: 'RSASSA-PKCS1-v1_5' } | { name: 'ECDSA'; hash: 'SHA-256' }

function verifyParams(alg: unknown): VerifyParams | undefined {
  if (alg === 'RS256') return { name: 'RSASSA-PKCS1-v1_5' }
  if (alg === 'ES256') return { name: 'ECDSA', hash: 'SHA-256' }
  return undefined
}

interface Jwk {
  kty?: unknown
  kid?: unknown
  alg?: unknown
  use?: unknown
  crv?: unknown
  [k: string]: unknown
}

async function loadKeys(url: string): Promise<KeySet | undefined> {
  const res = await fetch(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(KEYS_TIMEOUT_MS),
  })
  if (!res.ok) return undefined
  const body = (await res.json()) as { keys?: unknown } | null
  if (!Array.isArray(body?.keys)) return undefined
  const set: KeySet = { keys: new Map(), unnamed: [], fetchedAt: Date.now() }
  for (const jwk of body.keys.slice(0, 20) as Jwk[]) {
    if (jwk.use !== undefined && jwk.use !== 'sig') continue
    const algorithm =
      jwk.kty === 'RSA'
        ? { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }
        : jwk.kty === 'EC' && jwk.crv === 'P-256'
          ? { name: 'ECDSA', namedCurve: 'P-256' }
          : undefined
    if (!algorithm) continue
    try {
      const { kty, n, e, crv, x, y } = jwk
      const key = await globalThis.crypto.subtle.importKey(
        'jwk',
        { kty, n, e, crv, x, y } as JsonWebKey,
        algorithm,
        false,
        ['verify'],
      )
      if (typeof jwk.kid === 'string') set.keys.set(jwk.kid, key)
      else set.unnamed.push(key)
    } catch {
      // a key we can't use: skip it
    }
  }
  return set
}

// --- Small helpers -----------------------------------------------------------------------

const env = (name: string) => {
  const v = typeof process === 'undefined' ? undefined : process.env[name]
  return v ? v : undefined
}

const text = (v: unknown) => (typeof v === 'string' && v && v.length <= 256 ? v : undefined)

function parseJson(part: string): unknown {
  const bytes = decodeBase64(part)
  if (!bytes) return undefined
  try {
    const v: unknown = JSON.parse(new TextDecoder().decode(bytes))
    return v && typeof v === 'object' && !Array.isArray(v) ? v : undefined
  } catch {
    return undefined
  }
}

/** Base64 or base64url, padded or not. */
function decodeBase64(input: string): Uint8Array<ArrayBuffer> | undefined {
  try {
    const b64 = input.replace(/-/g, '+').replace(/_/g, '/')
    const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  } catch {
    return undefined
  }
}
