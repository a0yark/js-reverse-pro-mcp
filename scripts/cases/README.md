# 案例库

实战参考。每个案例描述一种站点风控参数的逆向流程，按本 MCP 工具组合给出。所有命令都假设已经按 README 启动了 server 并把 Chrome 接到 `--browserUrl`。

| 案例 | 目标参数 | 核心技术 |
|---|---|---|
| [jd-h5st](./jd-h5st.md) | `h5st`、`signKey` | URL 排序 + AES-CBC + 时间戳水印 |
| [tiktok-a-bogus](./tiktok-a-bogus.md) | `a_bogus`（TikTok web 接口签名） | 自实现混淆 VM + ua/cookie 混入 |
| [xhs-falcon](./xhs-falcon.md) | `x-s` / `x-t` / `x-mns`（小红书 web） | 多段拼接 + base64 + sha1/md5 链式 |

## 通用工作流

1. `start_reverse_task(title, target, hypothesis)` 建任务
2. 进入目标页 → `set_breakpoint_on_text` 卡住 sign 函数（关键字定位）
3. `create_hook(template='network', urlPattern='/api/...')` + `inject_hook` 抓签名上下文
4. `create_hook(template='crypto')` + `inject_hook` 看是否走 CryptoJS / WebCrypto
5. `get_request_initiator` 顺着 callstack 找到 sign 生成函数
6. `get_script_source` 拿到关键 chunk → `deobfuscate_code(level='deep')` 解混淆
7. `collect_code` 在解混淆后的代码里定位 sign 函数
8. （可选 AI）`understand_code` 让模型解释逻辑
9. `record_evidence` 把每个发现归档
10. `export_replay_bundle` 打包结果

## 反检测原则

每个案例都遵循：
- 只读 hook（不动 navigator/screen/window 全局属性）
- 数据回收走 `console.debug` 信道，不在 window 加固定属性
- 启用 `--blockWebrtc` 防代理 IP 泄漏
- 第一次进入站点前不开 `Debugger.enable`（NAVIGATION 类工具自动豁免）

如果新增案例，请按上述模板写。
