const { test } = require('node:test')
const assert = require('node:assert')
const { parseFen } = require('../src/game/moves')
const { extractFeatures, evaluateLinear, NEG, FEATURE_NAMES } = require('../src/ai/linearEval')
const { evaluateWeighted } = require('../src/ai/engine')

// Play random games and keep every position along the way.
const randomPositions = (count, seed) => {
    let s = seed
    const rand = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648
    const { generateAllMoves } = require('../src/ai/engine')
    const { applyMove } = require('../src/game/moves')
    const out = []
    const START = 'bqknbnr2rp1b1p1p2p2p1p3pp4p993P4PP3P1P2P2P1P1B1PR2RNBNQKB'
    let board = parseFen(START), turn = 'white', plies = 0
    while(out.length < count){
        const moves = generateAllMoves(board, turn, null)
        if(!moves.length || plies > 120){ board = parseFen(START); turn = 'white'; plies = 0; continue }
        const m = moves[Math.floor(rand() * moves.length)]
        board = applyMove(board, m.from, m.to)
        turn = turn == 'white' ? 'black' : 'white'
        plies++
        out.push({ board, turn })
    }
    return out
}

// The same position with the colours swapped (board turned 180 degrees) must score exactly the
// opposite: no feature may favour one colour.
const colourMirror = board => board.map((c, i) => {
    const src = board[NEG[i]]
    if(!src.piece) return { ...c, piece: '', color: '' }
    const white = src.color == 'white'
    return { ...c, piece: white ? src.piece.toLowerCase() : src.piece.toUpperCase(), color: white ? 'black' : 'white' }
})

test('every linear feature is colour-symmetric', _ => {
    for(const { board, turn } of randomPositions(400, 7)){
        const a = extractFeatures(board, turn), b = extractFeatures(colourMirror(board), turn == 'white' ? 'black' : 'white')
        assert.strictEqual(a.phase, b.phase)
        const sum = new Map()
        a.idx.forEach((f, k) => sum.set(f, (sum.get(f) || 0) + a.val[k]))
        b.idx.forEach((f, k) => sum.set(f, (sum.get(f) || 0) + b.val[k]))
        for(const [f, v] of sum) assert.ok(Math.abs(v) < 1e-5, `${FEATURE_NAMES[f]} is not symmetric (${v})`)
    }
})

test('evaluateWeighted runs a linear genome through linearEval', _ => {
    const linear = { 'mat.p': [1, 1.5], 'mat.q': [9, 10], 'tempo': [0.1, 0.1], 'pst.n.3': [0.2, 0.1] }
    for(const { board, turn } of randomPositions(50, 3)){
        const direct = evaluateLinear(board, 'black', linear, turn)
        assert.strictEqual(evaluateWeighted(board, 'black', null, { linear }, turn), direct)
        assert.strictEqual(evaluateLinear(board, 'white', linear, turn), -direct)
    }
})
