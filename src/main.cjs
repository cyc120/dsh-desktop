#!/usr/bin/env node
/**
 * DSH Desktop — one-click desktop launcher for the DeepSeek Harness web UI.
 *
 * Boot flow:
 *   1. Probe host:port. If the dsh web server is already listening → attach
 *      (never start a second instance; the running server is left untouched).
 *   2. Otherwise spawn the dsh CLI (built lib, or tsx dev mode) in the repo,
 *      stream its output to userData/dsh-server.log, and poll the port until
 *      the UI is ready, then load it in a native window.
 *   3. On quit, only a child we spawned is stopped (settings.quitStopsServer);
 *      an attached server keeps running.
 *
 * @module dsh-desktop/main
 */
'use strict'

const { app, BrowserWindow, Menu, shell, ipcMain, nativeImage } = require('electron')
const { spawn } = require('node:child_process')
const net = require('node:net')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const APP_ROOT = path.resolve(__dirname, '..')
const SMOKE = process.argv.includes('--smoke')
const LOG_TAIL_LINES = 120

const DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 3080,
  mode: 'auto', // auto | built | dev | custom
  bootTimeoutMs: 60000,
  quitStopsServer: true,
})

/** @type {{child: import('node:child_process').ChildProcess|null, spawned: boolean, quitting: boolean, phase: string, lastError: string|null}} */
const state = {
  child: null,
  spawned: false,
  quitting: false,
  stopping: false, // true while WE intentionally stop the child
  phase: 'idle', // idle | starting | running | error
  lastError: null,
}

let win = null
let logStream = null
let logLines = []

// ---------------------------------------------------------------- settings

function settingsPath() {
  return path.join(app.getPath('userData'), 'settings.json')
}

function logPath() {
  return path.join(app.getPath('userData'), 'dsh-server.log')
}

/** Auto-detect the deepseek-harness checkout. */
function defaultRepoDir() {
  const candidates = [
    process.env.DSH_DESKTOP_REPO,
    path.join(os.homedir(), 'deepseek-harness'),
    '/Users/caicai/deepseek-harness',
  ].filter(Boolean)
  for (const dir of candidates) {
    try { if (fs.existsSync(path.join(dir, 'apps', 'cli'))) return dir } catch { /* keep looking */ }
  }
  return candidates[0] ?? ''
}

function writeDefaultSettings() {
  const p = settingsPath()
  if (!fs.existsSync(p)) {
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, JSON.stringify({
      // deepseek-harness checkout that provides apps/cli
      repoDir: defaultRepoDir(),
      host: DEFAULTS.host,
      port: DEFAULTS.port,
      // auto: prefer apps/cli/lib/bin.js, fall back to tsx dev mode
      // built | dev | custom (custom uses "command" below)
      mode: DEFAULTS.mode,
      // extra flags appended to the dsh web invocation, e.g. ["--patch", "~/x.yml"]
      extraArgs: [],
      // custom launch command (array). Only used when mode === 'custom'.
      command: null,
      // node executable used to run the dsh CLI (built/dev modes); auto-detected when null
      nodePath: null,
      bootTimeoutMs: DEFAULTS.bootTimeoutMs,
      // stop the dsh server we spawned when the app quits (never affects an attached server)
      quitStopsServer: DEFAULTS.quitStopsServer,
    }, null, 2) + '\n')
  }
  return p
}

function readSettings() {
  let saved = {}
  try { saved = JSON.parse(fs.readFileSync(settingsPath(), 'utf8')) } catch { /* defaults */ }
  const env = process.env
  return {
    repoDir: saved.repoDir ?? defaultRepoDir(),
    host: env.DSH_DESKTOP_HOST ?? saved.host ?? DEFAULTS.host,
    port: Number(env.DSH_DESKTOP_PORT ?? saved.port ?? DEFAULTS.port),
    mode: env.DSH_DESKTOP_MODE ?? saved.mode ?? DEFAULTS.mode,
    command: saved.command ?? null,
    nodePath: saved.nodePath ?? null,
    extraArgs: Array.isArray(saved.extraArgs) ? saved.extraArgs : [],
    bootTimeoutMs: Number(env.DSH_DESKTOP_BOOT_TIMEOUT ?? saved.bootTimeoutMs ?? DEFAULTS.bootTimeoutMs),
    quitStopsServer: saved.quitStopsServer ?? DEFAULTS.quitStopsServer,
  }
}

/**
 * Resolve the node executable for the dsh CLI. process.execPath is Electron's
 * own binary — never hand that to dsh as node. Prefer the user's node; fall
 * back to Electron's embedded Node via ELECTRON_RUN_AS_NODE.
 */
function resolveNode(cfg) {
  const candidates = [cfg.nodePath, '/usr/local/bin/node', '/opt/homebrew/bin/node', '/usr/bin/node'].filter(Boolean)
  for (const bin of candidates) {
    try { if (fs.existsSync(bin)) return { command: bin, env: {} } } catch { /* keep looking */ }
  }
  return { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } }
}

/** Resolve the launch command for the chosen mode. */
function buildCommand(cfg) {
  const cliDir = path.join(cfg.repoDir, 'apps', 'cli')
  const built = path.join(cliDir, 'lib', 'bin.js')
  const source = path.join(cliDir, 'src', 'bin.ts')
  let mode = cfg.mode
  if (mode === 'auto') mode = fs.existsSync(built) ? 'built' : 'dev'
  if (mode === 'custom') {
    if (!Array.isArray(cfg.command) || cfg.command.length === 0) {
      throw new Error('mode 为 custom 但未配置 command（settings.json）')
    }
    return { command: cfg.command[0], args: cfg.command.slice(1), cwd: cfg.repoDir, env: {} }
  }
  const node = resolveNode(cfg)
  if (mode === 'built') {
    if (!fs.existsSync(built)) throw new Error('未找到构建产物 ' + built + '；先运行 pnpm build 或改用 dev 模式')
    return { command: node.command, args: [built, 'web', '--host', cfg.host, '--port', String(cfg.port), ...cfg.extraArgs], cwd: cfg.repoDir, env: node.env }
  }
  // dev: mirrors the repo's `pnpm dsh web` without needing pnpm on PATH.
  if (!fs.existsSync(source)) throw new Error('未找到源码入口 ' + source)
  return { command: node.command, args: ['--import', 'tsx/esm', source, 'web', '--host', cfg.host, '--port', String(cfg.port), ...cfg.extraArgs], cwd: cfg.repoDir, env: node.env }
}

// ---------------------------------------------------------------- networking

function isPortOpen(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    const done = (open) => { socket.destroy(); resolve(open) }
    socket.setTimeout(800)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

async function waitForPort(host, port, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isPortOpen(host, port)) return true
    if (state.child === null || state.child.exitCode !== null) {
      // the child died before serving — no point polling further
      return false
    }
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  return false
}

// ---------------------------------------------------------------- child process

function appendLog(chunk) {
  const text = String(chunk)
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue
    logLines.push(line)
    if (logLines.length > LOG_TAIL_LINES) logLines.shift()
  }
  if (logStream) logStream.write(text)
}

function spawnDsh(cfg) {
  const { command, args, cwd, env: extraEnv } = buildCommand(cfg)
  logLines = []
  fs.mkdirSync(app.getPath('userData'), { recursive: true })
  logStream = fs.createWriteStream(logPath(), { flags: 'a' })
  logStream.write('\n--- dsh desktop boot ' + new Date().toISOString() + ' ---\n')
  appendLog('$ ' + command + ' ' + args.join(' '))

  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...extraEnv, ...(process.env.NO_COLOR ? {} : { FORCE_COLOR: '1' }) },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', appendLog)
  child.stderr.on('data', appendLog)
  child.on('error', (err) => {
    appendLog('[dsh-desktop] spawn error: ' + err.message)
    if (state.phase === 'starting') fail('无法启动 dsh：' + err.message)
  })
  child.on('exit', (code, signal) => {
    appendLog('[dsh-desktop] dsh exited (code=' + code + ', signal=' + signal + ')')
    if (logStream) { logStream.end(); logStream = null }
    if (state.child === child) state.child = null
    if (state.quitting || state.stopping) return
    if (state.phase === 'starting') {
      fail('dsh 启动失败（退出码 ' + code + '），请查看日志')
    } else if (state.phase === 'running') {
      fail('dsh 服务已停止（退出码 ' + code + '），点击「重试」重新启动')
    }
  })
  state.child = child
  state.spawned = true
  return child
}

/** Stop the child we spawned (if any) and wait for it to exit. */
function stopChild(timeoutMs = 4000) {
  return new Promise((resolve) => {
    const child = state.child
    if (!child || child.exitCode !== null || child.signalCode !== null) { state.child = null; resolve(); return }
    state.stopping = true
    const killer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* noop */ } }, timeoutMs)
    child.once('exit', () => {
      clearTimeout(killer)
      if (state.child === child) state.child = null
      state.stopping = false
      resolve()
    })
    try { child.kill('SIGTERM') } catch { /* noop */ }
  })
}

// ---------------------------------------------------------------- UI

function errorPage(message) {
  return fs.readFileSync(path.join(APP_ROOT, 'src', 'error.html'), 'utf8')
    .replace('__MESSAGE__', escapeHtml(message))
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

function broadcastStatus() {
  const payload = { phase: state.phase, error: state.lastError }
  if (win && !win.isDestroyed()) win.webContents.send('dsh:status', payload)
}

function setPhase(phase, error = null) {
  state.phase = phase
  state.lastError = error
  broadcastStatus()
}

function fail(message) {
  if (SMOKE) {
    console.log('SMOKE-FAIL: ' + message)
    state.quitting = true
    stopChild(1500).then(() => app.exit(1))
    return
  }
  setPhase('error', message)
  if (win && !win.isDestroyed()) {
    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(errorPage(message))).catch(() => {})
  }
}

const dshOrigin = () => { const cfg = readSettings(); return 'http://' + cfg.host + ':' + cfg.port }

async function loadDsh() {
  if (!win || win.isDestroyed()) return
  setPhase('running')
  const url = dshOrigin() + '/'
  try {
    await win.loadURL(url)
  } catch (err) {
    fail('加载 ' + url + ' 失败：' + (err && err.message ? err.message : String(err)))
  }
}

async function boot() {
  setPhase('starting')
  await stopChild()
  const cfg = readSettings()
  try {
    if (!cfg.repoDir || !fs.existsSync(path.join(cfg.repoDir, 'apps', 'cli'))) {
      throw new Error('找不到 deepseek-harness 仓库（settings.json 的 repoDir），请点击「打开设置」修改')
    }
    if (await isPortOpen(cfg.host, cfg.port)) {
      // Attach: an existing dsh server owns the port. Never touch it.
      state.spawned = false
      appendLog('[dsh-desktop] attached to existing server at ' + cfg.host + ':' + cfg.port)
      await loadDsh()
      return
    }
    spawnDsh(cfg)
    const ok = await waitForPort(cfg.host, cfg.port, cfg.bootTimeoutMs)
    if (!ok) {
      if (state.phase === 'error') return // the exit handler already reported a better message
      const tail = logLines.slice(-10).join('\n')
      fail('等待 ' + cfg.host + ':' + cfg.port + ' 就绪超时（' + Math.round(cfg.bootTimeoutMs / 1000) + 's）\n\n' + tail)
      return
    }
    await loadDsh()
  } catch (err) {
    fail(String(err && err.message ? err.message : err))
  }
}

// ---------------------------------------------------------------- window

function createWindow() {
  const icon = nativeImage.createFromPath(path.join(APP_ROOT, 'assets', 'icon.png'))
  const saved = loadBounds()
  win = new BrowserWindow({
    ...saved,
    minWidth: 960,
    minHeight: 600,
    show: false,
    title: 'DeepSeek Harness',
    // 隐藏原生标题栏:内容延伸到窗口顶端,红黄绿按钮悬浮在页面上,
    // 消除标题栏与页面之间的分隔线(macOS 现代应用样式)。
    titleBarStyle: 'hiddenInset',
    backgroundColor: '#0b1226',
    icon,
    webPreferences: {
      preload: path.join(APP_ROOT, 'src', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  if (process.platform === 'darwin' && app.dock) app.dock.setIcon(icon)

  win.once('ready-to-show', () => { if (!SMOKE) win.show() })
  win.on('close', saveBounds)
  win.on('closed', () => { win = null })

  // Keep the window inside the dsh origin; hand other http(s) links to the browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(dshOrigin() + '/')) {
      event.preventDefault()
      if (/^https?:/i.test(url)) shell.openExternal(url)
    }
  })
  win.webContents.on('did-fail-load', (event, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return // -3 = aborted navigation
    if (state.phase === 'running') fail('页面加载失败（' + code + ' ' + desc + '）：' + url)
  })
  win.webContents.on('did-finish-load', () => {
    if (SMOKE && state.phase === 'running') {
      console.log('SMOKE-OK: ' + dshOrigin() + ' (spawned=' + state.spawned + ')')
      // app.exit bypasses before-quit, so stop any child we spawned first.
      stopChild(3000).then(() => app.exit(0))
    }
  })
  win.webContents.on('render-process-gone', (_event, details) => {
    if (!state.quitting) fail('渲染进程异常退出：' + details.reason)
  })

  win.loadFile(path.join(APP_ROOT, 'src', 'splash.html'))
  return win
}

function boundsFile() { return path.join(app.getPath('userData'), 'window-state.json') }
function loadBounds() {
  try {
    const raw = JSON.parse(fs.readFileSync(boundsFile(), 'utf8'))
    if (raw && Number.isFinite(raw.width) && Number.isFinite(raw.height)) return raw
  } catch { /* first run */ }
  return { width: 1440, height: 900 }
}
function saveBounds() {
  if (!win || win.isDestroyed()) return
  try {
    fs.mkdirSync(app.getPath('userData'), { recursive: true })
    fs.writeFileSync(boundsFile(), JSON.stringify(win.getBounds()))
  } catch { /* noop */ }
}

// ---------------------------------------------------------------- menu

function buildMenu() {
  const template = [
    ...(process.platform === 'darwin' ? [{
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { label: '设置…', click: () => openSettings() },
        { label: '打开 dsh 日志', click: () => shell.openPath(logPath()) },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    }] : []),
    {
      label: '视图',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: '窗口',
      submenu: [{ role: 'minimize' }, { role: 'close' }],
    },
    {
      label: '帮助',
      submenu: [{
        label: '在默认浏览器中打开 dsh',
        click: () => shell.openExternal(dshOrigin() + '/'),
      }],
    },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

function openSettings() {
  const p = writeDefaultSettings()
  shell.openPath(p)
}

// ---------------------------------------------------------------- ipc

ipcMain.handle('dsh:retry', async () => {
  await stopChild(2000)
  await boot()
  return true
})
ipcMain.handle('dsh:get-log-tail', () => logLines.join('\n'))
ipcMain.handle('dsh:open-settings', () => openSettings())
ipcMain.handle('dsh:open-log', () => shell.openPath(logPath()))
ipcMain.handle('dsh:get-status', () => ({ phase: state.phase, error: state.lastError }))

// ---------------------------------------------------------------- lifecycle

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
    }
  })

  app.setName('DeepSeek Harness')
  if (process.platform === 'darwin') {
    app.setAboutPanelOptions({
      applicationName: 'DeepSeek Harness Desktop',
      applicationVersion: app.getVersion(),
      version: 'dsh launcher',
      credits: 'One-click desktop launcher for dsh (DeepSeek Harness).',
    })
  }

  app.whenReady().then(() => {
    writeDefaultSettings()
    buildMenu()
    createWindow()
    boot()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
      else if (win) win.show()
    })
  })

  app.on('before-quit', (event) => {
    if (state.quitting) return
    const cfg = readSettings()
    if (state.child && cfg.quitStopsServer) {
      event.preventDefault()
      state.quitting = true
      const hard = setTimeout(() => { try { if (state.child) state.child.kill('SIGKILL') } catch { /* noop */ } app.exit(0) }, 4000)
      stopChild(4000).then(() => { clearTimeout(hard); app.quit() })
    } else {
      state.quitting = true
    }
  })

  app.on('window-all-closed', () => app.quit())
}

