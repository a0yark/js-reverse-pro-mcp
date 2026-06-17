# JS Reverse MCP

[English](README.md) | 中文

> **Pro fork**：派生自 [zhizhuodemao/js-reverse-mcp](https://github.com/zhizhuodemao/js-reverse-mcp)（保留 Patchright 反检测内核）+ 选择性移植 [NoOne-hub/JSReverser-MCP](https://github.com/NoOne-hub/JSReverser-MCP) 的 Hook 框架 / 静态反混淆 / AI 分析 / 会话快照 / Artifacts / 案例库。详见 [`LICENSE`](LICENSE)（Apache-2.0）和 [`LICENSE.JSReverser-MCP`](LICENSE.JSReverser-MCP)（MIT，归属 NoOne-hub）。

JavaScript 逆向工程 MCP 服务器，让 AI 编码助手（如 Claude、Cursor、Codex）能够调试和分析网页中的 JavaScript 代码。

基于 [Patchright](https://github.com/nicecaesar/patchright) 反检测引擎，内置多层反爬绕过能力，可在知乎、Google 等有风控检测的站点正常工作。

## 功能特点

**上游能力（保留）**
- **反检测浏览器**：基于 Patchright（Playwright 反检测分支），60+ 隐身启动参数
- **脚本分析**：列出/搜索/获取/保存源码
- **断点调试**：set_breakpoint_on_text、break_on_xhr、step、get_paused_info
- **函数追踪**：trace_function（logpoint 模式，断点不停顿）
- **网络与 WebSocket**：请求初始化栈、WS 消息分析
- **inject_before_load**：CDP `Page.addScriptToEvaluateOnNewDocument`

**Pro fork 新增**
- **Hook 框架**：5 个内置模板（function/crypto/network/encoding/storage），CDP 注入 + Symbol-keyed sink + CDP `Runtime.evaluate` drain；跨 navigation 自动续命
- **静态反混淆**：`deobfuscate_code`（Babel fast：字符串数组内联 / 常量折叠 / 死分支 / `_0xabcd` 重命名 / 中括号转点；可选 webcrack deep）
- **代码采集**：`collect_code`（按 `sign/encrypt/hmac` 等模式扫函数 + AST 启发式打分）
- **AI 增强**（默认禁用）：`understand_code` / `risk_panel`，OpenAI/Anthropic/Gemini 三选一，dynamic import 不影响冷启动
- **会话快照**：`save/restore/dump/load_session_state`，AES-256-GCM 加密往返
- **Artifacts 任务**：`start_reverse_task` / `record_evidence` / `export_replay_bundle` / `export_portable_bundle`，可分享的 `.jrmcp.json` bundle 以及单文件 portable / replay JS 提取
- **双层反检测**：`--cloak` 进入 CloakBrowser 源码层指纹补丁（canvas / WebGL / audio / GPU）；`--legacyStealth` 显式回到 fork 默认的 stealth-args 路径
- **工具档位（tool profile）**：`--toolProfile kernel|compact|full`（默认 `kernel`）；`compact` 解锁更广的调试工具，`full` 暴露全部工具
- **浏览器状态清理**：`clear_site_data` 一键清除当前页 HTTP(S) frame 对应的 cookies / HTTP 缓存 / persistent storage / sessionStorage，不触发 reload
- **网络导出**：`export_network_request` 把请求 / 响应字节、query params、metadata bundle 落本地文件（指定 `taskId` 时同步进任务 `evidence/`）
- **`evaluate_script` 文件输入**：把本地文件作为脚本输入，便于 fixture 回放

## 系统要求

- [Node.js](https://nodejs.org/) v22 或更新
- [Chrome](https://www.google.com/chrome/) 稳定版

## 安装

由于本 fork 未发布到 npm，从源码 build：

```bash
git clone https://github.com/a0yark/js-reverse-pro-mcp.git
cd js-reverse-pro-mcp
npm install
npm run build
```

### Claude Code

```bash
claude mcp add -s user js-reverse-pro -- node /绝对路径/js-reverse-mcp/build/src/index.js
```

### Codex

```bash
codex mcp add js-reverse-pro -- node /绝对路径/js-reverse-mcp/build/src/index.js
```

### 通用 JSON 配置

```json
{
  "mcpServers": {
    "js-reverse-pro": {
      "command": "node",
      "args": ["/绝对路径/js-reverse-mcp/build/src/index.js"]
    }
  }
}
```

## 反检测机制

两条共存的反检测路径，按启动参数选择：

- **Legacy stealth-args 路径**（fork 默认；也可显式用 `--legacyStealth` 锁定）：Patchright + 60+ stealth 启动参数。行为与 `--cloak` 出现前完全一致。
- **Cloak 路径**（`--cloak`）：CloakBrowser stealth patch 过的 Chromium，带源码层指纹补丁（canvas / WebGL / audio / GPU）。首次使用自动下载二进制（~200MB）；身份按 profile 持久化在 `<profile>/.cloak-seed`。与 `--browserUrl` / `--wsEndpoint` / `--executablePath` / `--channel` 互斥。

| 层级 | 说明 |
|------|------|
| Patchright 引擎 | C++ 层反检测 patch，移除 `navigator.webdriver`、避免 `Runtime.enable` 等泄露 |
| 60+ 隐身启动参数 | 移除自动化特征、绕过无头检测、GPU/网络/行为特征伪装 |
| 有害参数移除 | 排除 `--enable-automation` 等 5 个 Playwright 默认参数 |
| CDP 静默导航 | 导航工具执行时不激活 CDP 域，避免被反爬脚本检测到调试协议活动 |
| Google Referer 伪装 | 所有导航自动带 `referer: https://www.google.com/` |
| 持久化登录态 | 默认使用持久化 user-data-dir，登录状态跨会话保留 |
| Cloak 源码层补丁 | 仅 `--cloak` 启用：canvas / WebGL / audio / GPU 指纹补丁打进 Chromium 内 |

### Hook 框架的反检测纪律（Pro fork）

新增的 18 个工具严格遵守反检测红线：

- **注入路径**：CDP `Page.addScriptToEvaluateOnNewDocument`（同上游 `inject_before_load`），**不**用 Playwright `addInitScript` / `exposeBinding`
- **数据回收**：`globalThis[Symbol.for('__jr_sink')]` 数组 + CDP `Runtime.evaluate` drain；不在 window 上加固定字符串属性、不污染 console
- **`Function.prototype.toString` 自隐**：stealth shim 用 `WeakMap<wrapped, orig>` 把 wrapped 函数映射到原始 toString，patched toString 自身也注册为 wrap → `Function.prototype.toString.call(fetch)` 返回 `function fetch() { [native code] }`
- **`storage` 模板的 `cookie` 选项默认关**：`Object.defineProperty(document, 'cookie')` 会留非 native 描述符（高级反爬可探测）
- **AI 默认禁用**：仅当 `--enableAI` + 对应 API key 同时满足才启动 LLM；OpenAI/Anthropic/Gemini SDK 全部 dynamic import

参见 [`src/hooks/stealth-shim.ts`](src/hooks/stealth-shim.ts) 头部注释和自动化测试 [`tests/phase-b-smoke.mjs`](tests/phase-b-smoke.mjs)。

## 工具列表（44 个）

### 上游 23 工具

#### 页面与导航
| 工具 | 描述 |
|---|---|
| `select_page` | 列出/选择页面作为调试上下文 |
| `new_page` | 创建新页面并导航 |
| `navigate_page` | 导航/后退/前进/刷新 |
| `select_frame` | 列出/选择 frame 执行上下文 |
| `take_screenshot` | 截屏 |

#### 脚本分析
| 工具 | 描述 |
|---|---|
| `list_scripts` | 列出页面所有 JS 脚本 |
| `get_script_source` | 行范围/字符偏移获取源码片段 |
| `save_script_source` | 完整源码落本地文件 |
| `search_in_sources` | 全脚本字符串/正则搜索 |

#### 断点与执行控制
| 工具 | 描述 |
|---|---|
| `set_breakpoint_on_text` | 通过代码文本搜索设断点 |
| `break_on_xhr` | 按 URL 模式 XHR/Fetch 断点 |
| `remove_breakpoint` | 按 ID/URL 或全部移除 |
| `list_breakpoints` | 列出活动断点 |
| `get_paused_info` | 暂停态调用栈和作用域 |
| `pause_or_resume` | 暂停/恢复切换 |
| `step` | over/into/out 单步 |

#### 函数追踪与注入
| 工具 | 描述 |
|---|---|
| `trace_function` | logpoint 追踪函数（断点不停顿） |
| `inject_before_load` | 注入页面加载前脚本（裸 CDP） |

#### 网络与 WebSocket
| 工具 | 描述 |
|---|---|
| `list_network_requests` | 网络请求列表/单条详情 |
| `get_request_initiator` | 请求的 JS 调用栈 |
| `get_websocket_messages` | WS 连接列表/消息分析 |

#### 检查
| 工具 | 描述 |
|---|---|
| `evaluate_script` | 页面内执行 JS（支持暂停态 / main world / 落文件 / 本地文件输入） |
| `list_console_messages` | console 消息列表/单条详情 |

### Pro fork 新增 21 工具

#### 浏览器状态与网络导出（2）
| 工具 | 描述 |
|---|---|
| `clear_site_data` | 清除当前页 HTTP(S) frame 对应的 cookies / HTTP 缓存 / persistent storage / sessionStorage（不 reload） |
| `export_network_request` | 把请求/响应字节、query params 或 metadata bundle 落文件（指定 `taskId` 时也写入任务 `evidence/`） |

#### Hook 框架（5）
| 工具 | 描述 |
|---|---|
| `create_hook` | 由模板渲染 hook，返回 hookId（不注入） |
| `inject_hook` | 注入 hook 到当前页面 + 未来导航 |
| `get_hook_data` | drain page-side sink，返回 per-hook 事件 |
| `list_hooks` | 列出所有 hook + 注入状态 + buffer |
| `clear_hook` | 移除 CDP 注入 / 清 buffer / 删除 hook 记录 |

内置模板：
- `function`：按 `path` 路径包裹任意全局函数
- `crypto`：CryptoJS / WebCrypto / JSEncrypt
- `network`：XHR / fetch / WebSocket，支持 `urlPattern` 过滤 + 调用栈
- `encoding`：btoa / atob / TextEncoder / TextDecoder（JSON.\* 默认关）
- `storage`：localStorage / sessionStorage（cookie 默认关）

#### 静态分析（4）
| 工具 | 描述 |
|---|---|
| `deobfuscate_code` | Babel passes（fast，always）+ 可选 webcrack（deep） |
| `collect_code` | 按 `sign/encrypt/hmac` 等模式扫函数 + 打分排序 |
| `understand_code` | LLM 解释代码语义（默认 disabled） |
| `risk_panel` | 聚合 hook + task 信号生成风险报告（默认 disabled） |

#### 会话管理（5）
| 工具 | 描述 |
|---|---|
| `save_session_state` | 抓 cookies + multi-origin localStorage/sessionStorage 到内存 |
| `restore_session_state` | 还原快照到当前 context |
| `dump_session_state` | 持久化到磁盘，AES-256-GCM 可选加密 |
| `load_session_state` | 从磁盘加载到内存（解密） |
| `get_storage` | 一次性读取 cookies/local/session/all |

#### Artifacts 任务（5）
| 工具 | 描述 |
|---|---|
| `start_reverse_task` | 建任务目录 `.jrmcp/tasks/<id>/` + task.json + timeline.jsonl |
| `record_evidence` | 追加证据条目（>64KB 自动落 evidence/ 文件） |
| `export_replay_bundle` | 导出 `.jrmcp.json` self-describing bundle（meta + timeline + base64 evidence） |
| `export_portable_bundle` | 把任务证据折叠成单文件 `run/portable.js`（pure 提取）与/或 `run/replay.js`（rebuild capture） |
| `list_tasks` | 列出 artifacts 根下所有任务 |

## 配置选项

### 上游 flag

| 选项 | 描述 | 默认值 |
|---|---|---|
| `--browserUrl, -u` | 连接运行中 Chrome | - |
| `--wsEndpoint, -w` | WebSocket 端点 | - |
| `--headless` | 无头模式 | false |
| `--executablePath, -e` | 自定义 Chrome 路径 | - |
| `--isolated` | 临时 user-data-dir（每次全新） | false |
| `--channel` | stable/canary/beta/dev | stable |
| `--viewport` | 视口大小 `1280x720` | 真实尺寸 |
| `--hideCanvas` | Canvas 指纹加噪 | false |
| `--blockWebrtc` | 阻止 WebRTC 防 IP 泄漏 | false |
| `--disableWebgl` | 禁 WebGL 防 GPU 指纹 | false |
| `--noStealth` | 关 stealth args（仅调试） | false |
| `--proxyServer` | 代理服务器 | - |
| `--logFile` | 调试日志路径 | - |

### Pro fork 新增 flag

| 选项 | 描述 | 默认值 |
|---|---|---|
| `--artifactsDir` | Artifacts 根目录 | `${cwd}/.jrmcp/tasks` |
| `--sessionEncryptionKey` | session dump 默认密钥（也读 `JRMCP_SESSION_KEY` env） | - |
| `--hookBufferSize` | 每 hook 环形 buffer 容量 | 1000 |
| `--enableAI` | 启用 understand_code / risk_panel | false |
| `--llmProvider` | openai / anthropic / gemini | - |
| `--cloak` | 使用 CloakBrowser stealth-patched Chromium（带源码层指纹补丁，首次自动下载 ~200MB） | false |
| `--legacyStealth` | 显式选择 legacy stealth-args 路径（与 `--cloak` 互斥） | false |
| `--toolProfile` | 启动时暴露的 MCP 工具集：`kernel`（仅高价值逆向工作流工具）/ `compact`（更广的调试工具）/ `full`（暴露全部工具） | `kernel` |
| `--listTools` | 打印 `--toolProfile` 选中的工具名称后退出，不启动 MCP server | false |

### 示例配置

**完整启用（AI + 增强 stealth）：**

```bash
OPENAI_API_KEY=sk-... node build/src/index.js \
  --browserUrl=http://localhost:9222 \
  --enableAI --llmProvider=openai \
  --blockWebrtc \
  --artifactsDir=./my-tasks
```

**临时隔离（不保留登录态，每次全新）：**

```json
{
  "mcpServers": {
    "js-reverse-pro": {
      "command": "node",
      "args": ["/绝对路径/build/src/index.js", "--isolated"]
    }
  }
}
```

### 连接到已运行的 Chrome

启动 Chrome（关闭所有 Chrome 窗口后重启）：

**Windows**
```bash
"C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 --user-data-dir="%TEMP%\chrome-debug"
```

**macOS**
```bash
/Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome --remote-debugging-port=9222 --user-data-dir=/tmp/chrome-debug
```

然后用 `--browserUrl=http://127.0.0.1:9222` 连接。

## 实战案例

实战工作流见 [`scripts/cases/`](scripts/cases/)：

- [JD H5 — `h5st` 参数链](scripts/cases/jd-h5st.md)（URL 排序 + AES-CBC + 时间戳水印）
- [TikTok web — `a_bogus`](scripts/cases/tiktok-a-bogus.md)（自实现混淆 VM + sha256/md5）
- [小红书 web — `x-s` / `x-t` / `x-mns`](scripts/cases/xhs-falcon.md)（Falcon 风控，附 toString 反查警告）

通用工作流：

```text
1. start_reverse_task 建任务
2. new_page 进站点 → list_network_requests 找带签名参数的请求
3. get_request_initiator 看 callstack
4. create_hook(network, urlPattern=...) + inject_hook
5. 触发请求 → get_hook_data 看上下文
6. create_hook(crypto) + inject_hook → 看用了哪些算法
7. get_script_source 拿 chunk → deobfuscate_code(level=deep)
8. collect_code 在反混淆代码里定位 sign 函数
9. understand_code（可选）让 LLM 解释
10. record_evidence 每个发现归档
11. export_replay_bundle 打包（可分享的 `.jrmcp.json`）或 export_portable_bundle 落单文件 `run/portable.js` / `run/replay.js`
```

## 故障排除

### 被反爬系统拦截

如果访问某些站点被拦截（如知乎返回 40362 错误）：

1. **清除污染的 profile**：删除 `~/.cache/chrome-devtools-mcp/chrome-profile` 目录
2. **使用隔离模式**：添加 `--isolated` 参数启动
3. **启用 Canvas 加噪**：添加 `--hideCanvas` 参数

### Hook 不抓事件

1. 确认 `inject_hook` 返回 `INJECTED` 状态（用 `list_hooks`）
2. 确认 hook 渲染 source 没语法错（启动加 `--logFile` 看）
3. 在已加载页面上重复 inject_hook 同一 hook 会嵌套 wrap，先 `clear_hook(hookId)` 再 inject 或刷新页面

### deobfuscate_code level=deep 报 webcrack 错误

webcrack 是 optional dependency，依赖 `@babel/core`。本 fork 已把 `@babel/core` 提到 dependencies；如果仍报 missing，跑 `npm install` 重装。

## 安全提示

此工具会将浏览器内容暴露给 MCP 客户端，允许检查、调试和修改浏览器中的任何数据。请勿在包含敏感信息的页面上使用。

## 许可证

[Apache-2.0](LICENSE)，承自上游 [zhizhuodemao/js-reverse-mcp](https://github.com/zhizhuodemao/js-reverse-mcp)。

Pro fork 移植部分参考 [NoOne-hub/JSReverser-MCP](https://github.com/NoOne-hub/JSReverser-MCP)（MIT，原 license 见 [`LICENSE.JSReverser-MCP`](LICENSE.JSReverser-MCP)）。
