<p align="center">
  <img src="assets/icon-master.png" width="96" height="96" alt="Virtual Mic Icon" />
</p>

# Virtual Mic Panel · 跨平台本地虚拟音频推流工作台

跨平台（**macOS & Windows**）轻量级本地虚拟麦克风推流工具（`Bun + CoreAudio/WinMM + FFmpeg`），用于把本地录音文件或实时合成的多角色多语种语音推流到虚拟声卡（macOS `BlackHole 2ch` / Windows `VB-CABLE`），配合桌面会议客户端、浏览器及实时语音转写（ASR）联调压测。

## 访问地址

- 本机 Web 面板：<http://127.0.0.1:19876>（默认仅绑定本机回环 `127.0.0.1`，暗黑主题，右上角支持切换暗黑/明亮以及「环境检测」）
- 局域网授权遥控地址：`http://<宿主机局域网IP>:19876/?token=<随机访问令牌>`（需显式加 `--lan` / `-Lan` 启动，详见下方「局域网安全遥控机制说明」）

## 目录结构

- `server.ts`：跨平台 HTTP + SSE 后端、环境自检（`/api/doctor`）、TTS 分片热更新与 FFmpeg / `audio-out` 推流调度
- `public/index.html.tmpl`：单页可视化操作界面模板（零外部 CDN 依赖，内置暗黑/明亮双主题）
- `assets/`：应用图标资源（macOS `AppIcon.icns`、Windows `AppIcon.ico`、网页 `favicon.png` 与高清主图）
- `audio-out.swift`：macOS 原生 CoreAudio `AudioQueue` 设备枚举与双路 PCM 实时推流器源码
- `audio-out-win.cs`：Windows 原生 `winmm.dll` 设备枚举与双路 PCM 实时推流器源码（由系统内置 `.NET Framework csc.exe` 自动编译，零 Visual Studio / Python 依赖）
- `start.sh` / `stop.sh` / `restart.sh`：macOS 后台常驻进程启停脚本（源码开发态）
- `start.ps1` / `stop.ps1` / `start.bat`：Windows PowerShell 启停脚本与双击启动器（源码开发态）
- `desktop/macos-app.swift`：macOS 原生 `Cocoa + WKWebView` 独立桌面客户端窗口壳
- `build-client.sh`：**一键打包 macOS (`.app`) 与 Windows (`.exe`) 零外部依赖独立桌面客户端**（内置独立服务端引擎、静态 `ffmpeg/ffprobe` 与原生声卡推流器）
- `pack-portable.sh`：轻量源码分发包脚本

---

## 零外部环境独立桌面客户端（macOS `.app` & Windows `.exe`）

无需目标电脑安装 `Bun`、`Node.js`、`FFmpeg`、`Xcode` 或打开命令行终端，直接在本机执行一键构建脚本：

### 构建命令与参数

```bash
# 默认在 ~/Desktop/VirtualMic-Clients 同时打出 macOS 与 Windows 两套完整独立客户端（默认不捆绑第三方声卡驱动）
./build-client.sh

# 常用可选参数：
./build-client.sh --win-only                     # 仅构建 Windows 独立客户端压缩包
./build-client.sh --mac-only                     # 仅构建 macOS .app 应用包与压缩包
./build-client.sh --bundle-drivers               # 仅限个人本地自用：将官方虚拟声卡驱动一并打入包内（公开二次分发请勿开启）
./build-client.sh --out /path/to/output-folder   # 指定构建产物输出目录
```

> 首次构建会自动从高速镜像拉取跨平台静态 `ffmpeg` / `ffprobe` 并缓存至 `~/.cache/virtual-mic-panel-client/`，后续二次构建约 **4 秒**即可出包。

### 双平台客户端封装结构与交付体验对照

| 平台产物 | 客户端内部封装组件（零外部环境依赖） | 目标用户到手操作体验 |
| :--- | :--- | :--- |
| **`VirtualMic-macOS-arm64.zip`**<br>（解压即 `Virtual Mic.app`） | • `Contents/MacOS/VirtualMic`：原生 `Cocoa + WKWebView` 暗色窗口壳（Bundle ID `io.duqings.virtual-mic`）<br>• `Contents/Resources/AppIcon.icns`：高清连续曲率圆角图标<br>• `Contents/Resources/bin/vmic-server`：`bun build --compile` 单文件服务端（免装 Bun）<br>• `Contents/Resources/bin/audio-out`：原生 CoreAudio 推流器<br>• `Contents/Resources/bin/ffmpeg` & `ffprobe`：静态单文件编解码器 | 1. 双击 **`Virtual Mic.app`** 直接打开原生桌面客户端（关闭窗口或 `Cmd+Q` 自动回收内置服务端进程）；<br>2. 如尚未安装虚拟声卡，执行 `brew install blackhole-2ch` 或从 BlackHole 官方安装驱动后点「刷新」；<br>3. 面板声卡选 `BlackHole 2ch`，被测软件麦克风选 `BlackHole 2ch`。 |
| **`VirtualMic-Windows-x64.zip`**<br>（解压双击 `VirtualMic.exe`） | • `VirtualMic.exe`：无黑框 GUI 客户端主程序（`--windows-hide-console`，子进程全部静默无黑框闪烁）<br>• `bin\ffmpeg.exe` & `bin\ffprobe.exe`：静态单文件编解码器<br>• `bin\audio-out-win.cs`：首次启动 0.3s 静默调用系统内置 `.NET csc.exe` 生成 `audio-out.exe`<br>• `assets\AppIcon.ico`：多分辨率应用图标<br>• `README-Windows.txt`：开箱说明 | 1. 双击 **`VirtualMic.exe`** 自动拉起无地址栏独立桌面应用窗口（重复双击自动聚焦复用单实例）；<br>2. 如未装虚拟声卡，从 [www.vb-cable.com](https://www.vb-cable.com) 或 `winget install --id VB-Audio.Cable -e` 安装后点「刷新」；<br>3. 面板声卡选 `CABLE Input`，被测软件麦克风选 `CABLE Output`；<br>4. 点击右上角 **「⏻ 退出」** 关闭后台服务。 |

---

## 目录懒加载与按需增量更新机制

- **首次进入默认桌面、不自动扫盘**：新设备首次打开客户端时，路径输入框默认定位到系统「桌面」（`~/Desktop` / `C:\Users\<用户名>\Desktop`），但**不自动递归扫描**，避免大桌面目录阻塞启动；点击 **「🔍 开始扫描」** 后才正式加载。
- **手动切换目录立刻扫描**：支持点击 **「📂 选择」** 唤起 macOS Finder / Windows 资源管理器原生选文件夹弹窗，或手动输入路径回车；切换目录后**立即扫描**，并自动记忆非桌面的专用工作目录。
- **按需增量更新**：点击目录栏右侧 **「更新」**（或 TTS 勾选「播完存为素材」落盘后），后端按文件的 `(mtimeMs, size)` 做增量比对——**仅对新增或变更的音频文件执行 `ffprobe`**，未变文件 0ms 复用缓存、已删除文件自动清理（按住 `Alt/Option` 点击「更新」可强制清空缓存全量重扫）。

---

## 跨设备打包分发（发给其他 Windows / Mac）

本项目零 `node_modules` 依赖，提供**轻量源码包**与**Windows 离线免安装整包**两种打包方式：

```bash
# 方式 A：轻量跨平台源码包 (~600KB，适合目标机器网络通畅)
./pack-portable.sh

# 方式 B：Windows 离线运行包 (在 Mac 上将 bun.exe + ffmpeg.exe + ffprobe.exe 一并打进包里)
./pack-portable.sh --win-offline
```

> - **隐私说明**：你在本地浏览器配过的 AI API Key 与自定义配置仅保存在当前浏览器的 `localStorage` 中，**不会**随压缩包带出泄露。

---

## 快速上手（开放部署指南）

### 一、macOS 环境

1. **安装依赖与虚拟声卡**：
   ```bash
   brew install blackhole-2ch ffmpeg
   command -v bun >/dev/null || curl -fsSL https://bun.sh/install | bash
   ```
2. **启动 / 重启 / 停用**：
   ```bash
   ./start.sh --open   # 自动编译 audio-out、后台常驻启动并打开浏览器
   ./start.sh --lan    # 启动并打印局域网遥控 URL
   ./start.sh --fg     # 前台调试启动
   ./restart.sh        # 重启后台进程
   ./stop.sh           # 停用后台进程
   ```
3. **声卡配对**：
   - 面板顶部「声卡」输出选：`BlackHole 2ch`（默认自动优先选中）；
   - 被测软件（桌面会议客户端 / Chrome / 语音转写应用）「麦克风」输入选：`BlackHole 2ch`。

### 二、Windows 环境（发到目标 Windows 电脑后的操作）

把 `virtual-mic-panel-portable.zip` 解压到任意目录后，仅首次需装 3 个基础环境（无需安装 Visual Studio 或 Python）：

1. **首次装环境**（若使用的是 `--win-offline` 离线整包可跳过第 1) 步，直接运行包内 `drivers\vb-cable\VBCABLE_Setup_x64.exe`；若使用轻量包，在 PowerShell 执行）：
   ```powershell
   # 1) 安装 Bun（国内若连 GitHub 慢或以前 npm 装过旧版 bun.ps1，优先用 npm 国内镜像或清理旧 npm shim）
   # 若机器已有 npm: npm install -g bun --registry=https://registry.npmmirror.com
   irm bun.sh/install.ps1 | iex
   winget install --id Gyan.FFmpeg -e

   # 2) 安装 VB-CABLE 虚拟声卡驱动
   winget install --id VB-Audio.Cable -e
   ```
   > - **常见黄字提示处理**：若安装 Bun 末尾提示 `Another bun.exe is already in %PATH% at ...\AppData\Roaming\npm\bun.ps1`，说明电脑以前用 `npm` 装过旧版垫片；`start.ps1` 已自动优先绑定 `.bun\bin\bun.exe`，你也可以执行 `npm uninstall -g bun` 删掉旧垫片。
   > - 若目标 Windows 的 `winget` 源未收录 `VB-Audio.Cable` 或国内连 GitHub 下载 `FFmpeg` 断连，推荐直接在你自己的 Mac 上执行 `./pack-portable.sh --win-offline` 生成离线整包拷过去。

2. **日常启动与停止**：
   - **启动**：直接双击文件夹里的 **`start.bat`**（或执行 `powershell -ExecutionPolicy Bypass -File .\start.ps1 -Open`）。脚本会自动调用系统自带的 `.NET Framework csc.exe` 将 `audio-out-win.cs` 编译为 `audio-out.exe`、自动寻路刚装好的 `bun` 与 `ffmpeg`、后台常驻启动服务并弹出浏览器页面；
   - **停止**：执行 `powershell -ExecutionPolicy Bypass -File .\stop.ps1`。

3. **自检与声卡配对**：
   - 页面打开后点击右上角 **「环境检测」** → 点击 **「🔊 发送 1.2s 测试音验证声卡」** 确认全绿就绪；
   - **注意 Windows 虚拟声卡两端名称相反**：
     - 面板顶部「声卡」**输出端**选：**`CABLE Input (VB-Audio Virtual Cable)`**（面板会自动加 `★` 优先选中）；
     - 被测软件 / 浏览器「麦克风」**输入端**选：**`CABLE Output (VB-Audio Virtual Cable)`**；
   - 如需使用 AI 脚本生成或 AI TTS，在新电脑浏览器右上角点击 **「⚙ AI 接口配置」** 填入对应 Base URL 与 Key 即可。

---

## 局域网安全遥控机制说明

为防止同一局域网未授权扫盘或网页跨站请求（CSRF / DNS Rebinding），服务默认**仅绑定本机 `127.0.0.1:19876`**：

1. **如何开启局域网遥控？**
   - macOS 执行 `./start.sh --lan`（或环境变量 `VMIC_LAN=1`），Windows 执行 `powershell -ExecutionPolicy Bypass -File .\start.ps1 -Lan`；
   - 启动后服务会生成随机高熵访问令牌（也可通过 `VMIC_TOKEN=<自定义令牌>` 固定），并在终端及本机「环境检测」弹窗展示带 `?token=...` 的专属授权链接；远端浏览器首次打开该链接会自动种下 `HttpOnly; SameSite=Strict` 会话 Cookie。
2. **权限隔离边界**：
   - 即使携带合法局域网令牌，远端设备也**仅允许播控与查看当前已选目录**；所有宿主机系统级端点（切换外部目录 `POST /api/directory`、唤起系统选目录弹窗 `POST /api/directory/pick`、拉起驱动安装器 `POST /api/doctor/install-driver`、退出服务 `POST /api/app/quit`）均严格限制仅宿主机本机回环可调用。
3. **资源与音频流归属哪台电脑？** **100% 属于运行服务的宿主机本地**：
   - 左侧看到的音频目录、顶部列出的声卡、系统离线 TTS 音色均为宿主机资源；
   - 点击播放/推流时，PCM 音频流推入的是**宿主机的虚拟声卡**，不会进入访问者电脑的麦克风；多台设备同时打开同一地址时共享同一套全局播放队列与状态。

---

## 核心功能与 API 接口清单

### 核心能力

- **环境与虚拟声卡自检**：右上角点击「环境检测」实时体检 `运行时`、`FFmpeg/FFprobe`、`audio-out 原生推流器`、`BlackHole / VB-CABLE 虚拟声卡路由` 及 `离线语音库`，支持一键拉起内置声卡驱动安装器与发送 1.2s 双音回环测试声。
- **目录懒加载与增量按需更新**：默认定位桌面不自动扫盘；支持原生系统选文件夹弹窗、切换即刻扫描，以及毫秒级 `(mtimeMs, size)` 增量比对按需更新。
- **批量选中与顺序推流**：支持多选（序号角标、`Shift` 连选、文件夹勾选、「全选当前」）、右侧队列拖拽排序、任意切歌、`顺序播完` 与 `列表循环`。
- **TTS 分片即合即推 + 播放中实时热更新 + 卡拉 OK 高亮**：首句合成即播、后台滑动窗口预合成；播放中可双击未锁定句子在线改词/插句/删句或热切换角色音色。
- **10+ 角色多语种配音 & AI 脚本生成**：支持多行主题输入、最低字数自动续写兜底、系统离线语音（macOS `say` / Windows `System.Speech`）及 OpenAI 兼容 AI TTS（如硅基流动 `CosyVoice2`、本地 `Edge-TTS`）。
- **实时声学环境劣化模拟（ASR / VAD 恶劣工况压测）**：内置 `纯净原声`、`空调底噪`、`空旷混响`、`电话窄带 (300Hz–3400Hz)`、`嘈杂远场` 5 档实时 FFmpeg 声学滤镜，对本地音频推流与 TTS 分片实时推流均生效，支持播放途中无损热切换。
- **一键导出标准答案真值（`SRT` / `JSON` / `RTTM`）**：根据声卡实际推流帧时间轴（自动计入当前倍速缩放与首尾 1s 静音偏移）一键导出 SubRip `.srt` 字幕、NIST `.rttm` 说话人分离真值与 `.groundtruth.json` 完整评测集，方便下游直接计算 WER / CER / DER。
- **暗黑 / 明亮双主题**：默认暗黑模式（`vmic_theme_v1`），顶部导航支持实时无损切换。

### 后端接口速查

- **状态与事件流**：`GET /api/status`、`GET /api/events`（SSE 实时状态与帧级播放进度广播）、`POST /api/config`（倍速/音量/循环/静音保护/声学环境热切换）、`POST /api/app/quit`（独立客户端退出后台）
- **环境检测与驱动安装**：`GET /api/doctor`、`POST /api/doctor/tone`（1.2s 双音回环测试）、`POST /api/doctor/install-driver`（拉起客户端内置声卡驱动安装向导）
- **目录扫描与素材库**：`GET /api/files?dir=...&refresh=incremental|full`、`POST /api/directory`（切换并立刻扫描）、`POST /api/directory/pick`（唤起 macOS Finder / Windows Explorer 原生选目录窗并立刻扫描）、`GET /api/waveform`
- **音频播控与顺序队列**：`GET /api/devices`、`POST /api/play`、`POST /api/pause`、`POST /api/resume`、`POST /api/seek`、`POST /api/stop`、`POST /api/queue/play`、`POST /api/queue/update`、`POST /api/queue/jump`、`POST /api/queue/clear`
- **TTS 分片推流、真值导出与 AI 生成**：`GET /api/tts/voices`、`POST /api/tts/speak`、`POST /api/tts/live-update`、`POST /api/tts/jump`、`POST /api/tts/export`（`srt` / `json` / `rttm` 标准答案导出）、`POST /api/tts/test-openai`、`POST /api/ai/models`、`POST /api/ai/generate`

---

## 演进与关键变更记录

- **安全基线加固、状态机全链路修复、实时声学劣化与真值导出**：
  - **局域网与本机 Web 安全防护**：默认监听改为 `127.0.0.1`（显式 `--lan` / `VMIC_LAN=1` 开启随机 Token 鉴权并隔离宿主机目录/系统级接口），全量 `POST /api/*` 校验 `Host`、`Origin` / `Sec-Fetch-Site` 与 `X-VMic-Request` / `application/json` 阻断跨站请求（CSRF / DNS Rebinding）；Windows PowerShell 交互全面改为环境变量传参 + 已装音色白名单校验，彻底消除弯引号命令注入风险；`stop.sh` / `stop.ps1` 增加进程指纹核验防误杀。
  - **播控与分片状态机修复**：修复循环模式下触发 1.2s 测试音无限循环、尾帧 1s 静音期追加台词漏播、首句云端合成阻塞暂停锁、`audio-out` 异常退出后卡在推流态、TTS 虚拟路径重播 403、暂停 TTS 后拖动普通文件点继续串台、热更新过期序号导致重复句、时间戳（如 `10:30`）误判说话人、长英文单句不切分及上游 `401` 被兜底吞为 `404` 等问题。
  - **ASR 压测增强**：新增 5 档实时声学环境劣化滤镜（`纯净原声` / `空调底噪` / `空旷混响` / `电话窄带` / `嘈杂远场`）及与实际推流时间轴对齐的 `SRT` / `JSON` / `RTTM` 标准答案一键导出。

- **双平台零外部依赖独立桌面客户端（`build-client.sh` + `desktop/macos-app.swift`）**：
  - 支持在 macOS 上一键构建 `Virtual Mic.app`（原生 `WKWebView` 桌面壳 + 单文件 `vmic-server`）与交叉编译 Windows 无黑框 GUI 客户端 `VirtualMic.exe`（`--target=bun-windows-x64 --windows-hide-console`，全部子进程启用 `windowsHide` 零黑框闪烁，单实例自动聚焦复用）；
  - 客户端默认内置静态 `ffmpeg` / `ffprobe`（个人本地自用可通过 `--bundle-drivers` 附加官方声卡驱动包），`server.ts` 兼容 Bun `--compile` 虚拟路径（`/$bunfs` / `B:\~BUN`）自动优先寻路包内 `bin/` 与 `drivers/`。
- **目录懒加载、原生选目录弹窗与按需增量更新**：
  - 首次进入默认填充系统桌面路径但 `directoryScanned = false` 不自动扫盘，展示待扫描引导卡避免大目录阻塞冷启动；
  - 新增原生系统文件夹选择弹窗（`POST /api/directory/pick`），手动切换或选定文件夹后立刻执行扫描并持久化非桌面的专用工作目录（`vmic_custom_dir_v1`）；
  - 重构 `scanDirectory` 为基于文件快照 `(mtimeMs, size)` 的增量扫描，未变更文件 0ms 复用 `probeCache`（0 次重复 `ffprobe`），仅对新增/变更音频解码探测并自动清理失效缓存。
- **Windows 原生推流支持、环境检测层与跨机分发加固**：
  - 新增免 Visual Studio / Python 的 `audio-out-win.cs`（基于 `winmm.dll` 双路缓冲与帧进度上报，由系统自带 `.NET csc.exe` 自动编译 `audio-out.exe`）及 Windows `System.Speech` 离线 TTS 适配；
  - 新增顶部「环境检测」实时健康灯与自检弹窗、1.2s 声卡回环测试音、局域网远端访问「遥控模式」自动预警横幅；
  - 加固 Windows PowerShell 5.1 `UTF-8 BOM + CRLF` 编码、盘符大小写归一化、FFmpeg `concat` 路径正斜杠转义，以及规避 `AppData\Roaming\npm\bun.ps1` 垫片抢占问题。
- **多文件顺序推流、TTS 分片热更新、10+ 多语种配音与暗黑主题**：
  - 支持多选连播与队列拖拽编排；TTS 首句即合即推、60fps 卡拉 OK 逐字高亮、播放途中未锁定句子实时改词/追加/换音色；默认暗黑主题并支持暗黑/明亮一键切换。

---

## 开源协议与第三方版权声明 (License & Third-Party Notices)

本仓库源码与自研图标资源基于 **[MIT License](LICENSE)** 开源（`Copyright (c) 2026 AlcoholTobaccoCode`）。

本工具在运行或本地构建过程中涉及的外部虚拟声卡驱动及音视频编解码工具归各自原作者所有，遵循其各自许可协议（本 Git 仓库不包含也不分发以下第三方二进制文件）：

- **BlackHole**（macOS 虚拟声卡驱动）：由 [Existential Audio](https://existential.audio/blackhole/) 开发，遵循 **GPL-3.0** 协议（[GitHub: ExistentialAudio/BlackHole](https://github.com/ExistentialAudio/BlackHole)）。
- **VB-CABLE Virtual Audio Device**（Windows 虚拟声卡驱动）：由 **Vincent Burel / VB-Audio Software** 开发（官方来源：[www.vb-cable.com](https://www.vb-cable.com) / [vb-audio.com/Cable](https://vb-audio.com/Cable/)）。VB-CABLE 为 **Donationware（捐赠软件）**，欢迎前往官网支持原作者；未经原作者书面授权，请勿将 VB-CABLE 安装程序集成至公开/商业二次分发安装包中。
- **FFmpeg / FFprobe**：遵循 **LGPL v2.1+ / GPL** 协议（官方网站：[ffmpeg.org](https://ffmpeg.org/)）。
