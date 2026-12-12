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
const { createLauncher } = require('./launcher.cjs')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const APP_ROOT = path.resolve(__dirname, '..')
const SMOKE = process.argv.includes('--smoke')
const LOG_TAIL_LINES = 120
if (SMOKE && process.env.DSH_DESKTOP_SMOKE_DIR) {
  app.setPath('userData', path.resolve(process.env.DSH_DESKTOP_SMOKE_DIR))
}

const DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 3080,
  mode: 'auto', // auto | built | dev | custom
  bootTimeoutMs: 60000,
  quitStopsServer: true,
})

const state = {
  quitting: false,
  origin: null,
  phase: 'idle', // idle | starting | running | error
  lastError: null,
}

let win = null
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
  try { saved = JSON.parse(fs.readFileSync(settingsPath(), 'utf8')) ?? {} } catch { /* defaults */ }
  const env = process.env
  return {
    repoDir: env.DSH_DESKTOP_REPO ?? saved.repoDir ?? defaultRepoDir(),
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
  if (cfg.mode !== 'custom' && (!cfg.repoDir || !fs.existsSync(path.join(cfg.repoDir, 'apps', 'cli')))) {
    throw new Error('找不到 deepseek-harness 仓库（settings.json 的 repoDir），请点击「打开设置」修改')
  }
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

// ---------------------------------------------------------------- child process

function appendLog(chunk, logStream) {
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
  fs.mkdirSync(app.getPath('userData'), { recursive: true })
  const logStream = fs.createWriteStream(logPath(), { flags: 'a' })
  logStream.on('error', err => appendLog('[dsh-desktop] log error: ' + err.message))
  const log = chunk => appendLog(chunk, logStream)
  logStream.write('\n--- dsh desktop boot ' + new Date().toISOString() + ' ---\n')
  log('$ ' + command + ' ' + args.join(' ') + '\n')

  let child
  try {
    child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...extraEnv, ...(process.env.NO_COLOR ? {} : { FORCE_COLOR: '1' }) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    logStream.end()
    throw error
  }
  child.stdout.on('data', log)
  child.stderr.on('data', log)
  child.on('error', err => log('[dsh-desktop] ' + err.message + '\n'))
  child.once('close', (code, signal) => {
    log('[dsh-desktop] dsh closed (code=' + code + ', signal=' + signal + ')\n')
    logStream.end()
  })
  return child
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
  if (state.quitting || state.phase === 'error') return
  if (SMOKE) {
    console.log('SMOKE-FAIL: ' + message)
    state.quitting = true
    launcher.stop(1500).then(() => app.exit(1))
    return
  }
  setPhase('error', message)
  if (win && !win.isDestroyed()) {
    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(errorPage(message))).catch(() => {})
  }
}

const dshOrigin = () => state.origin || 'http://' + DEFAULTS.host + ':' + DEFAULTS.port

const launcher = createLauncher({
  readSettings,
  spawnDsh,
  isQuitting: () => state.quitting,
  onStarting() {
    logLines = []
    setPhase('starting')
  },
  onError: fail,
  async onReady(cfg, spawned) {
    if (!win || win.isDestroyed()) return
    state.origin = 'http://' + cfg.host + ':' + cfg.port
    if (!spawned) appendLog('[dsh-desktop] attached to existing server at ' + state.origin)
    setPhase('running')
    await win.loadURL(state.origin + '/')
    // The splash screen also emits did-finish-load. Only the awaited DSH
    // navigation should end the smoke test.
    if (SMOKE && !state.quitting) {
      console.log('SMOKE-OK: ' + state.origin + ' (spawned=' + spawned + ')')
      state.quitting = true
      await launcher.stop(3000)
      app.exit(0)
    }
  },
})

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
  await launcher.boot()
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
    launcher.boot()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
      else if (win) win.show()
    })
  })

  app.on('before-quit', (event) => {
    if (state.quitting) return
    const cfg = readSettings()
    if (launcher.child && cfg.quitStopsServer) {
      event.preventDefault()
      state.quitting = true
      const hard = setTimeout(() => { try { if (launcher.child) launcher.child.kill('SIGKILL') } catch { /* noop */ } app.exit(0) }, 4000)
      launcher.stop(4000).then(() => { clearTimeout(hard); app.quit() })
    } else {
      state.quitting = true
    }
  })

  app.on('window-all-closed', () => app.quit())
}

