'use strict'

const net = require('node:net')
const { setTimeout: delay } = require('node:timers/promises')

function isPortOpen(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    const done = (open) => { socket.destroy(); resolve(open) }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

/**
 * Own at most one CLI process. Concurrent retries join the same attempt.
 * A pre-existing server never enters the child lifecycle.
 */
function createLauncher({ readSettings, spawnDsh, onStarting, onReady, onError, isQuitting, probe = isPortOpen }) {
  let pending = null
  let owned = null

  function track(child) {
    const record = { child, ready: false, stopping: null, failure: null }
    owned = record
    record.closed = new Promise((resolve) => {
      const finish = (message) => {
        if (owned !== record) return
        owned = null
        record.failure = new Error(message)
        resolve()
        if (record.ready && !record.stopping && !isQuitting()) onError(message)
      }
      // ENOENT and an invalid cwd may emit error without ever emitting exit.
      child.on('error', (error) => {
        if (!child.pid) finish('无法启动 dsh：' + error.message)
      })
      child.once('exit', (code, signal) => {
        const reason = signal || '退出码 ' + code
        finish((record.ready ? 'dsh 服务已停止' : 'dsh 启动失败') + '（' + reason + '），请查看日志')
      })
    })
    return record
  }

  function stop(timeoutMs = 4000) {
    const record = owned
    if (!record) return Promise.resolve()
    if (record.stopping) return record.stopping
    const { child } = record
    const killer = setTimeout(() => {
      if (owned === record) child.kill('SIGKILL')
    }, timeoutMs)
    record.stopping = record.closed.finally(() => clearTimeout(killer))
    child.kill('SIGTERM')
    return record.stopping
  }

  async function start() {
    onStarting()
    await stop()
    if (isQuitting()) return
    const cfg = readSettings()
    if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) {
      throw new Error('port 必须是 1 到 65535 之间的整数')
    }
    const attached = await probe(cfg.host, cfg.port)
    if (isQuitting()) return
    if (attached) return onReady(cfg, false)

    if (!Number.isSafeInteger(cfg.bootTimeoutMs) || cfg.bootTimeoutMs < 1) {
      throw new Error('bootTimeoutMs 必须是正整数')
    }
    const record = track(spawnDsh(cfg))
    const deadline = Date.now() + cfg.bootTimeoutMs
    while (owned === record && !isQuitting()) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      const open = await probe(cfg.host, cfg.port, Math.min(800, remaining))
      if (owned !== record || isQuitting()) break
      if (open) {
        record.ready = true
        return onReady(cfg, true)
      }
      await Promise.race([record.closed, delay(Math.min(400, Math.max(0, deadline - Date.now())))])
    }
    if (isQuitting()) return
    if (record.failure) throw record.failure
    await stop()
    throw new Error('等待 ' + cfg.host + ':' + cfg.port + ' 就绪超时（' + cfg.bootTimeoutMs + 'ms）')
  }

  function boot() {
    if (!pending) {
      pending = start().catch((err) => {
        if (!isQuitting()) onError(err.message || String(err))
      }).finally(() => { pending = null })
    }
    return pending
  }

  return { boot, stop, get child() { return owned?.child ?? null } }
}

module.exports = { createLauncher }
