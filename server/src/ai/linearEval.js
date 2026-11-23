// A "linear" evaluation: the score is a weighted sum of features, every weight tapered between a
// midgame and an endgame value. Because the score is linear in its weights, a gradient tuner
// (scripts/linearTune.js) can fit hundreds of them at once against game results - far more than
// evolution or one-knob-at-a-time Texel tuning can handle.
//
// A bot uses it by giving evaluateWeighted a genome of the form { linear: { "<feature>": [mid, end], ... } },
// optionally with `base: <another genome>` whose score becomes the feature "base".
// Features missing from the genome count as 0, so new features can be added without breaking old
// genomes. Changing what an existing feature measures changes those bots: bump ENGINE_VERSION.
//
// Features are counted White minus Black. Black's pieces are read on the board turned 180 degrees
// (every coordinate negated - the same view pawnRank uses), and the piece-square tables are also
// mirrored left/right, so each table has one entry per pair of mirror-image cells.
const { parseFen, coordToIndex } = require('../game/moves')
const { rookRays, bishopRays, knightJumps, kingSteps, pawnCaptures, pawnForward } = require('./fastMoves')

const NUM = 91, CENTER = 5
const cellCoords = parseFen('9'.repeat(10) + '1').map(c => c.coords)
const NEG = cellCoords.map(([q, r, s]) => coordToIndex(-q, -r, -s))
const MIRROR = cellCoords.map(([q, r, s]) => coordToIndex(-q, -s, -r))     // left/right; keeps pawn direction
const distFromCenter = ([q, r, s]) => Math.max(Math.abs(q), Math.abs(r), Math.abs(s))
const HEX_DIST = new Uint8Array(NUM * NUM)
for(let i = 0; i < NUM; i++) for(let j = 0; j < NUM; j++){
    const a = cellCoords[i], b = cellCoords[j]
    HEX_DIST[i * NUM + j] = distFromCenter([a[0] - b[0], a[1] - b[1], a[2] - b[2]])
}
const EDGE_DIST = cellCoords.map(distFromCenter)
const CORNERS = [[5, -5, 0], [5, 0, -5], [0, 5, -5], [-5, 5, 0], [-5, 0, 5], [0, -5, 5]].map(([q, r, s]) => coordToIndex(q, r, s))
const CORNER_DIST = cellCoords.map((_, i) => Math.min(...CORNERS.map(c => HEX_DIST[i * NUM + c])))

// Piece-square classes: one per pair of left/right mirror cells, from White's side.
const classOfCell = new Int16Array(NUM)
{
    const ids = new Map()
    for(let i = 0; i < NUM; i++){
        const canon = Math.min(i, MIRROR[i])
        if(!ids.has(canon)) ids.set(canon, ids.size)
        classOfCell[i] = ids.get(canon)
    }
}
const NC = Math.max(...classOfCell) + 1
const PST_CLASS = [null, classOfCell, Int16Array.from(NEG, j => classOfCell[j])]   // by colour code

const pawnRank = ([q, r], white) => white ? 6 - r - Math.max(0, q) : 6 + r - Math.max(0, -q)
const RANK = [null, cellCoords.map(xy => pawnRank(xy, true)), cellCoords.map(xy => pawnRank(xy, false))]
const FILE = cellCoords.map(([q]) => q + CENTER)
const TONE = cellCoords.map(([q, r]) => (((q - r) % 3) + 3) % 3)
const COL = [null, 'white', 'black']

// Pawn tables (same definitions as the extended terms in engine.js).
const forwardRay = [null], passedStoppers = [null], outpostStoppers = [null], shieldCells = [null]
for(const code of [1, 2]){
    const c = COL[code]
    const fwd = [...Array(NUM).keys()].map(i => { const out = []; for(let j = pawnForward[c][i]; j >= 0; j = pawnForward[c][j]) out.push(j); return out })
    forwardRay.push(fwd)
    passedStoppers.push([...Array(NUM).keys()].map(i => {
        const set = new Set(fwd[i])
        for(const f of [i, ...fwd[i]]) for(const e of pawnCaptures[c][f]){ set.add(e); fwd[e].forEach(x => set.add(x)) }
        return [...set]
    }))
    outpostStoppers.push([...Array(NUM).keys()].map(i => {
        const set = new Set()
        for(const e of pawnCaptures[c][i]){ set.add(e); fwd[e].forEach(x => set.add(x)) }
        return [...set]
    }))
    shieldCells.push([...Array(NUM).keys()].map(i => [pawnForward[c][i], ...pawnCaptures[c][i]].filter(j => j >= 0)))
}
const PAWN_CAPS = [null, pawnCaptures.white, pawnCaptures.black]
const PAWN_FWD = [null, pawnForward.white, pawnForward.black]

// ---- Feature layout ----
const NAMES = []
const def = name => { NAMES.push(name); return NAMES.length - 1 }
const defMany = (prefix, keys) => { const first = NAMES.length; for(const k of keys) def(`${prefix}.${k}`); return first }
const range = n => [...Array(n).keys()]

const PIECES = ['p', 'n', 'b', 'r', 'q', 'k']
const F_MAT = defMany('mat', ['p', 'n', 'b', 'r', 'q'])                 // by type code - 1
const F_PST = NAMES.length
for(const p of PIECES) defMany(`pst.${p}`, range(NC))                   // F_PST + (type-1)*NC + class
const F_MOB = defMany('mob', ['n', 'b', 'r', 'q'])                      // moves to cells no enemy pawn attacks
const F_MOB_K = def('mob.k')                                            // king steps to unattacked cells
const F_TRAP = defMany('trapped', ['n', 'b', 'r', 'q'])                 // at most one such move
const F_PASSED = defMany('passed', range(11).map(r => r + 1))           // passed pawn by rank 1..11
const F_PASS_BLOCKED = def('passedBlocked')
const F_PASS_KING = def('passedKingRace')                               // enemy king's distance minus ours, to the cell ahead
const F_ISOLATED = def('isolated')
const F_DOUBLED = def('doubled')
const F_PROTECTED = def('protected')
const F_DANGER = def('kingDanger')                                      // attack units on the king's zone (capped at 20)
const F_DANGER_SQ = def('kingDangerSq')                                 // ...squared / 16: one attacker is nothing, five is mate
const F_SHIELD = def('kingShield')
const F_KOPEN_R = def('kingOpenRook')                                   // rook lines from the king with none of our pawns
const F_KOPEN_B = def('kingOpenBishop')
const F_CHECKS = defMany('safeChecks', ['n', 'b', 'r', 'q'])            // cells the enemy could check from safely
const F_PINNED = defMany('pinned', ['p', 'n', 'b', 'r', 'q'])
const F_BY_PAWN = defMany('attackedByPawn', ['n', 'b', 'r', 'q'])
const F_BY_MINOR = defMany('attackedByMinor', ['r', 'q'])
const F_BY_ROOK = def('attackedByRook.q')
const F_HANGING = defMany('hanging', ['p', 'n', 'b', 'r', 'q'])         // attacked and undefended
const F_EXPOSED = def('exposedNotToMove')                               // the side not to move's worst exposure, in pawns
const F_TEMPO = def('tempo')
const F_BISHOP_SET = def('bishopSet')
const F_ROOK_OPEN = def('rookOpen')
const F_ROOK_HALF = def('rookHalfOpen')
const F_OUTPOST = def('knightOutpost')
const F_MOPUP = def('mopUp')
const F_PAWNLESS = def('pawnlessSmallLead')                             // stronger side has no pawns and leads by a minor or less
const F_NOWIN = def('cannotWin')                                        // stronger side has no pawns and a minor at most
// Another evaluation's score (White's view), when the genome has a `base` genome: the linear
// terms then learn corrections on top of it instead of starting from nothing.
const F_BASE = def('base')
const NB = NAMES.length

// ---- Board state, filled per call (evaluation is never re-entered) ----
const TYPE = { p: 1, n: 2, b: 3, r: 4, q: 5, k: 6, P: 1, N: 2, B: 3, R: 4, Q: 5, K: 6 }
const NOMINAL = [0, 1, 3, 3, 5, 9, 0]
const PHASE_VALUE = [0, 0, 3, 3, 5, 9, 0]
const START_OFFICERS = 2 * (9 + 2 * 5 + 3 * 3 + 2 * 3)
const ATTACK_UNITS = [0, 1, 2, 2, 3, 5, 0]
const BIT = [0, 2, 4, 8, 16, 32, 64]
const CHEAPEST = new Float64Array(128)          // nominal value of the cheapest attacker in a bitmask
for(let m = 2; m < 128; m += 2){ let t = 1; while(!(m & BIT[t])) t++; CHEAPEST[m] = t == 6 ? 100 : NOMINAL[t] }

const T = new Uint8Array(NUM), C = new Uint8Array(NUM)
const att = [null, new Uint8Array(NUM), new Uint8Array(NUM)]
const pawnAt = [null, new Uint8Array(NUM), new Uint8Array(NUM)]
const pawnFiles = [null, new Int8Array(11), new Int8Array(11)]
const zoneMark = new Uint8Array(NUM)
const zoneUnits = [0, 0, 0], kingAt = [0, -1, -1], mat = [0, 0, 0], officers = [0, 0, 0], pawns = [0, 0, 0]
const mobCount = new Int16Array(NUM)

const base = new Float64Array(NB)
const mark = new Uint32Array(NB)
const touched = new Int32Array(NB)
let nTouched = 0, gen = 0
const add = (f, v) => {
    if(mark[f] != gen){ mark[f] = gen; base[f] = 0; touched[nTouched++] = f }
    base[f] += v
}
const anyAt = (cells, at) => { for(let k = 0; k < cells.length; k++) if(at[cells[k]]) return true; return false }

// Fills base/touched with the position's features; returns the game phase (1 = all officers, 0 = none).
const computeFeatures = (board, whiteToMove, baseWhite) => {
    gen++
    nTouched = 0
    if(baseWhite) add(F_BASE, baseWhite)
    kingAt[1] = kingAt[2] = -1
    let phaseOfficers = 0
    for(let i = 0; i < NUM; i++){
        const cell = board[i], p = cell.piece
        if(!p){ T[i] = 0; C[i] = 0; continue }
        const t = TYPE[p]
        T[i] = t
        C[i] = cell.color == 'white' ? 1 : 2
        phaseOfficers += PHASE_VALUE[t]
        if(t == 6) kingAt[C[i]] = i
    }
    const phase = Math.min(1, phaseOfficers / START_OFFICERS)

    att[1].fill(0); att[2].fill(0)
    pawnAt[1].fill(0); pawnAt[2].fill(0)
    pawnFiles[1].fill(0); pawnFiles[2].fill(0)
    zoneMark.fill(0)
    for(const c of [1, 2]){
        zoneUnits[c] = mat[c] = officers[c] = pawns[c] = 0
        const k = kingAt[c]
        if(k >= 0){ zoneMark[k] |= c; for(const j of kingSteps[k]) zoneMark[j] |= c }
    }

    // Pass 1: pawns (their attacks are needed for safe mobility).
    for(let i = 0; i < NUM; i++){
        if(T[i] != 1) continue
        const c = C[i], enemy = 3 - c
        pawnAt[c][i] = 1
        pawnFiles[c][FILE[i]]++
        pawns[c]++
        mat[c] += 1
        const caps = PAWN_CAPS[c][i]
        for(let k = 0; k < caps.length; k++){
            const j = caps[k]
            att[c][j] |= 2
            if(zoneMark[j] & enemy) zoneUnits[enemy] += 1
        }
    }
    // Pass 2: everything else - attack maps, mobility, king-zone pressure.
    for(let i = 0; i < NUM; i++){
        const t = T[i]
        if(t < 2) continue
        const c = C[i], enemy = 3 - c, bit = BIT[t], units = ATTACK_UNITS[t]
        const mine = att[c], theirPawns = att[enemy]
        let mob = 0
        if(t != 6){ mat[c] += NOMINAL[t]; officers[c] += NOMINAL[t] }
        if(t == 2 || t == 6){
            const js = t == 2 ? knightJumps[i] : kingSteps[i]
            for(let k = 0; k < js.length; k++){
                const j = js[k]
                mine[j] |= bit
                if(zoneMark[j] & enemy) zoneUnits[enemy] += units
                if(C[j] != c && !(theirPawns[j] & 2)) mob++
            }
        }
        else {
            const rays = t == 3 ? bishopRays[i] : t == 4 ? rookRays[i] : null
            for(let g = 0; g < 2; g++){
                const group = rays || (g == 0 ? rookRays[i] : bishopRays[i])
                if(rays && g == 1) break
                for(let r = 0; r < group.length; r++){
                    const ray = group[r]
                    for(let k = 0; k < ray.length; k++){
                        const j = ray[k]
                        mine[j] |= bit
                        if(zoneMark[j] & enemy) zoneUnits[enemy] += units
                        if(C[j] != c && !(theirPawns[j] & 2)) mob++
                        if(T[j]) break
                    }
                }
            }
        }
        mobCount[i] = mob
    }

    add(F_TEMPO, whiteToMove ? 1 : -1)

    // Pieces: material, piece-square, mobility, threats, exposure.
    let worstW = 0, worstB = 0
    const tones = [0, 0, 0]
    for(let i = 0; i < NUM; i++){
        const t = T[i]
        if(!t) continue
        const c = C[i], enemy = 3 - c, s = c == 1 ? 1 : -1
        add(F_PST + (t - 1) * NC + PST_CLASS[c][i], s)
        if(t == 6){
            let mob = 0
            for(const j of kingSteps[i]) if(C[j] != c && !att[enemy][j]) mob++
            add(F_MOB_K, s * mob)
            continue
        }
        add(F_MAT + t - 1, s)
        if(t >= 2){
            add(F_MOB + t - 2, s * mobCount[i])
            if(mobCount[i] <= 1) add(F_TRAP + t - 2, s)
        }
        const theirs = att[enemy][i], ours = att[c][i]
        if(theirs){
            if(t >= 2 && (theirs & 2)) add(F_BY_PAWN + t - 2, s)
            if(t >= 4 && (theirs & 12)) add(F_BY_MINOR + t - 4, s)
            if(t == 5 && (theirs & 16)) add(F_BY_ROOK, s)
            if(!ours) add(F_HANGING + t - 1, s)
            const v = NOMINAL[t]
            const lost = !ours ? v : Math.max(0, v - CHEAPEST[theirs])
            if(c == 1){ if(lost > worstW) worstW = lost }
            else if(lost > worstB) worstB = lost
        }
        if(t == 3) tones[c] |= 1 << TONE[i]
        else if(t == 2){
            if(RANK[c][i] >= 5 && anyAt(PAWN_CAPS[enemy][i], pawnAt[c]) && !anyAt(outpostStoppers[c][i], pawnAt[enemy])) add(F_OUTPOST, s)
        }
        else if(t == 4){
            const own = pawnAt[c], their = pawnAt[enemy]
            for(const ray of rookRays[i]){
                let blocked = false, half = false
                for(let k = 0; k < ray.length; k++){ const j = ray[k]; if(own[j]){ blocked = true; break } if(their[j]) half = true }
                if(!blocked) add(half ? F_ROOK_HALF : F_ROOK_OPEN, s)
            }
        }
        else if(t == 1){
            const rank = RANK[c][i]
            if(!anyAt(passedStoppers[c][i], pawnAt[enemy])){
                add(F_PASSED + rank - 1, s)
                const f = PAWN_FWD[c][i]
                if(f >= 0 && T[f]) add(F_PASS_BLOCKED, s)
                const ok = kingAt[c], ek = kingAt[enemy]
                if(ok >= 0 && ek >= 0){
                    const target = f >= 0 ? f : i
                    add(F_PASS_KING, s * (HEX_DIST[ek * NUM + target] - HEX_DIST[ok * NUM + target]) * (rank - 1) / 9)
                }
            }
            const file = FILE[i]
            if(!(file > 0 && pawnFiles[c][file - 1]) && !(file < 10 && pawnFiles[c][file + 1])) add(F_ISOLATED, s)
            if(anyAt(PAWN_CAPS[enemy][i], pawnAt[c])) add(F_PROTECTED, s)
        }
    }
    // Only the side not to move can lose a piece right now.
    if(whiteToMove) add(F_EXPOSED, -worstB)
    else add(F_EXPOSED, worstW)

    for(const c of [1, 2]){
        const s = c == 1 ? 1 : -1, enemy = 3 - c
        if(tones[c] == 7) add(F_BISHOP_SET, s)
        for(let f = 0; f < 11; f++) if(pawnFiles[c][f] > 1) add(F_DOUBLED, s * (pawnFiles[c][f] - 1))

        const k = kingAt[c]
        if(k < 0) continue
        const units = Math.min(20, zoneUnits[c])
        if(units){ add(F_DANGER, s * units); add(F_DANGER_SQ, s * units * units / 16) }
        let shield = 0
        for(const j of shieldCells[c][k]) if(pawnAt[c][j]) shield++
        if(shield) add(F_SHIELD, s * shield)

        // Open lines, pins and safe checks along the lines out of the king.
        const enemyAtt = att[enemy], ourAtt = att[c]
        for(let g = 0; g < 2; g++){
            const rays = g == 0 ? rookRays[k] : bishopRays[k]
            const slider = g == 0 ? 4 : 3, sliderBit = BIT[slider]
            for(let r = 0; r < rays.length; r++){
                const ray = rays[r]
                let ownPawn = false, first = -1, checkCells = true
                for(let n = 0; n < ray.length; n++){
                    const j = ray[n]
                    if(checkCells){
                        if(C[j] == enemy) checkCells = false
                        else {
                            if(!ourAtt[j]){
                                const m = enemyAtt[j]
                                if(m & sliderBit) add(F_CHECKS + slider - 2, -s)
                                if(m & 32) add(F_CHECKS + 3, -s)
                            }
                            if(C[j]) checkCells = false
                        }
                    }
                    if(pawnAt[c][j]) ownPawn = true
                    if(T[j]){
                        if(first < 0){
                            if(C[j] != c || T[j] == 6) break
                            first = j
                        }
                        else {
                            if(C[j] == enemy && (T[j] == slider || T[j] == 5)) add(F_PINNED + T[first] - 1, s)
                            break
                        }
                    }
                }
                if(!ownPawn){
                    for(let n = 0; n < ray.length; n++) if(pawnAt[c][ray[n]]){ ownPawn = true; break }
                    if(!ownPawn) add(g == 0 ? F_KOPEN_R : F_KOPEN_B, s)
                }
            }
        }
        for(const j of knightJumps[k]) if(C[j] != enemy && (enemyAtt[j] & 4) && !ourAtt[j]) add(F_CHECKS, -s)
    }

    // Endgames: herding a lone king to the edge, and leads that can't win without pawns.
    const lead = mat[1] - mat[2]
    if(lead){
        const winner = lead > 0 ? 1 : 2, loser = 3 - winner, ws = winner == 1 ? 1 : -1, size = Math.abs(lead)
        if(size >= 4 && kingAt[1] >= 0 && kingAt[2] >= 0 && officers[loser] <= 10){
            const lk = kingAt[loser], wk = kingAt[winner]
            let escapes = 0
            for(const j of kingSteps[lk]) if(C[j] != loser && !att[winner][j]) escapes++
            add(F_MOPUP, ws * (0.15 * EDGE_DIST[lk] + 0.1 * (2 * CENTER - HEX_DIST[wk * NUM + lk]) + 0.12 * (12 - escapes) + 0.04 * (CENTER - CORNER_DIST[lk])))
        }
        if(!pawns[winner]){
            if(size <= 3) add(F_PAWNLESS, ws)
            if(mat[winner] <= 3) add(F_NOWIN, ws)
        }
    }

    return phase
}

// ---- Weights ----
const compiled = new WeakMap()
const compile = linear => {
    let w = compiled.get(linear)
    if(w) return w
    w = { mid: new Float64Array(NB), end: new Float64Array(NB) }
    NAMES.forEach((name, i) => {
        const v = linear[name]
        if(v){ w.mid[i] = v[0]; w.end[i] = v[1] }
    })
    compiled.set(linear, w)
    return w
}

// Score in pawns from `maximizingColor`'s side. `baseWhite`: the base evaluation's score, if any.
const evaluateLinear = (board, maximizingColor, linear, toMove, baseWhite = 0) => {
    const w = compile(linear)
    const phase = computeFeatures(board, toMove == 'white', baseWhite)
    const mid = w.mid, end = w.end, f = 1 - phase
    let score = 0
    for(let k = 0; k < nTouched; k++){
        const i = touched[k]
        score += base[i] * (phase * mid[i] + f * end[i])
    }
    return maximizingColor == 'white' ? score : -score
}

// The features of one position, for the tuner: { phase, idx: Int16Array, val: Float32Array } (White's view).
const extractFeatures = (board, toMove, baseWhite = 0) => {
    const phase = computeFeatures(board, toMove == 'white', baseWhite)
    let n = 0
    for(let k = 0; k < nTouched; k++) if(base[touched[k]] != 0) n++
    const idx = new Int16Array(n), val = new Float32Array(n)
    for(let k = 0, m = 0; k < nTouched; k++){
        const i = touched[k]
        if(base[i] != 0){ idx[m] = i; val[m] = base[i]; m++ }
    }
    return { phase, idx, val }
}

// A starting genome: material from an extended genome's piece values (tapered if it has end values), everything else 0.
const linearFromGenome = genome => {
    const out = {}
    const mid = genome.pieceValues || { p: 1, n: 3, b: 3, r: 5, q: 9 }
    const end = genome.end?.pieceValues || mid
    for(const p of ['p', 'n', 'b', 'r', 'q']) out[`mat.${p}`] = [mid[p], end[p] ?? mid[p]]
    return out
}

module.exports = { evaluateLinear, extractFeatures, linearFromGenome, FEATURE_NAMES: NAMES, NUM_FEATURES: NB, NEG }
