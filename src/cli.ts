#!/usr/bin/env node
// twoam CLI. `npx twoam init` adds the Twoam monitor to a Next.js or Express app.
import { spawnSync } from 'node:child_process'
import readline from 'node:readline/promises'
import { init } from './init.js'

const lime = (s: string) => `\x1b[38;2;200;240;60m${s}\x1b[0m`
const red = (s: string) => `\x1b[31m${s}\x1b[0m`
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`

const [cmd, ...args] = process.argv.slice(2)

function valueOf(flag: string): string | undefined {
  const i = args.indexOf(flag)
  return i >= 0 ? args[i + 1] : undefined
}

/** The key the person pastes, or nothing if they press Enter or end the input. */
async function askKey(): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  const closed = new Promise<string>((resolve) => rl.once('close', () => resolve('')))
  const question = `  Paste your API key ${dim('(or press Enter to add it later)')}: `
  const key = await Promise.race([rl.question(question), closed])
  rl.close()
  return key.trim()
}

async function run(): Promise<void> {
  if (cmd !== 'init') {
    console.log(`
${lime('twoam')} · post-auth abuse defense

Usage:
  npx twoam init            add the monitor to this app
  npx twoam init --key KEY  same, with your API key

Without --key it uses TWOAM_API_KEY, or asks. No key yet? It says where to add it.
`)
    return
  }
  console.log(`\n${lime('twoam')} · setting up the monitor\n`)
  let key = valueOf('--key') || process.env['TWOAM_API_KEY'] || ''
  // A coding agent or a script has nobody to answer: carry on, and say where the key goes.
  if (!key && process.stdin.isTTY) key = await askKey()
  const result = init(process.cwd(), key, (command, commandArgs) => {
    console.log(`  ${dim(`$ ${command} ${commandArgs.join(' ')}`)}`)
    const r = spawnSync(command, commandArgs, {
      stdio: 'inherit',
      // Windows runs npm, pnpm and yarn through .cmd shims.
      shell: process.platform === 'win32',
    })
    if (r.error)
      console.log(`  ${red(`Couldn't start ${command}. Is it installed and on your PATH?`)}`)
    return r.status === 0
  })
  for (const line of result.lines) console.log(`  ${line}`)
  if (result.todo.length > 0) {
    console.log(`\n${red('Not finished.')} To finish setting up Twoam:\n`)
    for (const line of [...result.todo, ...result.last, ...result.addKey]) console.log(`  ${line}`)
    console.log('')
  }
  if (!result.ok) {
    process.exitCode = 1
    return
  }
  const steps = [result.last, result.addKey].filter((s) => s.length > 0)
  if (steps.length > 0) {
    const count = steps.length > 1 ? 'Two steps left.' : 'One step left.'
    console.log(`\n${lime(count)} Twoam sees nothing until you do this:`)
    for (const step of steps) console.log(`\n${step.map((line) => `  ${line}`).join('\n')}`)
  }
  console.log(`
${steps.length > 0 ? 'Then:' : `${lime('Done.')} Next:`}

  1. Add TWOAM_API_KEY to your host's environment variables (Vercel, Netlify…)
  2. Deploy
  3. See requests arrive at https://twoam.sh/dashboard/start
  4. Sign-ups through Clerk or Supabase never reach your app: connect them there too

  Twoam starts in Shadow mode: it watches and reports, and blocks nothing.
`)
}

await run()
