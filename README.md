# DSH Desktop — DeepSeek Harness 桌面客户端

双击蓝鲸图标，一键启动 [dsh](https://github.com/deepseek-ai/deepseek-harness) Web UI。
基于 Electron（macOS / Windows），图标为 DeepSeek 官方蓝鲸（#4D6BFE）。

## 下载安装（安装即可用）

从 [GitHub Releases](https://github.com/cyc120/dsh-desktop/releases/latest) 下载对应平台的安装包：

| 平台 | 安装包 | 安装方式 |
|---|---|---|
| macOS (Apple Silicon / Intel) | `DSH-<版本>.dmg` | 打开 dmg，把 **DSH.app** 拖入「应用程序」 |
| Windows 10/11 x64 | `DSH-Setup-<版本>.exe` | 双击安装，自动创建桌面/开始菜单快捷方式 |

> macOS：安装包为 ad-hoc 签名（无 Apple 开发者证书）。若首次打开被 Gatekeeper 拦截，
> 请右键 DSH.app →「打开」→「打开」，仅需一次。
> Windows：未做代码签名，SmartScreen 可能提示「更多信息 → 仍要运行」，仅需一次。

首次启动自动生成配置文件（macOS：`~/Library/Application Support/DeepSeek Harness/settings.json`；
Windows：`%APPDATA%\DeepSeek Harness\settings.json`），会自动探测本机
`~/deepseek-harness` 仓库（需含 `apps/cli` 构建产物或源码）。需要自动拉起 dsh 且没有仓库时，
窗口内会给出「打开设置」引导，配置好 `repoDir` 即可。

## 工作方式

1. **探测端口**：先检查 host:port（默认 127.0.0.1:3080）是否已有 dsh 服务在运行。
2. **挂接（attach）**：已有服务 → 直接打开窗口加载界面，无需本地仓库，退出时保留原服务。
3. **拉起（spawn）**：没有服务 → 用 node 执行
   `node <repo>/apps/cli/lib/bin.js web --host … --port …`（构建产物）或
   tsx dev 模式，轮询端口就绪后加载界面；退出应用时自动停掉自己拉起的子进程。
4. **异常兜底**：启动失败/服务中途退出 → 窗口内错误页 + 日志尾部 + 「重试」。多个并发重试共用同一次启动，超时后先回收本次启动的进程。

## 从源码运行 / 打包

    cd ~/dsh                 # 本项目
    npm install              # 安装 electron + electron-builder
    npm test                 # Node 内置测试，覆盖启动、重试、退出和异常
    npm run smoke:local      # Electron 使用临时配置、随机端口和本地 HTTP 测试服务，验证挂接和自启动
    npm start                # 开发模式直接运行
    npm run smoke            # 无窗口自动化冒烟测试（挂接 3080）
    DSH_DESKTOP_PORT=3199 npm run smoke   # 自启动路径冒烟测试

打包安装包：

    npm run package          # macOS：dist/DSH.app + dist/DSH-0.1.0.dmg
    DSH_DESKTOP_TEST_BINARY="$PWD/dist/DSH.app/Contents/MacOS/DSH" npm run smoke:local
    npm run package:win      # Windows：dist/win/DSH-Setup-0.1.0.exe（在 macOS 上交叉构建）
    npm run package:all      # 两个平台一起打

## 配置

首次启动自动生成 settings.json（菜单「DeepSeek Harness → 设置…」可直接打开）：

| 字段 | 默认 | 说明 |
|---|---|---|
| repoDir | 自动探测 | deepseek-harness 仓库路径（含 apps/cli） |
| host / port | 127.0.0.1 / 3080 | dsh web 监听地址 |
| mode | auto | auto=优先构建产物；built；dev（tsx 源码模式）；custom |
| command | null | mode=custom 时的完整命令数组，如 ["pnpm","dsh","web"] |
| extraArgs | [] | 追加给 dsh web 的额外参数，如 ["--patch","~/x.yml"] |
| nodePath | 自动探测 | 运行 dsh 的 node（macOS 候选 /usr/local/bin/node 等，兜底 Electron 内置 Node） |
| bootTimeoutMs | 60000 | 等待端口就绪的超时 |
| quitStopsServer | true | 退出时停掉**自己拉起**的服务（挂接的服务永不干预） |

环境变量覆盖（调试用）：DSH_DESKTOP_PORT、DSH_DESKTOP_HOST、DSH_DESKTOP_MODE、DSH_DESKTOP_REPO、DSH_DESKTOP_BOOT_TIMEOUT。

## 目录结构

    dsh/
    ├── src/
    │   ├── main.cjs        # 主进程：单实例、spawn/挂接、窗口与生命周期、日志
    │   ├── launcher.cjs    # 端口探测、进程归属、启动重试与超时回收
    │   ├── preload.cjs     # 最小沙箱桥（retry/status/打开设置与日志）
    │   ├── splash.html     # 启动页（鲸鱼 + 状态）
    │   └── error.html      # 错误页（消息 + 日志尾部 + 重试）
    ├── assets/             # 官方蓝鲸图标（svg/png/icns）
    ├── scripts/
    │   ├── make-icons.sh       # SVG → 全套 PNG + .icns（Electron 渲染/sips/iconutil）
    │   ├── render-icon.cjs     # Chromium 光栅化 SVG（透明底、鲸鱼铺满画布）
    │   └── package-macos.mjs   # Electron.app → DSH.app + ad-hoc 签名 + DMG
    ├── electron-builder.yml    # Windows NSIS 安装包配置
    └── dist/               # 打包产物（DSH.app、DMG、Windows 安装包）

## 安全说明

- 窗口仅允许加载 dsh 源站（http://host:port），其他 http(s) 链接一律交给系统浏览器。
- 渲染进程 sandbox: true + contextIsolation: true，preload 只暴露 5 个动作。
- 应用只管理**自己拉起的** dsh 子进程；已有服务完全不受影响。
- 启动日志：macOS `~/Library/Application Support/DeepSeek Harness/dsh-server.log`；
  Windows `%APPDATA%\DeepSeek Harness\dsh-server.log`。

## 开发备注

- 单实例锁：重复双击会把已有窗口带到前台，不会开第二个。
- --smoke 模式：窗口不显示，加载成功后打印 SMOKE-OK 并以 0 退出（自动清理子进程）。
- 窗口尺寸会记忆在 window-state.json。
- 菜单栏提供：设置、打开日志、在浏览器中打开、重载/开发者工具（Cmd+R / Alt+Cmd+I）。
