const { test } = require('node:test')
const assert = require('node:assert')
const { parseFen, boardToFen, promotionCells, coordToIndex } = require('../src/game/moves')
const { searchBot, evaluateWeighted, playOnCopy, PRESET_WEIGHTS } = require('../src/ai/engine')

const START = 'bqknbnr2rp1b1p1p2p2p1p3pp4p993P4PP3P1P2P2P1P1B1PR2RNBNQKB'
const empty = () => parseFen(START).map(c => ({ ...c, piece: '', color: '' }))
const put = (b, i, p) => { b[i] = { ...b[i], piece: p, color: p == p.toUpperCase() ? 'white' : 'black' } }
const idx = (q, r) => coordToIndex(q, r, -q - r)

test('a pawn reaching the far edge becomes a queen inside the search', _ => {
    const b = empty()
    const to = promotionCells.white[3]
    const [q, r] = b[to].coords
    const from = idx(q, r + 1)
    put(b, from, 'P'); put(b, idx(0, 5), 'K'); put(b, idx(2, -3), 'k')
    assert.strictEqual(playOnCopy(b, from, to)[to].piece, 'Q')

    const bb = empty()
    const toB = promotionCells.black[3]
    const [qb, rb] = bb[toB].coords
    const fromB = idx(qb, rb - 1)
    put(bb, fromB, 'p'); put(bb, idx(0, 5), 'K'); put(bb, idx(2, -3), 'k')
    assert.strictEqual(playOnCopy(bb, fromB, toB)[toB].piece, 'q')
})

// Rook + pawns one step from the edge against a lone bishop: the strong search must promote.
// (Before ENGINE_VERSION 3 the search never turned pawns into queens and shuffled the rook instead.)
test('a winning side with pawns on the brink promotes', _ => {
    const promo = promotionCells.white
    for(let t = 0; t < 3; t++){
        const b = empty()
        for(const c of promo.filter((_, k) => (k + t) % 3 == 0).slice(0, 4)){
            const [q, r] = b[c].coords
            const behind = idx(q, r + 1)
            if(behind != null && behind >= 0) put(b, behind, 'P')
        }
        put(b, idx(0, 5), 'K'); put(b, idx(-2, 4), 'R')
        put(b, idx(3 - t, -2), 'k'); put(b, idx(-3 + t % 2, 0), 'b')
        const m = searchBot({ fen: boardToFen(b), turn: 'white', maxDepth: 4, timeLimitMs: 60000, quiescence: true,
            evaluate: (bd, c, ep, tm) => evaluateWeighted(bd, c, ep, PRESET_WEIGHTS.master, tm) })
        assert.ok(m.promotion, `layout ${t}: played ${m.from}-${m.to} instead of promoting`)
    }
})
