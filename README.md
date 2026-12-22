# twoam

Post-auth abuse defense for small SaaS and AI teams: spot swarms of fake accounts and approve fixes from Slack or Discord.

```
npx twoam init --key tw_live_…
```

Run it in the root of a Next.js or Express app. Get a key from the free check at the end of your report. Without `--key`, `init` uses `TWOAM_API_KEY` if it's set, or sets up the rest and says where to add the key. For FastAPI, use the [Python package](https://pypi.org/project/twoam/).

To try it locally, in CI or on staging first, make a test key (`tw_test_…`) under your site in the dashboard and use it the same way. What a test key sends stays apart from your live site: it never reaches its flags, alerts or weekly digest, and doesn't count toward your plan's events.

## Next.js

In a Next.js app, `init`:

1. Adds the `twoam` package with your package manager, a small `twoam.ts` that holds your settings, and `proxy.ts` (Next.js 16+) or `middleware.ts` (older) to call it. If you already have one of those, it's left alone and `init` prints what to add, Clerk's `clerkMiddleware()` included.
2. Saves your key to `.env.local` and makes sure that file isn't committed.
3. Starts in Shadow mode: Twoam watches and reports, and blocks nothing. See [Safe Auto blocking](#safe-auto-blocking) to let it act.

## Express

In an Express app (4 or 5), `init` adds the `twoam` package and a small `twoam.ts` (or `twoam.js`, as ES modules or CommonJS to match your app) next to the file that calls `express()`, and saves your key to `.env`. It doesn't edit your server file. It prints the two lines to add, right after `const app = express()`:

```ts
import { twoam } from './twoam'
app.use(twoam)
```

Express doesn't read `.env` by itself, so start your app with `node --env-file=.env` or use `dotenv`, and set `TWOAM_API_KEY` on your host. If the key is missing or wrong, the app's log says so once.

The middleware reports each request once the response has gone out, so your users never wait for it. By then your auth and body parsers have run: fill in `userIdOf` with something like `(request) => request.user?.id`, and on a sign-up it takes the email's domain from the body your `express.json()` or `express.urlencoded()` already parsed. It never reads a body itself. The IP is Express's `request.ip`, so behind a proxy set `app.set('trust proxy', 1)`; without it, Twoam uses the hop your proxy added to `X-Forwarded-For`, never one the caller wrote. A CommonJS app needs Node 20.19 or 22.12 or later, which load this package with `require`.

## Signed-in users with Clerk or Supabase

With Clerk or Supabase you don't need to write `userIdOf` and `sessionIdOf`: spread the reader for your provider into the options, in Next.js or Express.

```ts
import { createMonitor, clerkUser } from 'twoam/next' // or supabaseUser

export const twoamMonitor = createMonitor<NextRequest>({ ...clerkUser() })
```

`clerkUser()` reads Clerk's `__session` cookie (or an `Authorization: Bearer` token) and finds your Frontend API from `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` or `CLERK_PUBLISHABLE_KEY`. `supabaseUser()` reads the `sb-<ref>-auth-token` cookie that `@supabase/ssr` writes (or a Bearer token) and needs `NEXT_PUBLIC_SUPABASE_URL` or `SUPABASE_URL`; a project still on the legacy JWT secret also needs `SUPABASE_JWT_SECRET`. Both take these as options too.

A token counts only once its signature checks out against your provider's published keys, its issuer is your app's, and it hasn't expired, so nobody can write someone else's id into a cookie and get them flagged. The keys are fetched once and kept for an hour. It needs Web Crypto (Node 19 or later, or any Edge runtime) and fails open: until the keys arrive, or if anything is odd, the request is reported without a user.

## Failed logins

Middleware sees a login POST but not whether it worked, and that's what tells credential stuffing (a list of leaked logins tried one after another) from someone mistyping their own password. Tell Twoam where your login is checked:

```ts
// Next.js route handler (or a server action: pass `await headers()` and the path)
import { after } from 'next/server'
import { reportLogin } from 'twoam/next'

after(() => reportLogin(request, { ok: !!user, account: email, userId: user?.id }))
```

```ts
// Express
import { reportLogin } from 'twoam/express'

reportLogin(req, { ok: !!user, account: req.body.email, userId: user?.id })
```

`account` is the email or username that was tried. Only a SHA-256 of it leaves your app, and Twoam hashes that again with a key per site; it's how Twoam counts how many different accounts one network failed on. Make the call in Express even if your login route answers a wrong password with **401**. The middleware counts that 401 as a failed login, but can't tell which account was tried, so on its own it never raises **Credential stuffing** or **Password guessing on one account**.

With results coming in, Twoam flags:

- **Credential stuffing**: failed logins on 5 or more different accounts from one network in an hour.
- **Failed logins, one network**: 10 or more failed logins from one network in an hour.
- **Password guessing on one account**: 10 or more failed logins on one account in an hour, from anywhere.
- **Failed login spike**: 30 or more failed logins across your app in 10 minutes, at least 5 times your normal rate, and at least half of all logins.

With Safe Auto on, a network at twice the failed-login line (20 failures in an hour) gets 429 on its next login, and a network you confirm as credential stuffing gets 403 for a week. Password guessing on one account never stops anyone: that would lock the real owner out, which is what an attacker wants.

## Safe Auto blocking

On the Protect plan and the free trial, Twoam can stop the sign-ups and logins its rules are sure about, instead of only telling you. It takes two switches, so it never starts by surprise: turn on **Safe Auto** for the site in the dashboard, and add `safeAuto: true` in `twoam.ts`.

What it does:

- A network far past the limit (twice the count that raises a flag, such as 10 sign-ups or 40 login attempts in an hour) gets **429 Too Many Requests** with `Retry-After`, until its count for the last hour falls back under that line.
- A sign-up with a throwaway email service gets **403**, with a message asking for a permanent address.
- A network you **confirm** as abuse on a flag gets 403 on sign-ups or logins for a week.
- A flag you **dismiss** keeps that network or email domain out of Safe Auto for 30 days.

It only ever blocks sign-up and login POSTs. Pages, API calls and signed-in users are never blocked (signed-in accounts can be [asked to sign in again](#forced-re-login-for-signed-in-accounts)), and app-wide bursts never stop anyone. Those POSTs wait up to 400 ms for Twoam's answer; if Twoam is slow, down or answers anything unexpected, the request goes through. Before you turn it on, the dashboard shows how many requests it would have stopped in the last week.

### Next.js

```ts
// twoam.ts
export const twoamMonitor = createMonitor<NextRequest>({ userIdOf: …, safeAuto: true })

// proxy.ts (or middleware.ts)
export async function proxy(request: NextRequest, event: NextFetchEvent) {
  return (await twoamMonitor(request, event)) ?? NextResponse.next()
}
```

### Express

```ts
export const twoam = createMiddleware<Request>({ userIdOf: …, safeAuto: true })

app.use(express.json())
app.use(express.urlencoded({ extended: false }))
app.use(session(…)) // and your auth, such as passport.session()
app.use(twoam) // after the body parsers and auth, so it sees throwaway emails and signed-in users
```

A stopped request gets JSON (`{ "error": "…" }`) when the client asked for JSON, and plain text otherwise. To answer it your own way, such as a redirect to a page that explains, pass `onBlock`: in Next.js return a `Response`, in Express send a response and return `true`.

### Forced re-login for signed-in accounts

Safe Auto never blocks a signed-in account, but it can sign one out and ask it to sign in again. A real person signs back in and carries on; a stolen or shared session, or a bot riding a signed-in session, loses it. It happens when:

- an account is used from 10 networks in an hour, or makes 1,200 requests in 10 minutes (twice the lines that raise those flags), at most once an hour per account, or
- you **confirm** an account's flag as real abuse.

A flag you **dismiss** on that account cancels the first kind for 30 days. Only sessions the account used before Twoam asked are ended, so a session started afterwards is left alone and nobody is looped.

Give the monitor the session's id and a way to end it. Only a SHA-256 of the id is sent.

```ts
// Next.js with Clerk: twoam.ts
import { clerkUser, createMonitor, endClerkSession } from 'twoam/next'

export const twoamMonitor = createMonitor<NextRequest>({
  safeAuto: true,
  ...clerkUser(), // fills in userIdOf and sessionIdOf from Clerk's signed token
  endSession: endClerkSession, // revokes it with your own CLERK_SECRET_KEY
  signInUrl: '/sign-in',
})

// Express with express-session: ended with req.session.destroy() unless you pass endSession
export const twoam = createMiddleware<Request>({
  safeAuto: true,
  userIdOf: (req) => req.user?.id,
  sessionIdOf: (req) => req.sessionID,
  signInUrl: '/login',
})
```

The monitor keeps the list of sessions to end in memory and refreshes it in the background about every 30 seconds, so no request waits for Twoam. A page load from an ended session is sent to `signInUrl` (303); anything else gets **401** (`{ "error": "Your session has ended. Sign in again." }` for JSON). Sign-in and sign-up paths are never touched. Pass `onRelogin` to answer your own way. It fails open: without `sessionIdOf` and a way to end the session, if `endSession` fails or returns `false`, or if Twoam can't be reached for 5 minutes, the request goes through.

With **Supabase** (with or without this package), run the optional "Let Safe Auto sign accounts out" SQL from the dashboard instead: once a minute it deletes the flagged account's sessions started before Twoam asked. With Clerk, signing out needs the package and `endClerkSession`: the no-code Clerk webhook can report but not sign anyone out.

### One-click disable

From a flag about one account (in an alert's **Disable account** button, on the flag's page or in the dashboard) you can disable that account, and enable it again later. twoam.sh never holds your auth keys: your app does the ban, with its own.

```ts
import { createMonitor, disableClerkUser, enableClerkUser } from 'twoam/next'
// Supabase: disableSupabaseUser, enableSupabaseUser

export const twoamMonitor = createMonitor<NextRequest>({
  ...clerkUser(),
  disableUser: disableClerkUser, // bans with your CLERK_SECRET_KEY, which also signs the user out
  enableUser: enableClerkUser,
})
```

`disableSupabaseUser` bans through Supabase's Auth admin API with your `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` (or `SUPABASE_SECRET_KEY`). Pass your own function for any other auth; return `false` if it couldn't. The monitor reads the list in the background with the re-login list, about every 30 seconds, applies each change once, and tells twoam.sh whether it worked, which the flag then shows. It works in Shadow mode too: each disable is your own click. With the Supabase sign-out SQL from the dashboard (run it again if you ran it before), the database applies it instead, with no package needed.

## What it sends

The monitor sends the path, method, IP address, user agent and (if you add them) the signed-in user's id and a SHA-256 of their session's id for each request. `reportLogin` sends whether a login worked and a SHA-256 of the account that was tried, never the email, username or password. On a sign-up (a POST to a path like `/signup` or `/register`) it also reads a copy of the form to send the email's domain, such as `gmail.com`, so Twoam can spot throwaway email services. It never sends the address itself, passwords, other bodies, query strings, cookies or headers beyond those. It fails open: if Twoam is slow or down, your app keeps working.

## Updates

The monitor itself is `twoam/next` (or `twoam/express`) in this package, so `npm update twoam` (or Dependabot and Renovate) brings fixes and new checks. You don't need to run `init` again.

If you installed before 0.3.0, run `npx twoam init` once more: it adds the package and switches `twoam.ts` over. If you had filled in `userIdOf`, it leaves the file alone and tells you the one change to make.

The package has no dependencies of its own, so `npx` starts fast and there's nothing extra to audit.

## Open source

This package is MIT licensed, so you can read exactly what it sends before you add it. The detection itself runs on twoam.sh. Issues and pull requests are welcome at [github.com/twoam-sh/twoam-sdk](https://github.com/twoam-sh/twoam-sdk).
