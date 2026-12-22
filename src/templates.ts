/**
 * Files `twoam init` writes into an app. The monitor itself is `twoam/next` or `twoam/express`
 * in this package (`src/next.ts`, `src/express.ts`), so the app holds only its settings and
 * updates with npm.
 */

/** Marks a file this tool wrote, so a later `init` may replace it. */
export const MARKER = 'Added by `npx twoam init`'

export const monitorFile = (ts: boolean) => {
  const t = (typed: string, plain = '') => (ts ? typed : plain)
  return `// ${MARKER}. Twoam watches traffic to your app for abuse.
// The monitor lives in the \`twoam\` package: \`npm update twoam\` brings fixes and new checks.
// Shadow mode: it reports and blocks nothing. It fails open: if Twoam is slow or down,
// your app works exactly as before.
import { createMonitor } from 'twoam/next'
${t("import type { NextRequest } from 'next/server'\n")}
export const twoamMonitor = createMonitor${t('<NextRequest>')}({
  // Optional: return the signed-in user's id (from your auth provider's session) so Twoam can
  // spot one account doing too much. Return undefined for signed-out requests. With Clerk or
  // Supabase, replace this line with \`...clerkUser(),\` or \`...supabaseUser(),\` (imported
  // from 'twoam/next'), which read it from the provider's signed token.
  userIdOf: (_request) => undefined,
  // On the Protect plan or the trial, add \`safeAuto: true\` to let Twoam stop sign-ups and logins it is
  // sure about, and return what twoamMonitor gives back from proxy.ts. Add \`sessionIdOf\` and
  // \`endSession\` to let it sign out abusive accounts too. See the twoam README.
})
`
}

export const entryFile = (ts: boolean, fn: 'proxy' | 'middleware') => {
  const t = (typed: string, plain = '') => (ts ? typed : plain)
  return `// ${MARKER}.
import { NextResponse } from 'next/server'
${t("import type { NextFetchEvent, NextRequest } from 'next/server'\n")}import { twoamMonitor } from './twoam'

export function ${fn}(${t('request: NextRequest, event: NextFetchEvent', 'request, event')}) {
  twoamMonitor(request, event)
  return NextResponse.next()
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|robots.txt|sitemap.xml).*)'],
}
`
}

/** How an Express app loads its files: TypeScript, ES modules or CommonJS. */
export type ModuleStyle = 'ts' | 'esm' | 'cjs'

export const expressMonitorFile = (style: ModuleStyle) => {
  const settings = `{
  // Optional: return the signed-in user's id so Twoam can spot one account doing too much,
  // for example (request) => request.user?.id with Passport. Return undefined when signed out.
  userIdOf: (_request) => undefined,
  // On the Protect plan or the trial, add safeAuto: true to let Twoam stop sign-ups and logins it is sure
  // about, and sessionIdOf: (request) => request.sessionID to let it sign out abusive accounts.
  // Then put app.use(twoam) after express.json() and your session and auth middleware.
}`
  const head = `// ${MARKER}. Twoam watches traffic to your app for abuse.
// The monitor lives in the \`twoam\` package: \`npm update twoam\` brings fixes and new checks.
// Shadow mode: it reports and blocks nothing. It fails open: if Twoam is slow or down,
// your app works exactly as before. Use it once, before your routes: app.use(twoam)
`
  if (style === 'cjs')
    return `${head}const { createMiddleware } = require('twoam/express')

module.exports = {
  twoam: createMiddleware(${settings.replace(/\n/g, '\n  ')}),
}
`
  const typed = style === 'ts'
  return `${head}import { createMiddleware } from 'twoam/express'
${typed ? "import type { Request } from 'express'\n" : ''}
export const twoam = createMiddleware${typed ? '<Request>' : ''}(${settings})
`
}

/** The two lines that wire the monitor into the app's own server file. */
export const expressUseLines = (style: ModuleStyle, from: string) => [
  style === 'cjs' ? `const { twoam } = require('${from}')` : `import { twoam } from '${from}'`,
  'app.use(twoam)   // right after const app = express(), before your routes',
]
