'use strict'
/**
 * Render assets/icon.svg -> assets/icon-master.png (transparent, high-res)
 * using Electron's Chromium. The SVG is INLINED into the page and stretched
 * to fill the window via CSS (attribute size 50x50 would otherwise leave the
 * whale tiny in the top-left corner).
 * Usage: npx electron scripts/render-icon.cjs
 */
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const SVG = path.join(ROOT, 'assets', 'icon.svg')
const OUT = path.join(ROOT, 'assets', 'icon-master.png')
const SIZE = 1024

app.whenReady().then(async () => {
  const svgText = fs.readFileSync(SVG, 'utf8')
  const html = '<!DOCTYPE html><html><head><style>'
    + 'html,body{margin:0;padding:0;width:100%;height:100%;background:transparent;overflow:hidden}'
    + 'svg{display:block;width:' + SIZE + 'px;height:' + SIZE + 'px}'
    + '</style></head><body>'
    + svgText
    + '</body></html>'
  const win = new BrowserWindow({
    width: SIZE,
    height: SIZE,
    show: false,
    transparent: true,
    frame: false,
    webPreferences: { offscreen: true },
  })
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
  await new Promise((resolve) => setTimeout(resolve, 500))
  const rect = await win.webContents.executeJavaScript(
    'var s=document.querySelector("svg"); s ? s.getBoundingClientRect().width + "x" + s.getBoundingClientRect().height : "no-svg"',
  )
  console.log('svg rendered rect (CSS px):', rect)
  const image = await win.webContents.capturePage()
  fs.writeFileSync(OUT, image.toPNG())
  console.log('rendered: ' + OUT + ' (' + image.getSize().width + 'x' + image.getSize().height + ')')
  app.exit(0)
})
