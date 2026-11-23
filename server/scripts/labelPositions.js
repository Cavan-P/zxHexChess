// Labels training positions with a deeper search's opinion, for scripts/linearTune.js ("distillation").
//
// A game result says who won 60-100 moves later, after plenty of mistakes - fine for material, too
// noisy for positional details. A search score is about the position itself: the tuner can then
// learn "what a deeper search would think here" (blended with the game result, see --lambda there).
//
//   npm run label -- [--ms 1000] [--depth 20] [--bot adaKessler] [--threads N] [--hours H]
//
// Each position in data/texel/positions.jsonl gets searched for --ms milliseconds (or to --depth,
// whichever comes first) by the bot's evaluation and Ada's full search, and one line goes to
// data/texel/labels.jsonl:  { i: <line in positions.jsonl>, s: <score in pawns, White's view>, d: <depth> }
//
// Positions are visited in a fixed shuffled order, so stopping early still leaves a sample spread
// across all the games. It saves as it goes and picks up where it left off: just Ctrl-C when you
// need the machine back, and run it again later. Rough speed: (threads) positions per second at 1000 ms.
// --hours stops it cleanly after that long (used by scripts/iterate.js to chain the next steps).
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads')

const DATA = process.env.TEXEL_DATA || path.join(__dirname, '../data/texel/positions.jsonl')
const OUT = process.env.TEXEL_LABELS || path.join(__dirname, '../data/texel/labels.jsonl')
const CLAMP = 30        // pawns: mates and crushing scores all mean "won"

if(!isMainThread){
    const { parseFen } = require('../src/game/moves')
    const { iterativeDeepening, evaluateWeighted, DEFAULT_STRONG_FEATURES } = require('../src/ai/engine')
    const { genome, ms, depth } = workerData
    const evaluate = (board, color, ep, toMove) => evaluateWeighted(board, color, ep, genome, toMove)
    parentPort.on('message', ({ i, fen, turn }) => {
        const info = {}
        iterativeDeepening(parseFen(fen), turn, null, depth, ms, evaluate, null, [], true, 0,
            { extendChecks: true, prune: 'lmr', features: DEFAULT_STRONG_FEATURES, info })
        const score = info.score == null ? null : Math.max(-CLAMP, Math.min(CLAMP, info.score)) * (turn == 'white' ? 1 : -1)
        parentPort.postMessage({ i, s: score == null ? null : +score.toFixed(3), d: info.depth || 0 })
    })
    return
}

const { readEvolvedBot } = require('../src/ai/evolve')
const args = process.argv.slice(2)
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback }
const ms = +opt('ms', 1000)
const depth = +opt('depth', 20)
const botId = opt('bot', 'adaKessler')
const threads = +opt('threads', Math.max(1, os.cpus().length - 1))
const hours = +opt('hours', 0)

const bot = readEvolvedBot(botId)
if(!bot) { console.error(`${botId} isn't a trained bot`); process.exit(1) }

const lines = fs.readFileSync(DATA, 'utf8').split('\n')
const done = new Set()
if(fs.existsSync(OUT)){
    for(const l of fs.readFileSync(OUT, 'utf8').split('\n')) if(l) try { done.add(JSON.parse(l).i) } catch(e){}
}

// A fixed shuffle (seeded), so every run visits positions in the same spread-out order.
let seed = 12345
const rand = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
const order = []
for(let i = 0; i < lines.length; i++) if(lines[i]) order.push(i)
for(let k = order.length - 1; k > 0; k--){ const j = Math.floor(rand() * (k + 1)); [order[k], order[j]] = [order[j], order[k]] }
const todo = order.filter(i => !done.has(i))

console.log(`Labelling with ${bot.name}'s evaluation: ${ms} ms per position (max depth ${depth}), ${threads} threads`)
console.log(`${done.size.toLocaleString()} of ${order.length.toLocaleString()} already labelled, ${todo.length.toLocaleString()} to go -> ${path.relative(process.cwd(), OUT)}`)
console.log('Ctrl-C any time; run again to continue.\n')

const out = fs.openSync(OUT, 'a')
let next = 0, finished = 0, depthSum = 0, buffer = []
const started = Date.now()
const deadline = hours > 0 ? started + hours * 3600000 : Infinity
const flush = _ => { if(buffer.length){ fs.writeSync(out, buffer.join('\n') + '\n'); buffer = [] } }
process.on('SIGINT', _ => { flush(); console.log(`\nStopped. ${(done.size + finished).toLocaleString()} labelled in total.`); process.exit(0) })

const workers = []
const feed = w => {
    if(next >= todo.length || Date.now() > deadline){ w.terminate(); return }
    const i = todo[next++]
    const { fen, turn } = JSON.parse(lines[i])
    w.postMessage({ i, fen, turn })
}
for(let t = 0; t < Math.min(threads, todo.length); t++){
    const w = new Worker(__filename, { workerData: { genome: bot.genome, ms, depth } })
    w.on('message', r => {
        if(r.s != null){ buffer.push(JSON.stringify(r)); finished++; depthSum += r.d }
        if(buffer.length >= 50) flush()
        if(finished && finished % 500 == 0){
            const rate = finished / ((Date.now() - started) / 3600000)
            const left = (todo.length - finished) / rate
            console.log(`${(done.size + finished).toLocaleString()} labelled · ~${Math.round(rate).toLocaleString()}/h · avg depth ${(depthSum / finished).toFixed(1)} · ~${left.toFixed(1)} h for the rest`)
        }
        feed(w)
    })
    w.on('exit', _ => { workers.splice(workers.indexOf(w), 1); if(!workers.length){ flush(); console.log(`\nDone: ${(done.size + finished).toLocaleString()} labelled.`) } })
    workers.push(w)
    feed(w)
}
