import fs from 'node:fs'
import path from 'node:path'
import {
  MARKER,
  entryFile,
  expressMonitorFile,
  expressUseLines,
  monitorFile,
  type ModuleStyle,
} from './templates.js'
import { VERSION } from './version.js'

export const KEY_PATTERN = /^tw_(live|test)_[A-Za-z0-9]{16,}$/

export interface InitResult {
  ok: boolean
  /** What happened, one line each, for the person running the command. Never the key. */
  lines: string[]
  /**
   * Steps the person must still do before the monitor works, such as an install that failed.
   * Non-empty means init is not finished, even though the files it could write are written.
   */
  todo: string[]
  /**
   * The one edit left to the person's own file, which init never makes by guesswork. Everything
   * else worked, but nothing is sent until it's done. Empty when the app is fully wired up.
   */
  last: string[]
  /** Where to put the key, when init ran without one and the app has none saved. */
  addKey: string[]
}

/** The major version in a package.json range such as `^16.5.3`, or undefined for `latest`. */
export function nextMajor(range: string): number | undefined {
  const m = /(\d+)(?:\.|$)/.exec(range)
  return m ? Number(m[1]) : undefined
}

/**
 * Next.js 16 renamed middleware.ts to proxy.ts. A range without a number (`latest`, `canary`)
 * means a current release, so it gets proxy.ts too.
 */
export function entryName(nextRange: string): 'proxy' | 'middleware' {
  const major = nextMajor(nextRange)
  return major === undefined || major >= 16 ? 'proxy' : 'middleware'
}

const dep = (pkg: PackageJson, name: string) =>
  pkg.dependencies?.[name] ?? pkg.devDependencies?.[name]
const read = (p: string) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '')
const appendLine = (p: string, line: string) => {
  const text = read(p)
  fs.appendFileSync(p, `${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`)
}

/** Runs a package manager command in the app; true if it worked. */
export type Install = (command: string, args: string[]) => boolean

/** The command that adds `twoam` with the app's own package manager, judged by its lockfile. */
export function installCommand(cwd: string): [string, string[]] {
  const spec = `twoam@^${VERSION}`
  const has = (f: string) => fs.existsSync(path.join(cwd, f))
  if (has('pnpm-lock.yaml')) return ['pnpm', ['add', spec]]
  if (has('yarn.lock')) return ['yarn', ['add', spec]]
  if (has('bun.lock') || has('bun.lockb')) return ['bun', ['add', spec]]
  return ['npm', ['install', spec]]
}

/**
 * True if the app's `twoam` range already includes the monitor it needs: `twoam/next` arrived
 * in 0.3.0, `twoam/express` in 0.4.0.
 */
export function hasMonitorPackage(
  range: string | undefined,
  framework: 'next' | 'express' = 'next',
): boolean {
  if (!range) return false
  const m = /(\d+)\.(\d+)/.exec(range)
  if (!m) return range === 'latest'
  return Number(m[1]) > 0 || Number(m[2]) >= (framework === 'express' ? 4 : 3)
}

/** The monitor file an earlier version copied in whole, before it moved into the package. */
const isOldCopy = (text: string) => text.includes(MARKER) && !text.includes('twoam/next')
/** Whether the app filled in `userIdOf` in that old copy (it returned undefined as written). */
const customisedUserId = (text: string) =>
  !/function userIdOf\([^)]*\)[^{]*\{\s*return undefined\s*\}/.test(text)

interface PackageJson {
  type?: string
  main?: string
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

/**
 * Add the Twoam monitor to the Next.js or Express app in `cwd`. Never overwrites a file the app
 * wrote; it replaces only a monitor file an earlier `init` copied in, when the app hadn't
 * changed it. An empty `key` means the person adds it later, as when a coding agent runs this.
 */
export function init(cwd: string, key: string, install?: Install): InitResult {
  const lines: string[] = []
  const todo: string[] = []
  const last: string[] = []
  const addKey: string[] = []
  const fail = (line: string): InitResult => ({
    ok: false,
    lines: [...lines, line],
    todo,
    last,
    addKey,
  })

  const pkgPath = path.join(cwd, 'package.json')
  if (!fs.existsSync(pkgPath))
    return fail("No package.json here. Run this in your app's root folder.")
  const pkg = JSON.parse(read(pkgPath)) as PackageJson
  // An app with both is Next.js with a custom server: proxy.ts sees every request already.
  const nextRange = dep(pkg, 'next')
  const expressRange = nextRange ? undefined : dep(pkg, 'express')
  if (!nextRange && !expressRange)
    return fail('Twoam supports Next.js and Express for now. Other frameworks are coming.')
  if (key && !KEY_PATTERN.test(key)) {
    return fail("That doesn't look like a Twoam key (tw_live_… or tw_test_…).")
  }
  const step: Step = {
    cwd,
    key,
    install,
    pkg,
    lines,
    todo,
    last,
    addKey,
    framework: nextRange ? 'next' : 'express',
  }
  if (nextRange) initNext(step, nextRange)
  else if (expressRange) initExpress(step, expressRange)
  return { ok: todo.length === 0, lines, todo, last, addKey }
}

interface Step {
  cwd: string
  key: string
  install: Install | undefined
  pkg: PackageJson
  framework: 'next' | 'express'
  lines: string[]
  todo: string[]
  last: string[]
  addKey: string[]
}

/** Adds the twoam package unless the app has a version with the monitor; true if it's there. */
function addPackage({ cwd, install, pkg, lines, todo, framework }: Step): boolean {
  if (hasMonitorPackage(pkg.dependencies?.['twoam'], framework)) {
    lines.push('twoam is already a dependency')
    return true
  }
  const [command, args] = installCommand(cwd)
  const shown = [command, ...args].join(' ')
  if (install?.(command, args)) {
    lines.push(`Ran ${shown}`)
    return true
  }
  lines.push(`Couldn't add the twoam package (${shown} didn't finish)`)
  todo.push(`Run ${shown}`)
  return false
}

/** Saves the key to the env file the app loads, and keeps that file out of git. */
function saveKey({ cwd, key, lines, addKey }: Step, file: string, ignoredBy: string[]) {
  const envPath = path.join(cwd, file)
  if (/^TWOAM_API_KEY=[^\S\n]*\S/m.test(read(envPath))) {
    lines.push(`${file} already has TWOAM_API_KEY, left as it is`)
  } else if (!key) {
    addKey.push(
      `Add your key to ${file} (create one at https://twoam.sh/dashboard):`,
      '    TWOAM_API_KEY=<your key>',
    )
  } else {
    appendLine(envPath, `TWOAM_API_KEY=${key}`)
    lines.push(`Saved your key to ${file}`)
  }
  const gitignorePath = path.join(cwd, '.gitignore')
  const ignored = read(gitignorePath)
    .split('\n')
    .map((l) => l.trim().replace(/^\//, ''))
    .some((l) => ignoredBy.includes(l))
  if (!ignored) {
    appendLine(gitignorePath, file)
    lines.push(`Added ${file} to .gitignore`)
  }
}

/**
 * How to call the monitor from a proxy.ts or middleware.ts the app already has. A file that
 * exports a call, such as Clerk's `export default clerkMiddleware()`, has no function of its own
 * to add a line to, so it is wrapped in one.
 */
export function existingEntryLines(file: string, text: string, ts: boolean): string[] {
  const start = "    import { twoamMonitor } from './twoam'"
  const wrapped = /export\s+default\s+(\w+)\s*\(/.exec(text)
  if (wrapped) {
    const name = wrapped[1] === 'clerkMiddleware' ? 'clerk' : 'existing'
    return [
      `In ${file}, change "export default ${wrapped[1]}(" to "const ${name} = ${wrapped[1]}(", then add:`,
      '',
      ...(ts ? ["    import type { NextFetchEvent, NextRequest } from 'next/server'"] : []),
      start,
      '',
      `    export default function proxy(${ts ? 'request: NextRequest, event: NextFetchEvent' : 'request, event'}) {`,
      '      twoamMonitor(request, event)',
      `      return ${name}(request, event)`,
      '    }',
    ]
  }
  return [
    `Add these two lines to ${file}, the second one first in its function:`,
    '',
    start,
    '    twoamMonitor(request, event)',
  ]
}

function initNext(step: Step, nextRange: string) {
  const { cwd, lines, todo, last } = step
  const useSrc = ['app', 'pages'].some((d) => fs.existsSync(path.join(cwd, 'src', d)))
  const ts = fs.existsSync(path.join(cwd, 'tsconfig.json'))
  const ext = ts ? 'ts' : 'js'
  const base = useSrc ? path.join(cwd, 'src') : cwd
  const rel = (p: string) => path.relative(cwd, p)
  const fn = entryName(nextRange)
  lines.push(`Found Next.js ${nextRange}${useSrc ? ', using src/' : ''}`)

  const installed = addPackage(step)

  const monitorPath = path.join(base, `twoam.${ext}`)
  const current = read(monitorPath)
  if (current && isOldCopy(current) && !installed) {
    // Switching now would import a package the app doesn't have yet.
    lines.push(
      `${rel(monitorPath)} is the old copied monitor, left in place until the package is in`,
    )
    todo.push(`Then run npx twoam@latest init again to switch ${rel(monitorPath)} to the package`)
  } else if (current && isOldCopy(current) && !customisedUserId(current)) {
    fs.writeFileSync(monitorPath, monitorFile(ts))
    lines.push(`Updated ${rel(monitorPath)}: the monitor now comes from the twoam package`)
  } else if (current && isOldCopy(current)) {
    lines.push(
      `${rel(monitorPath)} is the old copied monitor with your userIdOf filled in, so it was left alone`,
    )
    todo.push(
      `Replace ${rel(monitorPath)} with the version below, moving your userIdOf code into it:`,
      ...monitorFile(ts)
        .split('\n')
        .filter((l) => l && !l.startsWith('//'))
        .map((l) => `    ${l}`),
    )
  } else if (current) lines.push(`${rel(monitorPath)} already exists, left as it is`)
  else {
    fs.writeFileSync(monitorPath, monitorFile(ts))
    lines.push(`Added ${rel(monitorPath)}`)
  }

  // An app has at most one of these; if it has either, add one line to it instead.
  const existing = ['proxy', 'middleware']
    .flatMap((name) => ['ts', 'js', 'mjs'].map((e) => path.join(base, `${name}.${e}`)))
    .find((p) => fs.existsSync(p))
  if (existing && read(existing).includes('twoamMonitor(')) {
    lines.push(`${rel(existing)} already calls twoamMonitor`)
  } else if (existing) {
    lines.push(`You already have ${rel(existing)}, so it was left alone`)
    last.push(...existingEntryLines(rel(existing), read(existing), ts))
  } else {
    const entryPath = path.join(base, `${fn}.${ext}`)
    fs.writeFileSync(entryPath, entryFile(ts, fn))
    lines.push(`Added ${rel(entryPath)}`)
  }

  saveKey(step, '.env.local', ['.env.local', '.env*', '.env*.local', '.env.*'])
}

/** Server files an Express app usually starts from, in the order they're tried. */
const SERVER_FILES = ['src/app', 'src/server', 'src/index', 'app', 'server', 'index']
const SOURCE_EXTS = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs']

/** The file that calls `express()`: package.json's main first, then the usual names. */
export function findServerFile(cwd: string, main: string | undefined): string | undefined {
  const candidates = [
    // A built main (dist/index.js) is rewritten on each build: its source comes first.
    ...(main
      ? [main.replace(/^(\.\/)?(dist|build|lib)\//, '$1src/').replace(/\.js$/, '.ts'), main]
      : []),
    ...SERVER_FILES.flatMap((f) => SOURCE_EXTS.map((e) => `${f}.${e}`)),
  ]
  return candidates
    .map((f) => path.join(cwd, f))
    .find((p) => fs.existsSync(p) && fs.statSync(p).isFile() && /\bexpress\s*\(\s*\)/.test(read(p)))
}

/** TypeScript, ES modules or CommonJS, judged by the server file and package.json. */
export function moduleStyle(
  cwd: string,
  pkg: PackageJson,
  server: string | undefined,
): ModuleStyle {
  if (server ? /\.[mc]?ts$/.test(server) : fs.existsSync(path.join(cwd, 'tsconfig.json')))
    return 'ts'
  if (server?.endsWith('.mjs')) return 'esm'
  if (server?.endsWith('.cjs')) return 'cjs'
  return pkg.type === 'module' ? 'esm' : 'cjs'
}

function initExpress(step: Step, expressRange: string) {
  const { cwd, pkg, lines, last } = step
  const rel = (p: string) => path.relative(cwd, p)
  const server = findServerFile(cwd, pkg.main)
  const style = moduleStyle(cwd, pkg, server)
  lines.push(`Found Express ${expressRange}${server ? `, server in ${rel(server)}` : ''}`)
  addPackage(step)

  const dir = server
    ? path.dirname(server)
    : fs.existsSync(path.join(cwd, 'src'))
      ? path.join(cwd, 'src')
      : cwd
  // A file whose style differs from the package's "type" needs .cjs or .mjs, or Node loads it
  // the wrong way: CommonJS in a "type": "module" package, or ES modules in one without it.
  const isModulePkg = pkg.type === 'module'
  const jsExt =
    style === 'cjs' && isModulePkg ? 'cjs' : style === 'esm' && !isModulePkg ? 'mjs' : undefined
  const monitorPath = path.join(dir, style === 'ts' ? 'twoam.ts' : `twoam.${jsExt ?? 'js'}`)
  if (fs.existsSync(monitorPath)) lines.push(`${rel(monitorPath)} already exists, left as it is`)
  else {
    fs.writeFileSync(monitorPath, expressMonitorFile(style))
    lines.push(`Added ${rel(monitorPath)}`)
  }

  // ES modules in Node, and TypeScript set to nodenext, need the extension in the import.
  const tsconfig = read(path.join(cwd, 'tsconfig.json'))
  const withExt =
    style === 'esm' ||
    (style === 'ts' && /"module(Resolution)?"\s*:\s*"node(16|next)"/i.test(tsconfig))
  const from = `./twoam${jsExt ? `.${jsExt}` : withExt ? '.js' : ''}`
  const serverText = server ? read(server) : ''
  if (server && /\bapp\.use\(\s*twoam\s*\)/.test(serverText)) {
    lines.push(`${rel(server)} already uses twoam`)
  } else {
    // Editing the app's server file by guesswork could break it: say the two lines instead.
    last.push(
      `Add these two lines to ${server ? rel(server) : 'the file that calls express()'}:`,
      ...expressUseLines(style, from).map((l) => `    ${l}`),
    )
  }

  saveKey(step, '.env', ['.env', '.env*', '*.env'])
  if (!dep(pkg, 'dotenv'))
    lines.push(
      "Express doesn't read .env by itself: start with node --env-file=.env, or use dotenv",
    )
}
