# 模式与参数

`scripts/lib/orchestrator.js` 的 `resolveAction(mode, query)` 按优先级选择初始动作：

```text
mode=enhance                         → enhance
mode=search                          → search
mode=network                         → network_search
mode=plan                            → plan（--with-search 时为 search_then_plan）
命中"模糊标记"                      → enhance_then_search
命中"增强意图"                      → enhance_then_search
其他情况（含仅命中检索意图）        → search
```

联网是否执行（与初始动作独立，CLI 不做关键词猜测）：

```text
mode=network                         → 一定联网
--with-network                       → 一定联网（叠加在 enhance/search/auto 上）
其余（含普通 auto）                  → 不联网
```

## auto

- 只在提示词确实模糊（命中模糊标记）或用户显式表达增强意图时进入 `enhance_then_search`；已够明确则直接 `search`。
- 只要实际执行了增强，同一次 CLI 调用内一定继续 search：增强成功且 prompt 非空 → 用该 prompt；增强失败 / 超时 / 解析失败 / 无 prompt → 用调用前已转成英文的原始 query。
- 显式 `--mode enhance` 不会触发补偿 search。
- auto 增强默认 60s（`YCE_TIMEOUT_AUTO_ENHANCE_MS`）；显式 enhance 默认 300s（`YCE_TIMEOUT_ENHANCE_MS`）。
- 未配置 `YCE_RELAY_TOKEN` 时 auto 跳过 enhance 直接 search；显式 enhance 返回 `AUTH_ERROR`。

### 检索意图关键词

`搜索代码` `找文件` `定位实现` `在哪` `哪里` `函数` `类` `接口` `api` `组件` `模块` `provider` `route` `handler` `实现` `逻辑` `代码` `文件` `settings` `模型列表`

### 增强意图关键词

`优化提示词` `提示词增强` `增强` `改写` `整理需求` `润色` `补全上下文` `更好理解` `优化这个任务` `prompt`

### 模糊标记

`这个` `这里` `那块` `相关逻辑` `对应地方` `这块` `那个` `它` `帮我看看`

## plan

```text
plan                     → 直接规划
plan + --with-search     → 先在 --cwd 做代码检索，把 <search><result> 作为 search_context（≤30000 字符）
plan + --search-context  → 手工传入已有上下文（可与 --with-search 拼接）
plan + --with-network    → 额外客户端联网（与 Y-Plan 服务端 web search 独立）
```

Y-Plan 只规划不执行。默认超时 480s（`YCE_TIMEOUT_PLAN_MS`）。网页端 relay 只是一个调用方，不等于“只读取网页”：计划可以同时使用任务描述、会话历史、调用方传入的 `search_context` / 文件上下文、`--with-search` 产生的仓库代码上下文，以及显式启用的外部 web search。

模型后端二选一：

- `--plan-backend relay`（默认，也可写 `yce`）：规划模型走远端 YCE
- `--plan-backend local`（也可写 `cli`）：规划模型走本机 y-plan CLI / 自备模型

提示词增强同样二选一：`--enhance-backend relay|local`。

检索和联网始终走 YCE，不跟模型后端走。自备模型（`--plan-provider` / `YCE_YPLAN_*`）两种后端都能用：relay 送给远端 YCE，local 由本机 CLI 或直连 API 调用。走 local 时不需要单独配置增强 Key。

## 检索链路的本地增强层

search 在远端 agent 循环之外有四层本地能力，默认全开，可单独关闭：

- **本地预排**（`--bootstrap-mode local`，默认）：BM25、声明结构分与 probe 命中三路 RRF 融合，产出候选文件与 rg 提示，替代原来的远端 bootstrap 阶段（诊断 `bootstrap-remote-calls=0` 即零远端往返）；`remote` 保留旧的远端预排行为。
- **正文回传**：结果直接带 `<code-context>`（同文件相邻区间合并、短片段补行、每文件最多 3 段、总预算默认 6400 token），元素与预算说明见 [xml-contract.md](xml-contract.md)。`--no-context` 或 `YCE_CODE_CONTEXT=false` 关闭；`YCE_CODE_CONTEXT_MAX_TOKENS` 调预算。
- **jev 补屏**：主结果候选不足时，用 TypeSafe Jev 判别模型对 top-20 骨架做一次批量补屏。key 先向 relay 租用，失败回退本机 `TYPESAFE_API_KEY`，两者皆无则跳过（来源记在诊断 `jev-key-source`）。租约除 key 外还可下发 `base_url` 与 `model`：用户自备 jev、或池条目钉了第三方端点时，补屏按这两个字段打到对应端点与模型；租约不带它们或值为空时，落回官方 `https://api.typesafe.ai/v1/systemone` 与 `jev-latest`。租约 `base_url` 以 `/decisions` 结尾时按 decisions 契约发请求（带 `request_id`、不带 `model`、单候选垫占位项）。`--no-jev-screen` 或 `YCE_JEV_SCREEN=false` 关闭。
- **补屏冷却**：补屏连续失败（`timeout`、`request_failed`、`fetch_unavailable`、`http_5xx`）达到 `YCE_JEV_COOLDOWN_FAILURES`（默认 2）次后，接下来 `YCE_JEV_COOLDOWN_SECONDS`（默认 300）秒内直接跳过补屏，`jev-screen-skip-reason=cooldown`、`jev-cooldown-remaining-ms` 记剩余时间。跳过的这次只用本地预排，与补屏失败时的兜底一致；一次成功即清零。`YCE_JEV_COOLDOWN=0` 关闭。
- **结果缓存**：对工作区做内容指纹（Git 仓 = 索引 + 脏文件清单 + 脏文件 stat；非 Git 目录 = 全量路径+大小+mtime），树和查询都没变时直接复用上次的引擎结果（实测重复查询 ~15s → 500ms 内），命中后 `<code-context>` 正文仍从当前磁盘现读，不会拿到过期内容。改动任何被跟踪文件、新增或修改未跟踪文件都会使缓存失效。TTL 默认 6 小时，过期条目读时惰性删除、写入时顺带清扫。`--no-cache` 或 `YCE_SEARCH_CACHE=off` 关闭；`YCE_SEARCH_CACHE_TTL_MS` 调 TTL（非正值回退默认）；`YCE_SEARCH_CACHE_DIR` 改缓存目录（缺省在结果目录旁 `yce-cache/`）。

## 常用参数

| 参数 | 说明 |
|------|------|
| `<query>` | 用户问题；plan 下即任务描述 |
| `--mode <auto\|enhance\|search\|network\|plan>` | 默认 `YCE_DEFAULT_MODE`（仓内 `auto`） |
| `--with-network` | Agent 显式附加联网 |
| `--network-profile <quick\|balanced\|exhaustive>` | 默认 `balanced` |
| `--history` | 增强 / 规划强烈建议传 |
| `--cwd` | 不在目标项目目录时必须传 |
| `--path-prefix <dir[,dir]>` | 正向收窄：只在这些项目内相对子目录里检索，可重复或逗号分隔。填了之后仓库地图、预排候选与最终答案都限定在前缀内；必须是相对路径，绝对路径或含 `..` 的值判参数错误 |
| `--with-search` / `--search-context` / `--save` | 仅 plan |
| `--plan-backend` / `--enhance-backend` | `relay`/`yce` 或 `local`/`cli`；默认读 `YCE_YPLAN_BACKEND` / `YCE_ENHANCE_BACKEND` |
| `--task` / `--no-task` | 任务锚点绑定 / 关闭 |
| `--out <file\|dir>` | 指定结果落盘位置；缺省写系统临时目录（见 `YCE_RESULT_DIR`） |
| `--stdout-xml` | 回到旧行为：完整 XML 打 stdout、不落盘、无哨兵保护，仅管道场景用 |
| `--xml-pretty` | 美化 stdout XML（落盘文件始终美化）。`--json-pretty` 只是旧别名，不会输出 JSON |
| `--no-search` | 只关闭增强阶段的外部搜索，**不会**阻止后续代码检索 |
| `--bootstrap-mode <local\|remote>` | 检索预排模式，默认 `local`；`remote` 走旧的远端 bootstrap |
| `--no-context` | 关闭 `<code-context>` 正文回传 |
| `--no-cache` | 本次调用禁用检索结果缓存 |

超时默认：search 180s、network 240s、plan 480s、auto enhance 60s、explicit enhance 300s。

## 环境变量（摘要）

唯一公网密钥是 `YCE_RELAY_TOKEN`，服务根默认 `YCE_RELAY_URL=https://yce.aigy.de`。代码检索走仓内 `vendor/yce-engine`；增强走 `scripts/prompt-enhance.js`。不要把 `scripts/lib/*` 配成入口路径。

`YCE_ENABLE_PLAN` 控制是否开放 plan 能力，默认 `true`。设为 `false` 后，`--mode plan` 不可用；安装脚本默认写入开启，可用 `bash install.sh --setup --no-plan` 或 `.\install.ps1 -Setup -NoPlan` 关闭。

`YCE_RESULT_DIR` 改结果落盘目录，缺省是系统临时目录下的 `yce-results/`，其中超过 3 天的 `yce-*.xml` 会在下次调用时自动清理。

规划/增强模型后端：`YCE_YPLAN_BACKEND`、`YCE_ENHANCE_BACKEND`（`relay` 或 `local`）。本地 CLI：`YCE_YPLAN_CLI`、`YCE_YPLAN_CONFIG`。自备模型：`YCE_ENHANCE_*` / `YCE_YPLAN_*`；relay 时需服务端放行，local 时由本机 CLI 或直连 API 使用，不再单独配增强 Key。
