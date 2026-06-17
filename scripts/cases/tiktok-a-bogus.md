# TikTok web — `a_bogus` 参数

> 目标参数：`a_bogus`（TikTok web 接口签名）。
>
> 核心思路：自实现混淆 VM（操作码循环 + 字符串数组），输入包含 `ua + cookie + path + query + ts + 随机熵`。VM 内部跑 sha256 / md5 派生。每次请求新生成。

## 步骤

### 1. 起任务 + 进站

```text
start_reverse_task(
  title="TikTok web a_bogus signature",
  target="https://www.tiktok.com/",
  hypothesis="a_bogus = vm-encoded(ua + cookie + path + query + ts + entropy)"
)
new_page(url="https://www.tiktok.com/foryou")
```

### 2. 抓一个含 `a_bogus` 的请求

```text
list_network_requests(urlFilter="/api/")
```

记下 requestId，`get_request_initiator` 看 callstack。

### 3. 顺 callstack 拿 chunk

```text
get_script_source(scriptId=<from initiator>, lineRange=...)
search_in_sources(pattern="a_bogus")
```

a_bogus 通常在一个被混淆的 chunk 里。重点看 **VM dispatcher 函数** 的特征：超长 `switch` 或 `while + 索引跳转`。

### 4. 抓签名时机的网络上下文

```text
create_hook(
  template="network",
  params={fetch: true, xhr: true, urlPattern: "/aweme/v1/web/|/api/", captureStack: true, bodyLimit: 8192}
)
inject_hook(<id>)
```

刷信息流，每条请求的 stack 都会被记录，可以定位到 VM 入口函数（往栈底方向看）。

### 5. encoding/crypto 多线 hook

a_bogus 用了 sha256/md5 + 大量 base64：

```text
create_hook(template="crypto")           # 抓 sha256 / md5
inject_hook(<id>)
create_hook(template="encoding", params={btoa: true, atob: true})
inject_hook(<id>)
```

刷一次接口，`get_hook_data` 拿到序列。

### 6. 解 VM

VM 是这案例最难的一步。先：

```text
deobfuscate_code(code=<vm chunk>, level="deep")
collect_code(code=<deobf>, patterns=["a_bogus", "vm", "dispatch", "switch"], topK=12)
```

deep 路径会跑 webcrack，对付 webpack-bundled obfuscator-io 风格混淆很有效。

如果 VM 的操作码表是字符串数组 `_0xabc = [...]`，inline_string_array pass 会把所有 `_0xdec(idx)` 替换为字面量。

### 7. （可选）AI 辅助

```text
understand_code(
  code=<reduced vm dispatcher>,
  focus="What's the input shape and where is the final hash returned?"
)
```

把 hook 抓到的 `network` + `crypto` 信号 + VM dispatcher 源码丢给：

```text
risk_panel(taskId=<id>, hookIds=[<all>], extraNotes="VM-based signature")
```

得到一份完整的参数链分析。

### 8. 归档

`record_evidence` 把每一步发现归档；`export_replay_bundle` 打包。

## 反检测注意

- TikTok 风控查 webdriver、navigator.plugins、screen、fingerprint canvas / webgl —— **全靠 Patchright stealth + STEALTH_ARGS**，不要在 hook 里碰这些。
- `--hideCanvas`、`--blockWebrtc`、`--disableWebgl` 谨慎用：disableWebgl 在某些 TikTok 检测脚本里会触发"无 WebGL"分支。先不开试。
- 如果出现"页面持续 reload"或"看到 captcha 但本地没有"，多半是 STEALTH_ARGS 与 user-data-dir 冲突；切到 `--isolated` 试。
