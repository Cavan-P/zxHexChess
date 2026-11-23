// One round of "Ada teaches herself", unattended:
//   1. label positions with Ada's own search  (scripts/labelPositions.js, for --hours)
//   2. fit a new linear evaluation to those labels, starting from Ada's weights -> lab-only Ada Linear
//   3. play Ada Linear against Ada              (scripts/match.js)
// Nothing is promoted: read the summary at the end and decide.
//
//   caffeinate -i npm run iterate -- [--hours 14] [--games 100] [--seconds 0.5] [--ms 1000] [--lambda 0.3]
//
// Labels go to data/texel/labels-<Ada's version>.jsonl, so each new Ada gets a fresh file, and a
// stopped run resumes where it left off when started again. The whole log is also written to
// data/texel/iterate.log.
const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const { botVersion } = require('../src/ai/botVersion')

const args = process.argv.slice(2)
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback }
const hours = +opt('hours', 14)
const games = +opt('games', 100)
const seconds = +opt('seconds', 0.5)
const ms = +opt('ms', 1000)
const lambda = +opt('lambda', 0.3)

const DIR = path.join(__dirname, '../data/texel')
const labels = path.join(DIR, `labels-${botVersion('adaKessler')}.jsonl`)
const logFile = path.join(DIR, 'iterate.log')
const log = fs.createWriteStream(logFile, { flags: 'a' })
const say = line => { console.log(line); log.write(line + '\n') }

// Runs one script, showing its output and keeping a copy in the log. Resolves with everything it printed.
const run = (script, scriptArgs, env = {}) => new Promise((resolve, reject) => {
    say(`\n$ node scripts/${script} ${scriptArgs.join(' ')}`)
    const child = spawn(process.execPath, [path.join(__dirname, script), ...scriptArgs], {
        cwd: path.join(__dirname, '..'), env: { ...process.env, ...env }
    })
    let out = ''
    for(const stream of [child.stdout, child.stderr]) stream.on('data', d => { out += d; process.stdout.write(d); log.write(d) })
    // Ctrl-C reaches the child too (same process group); let it save, then stop here.
    child.on('close', code => code == 0 ? resolve(out) : reject(new Error(`${script} exited with code ${code}`)))
})

const main = async _ => {
    const t0 = Date.now()
    say(`\n===== iterate, ${new Date().toLocaleString()}: label ${hours} h -> tune -> ${games}-game match =====`)

    await run('labelPositions.js', ['--ms', ms, '--hours', hours].map(String), { TEXEL_LABELS: labels })
    const tune = await run('linearTune.js', ['--labels', '--lambda', String(lambda), '--from', 'adaKessler', '--epochs', '40', '--write'], { TEXEL_LABELS: labels })
    const match = await run('match.js', ['adaLinear', 'adaKessler', String(games), '--seconds', String(seconds)])

    const grab = (text, re) => text.match(re)?.[0] || '(not found)'
    say(`\n===== Summary (${((Date.now() - t0) / 3600000).toFixed(1)} h) =====`)
    say(`Labels: ${fs.readFileSync(labels, 'utf8').split('\n').filter(Boolean).length.toLocaleString()} in ${path.relative(process.cwd(), labels)}`)
    say(`Tune:   ${grab(tune, /Start: held-out[^\n]*/)}`)
    say(`        ${grab(tune, /Best held-out[^\n]*/)}`)
    say(`Match:  ${grab(match, /Ada Linear: [^\n]*/)}`)
    say(`        ${grab(match, /Elo difference[^\n]*/)}`)
    say(`        ${grab(match, /Verdict[^\n]*/)}`)
    say(`(Full log: ${path.relative(process.cwd(), logFile)})`)
    log.end()
}

main().catch(e => { say(`\nStopped: ${e.message}`); log.end(); process.exit(1) })
