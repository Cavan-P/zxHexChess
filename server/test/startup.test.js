const test = require('node:test')
const assert = require('node:assert')
const net = require('node:net')
const path = require('node:path')
const { spawn } = require('node:child_process')

const ENTRY = path.join(__dirname, '../src/index.js')
const HOLD_PORT = path.join(__dirname, 'fixtures/hold-port.js')

// Starts the real server on `port` and resolves with how it ended (or `running` once it reports it is up).
function startServer(port, nodeArgs = []) {
    return new Promise(resolve => {
        const child = spawn(process.execPath, [...nodeArgs, ENTRY], {
            cwd: path.join(__dirname, '..'),
            env: { ...process.env, PORT: String(port) }
        })
        let output = ''
        const finish = result => { clearTimeout(timer); resolve({ ...result, output }) }
        const collect = d => {
            output += d
            if (output.includes(`Server running on port ${port}`)) {
                child.kill()
                finish({ running: true })
            }
        }
        child.stdout.on('data', collect)
        child.stderr.on('data', collect)
        child.on('exit', code => finish({ running: false, code }))
        const timer = setTimeout(_ => { child.kill(); finish({ running: false, code: 'timeout' }) }, 10000)
    })
}

function freePort() {
    return new Promise(resolve => {
        const s = net.createServer().listen(0, '127.0.0.1', _ => {
            const { port } = s.address()
            s.close(_ => resolve(port))
        })
    })
}

test('exits with a clear message when the port is already taken', async () => {
    const port = await freePort()
    const result = await startServer(port, ['--require', HOLD_PORT])
    assert.strictEqual(result.running, false, result.output)
    assert.strictEqual(result.code, 1, result.output)
    assert.match(result.output, new RegExp(`Port ${port} is already in use`))
})

test('starts normally when the port is free', async () => {
    const result = await startServer(await freePort())
    assert.strictEqual(result.running, true, result.output)
})
