// 终验:面板玻璃化(规则数 + 计算样式),一个口味
'use strict'
const { app, BrowserWindow } = require('electron')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const flavor = process.argv[2] || 'catppuccin-latte'
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1440, height: 900,
    webPreferences: { contextIsolation: true, sandbox: true } })
  const logs = []
  win.webContents.on('console-message', (...args) => {
    let text = ''
    for (const a of args.slice(1)) text += (typeof a === 'string' ? a : JSON.stringify(a)) + ' '
    if (/error/i.test(text)) logs.push(text.trim().slice(0, 200))
  })
  await win.loadURL('http://127.0.0.1:3080/')
  await sleep(8000)
  const run = (js) => win.webContents.executeJavaScript(js)
  await run(`localStorage.setItem('dsh.catppuccin.flavor', '` + flavor + `')`)
  await win.webContents.reload()
  await sleep(9000)
  await run(`(() => { const r = Array.from(document.querySelectorAll('[class*="sessionRow"]')).find(e => (e.textContent||'').includes('为dsh设计')); if (r) r.click(); })()`)
  await sleep(5000)
  await run(`(() => { const b = Array.from(document.querySelectorAll('button')).find(x => (x.textContent||'').trim() === '设置'); if (b) b.click(); })()`)
  await sleep(3000)
  const dump = await run(`(() => {
    // 我的标签规则数
    let ruleCount = -1
    for (const s of document.querySelectorAll('style')) {
      if (s.textContent.includes('margin-top:-83px')) { try { ruleCount = s.sheet.cssRules.length } catch (e) {} }
    }
    const p = Array.from(document.querySelectorAll('[class*="panel"]')).map(el => ({ el, a: el.getBoundingClientRect().width * el.getBoundingClientRect().height })).sort((a,b) => b.a - a.a)[0]?.el
    if (!p) return JSON.stringify({ ruleCount, noPanel: true })
    const c = getComputedStyle(p)
    return JSON.stringify({
      ruleCount,
      bg: c.backgroundColor,
      hasAlpha: /rgba\([^)]*\)/.test(c.backgroundColor) || c.backgroundColor.includes('0.7'),
      backdrop: c.backdropFilter.slice(0, 24),
      radius: c.borderRadius,
    })
  })()`)
  console.log(flavor, dump)
  console.log('ERRORS', logs.slice(0, 6).join(' || '))
  app.exit(0)
})
