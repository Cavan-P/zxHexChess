const test = require('node:test')
const assert = require('node:assert')
const http = require('node:http')
const { once } = require('node:events')
const WebSocket = require('ws')
const Room = require('../src/rooms/room')

const fakeSocket = _ => {
    const socket = { readyState: 1, sent: [] }
    socket.send = json => socket.sent.push(JSON.parse(json))
    socket.last = type => socket.sent.filter(m => m.type == type).at(-1)
    return socket
}

const move = (room, color) => {
    const [from, [to]] = Object.entries(room.game.allLegalMoves()).find(([, t]) => t.length)
    assert.ok(room.game.play(color, +from, to).ok)
}

const startedRoom = (options = {}) => {
    const room = new Room('R', options)
    room.scheduleBotMove = _ => {}
    const white = fakeSocket(), black = fakeSocket()
    room.addClient(white)
    if(!options.bots) room.addClient(black)
    move(room, 'white')
    move(room, 'black')
    return { room, white, black, token: white.last('seat').token }
}

test('a dropped player gets their own seat back in a bot game', _ => {
    const { room, white, token } = startedRoom({ bots: { black: 'timothyWells' } })
    room.removeClient(white)
    assert.strictEqual(room.game.result, null)
    assert.ok(!room.destroyed)

    const back = fakeSocket()
    room.addClient(back, { seatToken: token })
    assert.strictEqual(back.last('assignColor').color, 'white')
    assert.strictEqual(back.last('init').history.length, 2)
    assert.deepStrictEqual(room.away, {})
    room.destroy()
})

test('a held seat is not given to a stranger, and a token only fits its own seat', _ => {
    const { room, white, black, token } = startedRoom()
    room.removeClient(white)
    assert.ok(black.last('opponentDisconnected'))

    const stranger = fakeSocket()
    room.addClient(stranger)
    assert.strictEqual(stranger.color, 'spectator')

    const back = fakeSocket()
    room.addClient(back, { seatToken: token })
    assert.strictEqual(back.color, 'white')
    assert.ok(black.last('opponentReconnected'))
    assert.ok(!black.sent.some(m => m.token == token), 'the opponent never sees the token')
    room.destroy()
})

test('a returning player replaces their own dead connection', _ => {
    const { room, white, token } = startedRoom()
    const back = fakeSocket()
    room.addClient(back, { seatToken: token })
    assert.ok(white.last('seatTaken'))
    room.removeClient(white)      // the old one finally closes
    assert.deepStrictEqual(room.away, {})
    assert.strictEqual(room.players.length, 2)
    room.destroy()
})

test('not returning loses to a waiting opponent, but nobody wins if both are gone', _ => {
    let { room, white, black } = startedRoom()
    room.removeClient(white)
    room.giveUpSeat('white')
    assert.strictEqual(black.last('gameOver').result.reason, 'abandonment')
    room.destroy()

    ;({ room, white, black } = startedRoom())
    room.removeClient(white)
    room.removeClient(black)
    room.giveUpSeat('white')
    assert.strictEqual(room.game.result, null)
    assert.ok(room.destroyed)
})

test('over a real connection: pings, resuming, and refusing a bad token', async t => {
    process.env.PING_INTERVAL_MS = '40'
    process.env.PLAYERS_FILE = require('path').join(require('os').tmpdir(), `qrs-none-${process.pid}.json`)
    const server = http.createServer().listen(0, '127.0.0.1')
    await once(server, 'listening')
    const wss = require('../src/websocket')(server)
    t.after(_ => { wss.clients.forEach(c => c.terminate()); wss.close(); server.close(); require('../src/rooms/matchmaker').rooms.forEach(r => r.destroy()) })

    const open = async options => {
        const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}`, options)
        ws.got = []
        ws.on('message', m => ws.got.push(JSON.parse(m)))
        ws.ask = async (msg, reply) => {
            ws.send(JSON.stringify(msg))
            for(let i = 0; i < 100; i++){
                const found = ws.got.find(m => m.type == reply)
                if(found) return found
                await new Promise(r => setTimeout(r, 10))
            }
            assert.fail(`no ${reply}`)
        }
        await once(ws, 'open')
        return ws
    }

    const first = await open()
    await first.ask({ type: 'ping' }, 'pong')
    await first.ask({ type: 'createRoom' }, 'roomJoined')
    const { code, token } = first.got.find(m => m.type == 'seat')
    await new Promise(r => setTimeout(r, 200))
    assert.strictEqual(first.readyState, WebSocket.OPEN, 'a quiet but healthy connection stays open')

    const other = await open()
    await other.ask({ type: 'resumeRoom', code, token, onlyIfVacant: true }, 'resumeFailed')
    first.terminate()
    await new Promise(r => setTimeout(r, 50))

    const back = await open()
    await back.ask({ type: 'resumeRoom', code, token: 'wrong' }, 'resumeFailed')
    assert.strictEqual((await back.ask({ type: 'resumeRoom', code, token }, 'roomJoined')).resumed, true)
    assert.strictEqual(back.got.find(m => m.type == 'assignColor').color, 'white')

    const dead = await open({ autoPong: false })
    await once(dead, 'close')      // stopped answering, so the server lets go of it
})
