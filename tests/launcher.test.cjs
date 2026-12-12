'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { EventEmitter, once } = require('node:events')
const net = require('node:net')
const { createLauncher } = require('../src/launcher.cjs')

function setup(overrides = {}) {
  const events = []
  const cfg = { host: '127.0.0.1', port: 3080, bootTimeoutMs: 1000 }
  const launcher = createLauncher({
    readSettings: () => cfg,
    spawnDsh: () => { throw new Error('unexpected spawn') },
    probe: async () => false,
    onStarting: () => events.push('starting'),
    onReady: (_, spawned) => events.push(spawned ? 'spawned' : 'attached'),
    onError: message => events.push(message),
    isQuitting: () => false,
    ...overrides,
  })
  return { launcher, events, cfg }
}

test('attaching requires no checkout and leaves the external listener running', async t => {
  const server = net.createServer(socket => socket.end())
  t.after(() => server.close())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { launcher, cfg, events } = setup({ probe: undefined })
  cfg.port = server.address().port
  await launcher.boot()
  await launcher.stop()
  assert.deepEqual(events, ['starting', 'attached'])
  assert.equal(launcher.child, null)
  assert.equal(server.listening, true)
})

test('a missing executable reports the failure once and allows a retry', { timeout: 3000 }, async () => {
  let retry = false
  const { launcher, events } = setup({
    spawnDsh: () => spawn('./missing-dsh-executable', [], { stdio: 'ignore' }),
    probe: async () => retry,
  })
  await launcher.boot()
  assert.equal(events.length, 2)
  assert.match(events[1], /ENOENT/)
  assert.equal(launcher.child, null)
  retry = true
  await launcher.boot()
  assert.equal(events.at(-1), 'attached')
})

test('concurrent retries and stops operate on just one child', async () => {
  const child = new EventEmitter()
  const signals = []
  child.kill = signal => {
    signals.push(signal)
    setImmediate(() => child.emit('exit', null, signal))
  }
  let spawned = 0
  const { launcher, events } = setup({
    spawnDsh() { spawned++; return child },
    probe: async () => spawned > 0,
  })
  await Promise.all([launcher.boot(), launcher.boot(), launcher.boot()])
  assert.deepEqual(events, ['starting', 'spawned'])
  assert.equal(spawned, 1)
  await Promise.all([launcher.stop(), launcher.stop()])
  assert.deepEqual(signals, ['SIGTERM'])
  assert.equal(launcher.child, null)
  assert.equal(events.length, 2)
})

test('a timed-out launch reaps its child before reporting failure', { timeout: 3000 }, async t => {
  let child
  const { launcher, cfg, events } = setup({
    spawnDsh: () => child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 500)'], { stdio: 'ignore' }),
  })
  t.after(() => { if (launcher.child) launcher.child.kill('SIGKILL') })
  cfg.bootTimeoutMs = 40
  await launcher.boot()
  assert.equal(launcher.child, null)
  assert.ok(child.signalCode || child.exitCode !== null)
  assert.equal(events.length, 2)
  assert.match(events[1], /超时/)
})

test('an unresponsive child is escalated only after the grace period', async () => {
  const child = new EventEmitter()
  const signals = []
  child.kill = signal => {
    signals.push(signal)
    if (signal === 'SIGKILL') child.emit('exit', null, signal)
  }
  let spawned = false
  const { launcher, events } = setup({
    spawnDsh() { spawned = true; return child },
    probe: async () => spawned,
  })
  await launcher.boot()
  await launcher.stop(5)
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL'])
  assert.deepEqual(events, ['starting', 'spawned'])
})

test('exiting during readiness probe cannot produce a false success', async () => {
  const child = new EventEmitter()
  let spawned = false
  const { launcher, events } = setup({
    spawnDsh() { spawned = true; return child },
    probe: async () => {
      if (!spawned) return false
      child.emit('exit', 2, null)
      return true
    },
  })
  await launcher.boot()
  assert.equal(events.length, 2)
  assert.match(events[1], /启动失败.*2/)
  assert.equal(launcher.child, null)
})

test('reject invalid settings before spawning or polling', async () => {
  const { launcher, cfg, events } = setup()
  cfg.port = 65536
  await launcher.boot()
  assert.match(events.at(-1), /port/)
  cfg.port = 3080
  cfg.bootTimeoutMs = NaN
  await launcher.boot()
  assert.match(events.at(-1), /bootTimeoutMs/)
})

test('quit during an in-flight probe prevents a new launch', async () => {
  let quitting = false
  const { launcher, events } = setup({
    probe: async () => { quitting = true; return false },
    isQuitting: () => quitting,
  })
  await launcher.boot()
  assert.deepEqual(events, ['starting'])
  assert.equal(launcher.child, null)
})
