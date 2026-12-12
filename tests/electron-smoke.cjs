'use strict'

const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { once } = require('node:events')
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { promisify } = require('node:util')

const host = '127.0.0.1'
const root = path.resolve(__dirname, '..')
const packaged = process.env.DSH_DESKTOP_TEST_BINARY

for (const attach of [true, false]) {
  test(attach ? 'attach to external HTTP server' : 'spawn and clean up custom HTTP server', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-desktop-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
    let visited = false
    const server = http.createServer((_, res) => {
      visited = true
      res.end('<title>Local smoke fixture</title>')
    })
    server.listen(0, host)
    await once(server, 'listening')
    const { port } = server.address()
    if (attach) t.after(() => server.close())
    else await new Promise(resolve => server.close(resolve))

    const fixture = path.join(dir, 'fixture.cjs')
    fs.writeFileSync(fixture, [
      "require('node:http').createServer((_, res) => res.end('<title>Fixture</title>'))",
      "  .listen(" + port + ", '127.0.0.1')",
      'setTimeout(() => process.exit(1), 15000)',
    ].join('\n'))
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({
      repoDir: dir, command: [process.execPath, fixture], bootTimeoutMs: 7000,
    }))
    const args = [...(packaged ? [] : [root]), '--smoke', '--user-data-dir=' + dir]
    const { stdout } = await promisify(execFile)(packaged || require('electron'), args, {
      cwd: root, timeout: 20000,
      env: {
        ...process.env, DSH_DESKTOP_HOST: host, DSH_DESKTOP_PORT: String(port),
        DSH_DESKTOP_SMOKE_DIR: dir, DSH_DESKTOP_MODE: 'custom',
        DSH_DESKTOP_BOOT_TIMEOUT: '7000',
        DSH_DESKTOP_REPO: attach ? path.join(dir, 'missing') : dir,
      },
    })
    assert.ok(stdout.includes('SMOKE-OK: http://' + host + ':' + port + ' (spawned=' + !attach + ')'), stdout)
    if (attach) {
      assert.ok(visited)
      assert.ok(server.listening)
    } else {
      const socket = net.connect({ host, port })
      t.after(() => socket.destroy())
      await assert.rejects(once(socket, 'connect'), { code: 'ECONNREFUSED' })
    }
  })
}
