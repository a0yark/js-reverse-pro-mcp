# 小红书 web — `x-s` / `x-t` / `x-mns`（Falcon 风控）

> 目标参数：`x-s`、`x-t`、`x-mns`、`x-b3-traceid` 等头部签名。
>
> 核心思路：拼接 `payload + ts + path` → md5 → 自定义编码 → base64 包装。同时下发动态 `signSvg` 类挑战参数。

## 步骤

### 1. 起任务 + 登录

```text
start_reverse_task(
  title="XHS web Falcon header signing",
  target="https://www.xiaohongshu.com/explore",
  hypothesis="x-s = base64(custom-encode(md5(payload + ts + path)))"
)
new_page(url="https://www.xiaohongshu.com/explore")
```

先在 Chrome 里登录一次（持久化 user-data-dir 模式，一次登录复用）。

### 2. 抓含 `x-s` 的请求

打开 DevTools 的 network 看是否有 `x-s` 头；或者：

```text
list_network_requests(urlFilter="/api/sns/")
get_network_request(requestId=<id>)        # 看 headers
get_request_initiator(requestId=<id>)      # 拿 callstack
```

### 3. hook 网络 + crypto + storage

```text
create_hook(
  template="network",
  params={xhr: true, fetch: true, websocket: false,
          urlPattern: "/api/", captureStack: true, bodyLimit: 8192}
)
inject_hook(<id>)
create_hook(template="crypto")             # md5/sha 都抓
inject_hook(<id>)
create_hook(template="storage", params={localStorage: true, sessionStorage: true, cookie: false})
inject_hook(<id>)
```

刷信息流 / 进入笔记详情页，触发若干请求。

### 4. 读 hook 数据

```text
get_hook_data(hookId=<network>, limit=30)
get_hook_data(hookId=<crypto>, limit=30)
```

观察 crypto 事件流：通常是 `MD5(<some string>)` → 上层函数把结果按位变换 → `btoa(<bytes>)`。

### 5. 通过 callstack 反查 sign 函数

每条 network 事件都有 stack（如果 `captureStack:true`）。从 stack 顶往下找最早出现 `_0x...sign` 或 `xs.compute` 之类的帧，记下 url + line。

```text
get_script_source(scriptId=<from stack url>, lineRange={start: <line - 50>, end: <line + 200>})
```

### 6. 解混淆 + 定位

```text
deobfuscate_code(code=<chunk>, level="deep", includeReport=true)
collect_code(
  code=<deobf>,
  patterns=["x-s", "xs", "sign", "encrypt", "md5", "falcon"],
  topK=10
)
```

通常会拿到 1-2 个核心函数：一个负责 payload 序列化，一个负责 hash + 编码。

### 7. （可选）AI

```text
understand_code(code=<sign function>, focus="trace each input field into the final x-s")
```

对完整签名链：

```text
risk_panel(taskId=<id>, hookIds=[<all>])
```

### 8. 离线复现 + 归档

写一个 Node 脚本用 `crypto.createHash('md5')` 复现，对比 hook 抓到的输入/输出。每对成功一次 `record_evidence`。

## 反检测注意

- XHS 风控会查 `navigator.webdriver`、`window.outerWidth/innerWidth` 一致性、`Function.prototype.toString` 完整性。
- **特别警告**：XHS 用 `Function.prototype.toString.call(fn)` 检查 wrap 痕迹。我们模板在 `__jr_pasteToString` 里把 `wrapped.toString = orig.toString.bind(orig)`——这意味着 `wrapped.toString()` 返回原始 native 字符串，但 `Function.prototype.toString.call(wrapped)` **会返回 wrapped 自己的源码**（暴露！）。
- 缓解：对 XHS / 同类站点，避免 hook 它会自己反查的全局函数（例如不要 hook `JSON.stringify` / `String.prototype.slice`）。`network` / `crypto` 模板默认目标都是 XHS 不查的对象。
- 不开 `cookie: true`：XHS 会读 `Object.getOwnPropertyDescriptor(document, 'cookie')`，自定义 setter 直接暴露。
