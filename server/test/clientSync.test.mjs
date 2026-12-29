import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

// The client's files are browser modules, but its package.json says commonjs.
registerHooks({
    load: (url, context, next) => next(url, url.includes('/client/js/') ? { ...context, format: 'module' } : context)
})

// Drives the real client modules with a fake socket and just enough of a page to load them.
const element = () => ({
    classList: { add(){}, remove(){}, toggle(){}, contains: () => false },
    style: {}, dataset: {}, append(){}, appendChild(){}, replaceChildren(){}, addEventListener(){}
})
globalThis.window ??= { location: { hostname: 'localhost', port: '8000', protocol: 'http:' }, addEventListener(){} }
globalThis.document ??= { getElementById: element, createElement: element, querySelector: element, querySelectorAll: () => [], addEventListener(){} }
globalThis.localStorage ??= { getItem: () => null, setItem(){} }
globalThis.WebSocket = class { static OPEN = 1; readyState = 1; sent = []; send(m){ this.sent.push(JSON.parse(m)) } }

const { Game } = await import('../../client/js/game.js')
const { Piece } = await import('../../client/js/piece.js')
const { Cell } = await import('../../client/js/cell.js')
const { setupNetwork } = await import('../../client/js/network.js')
const { setPremove } = await import('../../client/js/premove.js')

const SIZE = 50
const FROM = 0, TO = 1, OTHER = 2, BOT_FROM = 3, BOT_TO = 4

const setup = () => {
    setupNetwork(() => {})
    Game.cells = [0, 1, 2, 3, 4].map(n => new Cell(n * 200, 0, n, n, -n, 0, SIZE, null))
    const place = (letter, num) => {
        const piece = new Piece(letter, Game.cells[num].x, 0, SIZE, null)
        piece.currentCell = Game.cells[num]
        return piece
    }
    const king = place('K', FROM), botKing = place('k', BOT_FROM)
    Object.assign(Game, {
        pieces: [king, botKing], mouse: { x: 0, y: 0, pressed: false }, state: 'playing',
        playerColor: 'white', turn: 'white', viewPly: null, premoves: [], pendingMove: null,
        draggedPiece: null, selectedPiece: null, legalMoves: [], legalMap: { [FROM]: [TO, OTHER] },
        positions: [''], plyMoves: []
    })
    return { king, botKing }
}

const receive = msg => Game.socket.onmessage({ data: JSON.stringify(msg) })
const attempts = () => Game.socket.sent.filter(m => m.type == 'attemptMove')
const press = num => { Object.assign(Game.mouse, { x: Game.cells[num].x, y: 0, pressed: true }); tick() }
const release = num => { Object.assign(Game.mouse, { x: Game.cells[num].x, y: 0, pressed: false }); tick() }
const tick = () => Game.pieces.forEach(p => p.update())

const confirmMove = () => receive({ type: 'move', from: FROM, to: TO, fen: '', turn: 'black', legal: {} })
const botMove = (legal = { [TO]: [OTHER] }) => receive({ type: 'move', from: BOT_FROM, to: BOT_TO, fen: '', turn: 'white', legal })

// Answers any attempts after the first the way the server does.
const rejectExtras = () => attempts().slice(1).forEach(() => receive({ type: 'illegalMove', reason: 'Not your turn' }))

test('re-grabbing a piece whose move is in flight cannot put it back on its old cell', () => {
    const { king } = setup()
    king.tapMoveTo(Game.cells[TO])
    king.x = Game.cells[FROM].x
    press(FROM)                 // grabbed again before the server confirms
    assert.equal(king.isDragging, true)
    confirmMove()
    release(OTHER)
    rejectExtras()
    botMove()
    assert.equal(king.currentCell.num, TO)
    assert.equal(king.targetX, Game.cells[TO].x)
})

test('the same holds when the move in flight was a premove', () => {
    const { king } = setup()
    Game.turn = 'black'
    setPremove(FROM, TO)
    botMove({ [FROM]: [TO, OTHER] })
    assert.equal(attempts().length, 1)
    king.x = Game.cells[FROM].x
    press(FROM)
    confirmMove()
    release(OTHER)
    rejectExtras()
    assert.equal(king.currentCell.num, TO)
    assert.equal(king.targetX, Game.cells[TO].x)
})

test('an illegal move glides back to the real cell', () => {
    const { king } = setup()
    king.tapMoveTo(Game.cells[OTHER])
    receive({ type: 'illegalMove', reason: 'nope' })
    assert.equal(king.currentCell.num, FROM)
    assert.equal(king.targetX, Game.cells[FROM].x)
})

test('a piece picked up as your previous move is confirmed is queued as a premove', () => {
    const { king } = setup()
    const rook = new Piece('R', Game.cells[OTHER].x, 0, SIZE, null)
    rook.currentCell = Game.cells[OTHER]
    Game.pieces.push(rook)
    Game.legalMap = { [FROM]: [TO], [OTHER]: [BOT_FROM] }
    king.tapMoveTo(Game.cells[TO])
    press(OTHER)
    confirmMove()
    release(BOT_FROM)
    assert.equal(attempts().length, 1)
    assert.deepEqual(Game.premoves, [{ from: OTHER, to: BOT_FROM }])
})
