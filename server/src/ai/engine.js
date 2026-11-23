const { parseFen, boardToFen, generateFilteredLegals, isKingAttacked, promotionCells } = require('../game/moves')
const { fastMoves, rookRays, bishopRays, queenRays, knightJumps, kingSteps, pawnCaptures, pawnForward, pawnDouble } = require('./fastMoves')
const { evaluateLinear } = require('./linearEval')

const pieceValues = {
    p: 1,
    n: 3,
    b: 3,
    r: 5,
    q: 9,
    k: 0
}

// The engine's BEHAVIOUR version. Bump it whenever a change makes any bot play differently (new
// search feature, evaluation change, bug fix); leave it alone for pure speed-ups that give identical
// results. Bot version tags (botVersion.js) use this number instead of this file's contents, so
// speed work doesn't throw away every logged game. test/searchBaseline.test.js enforces it: a
// re-recorded baseline must come with a new ENGINE_VERSION.
const ENGINE_VERSION = 3   // 2: strong bots search with DEFAULT_STRONG_FEATURES; 3: pawns promote inside the search

const MATE = 10000000
const CHECK_BONUS = 2
const HANG_PENALTY_MULT = 1.2
const CENTER = 5 // hex board radius, cell [0,0,0] is the center

const other = c => c == 'white' ? 'black' : 'white'

// Piece letter -> lower case, as a lookup instead of a toLowerCase() call per piece per evaluation.
const LOWER = { p: 'p', n: 'n', b: 'b', r: 'r', q: 'q', k: 'k', P: 'p', N: 'n', B: 'b', R: 'r', Q: 'q', K: 'k' }
// Scratch space for collectCovers (a queen covers at most ~30 cells). Evaluation is never re-entered.
const coverBuf = new Int16Array(128)

// ---- Typed snapshot of the board, taken once at the start of each evaluation ----
// The evaluation walks the board several times (attack maps, material, pawn structure...). Reading
// piece types and colours from two small typed arrays is much cheaper than going through the cell
// objects and comparing strings every time.
const TYPE_CODE = { p: 1, n: 2, b: 3, r: 4, q: 5, k: 6, P: 1, N: 2, B: 3, R: 4, Q: 5, K: 6 }
const LETTER = ['', 'p', 'n', 'b', 'r', 'q', 'k']
const PHASE_BY_TYPE = [0, 0, 3, 3, 5, 9, 0]       // same as PHASE_VALUES below, by type code
const WHITE = 1, BLACK = 2
const sqType = new Uint8Array(91)                  // 0 = empty, else a TYPE_CODE
const sqColor = new Uint8Array(91)                 // 0 = empty, WHITE or BLACK
let snapWhiteKing = -1, snapBlackKing = -1, snapPhaseOfficers = 0
const snapshotBoard = board => {
    snapWhiteKing = snapBlackKing = -1
    let officers = 0
    for(let i = 0; i < board.length; i++){
        const cell = board[i], p = cell.piece
        if(!p){ sqType[i] = 0; sqColor[i] = 0; continue }
        const t = TYPE_CODE[p]
        sqType[i] = t
        sqColor[i] = cell.color == 'white' ? WHITE : BLACK
        officers += PHASE_BY_TYPE[t]
        if(p == 'K') snapWhiteKing = i
        else if(p == 'k') snapBlackKing = i
    }
    snapPhaseOfficers = officers
}

// Every cell piece `i` covers (attacks or guards, treating all other pieces as capturable), written
// into `out`; returns how many. Same cells as fastMoves.forEachCover, read from the snapshot.
const collectCovers = (i, lower, color, enPassant, out) => {
    let n = 0
    switch(lower){
        case 'p': {
            const f = pawnForward[color][i]
            if(f >= 0 && !sqType[f]){
                out[n++] = f
                const d = pawnDouble[color][i]
                if(d >= 0 && !sqType[d]) out[n++] = d
            }
            const caps = pawnCaptures[color][i]
            for(let k = 0; k < caps.length; k++) if(sqType[caps[k]]) out[n++] = caps[k]
            if(enPassant && enPassant.color != color){
                for(let k = 0; k < caps.length; k++) if(caps[k] == enPassant.captureCell) out[n++] = caps[k]
            }
            return n
        }
        case 'n': { const js = knightJumps[i]; for(let k = 0; k < js.length; k++) out[n++] = js[k]; return n }
        case 'k': { const js = kingSteps[i]; for(let k = 0; k < js.length; k++) out[n++] = js[k]; return n }
        case 'r': case 'b': case 'q': {
            const rays = lower == 'r' ? rookRays[i] : lower == 'b' ? bishopRays[i] : queenRays[i]
            for(let r = 0; r < rays.length; r++){
                const ray = rays[r]
                for(let k = 0; k < ray.length; k++){ const j = ray[k]; out[n++] = j; if(sqType[j]) break }
            }
            return n
        }
    }
    return n
}

// One pass over the board: for each side, which cells it covers (attacks or defends) and the
// value of its cheapest piece covering each cell, plus how many moves it has. Moves are generated
// on a copy where every piece is "neutral", so a piece guarding a friend counts as covering it.
// Pseudo-legal moves ignore pins, which is fine for evaluation and far cheaper than the fully
// legal generator (that one replays every move to test for check).
// cheapest[colour][cell] is the value of that side's cheapest piece covering the cell (Infinity if
// none). Reused buffers: evaluation is never re-entered, so there's no need to allocate per call.
const NONE = Infinity
const cheapestBuffers = { white: new Float64Array(91), black: new Float64Array(91) }

const coverageMap = (board, enPassant, values) => {
    const cheapest = cheapestBuffers
    cheapest.white.fill(NONE)
    cheapest.black.fill(NONE)
    const mobility = { white: 0, black: 0 }

    for(let i = 0; i < board.length; i++){
        const t = sqType[i]
        if(!t) continue

        const code = sqColor[i]
        const color = code == WHITE ? 'white' : 'black'
        const lower = LETTER[t]
        const value = lower == 'k' ? 100 : (values[lower] || 0)
        const covers = cheapest[color]

        const n = collectCovers(i, lower, color, enPassant, coverBuf)
        let moves = 0
        for(let k = 0; k < n; k++){
            const to = coverBuf[k]
            if(sqColor[to] != code) moves++
            if(value < covers[to]) covers[to] = value
        }
        mobility[color] += moves
    }

    return { cheapest, mobility }
}

// What `color` stands to lose on `cell` if the opponent captures there: the whole piece if it's
// undefended, the difference if the attacker is cheaper, nothing otherwise.
const exposure = (cell, color, value, cheapest) => {
    const enemy = other(color)
    if(cheapest[enemy][cell] == NONE) return 0
    if(cheapest[color][cell] == NONE) return value
    return Math.max(0, value - cheapest[enemy][cell])
}

// The six corner cells, where a lone king is easiest to mate.
const CORNERS = [[5, -5, 0], [5, 0, -5], [0, 5, -5], [-5, 5, 0], [-5, 0, 5], [0, -5, 5]]

const hexDistanceFromCenter = coords => Math.max(Math.abs(coords[0]), Math.abs(coords[1]), Math.abs(coords[2]))
const hexDistance = (a, b) => hexDistanceFromCenter([a[0] - b[0], a[1] - b[1], a[2] - b[2]])

// How far up the board a pawn has come, 1 (home edge) to 11 (promotion edge), from its own side.
// Black's view is the board turned 180 degrees, i.e. every coordinate negated.
const pawnRank = ([q, r], color) => color == 'white' ? 6 - r - Math.max(0, q) : 6 + r - Math.max(0, -q)

// ---- Tables for the extended evaluation terms (only used by genomes that switch them on) ----
// Hex facts: a pawn's file is its q coordinate (it moves along [0,∓1,±1]); bishops never change
// the (q - r) mod 3 "tone" of their cell; a colour-c pawn on any cell in pawnCaptures[other(c)][i]
// protects cell i (the two sides' capture directions are exact opposites).
const NUM = 91
const cellCoords = parseFen('9'.repeat(10) + '1').map(c => c.coords)
const cellTone = cellCoords.map(([q, r]) => (((q - r) % 3) + 3) % 3)
const fileOf = cellCoords.map(([q]) => q + CENTER)          // 0..10
const forwardRay = {}, passedStoppers = {}, outpostStoppers = {}, shieldCells = {}, cellRank = {}
for(const c of ['white', 'black']){
    forwardRay[c] = [...Array(NUM).keys()].map(i => {
        const out = []
        for(let j = pawnForward[c][i]; j >= 0; j = pawnForward[c][j]) out.push(j)
        return out
    })
    // Cells an enemy pawn could stand on now and still, by moving down the board, block this pawn
    // or capture it on its way to promotion. None of them occupied = a passed pawn.
    passedStoppers[c] = [...Array(NUM).keys()].map(i => {
        const set = new Set(forwardRay[c][i])
        for(const f of [i, ...forwardRay[c][i]]) for(const e of pawnCaptures[c][f]){ set.add(e); forwardRay[c][e].forEach(x => set.add(x)) }
        return [...set]
    })
    // Cells an enemy pawn could stand on now and one day attack cell i from.
    outpostStoppers[c] = [...Array(NUM).keys()].map(i => {
        const set = new Set()
        for(const e of pawnCaptures[c][i]){ set.add(e); forwardRay[c][e].forEach(x => set.add(x)) }
        return [...set]
    })
    // The pawn cover in front of a king: the cell ahead of it and the two it "sees" diagonally.
    shieldCells[c] = [...Array(NUM).keys()].map(i => [pawnForward[c][i], ...pawnCaptures[c][i]].filter(j => j >= 0))
    cellRank[c] = cellCoords.map(xy => pawnRank(xy, c))
}
const kingZone = [...Array(NUM).keys()].map(i => [i, ...kingSteps[i]])
// Per-cell geometry, precomputed so the evaluation doesn't redo it for every piece of every position.
const CENTRALITY = cellCoords.map(xy => CENTER - hexDistanceFromCenter(xy))
const HEX_DIST = new Uint8Array(NUM * NUM)
for(let i = 0; i < NUM; i++) for(let j = 0; j < NUM; j++) HEX_DIST[i * NUM + j] = hexDistance(cellCoords[i], cellCoords[j])
const ATTACK_UNITS = { p: 1, n: 2, b: 2, r: 3, q: 5, k: 0 }
const KING_DANGER_CAP = 20
// Officer material at the start (per side: Q, 2R, 3B, 2N at standard values), for the game phase.
const PHASE_VALUES = { n: 3, b: 3, r: 5, q: 9 }
const START_OFFICERS = 2 * (9 + 2 * 5 + 3 * 3 + 2 * 3)

// 1 = all officers on the board (middlegame), 0 = none left (pure endgame). The evaluation reads it
// from the snapshot (snapPhaseOfficers) instead; this stays for anything else that needs it.
const gamePhase = board => {
    let officers = 0
    for(let i = 0; i < board.length; i++){
        const p = board[i].piece
        if(p) officers += PHASE_VALUES[LOWER[p]] || 0
    }
    return Math.min(1, officers / START_OFFICERS)
}

// coverageMap plus what the extended terms need: mobility per piece type and how hard each king's
// zone (its cell and every cell it could step to) is attacked, in ATTACK_UNITS.
const extendedCoverage = { mobByType: { white: { p: 0, n: 0, b: 0, r: 0, q: 0, k: 0 }, black: { p: 0, n: 0, b: 0, r: 0, q: 0, k: 0 } }, zoneUnits: { white: 0, black: 0 } }
const zoneMarks = new Uint8Array(NUM)       // bit 1: in white king's zone, bit 2: black's
const coverageMapExtended = (board, enPassant, values) => {
    const cheapest = cheapestBuffers
    cheapest.white.fill(NONE)
    cheapest.black.fill(NONE)
    const mobility = { white: 0, black: 0 }
    const { mobByType, zoneUnits } = extendedCoverage
    for(const c of ['white', 'black']){ const m = mobByType[c]; m.p = m.n = m.b = m.r = m.q = m.k = 0; zoneUnits[c] = 0 }

    zoneMarks.fill(0)
    if(snapWhiteKing >= 0) for(const j of kingZone[snapWhiteKing]) zoneMarks[j] |= 1
    if(snapBlackKing >= 0) for(const j of kingZone[snapBlackKing]) zoneMarks[j] |= 2

    for(let i = 0; i < board.length; i++){
        const t = sqType[i]
        if(!t) continue

        const code = sqColor[i]
        const color = code == WHITE ? 'white' : 'black'
        const lower = LETTER[t]
        const value = lower == 'k' ? 100 : (values[lower] || 0)
        const covers = cheapest[color]
        const enemyZone = color == 'white' ? 2 : 1
        const units = ATTACK_UNITS[lower]
        let zoneHits = 0

        const n = collectCovers(i, lower, color, enPassant, coverBuf)
        let moves = 0
        for(let k = 0; k < n; k++){
            const to = coverBuf[k]
            if(sqColor[to] != code) moves++
            if(value < covers[to]) covers[to] = value
            if(zoneMarks[to] & enemyZone) zoneHits++
        }
        mobility[color] += moves
        mobByType[color][lower] += moves
        // Pawn pushes aren't attacks: count only the two capture cells for pawns.
        if(lower == 'p'){
            zoneHits = 0
            for(const j of pawnCaptures[color][i]) if(zoneMarks[j] & enemyZone) zoneHits++
        }
        zoneUnits[other(color)] += zoneHits * units
    }

    return { cheapest, mobility, mobByType, zoneUnits }
}

// Which optional terms a weights object switches on, worked out once per object.
const compiledWeights = new WeakMap()
const EXTENDED_KEYS = ['passedPawnWeight', 'isolatedPawnWeight', 'doubledPawnWeight', 'protectedPawnWeight', 'kingDangerWeight', 'kingShieldWeight',
    'kingCentralityEnd', 'bishopSetWeight', 'rookOpenWeight', 'rookHalfOpenWeight', 'knightOutpostWeight', 'threatWeight', 'tempoWeight', 'tradeDownWeight']
const compileWeights = weights => {
    let cw = compiledWeights.get(weights)
    if(cw) return cw
    cw = {}
    for(const k of EXTENDED_KEYS) cw[k] = weights[k] || 0
    cw.centralityBonus = weights.centralityBonus || null
    cw.mobilityBonus = weights.mobilityBonus || null
    cw.end = weights.end || null
    cw.extended = Boolean(cw.end || cw.centralityBonus || cw.mobilityBonus || EXTENDED_KEYS.some(k => cw[k]))
    cw.pv = { p: 0, n: 0, b: 0, r: 0, q: 0 }    // per-call scratch for tapered piece values
    compiledWeights.set(weights, cw)
    return cw
}

const generateAllMoves = (board, turn, enPassant) => {
    const moves = []

    for(let i = 0; i < board.length; i++){
        const piece = board[i]

        if(!piece || piece.color != turn) continue

        const legals = generateFilteredLegals(board, i, turn, enPassant)
        for(const to of legals) moves.push({ from: i, to })
    }

    return moves
}

// A weighted evaluation: material + hanging-piece penalty, centrality, mobility, and king safety,
// each independently tunable. This is the single evaluator all tiers (and evolved genomes) run through -
// a tier's "personality" is just a different weights object, not different code.
const DEFAULT_WEIGHTS = {
    pieceValues: { p: 1, n: 3, b: 3, r: 5, q: 9 },
    hangingPenaltyMult: HANG_PENALTY_MULT,
    centralityWeight: 0.05,
    mobilityWeight: 0.02,
    kingSafetyWeight: 0.1
}

// `toMove` (optional) is whose turn it is in this position. The side to move can grab the
// opponent's most exposed piece, while its own exposed pieces aren't lost yet - it can still move
// them. Without it, the evaluator assumes the opponent moves next (the old behaviour).
const evaluateWeighted = (board, maximizingColor, enPassant, weights, toMove = other(maximizingColor)) => {
    // Genomes made by the gradient tuner carry a whole different, linear evaluation (linearEval.js).
    if(weights.linear){
        const baseWhite = weights.base ? evaluateWeighted(board, 'white', enPassant, weights.base, toMove) : 0
        return evaluateLinear(board, maximizingColor, weights.linear, toMove, baseWhite)
    }
    let score = 0

    // Genomes with the newer knobs get the extended evaluation; every other weights object (all the
    // hand-written tiers, Ada v1) runs exactly the original code below - see test/evalBaseline.test.js.
    const cw = compileWeights(weights)
    const ext = cw.extended
    snapshotBoard(board)
    let pv = weights.pieceValues
    let pawnAdvance = weights.pawnAdvanceWeight ?? 0.03
    let passedW = cw.passedPawnWeight
    let phase = 1
    if(ext){
        phase = Math.min(1, snapPhaseOfficers / START_OFFICERS)
        if(cw.end){
            // Tapered evaluation: blend midgame and endgame values by how much material is left.
            const mid = weights.pieceValues, end = cw.end.pieceValues || mid, out = cw.pv, f = 1 - phase
            out.p = phase * mid.p + f * (end.p ?? mid.p)
            out.n = phase * mid.n + f * (end.n ?? mid.n)
            out.b = phase * mid.b + f * (end.b ?? mid.b)
            out.r = phase * mid.r + f * (end.r ?? mid.r)
            out.q = phase * mid.q + f * (end.q ?? mid.q)
            pv = out
            pawnAdvance = phase * pawnAdvance + (1 - phase) * (cw.end.pawnAdvanceWeight ?? pawnAdvance)
            passedW = phase * passedW + (1 - phase) * (cw.end.passedPawnWeight ?? passedW)
        }
    }

    const { cheapest, mobility, mobByType, zoneUnits } = ext ? coverageMapExtended(board, enPassant, weights.pieceValues) : coverageMap(board, enPassant, weights.pieceValues)
    const enemyColor = other(maximizingColor)
    const kings = {}
    const kingCells = {}

    if(weights.mobilityWeight){
        score += (mobility[maximizingColor] - mobility[enemyColor]) * weights.mobilityWeight
    }

    // Per-colour totals as plain variables (this loop runs for every piece of every position the
    // search scores). Each total is still summed in board order, so results are bit-for-bit the same.
    let matW = 0, matB = 0          // material: everything but kings
    let offW = 0, offB = 0          // officers: everything but kings and pawns
    let expW = 0, expB = 0          // worst exposure (what each side stands to lose on one cell)
    const cheapW = cheapest.white, cheapB = cheapest.black
    const centralityWeight = weights.centralityWeight
    const centralityBonus = ext ? cw.centralityBonus : null
    const rankW = cellRank.white, rankB = cellRank.black

    const maxCode = maximizingColor == 'white' ? WHITE : BLACK
    for(let i = 0; i < board.length; i++){
        const t = sqType[i]
        if(!t) continue

        const lower = LETTER[t]
        const white = sqColor[i] == WHITE
        const sign = sqColor[i] == maxCode ? 1 : -1

        const v = lower == 'k' ? 0 : (pv[lower] || 0)
        score += sign * v
        if(white) matW += v; else matB += v
        if(lower == 'k'){ const c = white ? 'white' : 'black'; kings[c] = board[i].coords; kingCells[c] = i }
        else if(lower != 'p'){ if(white) offW += v; else offB += v }

        // Pawns are worth a little more the closer they get to promoting, so bots have a reason
        // to push them (and a plan in endgames) instead of shuffling pieces around.
        if(lower == 'p'){
            const rank = white ? rankW[i] : rankB[i]
            score += sign * ((rank - 1) * pawnAdvance + (rank >= 9 ? 0.25 : 0))
        }

        // What this piece stands to lose if captured here (see exposure()).
        if(v){
            const theirs = white ? cheapB[i] : cheapW[i], ours = white ? cheapW[i] : cheapB[i]
            const lost = theirs == NONE ? 0 : ours == NONE ? v : Math.max(0, v - theirs)
            if(white){ if(lost > expW) expW = lost }
            else if(lost > expB) expB = lost
        }

        if(centralityWeight && lower != 'k' && lower != 'p'){
            score += sign * CENTRALITY[i] * centralityWeight
        }

        if(centralityBonus && lower != 'k' && lower != 'p'){
            score += sign * CENTRALITY[i] * (centralityBonus[lower] || 0)
        }
    }
    const material = { white: matW, black: matB }
    const officers = { white: offW, black: offB }
    const worstExposure = { white: expW, black: expB }

    // Only the side NOT to move is at risk of losing a piece right now, and only its worst one.
    const victim = toMove == maximizingColor ? enemyColor : maximizingColor
    const threatened = worstExposure[victim] * (weights.hangingPenaltyMult / HANG_PENALTY_MULT) * 0.8
    score += victim == maximizingColor ? -threatened : threatened

    // "Mop-up": when one side is clearly ahead and the other has little left, the winner wants the
    // losing king on the edge of the board and its own king close by - that's how mates happen.
    // Without this a winning bot sees no way to make progress and drifts (or repeats into a draw).
    const lead = material[maximizingColor] - material[enemyColor]
    if(Math.abs(lead) >= 4 && kings.white && kings.black){
        const winner = lead > 0 ? maximizingColor : enemyColor
        const loser = other(winner)
        if(officers[loser] <= 10){
            // ...and boxed in: every cell the losing king could step to safely is one more escape.
            let escapes = 0
            for(const j of kingSteps[kingCells[loser]]){
                if(board[j].color != loser && cheapest[winner][j] == NONE) escapes++
            }
            const cornerDistance = Math.min(...CORNERS.map(c => hexDistance(c, kings[loser])))
            const mopUp = (weights.mopUpWeight ?? 1) * (
                0.15 * hexDistanceFromCenter(kings[loser]) +
                0.1 * (2 * CENTER - hexDistance(kings[winner], kings[loser])) +
                0.12 * (12 - escapes) +
                0.04 * (CENTER - cornerDistance)
            )
            score += winner == maximizingColor ? mopUp : -mopUp
        }
    }

    if(weights.kingSafetyWeight){
        const k = kings[maximizingColor]
        if(k){
            let defenders = 0
            const kc = kingCells[maximizingColor]
            for(let i = 0; i < board.length; i++){
                const cell = board[i]
                if(!cell.piece || cell.color != maximizingColor || i == kc) continue
                if(HEX_DIST[i * NUM + kc] <= 2) defenders++
            }
            score += defenders * weights.kingSafetyWeight
        }
    }

    if(ext) score += extendedTerms(board, maximizingColor, toMove, cw, { phase, pv, passedW, cheapest, mobByType, zoneUnits, material, kingCells })

    return score
}

// The newer evaluation terms, from `maximizingColor`'s point of view. Each is skipped when its
// weight is 0. See genome.js for what each knob means and its range.
const pawnFiles = { white: new Int8Array(11), black: new Int8Array(11) }
const pawnAt = { white: new Uint8Array(NUM), black: new Uint8Array(NUM) }   // 1 where that side has a pawn
const anyAt = (cells, at) => { for(let k = 0; k < cells.length; k++) if(at[cells[k]]) return true; return false }
const extendedTerms = (board, me, toMove, cw, { phase, pv, passedW, cheapest, mobByType, zoneUnits, material, kingCells }) => {
    const enemy = other(me)
    let score = 0
    const side = c => c == me ? 1 : -1

    // Per-piece mobility, on top of the shared mobility weight.
    if(cw.mobilityBonus){
        for(const k of ['n', 'b', 'r', 'q']){
            const w = cw.mobilityBonus[k]
            if(w) score += (mobByType[me][k] - mobByType[enemy][k]) * w
        }
    }

    // King danger: attacks on the cells around each king, squared (one attacker is nothing, four
    // usually means mate). Fades out as material comes off.
    if(cw.kingDangerWeight){
        const d = c => Math.min(KING_DANGER_CAP, zoneUnits[c]) ** 2
        score += (d(enemy) - d(me)) * cw.kingDangerWeight * phase
    }

    if(cw.tempoWeight) score += toMove == me ? cw.tempoWeight : -cw.tempoWeight

    // Trading down when ahead: a lead counts for more the fewer pieces are left.
    if(cw.tradeDownWeight){
        const start = 2 * (9 * pv.p + 2 * pv.n + 3 * pv.b + 2 * pv.r + pv.q)
        const lead = material[me] - material[enemy]
        score += lead * Math.max(0, 1 - (material.white + material.black) / start) * cw.tradeDownWeight
    }

    const needPawns = passedW || cw.isolatedPawnWeight || cw.doubledPawnWeight || cw.protectedPawnWeight || cw.knightOutpostWeight || cw.rookOpenWeight || cw.rookHalfOpenWeight || cw.kingShieldWeight
    const needPieces = needPawns || cw.bishopSetWeight || cw.threatWeight
    if(!needPieces && !cw.kingCentralityEnd) return score

    pawnFiles.white.fill(0)
    pawnFiles.black.fill(0)
    pawnAt.white.fill(0)
    pawnAt.black.fill(0)
    for(let i = 0; i < board.length; i++){
        if(sqType[i] != 1) continue
        if(sqColor[i] == WHITE){ pawnFiles.white[fileOf[i]]++; pawnAt.white[i] = 1 }
        else { pawnFiles.black[fileOf[i]]++; pawnAt.black[i] = 1 }
    }

    const tones = { white: 0, black: 0 }       // bit per bishop tone still on the board
    const threats = { white: 0, black: 0 }     // pieces attacked by something cheaper

    for(let i = 0; i < board.length; i++){
        const t = sqType[i]
        if(!t) continue
        const c = sqColor[i] == WHITE ? 'white' : 'black', e = other(c), s = side(c)
        const lower = LETTER[t]

        if(cw.threatWeight && lower != 'k'){
            const v = pv[lower] || 0
            if(cheapest[e][i] < v) threats[c]++
        }

        if(lower == 'p'){
            if(passedW && !anyAt(passedStoppers[c][i], pawnAt[e])){
                const r = cellRank[c][i] - 1
                score += s * r * r * passedW
            }
            const f = fileOf[i]
            if(cw.isolatedPawnWeight && !(f > 0 && pawnFiles[c][f - 1]) && !(f < 10 && pawnFiles[c][f + 1])) score -= s * cw.isolatedPawnWeight
            if(cw.protectedPawnWeight && anyAt(pawnCaptures[e][i], pawnAt[c])) score += s * cw.protectedPawnWeight
        }
        else if(lower == 'b') tones[c] |= 1 << cellTone[i]
        else if(lower == 'n'){
            if(cw.knightOutpostWeight && cellRank[c][i] >= 5 && anyAt(pawnCaptures[e][i], pawnAt[c]) && !anyAt(outpostStoppers[c][i], pawnAt[e])){
                score += s * cw.knightOutpostWeight
            }
        }
        else if(lower == 'r' && (cw.rookOpenWeight || cw.rookHalfOpenWeight)){
            const mine = pawnAt[c], their = pawnAt[e]
            for(const ray of rookRays[i]){
                let own = false, theirs = false
                for(let k = 0; k < ray.length; k++){ const j = ray[k]; if(mine[j]) { own = true; break } if(their[j]) theirs = true }
                if(!own) score += s * (theirs ? cw.rookHalfOpenWeight : cw.rookOpenWeight)
            }
        }
    }

    if(cw.doubledPawnWeight){
        for(let f = 0; f < 11; f++){
            if(pawnFiles[me][f] > 1) score -= (pawnFiles[me][f] - 1) * cw.doubledPawnWeight
            if(pawnFiles[enemy][f] > 1) score += (pawnFiles[enemy][f] - 1) * cw.doubledPawnWeight
        }
    }

    if(cw.bishopSetWeight){
        if(tones[me] == 7) score += cw.bishopSetWeight
        if(tones[enemy] == 7) score -= cw.bishopSetWeight
    }

    if(cw.threatWeight) score += (threats[enemy] - threats[me]) * cw.threatWeight

    for(const c of ['white', 'black']){
        const k = kingCells[c]
        if(k == null) continue
        if(cw.kingShieldWeight){
            let shield = 0
            for(const j of shieldCells[c][k]) if(pawnAt[c][j]) shield++
            score += side(c) * shield * cw.kingShieldWeight * phase
        }
        if(cw.kingCentralityEnd){
            score += side(c) * (CENTER - hexDistanceFromCenter(cellCoords[k])) * cw.kingCentralityEnd * (1 - phase)
        }
    }

    return score
}

const MATERIAL_WEIGHTS = { ...DEFAULT_WEIGHTS, centralityWeight: 0.02, mobilityWeight: 0, kingSafetyWeight: 0 }
const CENTRAL_WEIGHTS = { ...DEFAULT_WEIGHTS, mobilityWeight: 0, kingSafetyWeight: 0 }
const POSITIONAL_WEIGHTS = { ...DEFAULT_WEIGHTS, kingSafetyWeight: 0 }
const MASTER_WEIGHTS = { ...DEFAULT_WEIGHTS }

// Material count, penalizing pieces the opponent could capture for free
const evaluateMaterial = (board, maximizingColor, enPassant, toMove) => evaluateWeighted(board, maximizingColor, enPassant, MATERIAL_WEIGHTS, toMove)

// Material + a bonus for keeping minor/major pieces away from the board edge
const evaluateCentral = (board, maximizingColor, enPassant, toMove) => evaluateWeighted(board, maximizingColor, enPassant, CENTRAL_WEIGHTS, toMove)

// Central eval + mobility (how many squares each side can actually move to)
const evaluatePositional = (board, maximizingColor, enPassant, toMove) => evaluateWeighted(board, maximizingColor, enPassant, POSITIONAL_WEIGHTS, toMove)

// Positional eval + keeping friendly pieces near your own king
const evaluateMaster = (board, maximizingColor, enPassant, toMove) => evaluateWeighted(board, maximizingColor, enPassant, MASTER_WEIGHTS, toMove)

// Is `color`'s king attacked? Instead of generating moves for every enemy piece, stand on the
// king's cell and move outward as each piece type: if a rook-move from the king lands on an enemy
// rook or queen, that piece attacks the king, and likewise for bishops, knights, kings and pawns.
// (Every Gliński piece attacks symmetrically, so this is exact.) About 5 move generations instead of ~16.

// Where `color`'s king is (-1 if it has none). Boards made by playOnCopy carry their king cells
// (_wk / _bk) so the search never has to scan for them; any other board is scanned. Only search
// boards carry them because those are never modified after they're made - a board some other code
// edits in place would otherwise keep a stale answer.
const findKing = (board, color) => {
    for(let i = 0; i < board.length; i++){
        const c = board[i]
        if(c.color == color && (c.piece == 'k' || c.piece == 'K')) return i
    }
    return -1
}
const kingCellOf = (board, color) => {
    const known = color == 'white' ? board._wk : board._bk
    return known === undefined ? findKing(board, color) : known
}

const kingAttacked = (board, color) => {
    const kingCell = kingCellOf(board, color)
    if(kingCell < 0) return false

    // First piece along each ray: an enemy slider of the right kind there attacks the king.
    const slideHits = (rays, a, b) => {
        for(let r = 0; r < rays.length; r++){
            const ray = rays[r]
            for(let k = 0; k < ray.length; k++){
                const t = board[ray[k]]
                if(!t.piece) continue
                if(t.color != color){ const l = LOWER[t.piece]; if(l == a || l == b) return true }
                break
            }
        }
        return false
    }
    const jumpHits = (cells, letter) => {
        for(let k = 0; k < cells.length; k++){
            const t = board[cells[k]]
            if(t.piece && t.color != color && LOWER[t.piece] == letter) return true
        }
        return false
    }

    return slideHits(rookRays[kingCell], 'r', 'q') || slideHits(bishopRays[kingCell], 'b', 'q') ||
        jumpHits(knightJumps[kingCell], 'n') || jumpHits(kingSteps[kingCell], 'k') ||
        jumpHits(pawnCaptures[color][kingCell], 'p')
}

// Is `cell` attacked by any piece of `byColor`? kingAttacked's method, for any cell.
const cellAttackedBy = (board, cell, byColor) => {
    const slideHits = (rays, a, b) => {
        for(let r = 0; r < rays.length; r++){
            const ray = rays[r]
            for(let k = 0; k < ray.length; k++){
                const t = board[ray[k]]
                if(!t.piece) continue
                if(t.color == byColor){ const l = LOWER[t.piece]; if(l == a || l == b) return true }
                break
            }
        }
        return false
    }
    const jumpHits = (cells, letter) => {
        for(let k = 0; k < cells.length; k++){
            const t = board[cells[k]]
            if(t.piece && t.color == byColor && LOWER[t.piece] == letter) return true
        }
        return false
    }
    return slideHits(rookRays[cell], 'r', 'q') || slideHits(bishopRays[cell], 'b', 'q') ||
        jumpHits(knightJumps[cell], 'n') || jumpHits(kingSteps[cell], 'k') ||
        jumpHits(pawnCaptures[other(byColor)][cell], 'p')
}

// Plays a move on a copy of the board, sharing every untouched cell with the original (search
// never mutates cells, so copying all 91 of them for every move was pure overhead).
// Promotion cells per side, as lookup tables. A pawn reaching one becomes a queen - in the search
// too: before ENGINE_VERSION 3 it stayed a pawn there, so promoting looked worth nothing and bots
// left pawns sitting one step from the edge for dozens of moves.
const PROMO_W = new Uint8Array(91), PROMO_B = new Uint8Array(91)
for(const c of promotionCells.white) PROMO_W[c] = 1
for(const c of promotionCells.black) PROMO_B[c] = 1
const isPromotion = (board, move) => {
    const p = board[move.from].piece
    return p == 'P' ? PROMO_W[move.to] == 1 : p == 'p' ? PROMO_B[move.to] == 1 : false
}

const playOnCopy = (board, from, to) => {
    const next = board.slice()
    const moving = board[from]
    // Carry the king cells along: the moving king goes to `to`; a king captured on `to` is gone.
    const captured = board[to].piece
    next._wk = moving.piece == 'K' ? to : captured == 'K' ? -1 : kingCellOf(board, 'white')
    next._bk = moving.piece == 'k' ? to : captured == 'k' ? -1 : kingCellOf(board, 'black')
    const piece = moving.piece == 'P' && PROMO_W[to] ? 'Q' : moving.piece == 'p' && PROMO_B[to] ? 'q' : moving.piece
    next[to] = { piece, color: moving.color, cell: to, coords: board[to].coords }
    next[from] = { piece: '', color: '', cell: from, coords: moving.coords }
    return next
}

// Pseudo-legal moves (may leave the king in check; the search rejects those when it gets there).
const pseudoMoves = (board, turn, enPassant) => {
    const moves = []
    for(let i = 0; i < board.length; i++){
        if(board[i].color != turn) continue
        for(const to of fastMoves(board, i, turn, enPassant)) moves.push({ from: i, to })
    }
    return moves
}

const hasLegalMove = (board, turn) => pseudoMoves(board, turn, null).some(m => !kingAttacked(playOnCopy(board, m.from, m.to), turn))

// Captures first, most valuable victim with the least valuable attacker ("MVV-LVA").
const orderScore = (board, move) => {
    const victim = board[move.to].piece
    // A promotion counts like winning a queen (plus whatever it captures on the way).
    const promo = isPromotion(board, move) ? 100 * pieceValues.q : 0
    if(!victim) return promo ? promo + 1000 : 0
    return promo + 100 * (pieceValues[LOWER[victim]] || 0) - (pieceValues[LOWER[board[move.from].piece]] || 0) + 1000
}

// Sorts `moves` best-first by `scores` (same length), in place. Insertion sort: the lists are short
// (a few dozen moves), it allocates nothing, and it's stable - ties keep their original order, exactly
// like the Array.prototype.sort it replaces, so the search visits moves in the same order as before.
const sortByScore = (moves, scores) => {
    for(let i = 1; i < moves.length; i++){
        const m = moves[i], s = scores[i]
        let j = i - 1
        while(j >= 0 && scores[j] < s){ moves[j + 1] = moves[j]; scores[j + 1] = scores[j]; j-- }
        moves[j + 1] = m; scores[j + 1] = s
    }
}

const TT_EXACT = 0, TT_LOWER = 1, TT_UPPER = 2

// ---- Zobrist hashing and the evaluation cache ----
// A position's hash is the XOR of one random number per (piece, cell). Two independent 32-bit
// hashes make a 64-bit key, so two different positions sharing a key is vanishingly unlikely.
// The random numbers come from a fixed seed, so hashes are the same on every run. The generator must
// be non-linear (mulberry32 multiplies): with a linear one like xorshift, every B number is a fixed
// bit-mix of its A number, so hash B is just hash A scrambled and the "64-bit" key is really 32 bits -
// enough positions per search for real collisions (found by test/searchBaseline.test.js).
const PIECE_INDEX = { P: 0, N: 1, B: 2, R: 3, Q: 4, K: 5, p: 6, n: 7, b: 8, r: 9, q: 10, k: 11 }
const ZOBRIST_A = new Int32Array(12 * 91), ZOBRIST_B = new Int32Array(12 * 91)
{
    let seed = 0x9e3779b9
    const next = _ => {
        seed = (seed + 0x6d2b79f5) | 0
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return (t ^ (t >>> 14)) | 0
    }
    for(let i = 0; i < ZOBRIST_A.length; i++){ ZOBRIST_A[i] = next(); ZOBRIST_B[i] = next() }
}
const TURN_KEY_A = 0x2545f491, TURN_KEY_B = 0x6c078965
let hashA = 0, hashB = 0     // results of the last hashBoard call (two return values without allocating)
const hashBoard = (board, turn) => {
    let a = turn == 'white' ? TURN_KEY_A : 0, b = turn == 'white' ? TURN_KEY_B : 0
    for(let i = 0; i < board.length; i++){
        const p = board[i].piece
        if(!p) continue
        const k = PIECE_INDEX[p] * 91 + i
        a ^= ZOBRIST_A[k]; b ^= ZOBRIST_B[k]
    }
    hashA = a; hashB = b
}

// Evaluation cache: the search reaches the same position many times (different move orders, and
// quiescence replaying the same captures), and scoring a position is most of the engine's work.
// One shared table; each search gets a new generation number, so entries from an earlier search
// (a different bot, weights or side) never count and nothing needs clearing.
const EVAL_CACHE_SIZE = 1 << 17
const evalCacheA = new Int32Array(EVAL_CACHE_SIZE), evalCacheB = new Int32Array(EVAL_CACHE_SIZE)
const evalCacheGen = new Int32Array(EVAL_CACHE_SIZE), evalCacheScore = new Float64Array(EVAL_CACHE_SIZE)
let evalGeneration = 0

// Counters for benchmarks and tests: how many evaluations the search asked for, and how many the
// cache answered.
const searchStats = { evalRequests: 0, evalCacheHits: 0 }

// Repeating an earlier position counts as a draw, scored just below level so a bot that's ahead
// avoids it (no more shuffling the same piece back and forth) and a bot that's behind welcomes it.
const REPETITION_SCORE = -0.1

// Moving a piece back onto a cell it stood on in its last few moves (A->B->A, or A->B->C->A) is
// rarely the best idea; this nudge stops bots from shuffling pieces around when nothing stands out.
const SHUFFLE_PENALTY = 0.75

// `seen` (optional) is a Set of "fen|turn" keys for positions that already happened in the game.
// `recentOwnMoves` (optional) is the side to move's last few moves, oldest first, as [{ from, to }].
// `quiescence` (optional) keeps searching captures past the depth limit (see `quiesce`).
const QUIESCENCE_DEPTH = 6

// Blind spots: a human-style way to be weaker. Each move has a chance of simply not being
// noticed - by the bot for its own moves (so it misses a mate in 1 or a free piece) and for yours
// (so it walks into a capture it never saw coming). Which moves are invisible is decided once per
// turn, so the bot is consistently blind to them while it thinks. Captures stand out more than
// quiet moves, long moves are easier to miss, and when in check every option gets a proper look.
const blindSpotCheck = (oversight, seed) => (board, move, inCheck) => {
    let p = oversight
    if(board[move.to].piece) p *= 0.6
    if(inCheck) p *= 0.3
    const [fq, fr] = board[move.from].coords, [tq, tr] = board[move.to].coords
    if(Math.max(Math.abs(fq - tq), Math.abs(fr - tr), Math.abs(fq + fr - tq - tr)) >= 3) p *= 1.3

    let h = (seed ^ Math.imul(move.from + 1, 0x9E3779B1) ^ Math.imul(move.to + 1, 0x85EBCA77)) >>> 0
    h = Math.imul(h ^ (h >>> 16), 0x7FEB352D) >>> 0
    h = Math.imul(h ^ (h >>> 15), 0x846CA68B) >>> 0
    h = (h ^ (h >>> 16)) >>> 0
    return h / 4294967296 < Math.min(p, 0.9)
}

// Opening variety: early in the game, any move within this many pawns of the best one can be
// played (closer ones more often), so engine-vs-engine games don't follow the same 20 moves every
// time. It fades out over the first OPENING_PLIES half-moves and never gives up a forced mate.
const VARIETY_MARGIN = 0.15

// Pruning helpers (see null-move pruning and late move reductions in the search).
const NULL_WINDOW = 0.001
const hasOfficers = (board, color) => {
    for(let i = 0; i < board.length; i++){
        const c = board[i]
        if(c.color == color && c.piece && 'nbrqNBRQ'.includes(c.piece)) return true
    }
    return false
}
const OPENING_PLIES = 16

// ---- Search experiments ----
// Each switch is off by default, so bots play exactly as before until one is turned on (the search
// baseline test guards that). Measure one with `npm run match -- adaKessler adaKessler 200
// --seconds 0.5 --features '{"pvs":true}'`, and once it proves itself, make it the default (and bump
// ENGINE_VERSION).
//   checkBonus  - actually apply the check bonus (it never applied: see staticScore), to the side
//                 that gave check, i.e. when the side to move is in check
//   pvs         - principal variation search: after the first move, try the rest with a zero-width
//                 window and only search one properly if it beats the best so far
//   aspiration  - start each deeper iteration with a narrow window around the last score
//   delta       - quiescence: skip a capture that can't lift the score to alpha even if it wins the piece
//   badCaptures - quiescence: skip a capture by a more valuable piece of a defended, cheaper one
//   futility    - one move from the horizon, skip quiet non-checking moves when the position is too
//                 far below alpha for a quiet move to rescue
//   nullMove    - null-move pruning (implemented long ago, but off)
const SEARCH_FEATURES = ['checkBonus', 'pvs', 'aspiration', 'delta', 'badCaptures', 'futility', 'nullMove']
// What strong bots (depth 4+) search with unless told otherwise. All six together beat the old search
// 115-74 (=11) over 200 games at 0.5 s a move (+72 Elo, 95%: +26 to +122). checkBonus isn't here:
// with the value Ada evolved while it did nothing (3.67) it lost badly, so it needs a sane value first.
const DEFAULT_STRONG_FEATURES = Object.freeze({ pvs: true, aspiration: true, delta: true, badCaptures: true, futility: true, nullMove: true })
const ASPIRATION_WINDOW = 0.5
const DELTA_MARGIN = 2
const FUTILITY_MARGIN = 1.5

const iterativeDeepening = (rootBoard, rootTurn, rootEnPassant, maxDepth, timeLimitMs, evaluate, seen = null, recentOwnMoves = [], quiescence = false, oversight = 0, { variety = 0, extendChecks = false, prune = false, checkBonus = CHECK_BONUS, cacheEval = true, features = null, info = null } = {}) => {
    const F = features || {}
    for(const k of Object.keys(F)) if(!SEARCH_FEATURES.includes(k)) throw new Error(`Unknown search feature "${k}"`)
    const nullMoves = prune === true || prune == 'null' || Boolean(F.nullMove)
    // Reductions would cut short exactly the near-best alternatives opening variety picks from,
    // so they only start once the opening is over.
    const reductions = (prune === true || prune == 'lmr') && !variety
    // Root moves scored within `variety` of the best, from the last finished iteration.
    let rootScores = null
    let iterationScores = null
    let rootDepth = 0
    const isBlind = oversight ? blindSpotCheck(oversight, (Math.random() * 4294967296) >>> 0) : null
    // Splits moves into the ones this bot notices and the ones it doesn't. The unnoticed ones are
    // only looked at if none of the noticed ones turn out to be legal.
    const noticed = (board, moves, inCheck) => {
        if(!isBlind) return { moves, visible: moves.length }
        const seen = [], missed = []
        for(const m of moves) (isBlind(board, m, inCheck) ? missed : seen).push(m)
        return { moves: seen, missed, visible: seen.length }
    }

    // Cells each of our pieces has recently stood on, traced back through our own recent moves.
    const recentCells = from => {
        const cells = new Set()
        let cell = from
        for(let i = recentOwnMoves.length - 1; i >= 0; i--){
            if(recentOwnMoves[i].to == cell){
                cell = recentOwnMoves[i].from
                cells.add(cell)
            }
        }
        return cells
    }

    let bestMove = null
    const startTime = Date.now()

    // The time limit only applies once depth 1 is done: a bot must always finish at least a
    // one-move search, or it would fall back to an arbitrary move (and shuffle the same piece).
    let enforceTime = false

    // Transposition table: positions already searched this move, keyed by board + side to move.
    // The same position is often reached by different move orders; this skips re-searching it and
    // remembers which move was best, so later passes try that move first.
    const table = new Map()
    const sameMove = (a, b) => a && b && a.from == b.from && a.to == b.to

    // Move ordering memory: "killer" quiet moves that caused a cutoff at each depth, and a history
    // score for every from->to pair that has caused cutoffs anywhere. Trying good moves first lets
    // alpha-beta prune far more of the tree.
    const killers = []
    const history = new Int32Array(91 * 91)
    const quietScore = (m, ply) => {
        const k = killers[ply]
        if(k && sameMove(m, k[0])) return 900
        if(k && sameMove(m, k[1])) return 800
        return Math.min(700, history[m.from * 91 + m.to])
    }

    // Every caller passes enPassant = null, and maximizingColor is the same for the whole search,
    // so board + side to move fully determine the score - which is what the cache is keyed on.
    // Off for bots whose evaluation adds random noise (caching would freeze the noise per position).
    const generation = ++evalGeneration
    const staticScore = (board, turn, maximizingColor, enPassant) => {
        searchStats.evalRequests++
        let slot = -1
        if(cacheEval && enPassant == null){
            hashBoard(board, turn)
            slot = hashA & (EVAL_CACHE_SIZE - 1)
            if(evalCacheGen[slot] == generation && evalCacheA[slot] == hashA && evalCacheB[slot] == hashB){
                searchStats.evalCacheHits++
                return evalCacheScore[slot]
            }
        }
        // NOTE: there used to be `if(kingAttacked(board, other(turn))) s += checkBonus` here, but
        // every caller has already rejected positions where the side that just moved left its own
        // king attacked, so it was never true - the check bonus has never applied (0 times in the
        // search baseline). Removed for speed; applying the bonus properly (when the side to move is
        // in check) would change how every bot plays, so it needs its own match test.
        let s = evaluate(board, maximizingColor, enPassant, turn)
        // The check bonus done right (experiment): the side to move is in check, so the other side gave it.
        if(F.checkBonus && kingAttacked(board, turn)) s += turn == maximizingColor ? -checkBonus : checkBonus
        if(slot >= 0){ evalCacheGen[slot] = generation; evalCacheA[slot] = hashA; evalCacheB[slot] = hashB; evalCacheScore[slot] = s }
        return s
    }

    // Quiescence search: at the depth limit, keep playing out captures (and promotions) until the position is
    // quiet, so the bot never stops halfway through a trade ("I won a pawn!" - and then the
    // recapture it didn't look at takes a knight). The side to move may also "stand pat" and
    // decline to capture, so this only ever finds captures that actually help.
    const quiesce = (board, turn, alpha, beta, maximizingColor, ply, qDepth) => {
        if(enforceTime && Date.now() - startTime > timeLimitMs) return { timeout: true }
        if(kingAttacked(board, other(turn))) return { illegal: true }

        const maximizing = turn == maximizingColor
        const standPat = staticScore(board, turn, maximizingColor, null)

        if(kingAttacked(board, turn) && !hasLegalMove(board, turn)){
            return { score: turn != maximizingColor ? (MATE - ply) : (-MATE + ply) }
        }

        if(!qDepth) return { score: standPat }

        let value = standPat
        if(maximizing){ if(value >= beta) return { score: value }; alpha = Math.max(alpha, value) }
        else { if(value <= alpha) return { score: value }; beta = Math.min(beta, value) }

        const captures = noticed(board, pseudoMoves(board, turn, null).filter(m => board[m.to].piece || isPromotion(board, m)), false).moves
        const captureScores = new Array(captures.length)
        for(let k = 0; k < captures.length; k++) captureScores[k] = orderScore(board, captures[k])
        sortByScore(captures, captureScores)

        for(const move of captures){
            const victim = (pieceValues[LOWER[board[move.to].piece]] || 0) + (isPromotion(board, move) ? (pieceValues.q || 9) : 0)
            // Delta pruning (experiment): even winning this piece outright can't reach the window.
            if(F.delta && (maximizing ? standPat + victim + DELTA_MARGIN < alpha : standPat - victim - DELTA_MARGIN > beta)) continue
            const next = playOnCopy(board, move.from, move.to)
            // Bad captures (experiment): a more valuable piece taking a cheaper one that's defended.
            if(F.badCaptures && (pieceValues[LOWER[board[move.from].piece]] || 0) > victim && cellAttackedBy(next, move.to, other(turn))) continue
            const r = quiesce(next, other(turn), alpha, beta, maximizingColor, ply + 1, qDepth - 1)
            if(r.timeout) return r
            if(r.illegal) continue

            if(maximizing ? r.score > value : r.score < value) value = r.score
            if(maximizing) alpha = Math.max(alpha, value)
            else beta = Math.min(beta, value)
            if(beta <= alpha) break
        }

        return { score: value }
    }

    const search = (board, turn, enPassant, depth, alpha, beta, maximizingColor, ply, allowNull = true) => {
        if(enforceTime && Date.now() - startTime > timeLimitMs) return { timeout: true }

        // The previous move left its own king in check: not a legal position.
        if(ply > 0 && kingAttacked(board, other(turn))) return { illegal: true }

        // Any position (at any depth) that already happened in the game counts as a draw by
        // repetition - including ones the opponent could steer back into with their reply.
        const fen = ply > 0 ? boardToFen(board) : null
        if(fen && seen?.size && seen.has(`${fen}|${turn}`)) return { score: REPETITION_SCORE, move: null }

        const inCheck = kingAttacked(board, turn)
        const mateScore = _ => turn != maximizingColor ? (MATE - ply) : (-MATE + ply)

        // Check extension: when a side is in check, look one move further. Checks are forcing, so
        // this costs little and lets the search see long mating attacks through to the end.
        if(extendChecks && inCheck && ply > 0 && ply < rootDepth * 2 + 2) depth++

        if(!depth && quiescence && ply > 0) return quiesce(board, turn, alpha, beta, maximizingColor, ply, QUIESCENCE_DEPTH)

        if(!depth){
            // Full mate detection needs a legal move search, so at leaves only do it when in check
            // (a stalemate at a leaf is rare enough to ignore).
            if(inCheck && !hasLegalMove(board, turn)) return { score: mateScore(), move: null }

            searchStats.evalRequests++
            // (No check bonus by default: see the note in staticScore - it could never apply here either.)
            let s = evaluate(board, maximizingColor, enPassant, turn)
            if(F.checkBonus && inCheck) s += turn == maximizingColor ? -checkBonus : checkBonus
            return { score: s, move: null }
        }

        const key = fen ? fen + turn : null
        const cached = key && table.get(key)
        if(cached && cached.depth >= depth){
            if(cached.flag == TT_EXACT) return { score: cached.score, move: cached.move }
            if(cached.flag == TT_LOWER && cached.score >= beta) return { score: cached.score, move: cached.move }
            if(cached.flag == TT_UPPER && cached.score <= alpha) return { score: cached.score, move: cached.move }
        }

        // Null-move pruning: let the side to move "pass". If the position is still so good that
        // the opponent can't bring it back within the window even with a free move, searching it
        // properly is a waste of time. Skipped in check, right after another pass, and when only
        // pawns are left (where passing can genuinely be better than any move: zugzwang).
        const maximizing = turn == maximizingColor
        if(nullMoves && allowNull && ply > 0 && depth >= 3 && !inCheck && Number.isFinite(maximizing ? beta : alpha) && hasOfficers(board, turn)
            // Only worth trying when the position already looks good for the side to move.
            && (maximizing ? staticScore(board, turn, maximizingColor, null) >= beta : staticScore(board, turn, maximizingColor, null) <= alpha)){
            const R = depth >= 6 ? 3 : 2
            const r = maximizing
                ? search(board, other(turn), null, depth - 1 - R, beta - NULL_WINDOW, beta, maximizingColor, ply + 1, false)
                : search(board, other(turn), null, depth - 1 - R, alpha, alpha + NULL_WINDOW, maximizingColor, ply + 1, false)
            if(r.timeout) return r
            if(!r.illegal && Math.abs(r.score) < MATE - 1000){
                if(maximizing && r.score >= beta) return { score: beta, move: null }
                if(!maximizing && r.score <= alpha) return { score: alpha, move: null }
            }
        }

        const { moves, missed } = noticed(board, pseudoMoves(board, turn, ply == 0 ? enPassant : null), inCheck)

        // At the root, shuffle before sorting so equally-good moves are chosen at random.
        // Otherwise ties go to whichever piece comes first on the board, and a bot with nothing
        // better to do keeps moving that same piece (often a back-rank rook) around.
        if(ply == 0){
            for(let i = moves.length - 1; i > 0; i--){
                const j = Math.floor(Math.random() * (i + 1))
                ;[moves[i], moves[j]] = [moves[j], moves[i]]
            }
        }

        const hint = cached?.move || (ply == 0 ? bestMove : null)
        const moveScores = new Array(moves.length)
        for(let k = 0; k < moves.length; k++){
            const m = moves[k]
            moveScores[k] = sameMove(m, hint) ? 1e9 : (board[m.to].piece ? orderScore(board, m) : quietScore(m, ply))
        }
        sortByScore(moves, moveScores)

        const alphaStart = alpha, betaStart = beta
        let bestLocal = null
        let legalCount = 0
        let value = maximizing ? -Infinity : Infinity

        // Moves the bot didn't notice go last, and only count if nothing it did notice was legal.
        const visibleCount = moves.length
        if(missed?.length) moves.push(...missed)

        // Futility pruning (experiment): one move from the horizon, how good the position is right now.
        const futilityBase = F.futility && depth == 1 && ply > 0 && !inCheck ? staticScore(board, turn, maximizingColor, null) : null
        // PVS (experiment) needs a finite bound to build its zero-width window from, and stays off at a
        // root that keeps its window open for opening variety.
        const pvs = F.pvs && !(ply == 0 && variety)

        for(let i = 0; i < moves.length; i++){
            const move = moves[i]
            if(i >= visibleCount && legalCount) break
            const nextBoard = playOnCopy(board, move.from, move.to)

            // Late move reductions: moves are ordered best-first, so a quiet move far down the
            // list is rarely the best. Look at it one move shallower with a narrow window first,
            // and only search it properly if it turns out better than expected.
            let r = null
            const quiet = !board[move.to].piece && !isPromotion(board, move)
            if(futilityBase != null && legalCount && quiet && i < visibleCount && !kingAttacked(nextBoard, other(turn))
                && (maximizing ? futilityBase + FUTILITY_MARGIN <= alpha : futilityBase - FUTILITY_MARGIN >= beta)) continue

            // Checks are never reduced: they're the forcing moves tactics are made of.
            if(reductions && ply > 0 && depth >= 3 && i >= 3 && i < visibleCount && quiet && !inCheck && Number.isFinite(maximizing ? alpha : beta)
                && !kingAttacked(nextBoard, other(turn))){
                const reduction = i >= 8 && depth >= 5 ? 2 : 1
                r = maximizing
                    ? search(nextBoard, other(turn), null, depth - 1 - reduction, alpha, alpha + NULL_WINDOW, maximizingColor, ply + 1)
                    : search(nextBoard, other(turn), null, depth - 1 - reduction, beta - NULL_WINDOW, beta, maximizingColor, ply + 1)
                if(r.timeout) return r
                // Promising after all (or illegal): fall through to the full search.
                if(r.illegal || (maximizing ? r.score > alpha : r.score < beta)) r = null
            }

            // PVS: after the first legal move, a zero-width window just asks "is this one better?";
            // only a move that says yes gets searched again with the real window.
            if(!r && pvs && legalCount && Number.isFinite(maximizing ? alpha : beta)){
                r = maximizing
                    ? search(nextBoard, other(turn), null, depth - 1, alpha, alpha + NULL_WINDOW, maximizingColor, ply + 1)
                    : search(nextBoard, other(turn), null, depth - 1, beta - NULL_WINDOW, beta, maximizingColor, ply + 1)
                if(r.timeout) return r
                if(!r.illegal && r.score > alpha && r.score < beta) r = null
            }

            // En passant only lasts one move, so children search without it.
            if(!r) r = search(nextBoard, other(turn), null, depth - 1, alpha, beta, maximizingColor, ply + 1)
            if(r.timeout) return r
            if(r.illegal) continue
            legalCount++

            let score = r.score
            if(ply == 0 && !board[move.to].piece && recentCells(move.from).has(move.to)) score -= SHUFFLE_PENALTY

            if(maximizing ? score > value : score < value){
                value = score
                bestLocal = move
            }
            if(ply == 0 && variety && score > alpha) iterationScores.push({ move, score })

            // With opening variety on, the root keeps its window open a little below the best
            // score, so moves that are nearly as good get exact scores too.
            if(maximizing){
                alpha = Math.max(alpha, ply == 0 && variety ? value - variety : value)
            }
            else {
                beta = Math.min(beta, value)
            }

            if(beta <= alpha){
                if(!board[move.to].piece){
                    const k = killers[ply] || (killers[ply] = [null, null])
                    if(!sameMove(move, k[0])){ k[1] = k[0]; k[0] = move }
                    history[move.from * 91 + move.to] += depth * depth
                }
                break
            }
        }

        if(!legalCount) return { score: inCheck ? mateScore() : 0, move: null }

        if(key){
            const flag = value <= alphaStart ? TT_UPPER : value >= betaStart ? TT_LOWER : TT_EXACT
            table.set(key, { depth, score: value, flag, move: bestLocal })
        }

        return { score: value, move: bestLocal }
    }

    let bestScore = null
    for(let depth = 1; depth <= maxDepth; depth++){
        enforceTime = depth > 1
        rootDepth = depth
        iterationScores = []
        let r
        // Aspiration windows (experiment): expect a score near the last one; if it lands outside the
        // window, search again with the full window.
        if(F.aspiration && !variety && depth >= 3 && bestScore != null && Math.abs(bestScore) < MATE - 1000){
            const lo = bestScore - ASPIRATION_WINDOW, hi = bestScore + ASPIRATION_WINDOW
            r = search(rootBoard, rootTurn, rootEnPassant, depth, lo, hi, rootTurn, 0)
            if(!r.timeout && (r.score <= lo || r.score >= hi)){ iterationScores = []; r = search(rootBoard, rootTurn, rootEnPassant, depth, -Infinity, Infinity, rootTurn, 0) }
        }
        else r = search(rootBoard, rootTurn, rootEnPassant, depth, -Infinity, Infinity, rootTurn, 0)
        if(r.timeout) break

        bestMove = r.move || bestMove
        bestScore = r.score
        rootScores = iterationScores
        // `info` (optional): the last completed iteration's score (from rootTurn's side) and depth.
        if(info){ info.score = r.score; info.depth = depth }

        // Found a forced mate: looking deeper can't find a faster one.
        if(r.score > MATE - 1000) break
    }

    // Pick among the near-best moves, weighting each by how close it is to the best.
    if(variety && rootScores?.length && bestScore != null && Math.abs(bestScore) < MATE - 1000){
        // King walks don't count as variety (unless the king move really is the best one).
        const close = rootScores.filter(c => c.score > bestScore - variety &&
            (c.move == bestMove || rootBoard[c.move.from].piece.toLowerCase() != 'k'))
        const weights = close.map(c => 1 - (bestScore - c.score) / variety * 0.8)
        let pick = Math.random() * weights.reduce((a, b) => a + b, 0)
        for(let i = 0; i < close.length; i++){
            pick -= weights[i]
            if(pick <= 0) return close[i].move
        }
    }

    return bestMove
}

// Parses the FEN, runs a timeboxed alpha-beta search, and returns a ready-to-play move.
// Falls back to any legal move if the search times out before finishing depth 1 (e.g. a cold start),
// so a bot never silently stalls the game by returning nothing.
//
// Two optional "personality" knobs make weaker but still sensible opponents:
//   noise          - random error (in pawns) added to every position the bot evaluates, so it
//                    misjudges close positions the way a human does
//   blunderChance  - probability of skipping the search and playing a random legal move
//   oversight      - 0-1, how often a move goes unnoticed (see blindSpotCheck): the human way to
//                    miss a mate in 1 or hang a piece
// `timeBudgetMs` (optional) caps thinking time when the bot is on a clock.
const searchBot = ({ fen, turn, enPassant, seen = null, recentOwnMoves = null, lastOwnMove = null, ply = null, maxDepth, timeLimitMs, timeBudgetMs = null, evaluate, noise = 0, blunderChance = 0, quiescence = false, oversight = 0, prune = null, checkBonus = CHECK_BONUS, features = null }) => {
    if(timeBudgetMs != null) timeLimitMs = Math.min(timeLimitMs, timeBudgetMs)
    const board = parseFen(fen)

    // The stronger bots (4+ moves deep) get the full treatment: a deeper search as pieces come off
    // (with fewer pieces each move is far cheaper, so the time limit becomes the real cap), check
    // extensions, late move reductions, and some variety in the opening.
    //
    // Null-move pruning is available too (prune: 'null' or true) but is off: in test matches at 1s
    // a move, reductions alone scored 8.5/12 against the old search, null-move 8/12, both 7/12.
    const strong = maxDepth >= 4
    let depthLimit = maxDepth
    if(strong){
        const pieces = board.filter(c => c.piece && c.piece.toLowerCase() != 'k').length
        depthLimit += pieces <= 6 ? 8 : pieces <= 10 ? 5 : pieces <= 16 ? 2 : 0
    }
    const variety = strong && ply != null && ply < OPENING_PLIES ? VARIETY_MARGIN * (1 - ply / OPENING_PLIES) : 0
    const legal = generateAllMoves(board, turn, enPassant)
    if(!legal.length) return null

    let move = null

    if(blunderChance && Math.random() < blunderChance){
        move = legal[Math.floor(Math.random() * legal.length)]
    }
    else {
        const noisyEvaluate = noise
            ? (b, color, ep, toMove) => evaluate(b, color, ep, toMove) + (Math.random() * 2 - 1) * noise
            : evaluate
        const seenSet = Array.isArray(seen) ? new Set(seen) : null
        const recent = recentOwnMoves || (lastOwnMove ? [lastOwnMove] : [])
        // `features` given explicitly (A/B matches) replaces the defaults; weaker bots keep the plain search.
        const searchFeatures = features ?? (strong ? DEFAULT_STRONG_FEATURES : null)
        move = iterativeDeepening(board, turn, enPassant, depthLimit, timeLimitMs, noisyEvaluate, seenSet, recent, quiescence, oversight, { variety, extendChecks: strong, prune: prune ?? (strong ? 'lmr' : false), checkBonus, cacheEval: !noise, features: searchFeatures }) || legal[0]
    }

    const piece = board[move.from]
    if(piece?.piece?.toLowerCase() == 'p' && promotionCells[turn].includes(move.to)){
        return {...move, promotion: 'q'}
    }

    return move
}

const EVALUATORS = {
    material: evaluateMaterial,
    central: evaluateCentral,
    positional: evaluatePositional,
    master: evaluateMaster
}

// Builds a complete bot module from a profile and search settings, e.g.
//   makeEngineBot({ id, name, description, category, icon, elo }, { maxDepth: 2, timeLimitMs: 800, eval: 'central', noise: 0.5 })
const makeEngineBot = (profile, { eval: evalName = 'material', ...search }) => {
    const evaluate = EVALUATORS[evalName]
    if(!evaluate) throw new Error(`Unknown evaluator "${evalName}" for bot ${profile.id}`)

    return {
        ...profile,
        play: state => searchBot({ ...state, evaluate, ...search })
    }
}

module.exports = {
    ENGINE_VERSION,
    kingAttacked,
    pseudoMoves,
    playOnCopy,
    pieceValues,
    promotionCells,
    generateAllMoves,
    iterativeDeepening,
    searchBot,
    searchStats,
    SEARCH_FEATURES,
    DEFAULT_STRONG_FEATURES,
    makeEngineBot,
    evaluateWeighted,
    DEFAULT_WEIGHTS,
    PRESET_WEIGHTS: { material: MATERIAL_WEIGHTS, central: CENTRAL_WEIGHTS, positional: POSITIONAL_WEIGHTS, master: MASTER_WEIGHTS },
    evaluateMaterial,
    evaluateCentral,
    evaluatePositional,
    evaluateMaster
}
