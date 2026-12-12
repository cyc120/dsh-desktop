#!/usr/bin/env node
/**
 * Package the desktop client into a macOS .app bundle (no electron-builder):
 *   node_modules/electron/dist/Electron.app  ->  dist/DSH.app
 * Steps: copy the Electron skeleton, rename the main executable, drop our app
 * files into Contents/Resources/app, patch Info.plist (name, id, whale icon),
 * ad-hoc code-sign, and build a DMG (app + Applications shortcut).
 * @module dsh-desktop/package-macos
 */
import { execSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const APP_NAME = 'DSH'
const DISPLAY_NAME = 'DeepSeek Harness'
const BUNDLE_ID = 'ai.deepseek.dsh.desktop'
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version

const DIST = path.join(ROOT, 'dist')
const SRC_APP = path.join(ROOT, 'node_modules', 'electron', 'dist', 'Electron.app')
const OUT_APP = path.join(DIST, 'DSH.app')

if (!fs.existsSync(SRC_APP)) {
  console.error('electron 未安装：先运行 npm install')
  process.exit(1)
}

const q = (p) => '"' + p + '"'

console.log('==> 清理并复制 Electron 骨架')
fs.rmSync(OUT_APP, { recursive: true, force: true })
fs.mkdirSync(DIST, { recursive: true })
execSync('cp -R ' + q(SRC_APP) + ' ' + q(OUT_APP))

const contents = path.join(OUT_APP, 'Contents')
const macosDir = path.join(contents, 'MacOS')
const resources = path.join(contents, 'Resources')

console.log('==> 重命名主可执行文件 Electron -> ' + APP_NAME)
fs.renameSync(path.join(macosDir, 'Electron'), path.join(macosDir, APP_NAME))

console.log('==> 写入应用代码到 Contents/Resources/app')
const appDir = path.join(resources, 'app')
fs.rmSync(appDir, { recursive: true, force: true })
fs.mkdirSync(path.join(appDir, 'src'), { recursive: true })
fs.mkdirSync(path.join(appDir, 'assets'), { recursive: true })
fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({
  name: APP_NAME,
  productName: DISPLAY_NAME,
  version: VERSION,
  main: 'src/main.cjs',
}, null, 2) + '\n')
for (const file of ['main.cjs', 'launcher.cjs', 'preload.cjs', 'splash.html', 'error.html']) {
  fs.copyFileSync(path.join(ROOT, 'src', file), path.join(appDir, 'src', file))
}
for (const file of ['icon.png', 'icon.svg']) {
  fs.copyFileSync(path.join(ROOT, 'assets', file), path.join(appDir, 'assets', file))
}

console.log('==> 安装鲸鱼图标并清理 default_app')
fs.copyFileSync(path.join(ROOT, 'assets', 'icon.icns'), path.join(resources, 'dsh.icns'))
fs.rmSync(path.join(resources, 'default_app.asar'), { force: true })

console.log('==> 改写 Info.plist')
const plist = path.join(contents, 'Info.plist')
const PB = '/usr/libexec/PlistBuddy'
const set = (key, value) => execSync(PB + ' -c ' + q('Set :' + key + ' ' + value) + ' ' + q(plist))
const addStr = (key, value) => {
  try { set(key, value) } catch { execSync(PB + ' -c ' + q('Add :' + key + ' string ' + value) + ' ' + q(plist)) }
}
addStr('CFBundleName', APP_NAME)
addStr('CFBundleDisplayName', DISPLAY_NAME)
addStr('CFBundleIdentifier', BUNDLE_ID)
addStr('CFBundleExecutable', APP_NAME)
addStr('CFBundleIconFile', 'dsh.icns')
addStr('CFBundleShortVersionString', VERSION)
addStr('CFBundleVersion', VERSION)
addStr('LSApplicationCategoryType', 'public.app-category.developer-tools')
addStr('CFBundlePackageType', 'APPL')

console.log('==> ad-hoc 代码签名')
execSync('codesign --force --deep --sign - ' + q(OUT_APP), { stdio: 'inherit' })
execSync('codesign --verify --deep --strict ' + q(OUT_APP), { stdio: 'inherit' })

console.log('==> 构建 DMG（拖入 Applications 即可安装）')
const dmg = path.join(DIST, 'DSH-' + VERSION + '.dmg')
const stage = path.join(DIST, 'dmg-stage')
fs.rmSync(dmg, { force: true })
fs.rmSync(stage, { recursive: true, force: true })
fs.mkdirSync(stage, { recursive: true })
fs.cpSync(OUT_APP, path.join(stage, APP_NAME + '.app'), { recursive: true })
fs.symlinkSync('/Applications', path.join(stage, 'Applications'))
execSync('hdiutil create -volname ' + q(DISPLAY_NAME) + ' -srcfolder ' + q(stage) + ' -ov -format UDZO ' + q(dmg), { stdio: 'inherit' })
fs.rmSync(stage, { recursive: true, force: true })

console.log('')
console.log('打包完成：')
console.log('  app: ' + OUT_APP)
console.log('  dmg: ' + dmg)
console.log('双击 DSH.app（或拖入「应用程序」）即可一键启动 dsh。')
