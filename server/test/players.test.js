const test = require('node:test')
const assert = require('node:assert')
const os = require('os')
const fs = require('fs')
const path = require('path')
const { PlayerStore, STARTING_ELO } = require('../src/players/playerStore')
const Room = require('../src/rooms/room')

const tempStore = _ => new PlayerStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qrs-')), 'players.json'))

const fakeSocket = profileId => {
    const socket = { readyState: 1, sent: [], profileId }
    socket.send = json => socket.sent.push(JSON.parse(json))
    socket.last = type => socket.sent.filter(m => m.type == type).at(-1)
    return socket
}

test('register, authenticate and reject a wrong token', _ => {
    const store = tempStore()
    const { player, token } = store.register('  Ada   Lovelace ')

    assert.strictEqual(player.name, 'Ada Lovelace')
    assert.strictEqual(player.elo, STARTING_ELO)
    assert.strictEqual(player.tokenHash, undefined)
    assert.ok(store.authenticate(player.id, token))
    assert.strictEqual(store.authenticate(player.id, 'nope'), null)
    assert.strictEqual(store.authenticate('missing', token), null)
})

test('names must be valid and unique (case-insensitive)', _ => {
    const store = tempStore()
    store.register('Rook')
    assert.ok(store.register('rook').error)
    assert.ok(store.register('x').error)
    assert.ok(store.register('<script>').error)
})

test('profiles persist to disk', _ => {
    const store = tempStore()
    const { player, token } = store.register('Persist')
    const reloaded = new PlayerStore(store.filePath)
    assert.ok(reloaded.authenticate(player.id, token))
})

test('an even game moves both ratings by the same amount in opposite directions', _ => {
    const store = tempStore()
    const a = store.register('Alpha').player
    const b = store.register('Bravo').player

    const res = store.recordGame(a.id, b.id, 1)
    assert.strictEqual(res[a.id].delta, 20)         // K=40 while provisional, expected score 0.5
    assert.strictEqual(res[b.id].delta, -20)
    assert.strictEqual(store.get(a.id).wins, 1)
    assert.strictEqual(store.get(b.id).losses, 1)
})

test('beating a much stronger bot gains more than beating a weaker one; bots are unaffected', _ => {
    const store = tempStore()
    const p = store.register('Climber').player
    const vsStrong = store.recordBotGame(p.id, 1600, 1).delta
    const q = store.register('Farmer').player
    const vsWeak = store.recordBotGame(q.id, 300, 1).delta
    assert.ok(vsStrong > vsWeak)
    assert.ok(vsWeak >= 0)
})

test('wins against a bot are remembered; losses are not', _ => {
    const store = tempStore()
    const p = store.register('Hunter').player
    store.recordBotGame(p.id, 500, 0, 'ninaWhitfield')
    assert.deepStrictEqual(Object.keys(store.get(p.id).botsBeaten), [])
    store.recordBotGame(p.id, 500, 1, 'ninaWhitfield')
    store.recordBotGame(p.id, 500, 0.75, 'ninaWhitfield')
    assert.strictEqual(store.get(p.id).botsBeaten.ninaWhitfield.wins, 2)
})

const playOpening = room => {
    // f5-f6 for White, f7... is blocked, so Black answers with a knight move: just use legal ones.
    const { cellName, NUM_CELLS } = require('../src/game/moves')
    const cellOf = n => [...Array(NUM_CELLS).keys()].find(i => cellName(i) == n)
    assert.ok(room.game.play('white', cellOf('f5'), cellOf('f6')).ok)
    const black = room.game.board().find(c => c.color == 'black' && room.game.legalMovesFrom('black', c.cell).length)
    assert.ok(room.game.play('black', black.cell, room.game.legalMovesFrom('black', black.cell)[0]).ok)
}

test('a finished human game updates both profiles and reports the change', _ => {
    const store = tempStore()
    const a = store.register('White Player').player
    const b = store.register('Black Player').player

    const room = new Room('R1', { profiles: store })
    const ws = fakeSocket(a.id), bs = fakeSocket(b.id)
    room.addClient(ws)
    room.addClient(bs)

    assert.strictEqual(bs.last('matchInfo').white.name, 'White Player')

    playOpening(room)
    room.handleMessage(bs, { type: 'resign' })

    const over = ws.last('gameOver')
    assert.strictEqual(over.ratings.white.delta, 20)
    assert.strictEqual(over.ratings.black.delta, -20)
    assert.strictEqual(ws.last('profile').player.elo, STARTING_ELO + 20)
})

test('games resigned before both sides move are unrated', _ => {
    const store = tempStore()
    const a = store.register('Quick One').player
    const b = store.register('Quick Two').player
    const room = new Room('R2', { profiles: store })
    const ws = fakeSocket(a.id), bs = fakeSocket(b.id)
    room.addClient(ws)
    room.addClient(bs)

    room.handleMessage(ws, { type: 'resign' })
    assert.strictEqual(ws.last('gameOver').ratings, null)
    assert.strictEqual(store.get(a.id).gamesPlayed, 0)
})

test('losing to a bot lowers only the player, and never coming back to a game still counts', _ => {
    const store = tempStore()
    const p = store.register('Tab Closer').player
    const room = new Room('R3', { profiles: store, bots: { black: 'timothyWells' }, botMeta: { black: { id: 'timothyWells', name: 'Timothy Wells', elo: 100 } } })
    room.scheduleBotMove = _ => {}       // drive both sides by hand
    const s = fakeSocket(p.id)
    room.addClient(s)

    playOpening(room)
    room.removeClient(s)
    assert.strictEqual(store.get(p.id).losses, 0, 'a dropped connection is not a loss yet')
    room.giveUpSeat('white')
    room.destroy()

    const after = store.get(p.id)
    assert.strictEqual(after.losses, 1)
    assert.ok(after.elo < STARTING_ELO)
})

test('titles: earned from an established peak, kept after a drop, and given to bots by rating', _ => {
    const { titleFor } = require('../src/players/titles')
    assert.strictEqual(titleFor(1199), null)
    assert.strictEqual(titleFor(1200).code, 'HCM')
    assert.strictEqual(titleFor(1850).code, 'HGM')
    assert.strictEqual(titleFor(2500).code, 'HL')

    const store = tempStore()
    const p = store.register('Climber Two').player
    const raw = store.players[p.id]

    // Provisional players have no title, however high they get.
    raw.elo = 1500; raw.gamesPlayed = 5
    assert.strictEqual(store.get(p.id).title, null)

    // Established and over 1400 -> Hex Master, kept after dropping back.
    raw.gamesPlayed = 19
    store.recordBotGame(p.id, 2000, 1)           // 20th game, rating goes up
    assert.strictEqual(store.get(p.id).title.code, 'HM')
    raw.elo = 900
    assert.strictEqual(store.get(p.id).title.code, 'HM')

    const cornelius = require('../src/ai/botManager').getBotList().find(b => b.id == 'corneliusAshby')
    assert.ok(cornelius.title, 'top bots carry titles')
})

test('resetting progress keeps the name and token but wipes rating, record and beaten bots', _ => {
    const store = tempStore()
    const { player, token } = store.register('Fresh Start')
    store.recordBotGame(player.id, 1500, 1, 'elenaVoss')
    store.players[player.id].titlePeak = 1500

    const res = store.resetProgress(player.id)
    assert.strictEqual(res.player.name, 'Fresh Start')
    assert.strictEqual(res.player.elo, STARTING_ELO)
    assert.strictEqual(res.player.gamesPlayed, 0)
    assert.deepStrictEqual(res.player.botsBeaten, {})
    assert.strictEqual(res.player.title, null)
    assert.ok(store.authenticate(player.id, token))
    assert.ok(store.resetProgress('missing').error)
})

test('a finished game awards achievements once and announces them', _ => {
    const store = tempStore()
    const a = store.register('Badge One').player
    const b = store.register('Badge Two').player
    const room = new Room('R9', { profiles: store })
    const ws = fakeSocket(a.id), bs = fakeSocket(b.id)
    room.addClient(ws)
    room.addClient(bs)

    playOpening(room)
    room.handleMessage(bs, { type: 'resign' })

    const earned = ws.last('achievements').earned.map(d => d.id)
    assert.ok(earned.includes('first-game') && earned.includes('live-win'))
    assert.ok(store.get(a.id).achievements['live-win'])
    assert.strictEqual(store.awardAchievements(a.id, ['live-win']).length, 0)
    assert.deepStrictEqual(store.resetProgress(a.id).player.achievements, {})
})

test('undoing a loss restores the rating, including after later games', _ => {
    const store = tempStore()
    const p = store.register('Refresher').player
    store.recordBotGame(p.id, 800, 1)
    const afterWin = store.get(p.id).elo
    const loss = store.recordBotGame(p.id, 800, 0)
    const win = store.recordBotGame(p.id, 800, 1)

    assert.ok(store.undoLoss(p.id).error, 'the latest game was a win')
    assert.deepStrictEqual(store.undoLoss(p.id, 2), { before: win.after, after: win.after - loss.delta })
    const after = store.get(p.id)
    assert.strictEqual(after.elo, afterWin + win.delta)
    assert.deepStrictEqual([after.wins, after.losses, after.gamesPlayed, after.history.length], [2, 0, 2, 3])
    assert.strictEqual(after.history.at(-1).elo, after.elo)
})

test('a removed player frees their name', _ => {
    const store = tempStore()
    store.register('Taken')
    assert.ok(store.register('taken').error)
    assert.ok(store.remove(store.findByName('TAKEN').id))
    assert.ok(store.register('Taken').player)
})
