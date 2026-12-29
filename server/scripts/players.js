/* Tidies up player profiles. Run it where the live players.json is, with the server stopped:
     npm run players -- list | show <name> | undo-loss <name> [game] | rename <name> <new name> | delete <name>
   PLAYERS_FILE and PORT are honoured, as in the server. */

const fs = require('fs')
const net = require('net')
const { PlayerStore } = require('../src/players/playerStore')

const store = new PlayerStore(process.env.PLAYERS_FILE || undefined)
const port = +process.env.PORT || 8000

const fail = message => { console.error(message); process.exit(1) }

const serverRunning = _ => new Promise(resolve => {
    const probe = net.connect(port, '127.0.0.1')
    const done = up => { probe.destroy(); resolve(up) }
    probe.on('connect', _ => done(true)).on('error', _ => done(false))
    probe.setTimeout(1000, _ => done(false))
})

const summary = p => `${p.name}  ${p.elo}  ${p.wins}W ${p.losses}L ${p.draws}D  created ${new Date(p.createdAt).toLocaleDateString()}`

const find = name => (name && store.findByName(name)) || fail(name ? `No player called "${name}". Try: npm run players -- list` : 'Which player? Put names with spaces in quotes.')

// Everything that changes the file goes through here.
const change = async fn => {
    if(await serverRunning()) fail(`Something is listening on port ${port}, probably the game server. Stop it first: it keeps players in memory and would overwrite this change.`)
    const backup = `${store.filePath}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`
    fs.copyFileSync(store.filePath, backup)
    const res = fn()
    if(res?.error) { fs.unlinkSync(backup); fail(res.error) }
    console.log(`Backup: ${backup}`)
    return res
}

const commands = {
    list(){
        const players = Object.values(store.players).sort((a, b) => b.elo - a.elo)
        console.log(players.length ? players.map(summary).join('\n') : `No players in ${store.filePath}`)
    },

    show(name){
        const p = find(name)
        console.log(summary(p))
        p.history.forEach((h, i) => {
            const diff = i ? h.elo - p.history[i - 1].elo : 0
            console.log(`${String(i).padStart(3)}  ${new Date(h.t).toLocaleString()}  ${h.elo}${i ? `  (${diff >= 0 ? '+' : ''}${diff})` : ''}`)
        })
    },

    async 'undo-loss'(name, game){
        const p = find(name)
        const res = await change(_ => store.undoLoss(p.id, game == null ? null : Number(game)))
        console.log(`${p.name}: ${res.before} -> ${res.after}, now ${p.wins}W ${p.losses}L ${p.draws}D`)
    },

    async rename(name, newName){
        const p = find(name)
        await change(_ => store.rename(p.id, newName))
        console.log(`Renamed to ${p.name}`)
    },

    async delete(name){
        const p = find(name)
        await change(_ => { store.remove(p.id) })
        console.log(`Deleted ${summary(p)}`)
    }
}

const [command, ...args] = process.argv.slice(2)
if(!Object.hasOwn(commands, command || '')) fail('Usage: npm run players -- list | show <name> | undo-loss <name> [game] | rename <name> <new name> | delete <name>')
commands[command](...args)
