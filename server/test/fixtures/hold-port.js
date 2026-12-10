// Preloaded with `node --require` by startup.test.js: makes the server's listen() fail with
// EADDRINUSE, as it did in production when two copies ran at once. Simulated rather than holding
// the port for real, because port-sharing rules (and bind timing) differ between Windows and Linux.
const net = require('node:net')

net.Server.prototype.listen = function () {
    const error = Object.assign(new Error(`listen EADDRINUSE: address already in use 0.0.0.0:${process.env.PORT}`), {
        code: 'EADDRINUSE', errno: -98, syscall: 'listen', address: '0.0.0.0', port: +process.env.PORT
    })
    process.nextTick(() => this.emit('error', error))
    return this
}
