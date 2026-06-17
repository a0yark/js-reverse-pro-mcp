# 京东 H5 — `h5st` 参数链

> 目标参数：`h5st`、`signKey`。使用场景：JD H5 商品/订单接口（`api.m.jd.com/client.action`）。
>
> 核心思路：URL 参数按 key 排序 → 拼接 → AES-CBC(timestamp 派生 key, IV) → base64 → 拼时间戳水印。每次请求新生成。

## 步骤

### 1. 起任务

```text
start_reverse_task(
  title="JD H5 h5st parameter chain",
  target="https://m.jd.com/",
  hypothesis="h5st = base64(AES-CBC(sortedQuery, derivedKey, IV)) + timestamp watermark"
)
```

### 2. 进站抓 sign 函数

启动 `--browserUrl=http://localhost:9222` 模式，先在 Chrome 里登录（一次性）。

```text
new_page(url="https://m.jd.com/")
list_network_requests(urlFilter="/client.action")  # 触发任意接口请求
```

挑一条带 `h5st` 的请求记下 `requestId`，然后：

```text
get_request_initiator(requestId=<id>)            # 拿 callstack
get_script_source(scriptId=<id from stack>)      # 拿 chunk 源码
```

### 3. 卡住 sign 生成

在拿到的源码里关键字 `h5st`、`signKey`、`fingerprint`：

```text
search_in_sources(pattern="h5st\\s*[:=]")
set_breakpoint_on_text(text="h5st", url=<chunk url>)
```

刷新页面，命中后用 `get_paused_info` 看 callstack 的局部变量。

### 4. 持续抓 crypto / 网络

```text
create_hook(template="crypto", params={cryptojs: true, webcrypto: true, jsencrypt: false})
inject_hook(<id>)
create_hook(
  template="network",
  params={fetch: true, xhr: true, websocket: false,
          urlPattern: "client\\.action", captureStack: true}
)
inject_hook(<id>)
```

触发若干请求，然后：

```text
get_hook_data(hookId=<crypto id>, limit=20)
get_hook_data(hookId=<network id>, limit=20)
```

通常会看到：
- `cryptojs` 事件：`CryptoJS.AES.encrypt(<sortedKVString>, <derivedKey>, {mode, padding, iv})`
- `network` 事件：每条请求的完整 URL + body + 调用栈，按 stack 反查 sign 拼装函数

### 5. 解混淆 + 定位函数

```text
deobfuscate_code(code=<chunk>, level="deep", includeReport=true)
collect_code(code=<deobfuscated>, patterns=["h5st", "signKey", "encrypt", "fingerprint"], topK=8)
```

定位到核心生成函数后用 `understand_code` 让 LLM 解释（可选）。

### 6. 离线复现

按 understand_code 输出的 reproduction plan，用 Node + `crypto-js` 离线生成 `h5st`，对比线上抓到的 hook 事件验证。每对一组就 `record_evidence` 一条。

### 7. 归档

```text
export_replay_bundle(taskId=<id>)
```

## 反检测注意

- JD 风控会查 `navigator.webdriver` / `chrome.runtime` —— **不要** hook 这些。Patchright stealth 已处理。
- 不要在 hook 里 hook `JSON.stringify`，会大量噪音并可能被栈监控发现。
- 如果用 `--isolated`，每次都要重新登录；用持久化 user-data-dir 模式（默认）一次登录复用。
