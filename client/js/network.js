import { Game } from "./game.js"
import { addChatMessage, addSystemMessage } from "./chat.js"
import { setSystemMessage } from "./utils.js"
import { play } from "./sound.js"
import { currentSeat, saveSeat, forgetSeat } from "./session.js"
import { executePremove, cancelPremove, refreshPremoves } from "./premove.js"

const host = window.location.hostname
const isLocal = host == 'localhost' || host == '127.0.0.1'

const send = msg => {
    if(Game.socket?.readyState == WebSocket.OPEN) Game.socket.send(JSON.stringify(msg))
}

// ------ Connection ------

const PING_EVERY_MS = 20000
const PONG_WITHIN_MS = 10000
const MAX_RETRY_MS = 10000

let connection = null        // the newest socket, open or still connecting
let pingSentAt = null        // when we last asked "still there?", until anything is heard back
let retryTimer = null
let retries = 0
let pageJustLoaded = true

export const setupNetwork = onFenInit => {
    Game.socket = connect(onFenInit)
    clearInterval(setupNetwork.heartbeat)
    setupNetwork.heartbeat = setInterval(_ => checkConnection(onFenInit), PING_EVERY_MS)
    setupNetwork.heartbeat.unref?.()        // (only exists in the tests)

    // Coming back to the tab or back online: find out now rather than at the next tick.
    const wake = _ => { if(document.visibilityState != 'hidden') Game.disconnected ? reconnect(onFenInit) : checkConnection(onFenInit) }
    document.addEventListener('visibilitychange', wake)
    window.addEventListener('online', wake)
}

const checkConnection = onFenInit => {
    if(connection?.readyState != WebSocket.OPEN) return
    if(pingSentAt != null){
        // A connection can die without the browser noticing (the computer slept, the wifi changed).
        if(performance.now() - pingSentAt > PONG_WITHIN_MS) dropped(connection, onFenInit)
        return
    }
    pingSentAt = performance.now()
    send({ type: 'ping' })
    setTimeout(_ => checkPong(onFenInit), PONG_WITHIN_MS + 100)
}

const checkPong = onFenInit => {
    if(pingSentAt != null && performance.now() - pingSentAt > PONG_WITHIN_MS) dropped(connection, onFenInit)
}

const dropped = (socket, onFenInit) => {
    if(socket != connection) return
    connection = null
    pingSentAt = null
    Game.disconnected = true
    socket.close()
    clearTimeout(retryTimer)
    retryTimer = setTimeout(_ => reconnect(onFenInit), Math.min(MAX_RETRY_MS, 500 * 2 ** retries++))
}

const reconnect = onFenInit => {
    if(connection) return
    clearTimeout(retryTimer)
    connect(onFenInit)
}

// Back into the game we were in: after a drop, or after the page was refreshed.
const resumeGame = _ => {
    const inGame = Game.state == 'playing' || Game.state == 'gameOver'
    if(inGame && Game.playerColor == 'spectator') return send({ type: 'resumeRoom', code: Game.roomCode })
    // Another tab's game is only picked up when the page is first opened, never by a tab that
    // was already sitting on the home screen.
    const seat = currentSeat({ includeOtherTabs: pageJustLoaded })
    pageJustLoaded = false
    if(seat) send({ type: 'resumeRoom', ...seat })
    else if(inGame) handleResumeFailed()
}

const handleResumeFailed = _ => {
    forgetSeat()
    if(Game.state == 'playing') Game.onGameLost?.('That game is no longer on the server, so it couldn\'t be resumed.')
}

const connect = onFenInit => {
    const protocol = window.location.protocol == 'https:' ? 'wss' : 'ws'
    const port = isLocal ? `:${window.location.port || 8000}` : ''
    const socket = new WebSocket(`${protocol}://${host}${port}`)
    connection = socket

    socket.onopen = _ => {
        if(socket != connection) return
        Game.socket = socket
        Game.disconnected = false
        retries = 0
        Game.onConnected?.()
        send({ type: 'getBotList' })
        send({ type: 'getLobby' })
        resumeGame()
    }

    socket.onmessage = msg => {
        if(socket != connection) return
        pingSentAt = null
        const data = JSON.parse(msg.data)

        // Clock snapshots ride along on init/move/gameOver; remember when we got each one so the
        // display can count down smoothly between server updates.
        if('clock' in data){
            Game.clock = data.clock
            Game.clockReceivedAt = performance.now()
        }

        switch(data.type){
            case 'roomCreated':
                Game.onRoomCreated?.(data.code)
                setRoomCodeDisplay(data.code)
                return

            case 'pong':
                return

            case 'seat':
                saveSeat({ code: data.code, token: data.token })
                return

            case 'seatTaken':
                forgetSeat({ thisTabOnly: true })
                Game.onGameLost?.('This game was opened in another tab or window.')
                return

            case 'resumeFailed':
                handleResumeFailed()
                return

            case 'roomJoined':
                Game.roomCode = data.code
                Game.pendingMove = null
                Game.endSoundPlayed = false
                Game.premoves = []
                Game.onRoomJoined?.(data)
                if(data.code) setRoomCodeDisplay(data.code)
                onFenInit(Game.fen)
                if(Game.result) handleGameOver(Game.result, { quiet: true })
                else if(!data.resumed) play('start')
                return

            case 'error':
                Game.onRoomError?.(data.message)
                return

            case 'init':
                Game.turn = data.turn
                Game.fen = data.fen
                Game.result = data.result || null
                Game.legalMap = data.legal || null
                Game.lastMove = data.lastMove ? { from: data.lastMove.from, to: data.lastMove.to } : null
                Game.check = data.lastMove?.check ?? null
                Game.drawOffer = null
                Game.opponentAway = false
                Game.isPublic = Boolean(data.isPublic)
                Game.positions = data.positions || [data.fen]
                Game.plyMoves = data.plyMoves || []
                Game.viewPly = null
                Game.onHistory?.(data.history || [])
                Game.updatePlayers?.()
                return

            case 'presence':
                Game.presence = { white: data.white, black: data.black }
                Game.updatePlayers?.()
                Game.onDrawOfferChanged?.()
                return

            case 'assignColor':
                Game.playerColor = data.color
                return

            case 'matchInfo':
                Game.matchInfo = { white: data.white, black: data.black }
                Game.onMatchInfo?.(Game.matchInfo)
                return

            case 'chat':
                addChatMessage(data.username, data.payload, false, { bot: data.bot })
                if(data.bot) Game.onBotSpeech?.(data)
                else play('notify')          // bot chatter stays quiet; people get a ping
                return

            case 'move': return handleMove(data)

            case 'gameOver':
                handleGameOver(data.result, { ratings: data.ratings ?? null })
                Game.onRatingsChanged?.()
                return

            case 'profile': return Game.onProfile?.(data.player)
            case 'titleEarned':
                addSystemMessage(`🎉 New title! You're now a ${data.title.name} (${data.title.code}).`)
                play('achievement')
                return
            case 'achievements':
                Game.onAchievements?.(data.earned)
                return
            case 'achievementDefs':
                Game.achievementDefs = data.defs
                return
            case 'registered': return Game.onRegistered?.(data.player, data.token)
            case 'profileInvalid': return Game.onProfileInvalid?.()
            case 'profileError': return Game.onProfileError?.(data.message)
            case 'leaderboard': return Game.onLeaderboard?.(data.players)

            case 'legalMoves':
                Game.legalMoves = data.moves
                return Game.onLegalMoves?.(data.from, data.moves)

            case 'illegalMove':
                play('illegal')
                // Only the drawing is ahead of the server: currentCell changes when a move is
                // confirmed, so it's always the right place to go back to.
                Game.pendingMove?.piece.snapBack()

                Game.pendingMove = null
                Game.selectedPiece = null
                Game.cells.forEach(cell => cell.isLegalTarget = false)
                Game.legalMoves = []
                Game.draggedPiece = null
                return

            case 'promotionRequired': {
                const promoUi = document.getElementById('promotion-ui')
                Game.onPromotionRequired?.()
                promoUi.classList.remove('hidden')
                promoUi.dataset.from = data.from
                promoUi.dataset.to = data.to
                return
            }

            case 'rematchOffered':
                Game.rematchOffer = data.by
                Game.onDrawOfferChanged?.()
                if(data.by != Game.playerColor){
                    addSystemMessage('Your opponent wants a rematch.')
                    play('notify')
                }
                return

            case 'rematchUnavailable':
                addSystemMessage('Your opponent has left, so a rematch isn\'t possible.')
                Game.rematchOffer = null
                Game.onDrawOfferChanged?.()
                return

            case 'drawOffered':
                Game.drawOffer = data.by
                Game.onDrawOfferChanged?.()
                if(data.by != Game.playerColor) play('notify')
                return

            case 'drawDeclined':
                Game.drawOffer = null
                Game.onDrawOfferChanged?.()
                if(data.by != Game.playerColor) addSystemMessage('Your draw offer was declined.')
                return

            case 'opponentDisconnected':
                Game.opponentAway = true
                addSystemMessage(`Your opponent disconnected. If they don't return within ${data.graceSeconds} seconds, you win by abandonment.`)
                return

            case 'opponentReconnected':
                Game.opponentAway = false
                addSystemMessage('Your opponent is back.')
                return

            case 'lobby':
                Game.onLobby?.(data.games)
                return

            case 'botList':
                Game.labEnabled = Boolean(data.labEnabled)
                Game.onBotListReceived?.(data.bots)
                return

            case 'tournamentProgress':
                Game.onTournamentProgress?.(data)
                return

            case 'tournamentComplete':
                Game.onTournamentComplete?.(data)
                return

            case 'labState':
            case 'labUpdate':
            case 'labProgress':
                Game.onLab?.(data)
                return

            case 'trainingProgress':
                Game.onTrainingProgress?.(data)
                return

            case 'trainingComplete':
                Game.onTrainingComplete?.(data)
                return

            case 'botFrozen':
                Game.onBotFrozen?.(data.bot)
                return
        }
    }

    socket.onclose = _ => dropped(socket, onFenInit)
    return socket
}

// Which sound a move makes: promotion > check > capture > plain move.
const moveSound = data => data.promotion ? 'promote' : data.check != null ? 'check' : data.captured ? 'capture' : 'move'

const handleMove = data => {
    if(Game.state == 'idle') return
    if(!data.result) play(moveSound(data))     // a game-ending move gets the end-of-game sound instead
    Game.turn = data.turn
    Game.legalMap = data.legal || null
    Game.pendingMove = null
    Game.drawOffer = null
    Game.onDrawOfferChanged?.()

    const { from, to, fen } = data
    Game.positions?.push(fen)
    Game.plyMoves?.push({ from, to, check: data.check })

    // Looking back at an earlier position: record the move but leave the board alone. Returning to
    // the live position (End / the ⏭ button) catches the board up.
    if(Game.viewPly != null){
        Game.fen = fen
        Game.onMovePlayed?.(data.notation)
        Game.onReviewChanged?.()
        if(data.result) handleGameOver(data.result)
        return
    }

    Game.selectedPiece = null
    Game.check = data.check
    Game.lastMove = { from, to }
    Game.onMovePlayed?.(data.notation)
    Game.updatePlayers?.()

    const piece = Game.pieces.find(p => p.currentCell.num == from)
    const targetCell = Game.cells.find(c => c.num == to)

    if(!piece || !targetCell){
        console.error('Could not apply move, resyncing board', data)
        Game.resyncBoard?.(fen)
    }
    else {
        if(data.captured){
            const capturedCell = data.capturedCell
            Game.pieces = Game.pieces.filter(p => p == piece || p.currentCell.num != capturedCell)
        }

        if(data.promotion) piece.piece = data.promotion

        piece.targetX = targetCell.x
        piece.targetY = targetCell.y
        piece.currentCell = targetCell
    }

    Game.fen = fen
    // A piece still being dragged stays in hand (you might be lining up a premove); only let go
    // of it if it was just captured.
    if(Game.draggedPiece && !Game.pieces.includes(Game.draggedPiece)) Game.draggedPiece = null
    if(!Game.draggedPiece){
        Game.cells.forEach(cell => cell.isLegalTarget = false)
        Game.legalMoves = []
    }

    refreshPremoves()
    if(data.result) handleGameOver(data.result)
    else if(Game.turn == Game.playerColor) executePremove()
}

export const sendRoomCreate = (timeControl, isPublic = false) => send({ type: 'createRoom', timeControl, isPublic })

export const sendRoomJoin = code => send({ type: 'joinRoom', code })

export const sendChatMessage = msg => {
    if(!Game.socket || Game.socket.readyState != WebSocket.OPEN) return

    send({ type: 'chat', payload: msg })
    addChatMessage('You', msg, true)
}

export const setRoomCodeDisplay = code => {
    const el = document.getElementById("room-display")
    if (el) el.textContent = code
}

export const sendStartBotGame = (botId, playerColor = 'white', timeControl = null) => send({ type: 'startBotGame', botId, playerColor, timeControl })
export const sendRematch = _ => send({ type: 'rematch' })

export const sendBotVsBot = (botA, botB, timeControl = null) => send({ type: 'startBotVsBot', botA, botB, timeControl })

export const sendStartTournament = (botIds, gamesPerPairing) => send({ type: 'startTournament', botIds, gamesPerPairing })

export const sendStartTraining = (generations, populationSize, gamesPerMatch, watchable = false, playDepth = 6, playSeconds = 5, continueFrom = null, trainDepth = 3, trainSeconds = 0.25) =>
    send({ type: 'startTraining', generations, populationSize, gamesPerMatch, watchable, playDepth, playSeconds, continueFrom, trainDepth, trainSeconds })
export const sendFreezeBot = botId => send({ type: 'freezeBot', botId })
export const sendWatchLab = watching => send({ type: watching ? 'watchLab' : 'unwatchLab' })

export const sendResign = _ => send({ type: 'resign' })
export const sendOfferDraw = _ => send({ type: 'offerDraw' })
export const sendAcceptDraw = _ => send({ type: 'acceptDraw' })
export const sendDeclineDraw = _ => send({ type: 'declineDraw' })
export const sendLeaveRoom = _ => { forgetSeat(); send({ type: 'leaveRoom' }) }

const colorName = color => color == 'white' ? 'White' : 'Black'

const sideName = color => {
    const info = Game.matchInfo?.[color]
    if(info?.type == 'bot') return info.name
    if(Game.playerColor == color) return 'You'
    return colorName(color)
}

// Turns a server result ({ winner, reason, score }) into a headline and a detail line.
export const describeResult = result => {
    const { winner, reason, score } = result

    if(!winner){
        return { title: 'Draw', detail: `Draw by ${reason} (${score})` }
    }

    const youWon = winner == Game.playerColor
    const youLost = Game.playerColor == 'white' || Game.playerColor == 'black' ? !youWon : false
    const who = sideName(winner)
    const title = youWon ? 'You win!' : youLost ? 'You lose' : `${who} wins`

    const how = {
        checkmate: 'by checkmate',
        stalemate: 'by stalemate',
        resignation: 'by resignation',
        abandonment: 'by abandonment',
        timeout: 'on time'
    }[reason] || `(${reason})`

    return { title, detail: `${colorName(winner)} wins ${how} (${score})` }
}

// Shows "Rating 812 → 826 (+14)" for the viewer's seat once the server reports it.
const renderRatingChange = ratings => {
    const line = document.getElementById('game-over-rating')
    const seated = Game.playerColor == 'white' || Game.playerColor == 'black'
    const change = ratings?.[Game.playerColor]

    line.className = 'mt-3 text-sm font-semibold'

    if(ratings === undefined || !seated){
        line.classList.add('hidden')
        return
    }

    if(!change){
        line.textContent = Game.profile ? 'This game was unrated.' : 'Create a profile to get rated.'
        line.classList.add('text-(--text-muted)')
        return
    }

    const sign = change.delta > 0 ? '+' : change.delta < 0 ? '−' : '±'
    line.textContent = `Rating ${change.before} → ${change.after} (${sign}${Math.abs(change.delta)})`
    line.classList.add(change.delta > 0 ? 'text-(--success)' : change.delta < 0 ? 'text-(--danger)' : 'text-(--text-main)')
}

const handleGameOver = (result, { quiet = false, ratings } = {}) => {
    cancelPremove()
    // Ignore the result of a game we've already left (leaving mid-game resigns, and the server's
    // game-over message arrives after we're back on the home screen).
    if(!result || Game.state == 'idle') return

    Game.state = 'gameOver'
    Game.result = result
    Game.draggedPiece = null
    Game.legalMoves = []
    Game.drawOffer = null
    Game.cells.forEach(c => c.isLegalTarget = false)
    document.getElementById('promotion-ui').classList.add('hidden')
    Game.onDrawOfferChanged?.()

    const { title, detail } = describeResult(result)
    setSystemMessage(detail)
    Game.onGameOver?.()

    if(quiet) return

    // Once per game (the result can arrive twice: with the final move, then on its own).
    if(!Game.endSoundPlayed){
        Game.endSoundPlayed = true
        const seated = Game.playerColor == 'white' || Game.playerColor == 'black'
        play(!result.winner ? 'draw' : !seated || result.winner == Game.playerColor ? 'win' : 'loss')
    }

    const icon = !result.winner ? 'fa-handshake' : result.winner == Game.playerColor ? 'fa-trophy' : 'fa-chess-king'
    document.getElementById('game-over-icon').replaceChildren(Object.assign(document.createElement('i'), { className: `fa-solid ${icon}` }))
    document.getElementById('game-over-title').textContent = title
    document.getElementById('game-over-detail').textContent = detail
    renderRatingChange(ratings)
    document.getElementById('game-over-overlay').classList.remove('hidden')
}
