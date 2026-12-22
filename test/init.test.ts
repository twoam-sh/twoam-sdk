import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { entryName, hasMonitorPackage, init, installCommand } from '../src/init.js'
import { entryFile, expressMonitorFile, monitorFile } from '../src/templates.js'
import { VERSION } from '../src/version.js'

// Built at run time so the repo holds nothing shaped like a real key.
const KEY = ['tw', 'test', 'a1B2'.repeat(6)].join('_')
const ok = () => true

let dir: string
const file = (p: string) => fs.readFileSync(path.join(dir, p), 'utf8')
const exists = (p: string) => fs.existsSync(path.join(dir, p))
function app(next: string | undefined, files: Record<string, string> = {}) {
  const deps = next ? { next } : {}
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: deps }))
  for (const [p, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true })
    fs.writeFileSync(path.join(dir, p), body)
  }
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twoam-init-'))
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('entryName', () => {
  it('uses proxy for Next.js 16 and later, middleware before', () => {
    expect(entryName('^16.5.3')).toBe('proxy')
    expect(entryName('17.0.0')).toBe('proxy')
    expect(entryName('latest')).toBe('proxy')
    expect(entryName('~15.5.2')).toBe('middleware')
    expect(entryName('14')).toBe('middleware')
  })
})

describe('init', () => {
  it('adds the monitor and proxy.ts to a Next.js 16 TypeScript app', () => {
    app('^16.5.3', { 'tsconfig.json': '{}', 'src/app/page.tsx': '' })
    const r = init(dir, KEY, ok)
    expect(r.ok).toBe(true)
    expect(file('src/twoam.ts')).toContain('export const twoamMonitor = createMonitor')
    expect(file('src/proxy.ts')).toContain('export function proxy(')
    expect(exists('src/middleware.ts')).toBe(false)
    expect(file('.env.local')).toBe(`TWOAM_API_KEY=${KEY}\n`)
    expect(file('.gitignore')).toContain('.env.local')
    expect(r.lines.join('\n')).not.toContain(KEY)
  })

  it('writes middleware.js for an older JavaScript app', () => {
    app('15.5.0')
    expect(init(dir, KEY, ok).ok).toBe(true)
    expect(file('middleware.js')).toContain('export function middleware(')
    expect(file('twoam.js')).not.toMatch(/: string|NextRequest/)
  })

  it("doesn't ask for a line the app's proxy already has", () => {
    app('^16.0.0', { 'proxy.ts': 'export function proxy(r, e) { twoamMonitor(r, e) }' })
    const r = init(dir, KEY, ok)
    expect(r.lines).toContain('proxy.ts already calls twoamMonitor')
    expect(r.last).toEqual([])
  })

  it("wraps Clerk's middleware, which has no function to add a line to", () => {
    const clerk =
      "import { clerkMiddleware } from '@clerk/nextjs/server'\nexport default clerkMiddleware()\n"
    app('^16.0.0', { 'proxy.ts': clerk, 'tsconfig.json': '{}' })
    const r = init(dir, KEY, ok)
    const last = r.last.join('\n')
    expect(last).toContain('to "const clerk = clerkMiddleware("')
    expect(last).toContain('return clerk(request, event)')
    expect(last).toContain('event: NextFetchEvent')
    expect(file('proxy.ts')).toBe(clerk)
    // Everything else worked, so it is a step left, not a failure.
    expect(r.ok).toBe(true)
    app('^16.0.0', { 'proxy.js': clerk })
    fs.rmSync(path.join(dir, 'proxy.ts'))
    fs.rmSync(path.join(dir, 'tsconfig.json'))
    expect(init(dir, KEY, ok).last.join('\n')).not.toContain('NextFetchEvent')
  })

  it('never overwrites an existing proxy, key or ignore rule', () => {
    app('^16.0.0', {
      'proxy.ts': 'mine',
      '.env.local': 'TWOAM_API_KEY=old\n',
      '.gitignore': '.env*\n',
      'tsconfig.json': '{}',
    })
    const r = init(dir, KEY, ok)
    expect(r.ok).toBe(true)
    expect(file('proxy.ts')).toBe('mine')
    expect(file('.env.local')).toBe('TWOAM_API_KEY=old\n')
    expect(file('.gitignore')).toBe('.env*\n')
    expect(r.last.join('\n')).toContain('twoamMonitor(request, event)')
  })

  it('sets everything else up without a key, and says where the key goes', () => {
    app('^16.0.0', { '.env.local': 'OTHER=1\nTWOAM_API_KEY=\n' })
    const r = init(dir, '', ok)
    expect(r.ok).toBe(true)
    expect(exists('twoam.js') && exists('proxy.js')).toBe(true)
    expect(r.last).toEqual([])
    expect(r.addKey.join('\n')).toContain('Add your key to .env.local')
    expect(file('.env.local')).toBe('OTHER=1\nTWOAM_API_KEY=\n')
    expect(file('.gitignore')).toContain('.env.local')
    // Running it again with the key finishes the job.
    const again = init(dir, KEY, ok)
    expect(again.addKey).toEqual([])
    expect(file('.env.local')).toContain(`TWOAM_API_KEY=${KEY}\n`)
    expect(init(dir, '', ok).addKey).toEqual([])
  })

  it('stops before writing anything for a non-Next.js app or a bad key', () => {
    app(undefined)
    expect(init(dir, KEY).ok).toBe(false)
    app('^16.0.0')
    expect(init(dir, 'sk_live_nope').ok).toBe(false)
    expect(fs.readdirSync(dir)).toEqual(['package.json'])
  })
})

describe('the twoam dependency', () => {
  it("uses the app's package manager, pinned to this major version", () => {
    expect(VERSION).toBe(
      (
        JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
          version: string
        }
      ).version,
    )
    expect(installCommand(dir)).toEqual(['npm', ['install', `twoam@^${VERSION}`]])
    fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), '')
    expect(installCommand(dir)[0]).toBe('pnpm')
  })

  it('installs it once, or says how when it could not', () => {
    app('^16.0.0')
    const runs: string[] = []
    const ok = init(dir, KEY, (c, a) => (runs.push([c, ...a].join(' ')), true))
    expect(runs).toEqual([`npm install twoam@^${VERSION}`])
    expect(ok.lines).toContain(`Ran npm install twoam@^${VERSION}`)
    // A failed install is not a success: init says what's left and reports not ok.
    const failed = init(dir, KEY, () => false)
    expect(failed.ok).toBe(false)
    expect(failed.todo).toEqual([`Run npm install twoam@^${VERSION}`])
    expect(ok.ok).toBe(true)
    expect(ok.todo).toEqual([])
    app('^16.0.0')
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ dependencies: { next: '^16.0.0', twoam: '^0.3.0' } }),
    )
    runs.length = 0
    init(dir, KEY, (c) => (runs.push(c), true))
    expect(runs).toEqual([])
  })

  it('upgrades a twoam dependency too old to have the monitor', () => {
    expect(hasMonitorPackage('^0.2.0')).toBe(false)
    expect(hasMonitorPackage('0.1.0')).toBe(false)
    expect(hasMonitorPackage('^0.3.0')).toBe(true)
    expect(hasMonitorPackage('~1.2.0')).toBe(true)
    expect(hasMonitorPackage('latest')).toBe(true)
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ dependencies: { next: '^16.0.0', twoam: '^0.2.0' } }),
    )
    const runs: string[] = []
    init(dir, KEY, (c, a) => (runs.push([c, ...a].join(' ')), true))
    expect(runs).toEqual([`npm install twoam@^${VERSION}`])
  })

  it('switches an old copied monitor to the package, unless userIdOf was filled in', () => {
    const old = (body: string) =>
      `// Added by \`npx twoam init\`. Twoam watches traffic to your app for abuse.\nfunction userIdOf(_request: NextRequest): string | undefined {\n  ${body}\n}\nexport function twoamMonitor() { fetch('x') }\n`
    app('^16.0.0', { 'tsconfig.json': '{}', 'twoam.ts': old('return undefined') })
    // Not while the package is missing: the new file would import nothing.
    const stuck = init(dir, KEY, () => false)
    expect(stuck.ok).toBe(false)
    expect(stuck.todo).toEqual([
      `Run npm install twoam@^${VERSION}`,
      'Then run npx twoam@latest init again to switch twoam.ts to the package',
    ])
    expect(file('twoam.ts')).toBe(old('return undefined'))
    expect(init(dir, KEY, () => true).lines.join('\n')).toContain('Updated twoam.ts')
    expect(file('twoam.ts')).toBe(monitorFile(true))
    app('^16.0.0', { 'twoam.ts': old('return session.user.id') })
    const custom = init(dir, KEY, () => true)
    expect(custom.lines.join('\n')).toContain('left alone')
    expect(custom.ok).toBe(false)
    expect(custom.todo.join('\n')).toContain("import { createMonitor } from 'twoam/next'")
    expect(file('twoam.ts')).toContain('session.user.id')
    app('^16.0.0', { 'twoam.ts': 'my own file' })
    init(dir, KEY)
    expect(file('twoam.ts')).toBe('my own file')
  })
})

describe('templates', () => {
  // Syntax check only: the files must parse as written, in both languages.
  const parses = (source: string, name: string) =>
    ts.transpileModule(source, { fileName: name, reportDiagnostics: true }).diagnostics ?? []

  it('parse as TypeScript and JavaScript', () => {
    expect(parses(monitorFile(true), 'twoam.ts')).toEqual([])
    expect(parses(monitorFile(false), 'twoam.js')).toEqual([])
    expect(parses(entryFile(true, 'proxy'), 'proxy.ts')).toEqual([])
    expect(parses(entryFile(false, 'middleware'), 'middleware.js')).toEqual([])
    expect(parses(expressMonitorFile('ts'), 'twoam.ts')).toEqual([])
    expect(parses(expressMonitorFile('esm'), 'twoam.js')).toEqual([])
    expect(parses(expressMonitorFile('cjs'), 'twoam.js')).toEqual([])
  })

  it('hold only settings: the monitor comes from the package', () => {
    expect(monitorFile(true)).toContain("from 'twoam/next'")
    expect(monitorFile(false)).not.toMatch(/fetch\(|NextRequest/)
  })
})

describe('init for Express', () => {
  function expressApp(files: Record<string, string>, extra: Record<string, unknown> = {}) {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ dependencies: { express: '^5.1.0' }, ...extra }),
    )
    for (const [p, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true })
      fs.writeFileSync(path.join(dir, p), body)
    }
  }
  const server = "import express from 'express'\nconst app = express()\napp.listen(3000)\n"

  it('adds twoam.ts next to the TypeScript server and says the two lines to add', () => {
    expressApp({ 'tsconfig.json': '{}', 'src/index.ts': server })
    const r = init(dir, KEY, ok)
    expect(r.ok).toBe(true)
    expect(r.lines[0]).toBe('Found Express ^5.1.0, server in src/index.ts')
    expect(file('src/twoam.ts')).toBe(expressMonitorFile('ts'))
    expect(r.last).toContain("    import { twoam } from './twoam'")
    expect(r.last.join('\n')).toContain('app.use(twoam)')
    expect(file('src/index.ts')).toBe(server)
    expect(file('.env')).toBe(`TWOAM_API_KEY=${KEY}\n`)
    expect(file('.gitignore')).toContain('.env')
    expect(r.lines.join('\n')).toContain('--env-file=.env')
    expect(r.lines.join('\n')).not.toContain(KEY)
  })

  it('writes CommonJS or ES modules to match the app, with .js imports for ESM', () => {
    expressApp({ 'server.js': "const app = require('express')()\n" })
    expect(init(dir, KEY, ok).ok).toBe(true)
    // `require('express')()` doesn't match, so it falls back to the root.
    expect(file('twoam.js')).toContain("require('twoam/express')")
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir)
    expressApp({ 'app.js': server, '.gitignore': '.env\n' }, { type: 'module' })
    const r = init(dir, KEY, ok)
    expect(file('twoam.js')).toContain("import { createMiddleware } from 'twoam/express'")
    expect(r.last).toContain("    import { twoam } from './twoam.js'")
    expect(file('.gitignore')).toBe('.env\n')
  })

  it('writes .cjs or .mjs when the style differs from the package, and prefers source to dist', () => {
    expressApp(
      { 'app.cjs': "const express = require('express')\nconst app = express()\n" },
      { type: 'module' },
    )
    const r = init(dir, KEY, ok)
    expect(file('twoam.cjs')).toContain("require('twoam/express')")
    expect(r.last).toContain("    const { twoam } = require('./twoam.cjs')")
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir)
    expressApp({ 'app.mjs': server })
    const m = init(dir, KEY, ok)
    expect(file('twoam.mjs')).toContain("import { createMiddleware } from 'twoam/express'")
    expect(m.last).toContain("    import { twoam } from './twoam.mjs'")
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir)
    expressApp(
      { 'tsconfig.json': '{}', 'src/index.ts': server, 'dist/index.js': server },
      { main: 'dist/index.js' },
    )
    expect(init(dir, KEY, ok).lines[0]).toBe('Found Express ^5.1.0, server in src/index.ts')
    expect(exists('src/twoam.ts')).toBe(true)
    expect(exists('dist/twoam.js')).toBe(false)
  })

  it("doesn't ask for lines the server already has, and needs twoam 0.4 or later", () => {
    expressApp({
      'index.js': `${server}const { twoam } = require('./twoam')\napp.use(twoam)\n`,
      'twoam.js': 'mine',
    })
    const r = init(dir, KEY, ok)
    expect(r.lines).toContain('index.js already uses twoam')
    expect(r.lines).toContain('twoam.js already exists, left as it is')
    expect(file('twoam.js')).toBe('mine')
    expect(hasMonitorPackage('^0.3.1', 'express')).toBe(false)
    expect(hasMonitorPackage('^0.4.0', 'express')).toBe(true)
  })

  it('prefers Next.js when an app has both', () => {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ dependencies: { next: '^16.0.0', express: '^5.0.0' } }),
    )
    expect(init(dir, KEY, ok).lines[0]).toBe('Found Next.js ^16.0.0')
  })
})
