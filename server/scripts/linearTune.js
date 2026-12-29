// Gradient tuning for the linear evaluation (src/ai/linearEval.js): fits every feature weight -
// midgame and endgame - to the results of the games the positions came from
// (scripts/collectPositions.js). Each position's features are worked out once; after that one pass
// over 600k+ positions takes about a second, so hundreds of weights can be fitted together.
//
//   npm run linear-tune -- [--labels [--lambda 0.3]] [--no-base] [--from adaKessler] [--base adaKesslerV5] [--epochs 30] [--l2 1e-4] [--write]
//
//   --labels   fit to a blend of the game result and a deeper search's score (scripts/labelPositions.js)
//              instead of the result alone - a far less noisy signal. Only labelled positions are used.
//   --no-base  a standalone linear evaluation without the base feature: half the cost per position.
//   --from     start from a linear bot's weights (Ada's now: --from adaKessler); still saved as Ada Linear.
//
// How it works:
//   - Each recorded position is first "settled": a capture-only search plays out any pending
//     captures, and the quiet position it ends in is what gets learned from (standard Texel
//     practice - otherwise a piece about to be taken muddles every weight).
//   - The base bot's whole evaluation (Ada v5's classic one by default) is one feature, starting at weight 1, and
//     every other weight starts at 0 and is held near it (L2). So the tuner learns corrections on
//     top of an evaluation that already plays well, not an evaluation from scratch.
//   - It predicts each result as sigmoid(K * eval), with K fitted to the base evaluation so scores
//     stay in pawns, and minimises the log-loss with Adam. 10% of the positions (in blocks, so
//     whole games stay together) are held back; the weights with the best held-out error are kept.
//
// --write saves the result as "Ada Linear" (adaLinear, lab-only) for matches against Ada:
//   npm run match -- adaLinear adaKessler 40 --seconds 0.5
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads')

const DATA = process.env.TEXEL_DATA || path.join(__dirname, '../data/texel/positions.jsonl')
const BLOCK = 2000          // positions per train/validation block (~20 games)
const LN10_4 = Math.LN10 / 4

if(!isMainThread){
    // ---- Worker: settles and extracts one shard of the positions ----
    const { parseFen } = require('../src/game/moves')
    const { extractFeatures } = require('../src/ai/linearEval')
    const { evaluateWeighted, pseudoMoves, playOnCopy, kingAttacked } = require('../src/ai/engine')
    const { shard, shards, max, baseGenome } = workerData

    const VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0, P: 1, N: 3, B: 3, R: 5, Q: 9, K: 0 }
    const material = board => { let s = 0; for(const c of board) if(c.piece) s += c.color == 'white' ? VALUE[c.piece] : -VALUE[c.piece]; return s }
    // Capture-only alpha-beta on material; returns the quiet position at the end of the best line.
    const settle = (board, turn, alpha, beta, depth) => {
        const stand = turn == 'white' ? material(board) : -material(board)
        let best = { score: stand, board, turn }
        if(depth == 0 || stand >= beta) return best
        if(stand > alpha) alpha = stand
        const enemy = turn == 'white' ? 'black' : 'white'
        const caps = pseudoMoves(board, turn, null).filter(m => board[m.to].color == enemy && board[m.to].piece.toLowerCase() != 'k')
        caps.sort((a, b) => (VALUE[board[b.to].piece] * 10 - VALUE[board[b.from].piece]) - (VALUE[board[a.to].piece] * 10 - VALUE[board[a.from].piece]))
        for(const m of caps){
            const next = playOnCopy(board, m.from, m.to)
            if(kingAttacked(next, turn)) continue
            const r = settle(next, enemy, -beta, -alpha, depth - 1)
            if(-r.score > best.score){
                best = { score: -r.score, board: r.board, turn: r.turn }
                if(best.score > alpha) alpha = best.score
                if(alpha >= beta) break
            }
        }
        return best
    }

    const lines = fs.readFileSync(DATA, 'utf8').split('\n')
    const total = Math.min(max, lines.length)
    const out = { phase: [], result: [], isVal: [], len: [], idx: [], val: [], baseEval: [], line: [], moved: [] }
    let settledCount = 0
    for(let li = shard; li < total; li += shards){
        if(!lines[li]) continue
        const { fen, turn, r } = JSON.parse(lines[li])
        const board = parseFen(fen)
        const leaf = settle(board, turn, -Infinity, Infinity, 8)
        out.moved.push(leaf.board == board ? 0 : 1)
        const base = evaluateWeighted(leaf.board, 'white', null, baseGenome, leaf.turn)
        const f = extractFeatures(leaf.board, leaf.turn, base)
        out.phase.push(f.phase); out.result.push(r); out.isVal.push(Math.floor(li / BLOCK) % 10 == 7 ? 1 : 0)
        out.len.push(f.idx.length); out.idx.push(f.idx); out.val.push(f.val); out.baseEval.push(base); out.line.push(li)
    }
    const nnz = out.len.reduce((a, b) => a + b, 0)
    const idx = new Int16Array(nnz), val = new Float32Array(nnz)
    let o = 0
    for(let k = 0; k < out.idx.length; k++){ idx.set(out.idx[k], o); val.set(out.val[k], o); o += out.idx[k].length }
    const msg = {
        phase: Float32Array.from(out.phase), result: Float32Array.from(out.result), isVal: Uint8Array.from(out.isVal),
        len: Int32Array.from(out.len), idx, val, baseEval: Float32Array.from(out.baseEval), line: Int32Array.from(out.line), moved: Uint8Array.from(out.moved)
    }
    parentPort.postMessage(msg, [msg.phase.buffer, msg.result.buffer, msg.isVal.buffer, msg.len.buffer, idx.buffer, val.buffer, msg.baseEval.buffer, msg.line.buffer, msg.moved.buffer])
    return
}

const { FEATURE_NAMES, NUM_FEATURES: NB, linearFromGenome } = require('../src/ai/linearEval')
const { readEvolvedBot, materializeGenome } = require('../src/ai/evolve')

const args = process.argv.slice(2)
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback }
const max = +opt('max', 5e6)
const epochs = +opt('epochs', 30)
const lr0 = +opt('lr', 0.01)
const l2 = +opt('l2', 1e-4)
const batchSize = +opt('batch', 4096)
const write = args.includes('--write')
const LABELS = process.env.TEXEL_LABELS || path.join(__dirname, '../data/texel/labels.jsonl')
const useLabels = args.includes('--labels')
const lambda = +opt('lambda', 0.3)          // with --labels: weight of the game result vs the search's score
let noBase = args.includes('--no-base')

const main = async _ => {
const fromId = opt('from', null)
const from = fromId ? readEvolvedBot(fromId) : null
if(fromId && !from?.genome.linear) throw new Error(`${fromId} isn't a bot with a linear evaluation`)
// A standalone linear bot (no base inside) is continued as standalone; the classic base genome is
// then only the yardstick K is fitted to and the error is compared against.
if(from && !from.genome.base) noBase = true
const baseId = opt('base', 'adaKesslerV5')     // Ada's last classic (hand-built) evaluation
const baseGenome = from?.genome.base || readEvolvedBot(baseId)?.genome
if(!baseGenome) throw new Error(`No base evaluation: ${baseId} isn't a trained bot`)
if(baseGenome.linear) throw new Error('The base evaluation must be a classic genome, not a linear one')

// ---- Load, settle and extract (in parallel) ----
const t0 = Date.now()
const shards = Math.max(1, Math.min(10, os.cpus().length - 1))
const parts = await Promise.all(Array.from({ length: shards }, (_, shard) => new Promise((res, rej) => {
    const w = new Worker(__filename, { workerData: { shard, shards, max, baseGenome } })
    w.once('message', res)
    w.once('error', rej)
})))
const n = parts.reduce((a, p) => a + p.phase.length, 0)
const nnz = parts.reduce((a, p) => a + p.idx.length, 0)
const idx = new Int16Array(nnz), val = new Float32Array(nnz)
const start = new Int32Array(n + 1), phase = new Float32Array(n), result = new Float32Array(n), isVal = new Uint8Array(n), baseEval = new Float32Array(n), line = new Int32Array(n), moved = new Uint8Array(n)
{
    let i = 0, o = 0
    for(const p of parts){
        phase.set(p.phase, i); result.set(p.result, i); isVal.set(p.isVal, i); baseEval.set(p.baseEval, i); line.set(p.line, i); moved.set(p.moved, i)
        idx.set(p.idx, o); val.set(p.val, o)
        for(let k = 0; k < p.len.length; k++){ start[i + k] = o; o += p.len[k] }
        i += p.len.length
    }
    start[n] = o
}
// With --labels, only positions the labeller has scored are used - and not ones settling changed:
// their label is about the position before the captures, not the one the features come from.
const label = new Float32Array(n).fill(NaN)
if(useLabels){
    if(!fs.existsSync(LABELS)) throw new Error(`No labels yet - run "npm run label" first (${LABELS})`)
    const byLine = new Map()
    for(const l of fs.readFileSync(LABELS, 'utf8').split('\n')) if(l){ try { const o = JSON.parse(l); byLine.set(o.i, o.s) } catch(e){} }
    for(let i = 0; i < n; i++){ const v = byLine.get(line[i]); if(v != null && !moved[i]) label[i] = v }
}
const trainIds = [], valIds = []
for(let i = 0; i < n; i++) if(!useLabels || !isNaN(label[i])) (isVal[i] ? valIds : trainIds).push(i)
if(useLabels) console.log(`Using the ${(trainIds.length + valIds.length).toLocaleString()} labelled positions; target = ${lambda} x game result + ${1 - lambda} x search score`)
console.log(`${n.toLocaleString()} positions (${trainIds.length.toLocaleString()} train / ${valIds.length.toLocaleString()} held out), ${NB} features x 2 phases, settled and extracted in ${((Date.now() - t0) / 1000).toFixed(0)}s on ${shards} threads`)

// ---- Model ----
const theta = new Float64Array(2 * NB)          // [mid0, end0, mid1, end1, ...]
// --no-base: a standalone linear evaluation (no base feature, so it costs half as much to run),
// starting from the base genome's material values.
const init = from ? from.genome.linear : noBase ? linearFromGenome(baseGenome) : { base: [1, 1] }
if(from) console.log(`Starting from ${from.name}'s weights`)
FEATURE_NAMES.forEach((name, i) => { if(init[name]){ theta[2 * i] = init[name][0]; theta[2 * i + 1] = init[name][1] } })
if(noBase){ const b = FEATURE_NAMES.indexOf('base'); theta[2 * b] = theta[2 * b + 1] = 0 }
const frozen = FEATURE_NAMES.map(name => noBase && name == 'base')
const unregularized = FEATURE_NAMES.map(name => name == 'base' || (noBase && name.startsWith('mat.')))

const scoreOf = (i, th) => {
    const p = phase[i], q = 1 - p
    let s = 0
    for(let k = start[i], e = start[i + 1]; k < e; k++){ const f = idx[k] << 1; s += val[k] * (p * th[f] + q * th[f + 1]) }
    return s
}
const sigmoid = (s, K) => 1 / (1 + Math.exp(-K * LN10_4 * s))

const errors = (ids, K, evalOf) => {
    let mse = 0, ll = 0
    for(const i of ids){
        const p = Math.min(1 - 1e-7, Math.max(1e-7, sigmoid(evalOf(i), K))), r = result[i]
        mse += (p - r) ** 2
        ll -= r * Math.log(p) + (1 - r) * Math.log(1 - p)
    }
    return { mse: mse / ids.length, ll: ll / ids.length }
}
const fitK = (ids, evalOf) => {
    let lo = 0.05, hi = 5
    for(let it = 0; it < 40; it++){
        const m1 = lo + (hi - lo) / 3, m2 = hi - (hi - lo) / 3
        if(errors(ids, m1, evalOf).mse < errors(ids, m2, evalOf).mse) hi = m2; else lo = m1
    }
    return (lo + hi) / 2
}

{
    const Kb = fitK(valIds, i => baseEval[i])
    const e = errors(valIds, Kb, i => baseEval[i])
    console.log(`The base evaluation alone on the held-out positions: mse ${e.mse.toFixed(5)}, log-loss ${e.ll.toFixed(5)} (K ${Kb.toFixed(3)})`)
}
// K comes from the base evaluation, so scores - and search labels - are read on one scale.
const K = fitK(trainIds, i => baseEval[i])
// The target each position is fitted to: the game result, or with --labels a blend with the search's verdict.
if(useLabels) for(const ids of [trainIds, valIds]) for(const i of ids) result[i] = lambda * result[i] + (1 - lambda) * sigmoid(label[i], K)
const fmt = e => `mse ${e.mse.toFixed(5)}, log-loss ${e.ll.toFixed(5)}`
const startErr = errors(valIds, K, i => scoreOf(i, theta))
console.log(`K = ${K.toFixed(3)}. Start: held-out ${fmt(startErr)}\n`)

// ---- Adam ----
const grad = new Float64Array(2 * NB), m1 = new Float64Array(2 * NB), m2 = new Float64Array(2 * NB)
const B1 = 0.9, B2 = 0.999, EPS = 1e-8
let step = 0, best = startErr.ll, bestTheta = theta.slice(), bestEpoch = 0     // epoch 0 = the starting weights
const order = Int32Array.from(trainIds)
const totalSteps = epochs * Math.ceil(order.length / batchSize)
for(let epoch = 1; epoch <= epochs; epoch++){
    for(let i = order.length - 1; i > 0; i--){ const j = Math.floor(Math.random() * (i + 1)); const t = order[i]; order[i] = order[j]; order[j] = t }
    for(let b0 = 0; b0 < order.length; b0 += batchSize){
        const b1 = Math.min(order.length, b0 + batchSize)
        grad.fill(0)
        for(let b = b0; b < b1; b++){
            const i = order[b]
            const g = K * LN10_4 * (sigmoid(scoreOf(i, theta), K) - result[i])
            const p = phase[i], q = 1 - p
            for(let k = start[i], e = start[i + 1]; k < e; k++){ const f = idx[k] << 1, gv = g * val[k]; grad[f] += gv * p; grad[f + 1] += gv * q }
        }
        const scale = 1 / (b1 - b0)
        step++
        const lr = lr0 * 0.5 * (1 + Math.cos(Math.PI * Math.min(1, step / totalSteps)))
        for(let j = 0; j < theta.length; j++){
            if(frozen[j >> 1]) continue
            const g = grad[j] * scale + (unregularized[j >> 1] ? 0 : 2 * l2 * theta[j])
            m1[j] = B1 * m1[j] + (1 - B1) * g
            m2[j] = B2 * m2[j] + (1 - B2) * g * g
            const mh = m1[j] / (1 - B1 ** step), vh = m2[j] / (1 - B2 ** step)
            theta[j] -= lr * mh / (Math.sqrt(vh) + EPS)
        }
    }
    const v = errors(valIds, K, i => scoreOf(i, theta))
    const mark = v.ll < best ? ' *' : ''
    if(v.ll < best){ best = v.ll; bestTheta = theta.slice(); bestEpoch = epoch }
    console.log(`epoch ${String(epoch).padStart(3)}: held-out ${fmt(v)}${mark}`)
}

theta.set(bestTheta)
console.log(`\nBest held-out log-loss ${best.toFixed(5)} (epoch ${bestEpoch}); train ${fmt(errors(trainIds, K, i => scoreOf(i, theta)))}`)

// ---- Report ----
const linear = {}
FEATURE_NAMES.forEach((name, i) => {
    const mid = +theta[2 * i].toFixed(4), end = +theta[2 * i + 1].toFixed(4)
    if(mid || end) linear[name] = [mid, end]
})
const show = prefix => FEATURE_NAMES.filter(nm => nm.startsWith(prefix) && !nm.startsWith('pst.')).forEach(nm => {
    const [mid, end] = linear[nm] || [0, 0]
    console.log(`  ${nm.padEnd(22)} ${mid.toFixed(3).padStart(8)} ${end.toFixed(3).padStart(8)}`)
})
console.log(`\n  ${'feature'.padEnd(22)} ${'mid'.padStart(8)} ${'end'.padStart(8)}`)
show('')
for(const p of ['p', 'n', 'b', 'r', 'q', 'k']){
    const vals = FEATURE_NAMES.map((nm, i) => nm.startsWith(`pst.${p}.`) ? theta[2 * i] : null).filter(v => v != null)
    console.log(`  pst.${p}: midgame range ${Math.min(...vals).toFixed(2)} .. ${Math.max(...vals).toFixed(2)}`)
}

const outFile = path.join(__dirname, '../data/texel/linearWeights.json')
fs.writeFileSync(outFile, JSON.stringify({ K, heldOutLogLoss: best, positions: n, linear }, null, 1))
console.log(`\nWeights written to ${path.relative(process.cwd(), outFile)}`)

if(write){
    const created = materializeGenome(noBase ? { linear } : { base: baseGenome, linear }, {
        continueFrom: { id: 'adaLinear', name: 'Ada Linear', labOnly: true, generations: 0 },
        populationSize: 0, playDepth: (from || baseBot).playDepth, playMs: (from || baseBot).playMs
    })
    console.log(`Saved as ${created.name} (${path.relative(process.cwd(), created.filePath)}). Measure it: npm run match -- adaLinear adaKessler 40 --seconds 0.5`)
}
else console.log('(Add --write to save it as the lab-only bot Ada Linear.)')
process.exit(0)
}

main().catch(e => { console.error(e.stack || e.message); process.exit(1) })
