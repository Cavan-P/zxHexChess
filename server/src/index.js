const express = require('express')
const path = require('path')
const attachWebSocket = require('./websocket')

const PORT = +process.env.PORT || 8000

const app = express()
app.use(express.static(path.join(__dirname, '../../client')))

// Express 5 also calls this callback when listening fails (with the error), so only report success
// when there is no error; failures are handled by the 'error' listener below.
const server = app.listen(PORT, '0.0.0.0', e => {
    if (!e) console.log(`Server running on port ${PORT}`)
})

// Failing to bind is fatal: without this, the uncaughtException handler below swallows it and the
// process idles without serving anything, then exits and gets restarted into the same failure.
server.on('error', e => {
    if (server.listening) return console.error('[server] Server error:', e)
    if (e.code === 'EADDRINUSE') {
        console.error(`[server] Port ${PORT} is already in use - is another copy of this server running? (check \`pm2 ls\`)`)
    } else {
        console.error('[server] Could not start:', e)
    }
    process.exit(1)
})

attachWebSocket(server)

// Last line of defence: log and keep serving rather than dropping every game in progress.
process.on('uncaughtException', e => console.error('[server] Uncaught exception:', e))
process.on('unhandledRejection', e => console.error('[server] Unhandled rejection:', e))
