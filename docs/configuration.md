# ⚙️ 配置说明

本文档按实际使用场景说明 Metapi 的配置入口。

对大多数用户来说，日常配置优先通过管理后台完成；环境变量主要用于首次启动、部署级参数和当前没有 UI 的高级项。

[返回文档中心](./README.md)

---

## 概述

Metapi 当前有三类主要配置入口：

1. **管理后台「设置」** — 适合日常系统设置与运行时调整
2. **管理后台「通知设置」与「下游密钥」** — 适合通知渠道和项目级下游 Key 管理
3. **环境变量** — 适合首次启动、部署级参数、OAuth client 覆盖、Deploy Helper token 等当前没有 UI 的项

下表可用于快速判断：

| 你要改什么 | 优先去哪里 | 说明 |
|----------|------------|------|
| 日常系统设置 | 管理后台「设置」 | 大部分运行时配置都在这里，保存后直接生效或按提示重启 |
| 通知渠道 | 管理后台「通知设置」 | Webhook / Bark / Server酱 / Telegram / SMTP 都有 UI |
| 下游项目级 Key | 管理后台「下游密钥」 | 不要再回到环境变量里硬塞 |
| 首次启动令牌、端口、数据目录 | `.env` / 容器环境变量 | 这类属于部署级初始化 |
| OAuth 客户端 ID / Secret | `.env` / 容器环境变量 | 当前没有 UI |
| Deploy Helper token / helper 进程参数 | `.env` / helper manifest | 当前没有 UI，且属于集群侧部署参数 |
| 少数高级部署级参数 | `.env` / 容器环境变量 | 例如日志保留、部分探测细粒度参数 |

---

## 配置入口总览

### 1. 管理后台「设置」

侧边栏入口：**系统 → 设置**

当前已经能直接在这里配置的内容包括：

| UI 项 | 对应能力 | 生效方式 |
|------|----------|----------|
| 管理员登录令牌 | `AUTH_TOKEN` 的后续修改 | 保存后即时生效 |
| 定时任务 | `CHECKIN_CRON`、`BALANCE_REFRESH_CRON`、日志清理计划 | 保存后即时生效 |
| 系统代理 | `SYSTEM_PROXY_URL` | 保存后即时生效 |
| 人机验证求解器（云验） | `CAPTCHA_SOLVER_ENABLED`、`CAPTCHA_SOLVER_BASE_URL`、`CAPTCHA_SOLVER_API_TOKEN`、`CAPTCHA_SOLVER_TIMEOUT_SEC`、`CAPTCHA_SOLVER_USE_SYSTEM_PROXY`、`CAPTCHA_SOLVER_ALLOW_AUTHENTICATED_PROXY`（`CAPTCHA_SOLVER_ALLOW_INSECURE_HTTP` 仅环境变量） | 保存后即时生效（默认关闭） |
| 代理失败判定 | 失败关键词、空内容失败判定 | 保存后即时生效 |
| Codex 上游传输与会话并发 | WebSocket 开关、并发与队列参数 | 保存后即时生效 |
| 批量测活 | 后台模型可用性探测开关 | 保存后即时生效 |
| 下游访问令牌 | `PROXY_TOKEN` | 保存后即时生效 |
| 路由策略 | 成本/余额/使用率权重、默认单价、首字超时、协议回退、失败冷却上限 | 保存后即时生效 |
| 全局品牌屏蔽 | 全局品牌屏蔽 | 保存后即时生效，并触发路由重建 |
| 全局模型白名单 | 全局模型白名单 | 保存后即时生效，并触发路由重建 |
| 数据库迁移 / 运行数据库 | `DB_TYPE`、`DB_URL`、`DB_SSL` | 保存后下次后端重启生效 |
| 更新中心 | K3s / Helm 更新中心配置 | 保存后即时生效 |
| 会话与安全 | `ADMIN_IP_ALLOWLIST` | 保存后即时生效 |

> [!TIP]
> `AUTH_TOKEN` 和 `PROXY_TOKEN` 并不是“只能靠环境变量改”的配置。
> 正常情况下，**首次启动先给一个值，后续都可以在 UI 里改**。

### 2. 管理后台「通知设置」

侧边栏入口：**系统 → 通知设置**

当前已经有独立页面可直接配置：

| UI 项 | 说明 | 生效方式 |
|------|------|----------|
| Webhook | 企业微信 / 飞书 / 通用 Webhook | 保存后即时生效 |
| Bark | Bark 推送地址与开关 | 保存后即时生效 |
| Server酱 | SendKey 与开关 | 保存后即时生效 |
| Telegram | API Base URL、Chat ID、Topic ID、Bot Token、是否走系统代理 | 保存后即时生效 |
| SMTP | SMTP 主机、端口、账号、密码、发件/收件地址 | 保存后即时生效 |
| 告警冷静期 | `NOTIFY_COOLDOWN_SEC` | 保存后即时生效 |

通知设置页面已经支持：

- 直接保存
- 直接发测试通知
- 屏蔽回显已保存的敏感字段

通知配置可直接在该页面完成，无需先记环境变量名。

### 3. 管理后台「下游密钥」

侧边栏入口：**控制台 → 下游密钥**

「下游密钥」页面负责的是项目级下游 API Key，而不是全局 `PROXY_TOKEN`。

适合在这里配置的内容：

- Key 名称
- 过期时间
- 费用 / 请求上限
- 模型白名单
- 路由白名单
- 站点权重倍率
- 启停、重置用量、趋势与统计

这类能力可直接在页面里完成，不需要额外依赖环境变量。

---

## 首次启动时，至少准备这些环境变量

**首次把服务跑起来**时，建议先在环境变量里准备以下几项：

| 变量名 | 说明 | 默认值 |
|--------|------|--------|
| `AUTH_TOKEN` | 初始管理员登录令牌 | `change-me-admin-token` |
| `PROXY_TOKEN` | 初始下游访问令牌 | `change-me-proxy-sk-token` |
| `PORT` | 服务监听端口 | `4000` |
| `DATA_DIR` | 数据目录（SQLite 默认落这里） | `./data` |
| `TZ` | 时区 | `Asia/Shanghai` |

说明：

- `AUTH_TOKEN` 只是**第一次登录前**必须要有；登录后可以去「设置」里改。
- `PROXY_TOKEN` 也只是建议先给一个初始值；后续可以在「设置」里改。
- `PORT`、`DATA_DIR`、`TZ` 这类属于部署级参数，更适合留在环境变量。

---

## 环境变量配置

### 1. 启动与部署级

这类配置要么属于进程启动参数，要么属于当前确实没有 UI 的部署项：

| 变量名 | 说明 | 默认值 |
|--------|------|--------|
| `PORT` | 服务监听端口 | `4000` |
| `DATA_DIR` | 数据目录（SQLite 数据库存储位置） | `./data` |
| `TZ` | 时区 | `Asia/Shanghai` |
| `ACCOUNT_CREDENTIAL_SECRET` | 账号凭证加密密钥（用于加密存储的上游账号密码） | 默认使用 `AUTH_TOKEN` |
| `TRUSTED_PROXY_IPS` | 可信反向代理的 IP/CIDR，逗号分隔，修改后重启 | 空（不信任转发头） |

### 管理端安全与反向代理

生产服务在读取数据库中的管理员令牌后检查有效配置；空白令牌或公开默认值
`change-me-admin-token` 会阻止启动。已有数据库保存的非默认令牌仍然有效，不要求
另设 `AUTH_TOKEN`。令牌不能含空白或逗号，HTTP 请求必须使用
`Authorization: Bearer <token>`；裸 Token 不再接受。后台修改令牌同样执行这些检查。

桌面首次启动和本地调试可在 `HOST=127.0.0.1` 或 `HOST=::1` 使用默认令牌。
桌面默认绑定 `127.0.0.1`；局域网访问需先设置非默认令牌，再显式配置
`HOST=0.0.0.0`。生产服务器即使绑定回环地址，也必须使用非默认令牌。
不要将使用默认令牌的本地调试服务通过反向代理公开。

`TRUSTED_PROXY_IPS` 不设置时，`X-Forwarded-For` 不参与客户端身份判断。
使用反向代理时，仅填写自己控制的代理实际地址，例如
`TRUSTED_PROXY_IPS=10.0.0.8,2001:db8:1234::/64`；不要把管理员客户端地址
当作代理地址。仅接受 IPv4/IPv6 地址及 CIDR，布尔值、跳数、特殊网段名称、
`/0` 或无效条目都会阻止启动。

可信代理必须覆盖转发头，或追加它实际观察到的连接来源。应用从最近一跳开始，
只穿过已声明的代理，采用第一个不可信来源作为客户端 IP；客户端伪造的更左侧
地址不会越过这个边界。管理 IP 白名单、设置页当前 IP、防锁死检查和普通按 IP
限流都使用此解析结果。全局连接限流和认证后的身份限流保留原有规则。

升级前配置非默认令牌及实际代理 IP/CIDR，再重启服务。这里不修改账号凭证加密
密钥；保留现有 `ACCOUNT_CREDENTIAL_SECRET`，避免改变已保存凭证的解密方式。

### 2. OAuth 与 Provider 登录

这一节说明 OAuth client 的环境变量配置。Codex 和 Claude 保留各自的现有默认行为；Gemini CLI 和 Antigravity 不包含内置 Google OAuth client 凭据。

| 变量名 | 说明 | 默认值 |
|--------|------|--------|
| `CODEX_CLIENT_ID` | 覆盖内置 Codex OAuth Client ID | 内置默认值 |
| `CLAUDE_CLIENT_ID` | 覆盖内置 Claude OAuth Client ID | 内置默认值 |
| `CLAUDE_CLIENT_SECRET` | 预留的 Claude OAuth Client Secret（默认留空） | 空 |
| `GEMINI_CLI_CLIENT_ID` | Gemini CLI OAuth Client ID | 空（使用 Gemini CLI OAuth 时必填） |
| `GEMINI_CLI_CLIENT_SECRET` | Gemini CLI OAuth Client Secret | 空（使用 Gemini CLI OAuth 时必填） |
| `ANTIGRAVITY_CLIENT_ID` | Antigravity OAuth Client ID | 空（使用 Antigravity OAuth 时必填） |
| `ANTIGRAVITY_CLIENT_SECRET` | Antigravity OAuth Client Secret | 空（使用 Antigravity OAuth 时必填） |

说明：

- 使用 Gemini CLI OAuth 时，必须同时提供 `GEMINI_CLI_CLIENT_ID` 和 `GEMINI_CLI_CLIENT_SECRET`；不使用该 provider 时可以留空。
- 使用 Antigravity OAuth 时，必须同时提供 `ANTIGRAVITY_CLIENT_ID` 和 `ANTIGRAVITY_CLIENT_SECRET`；不使用该 provider 时可以留空。
- 这些 Google OAuth 凭据必须通过部署 secret manager，或未跟踪的本地 `.env` / 容器环境变量提供；不要把真实值写入仓库。`.env.example` 中的字段保持为空。
- 如果你的部署环境访问 provider 受限，优先先在 UI 里配置**系统代理**。
- 如果 OAuth 页面运行在远程服务器上，还要考虑 SSH 隧道或手动回填 callback，详见 [OAuth 管理](./oauth.md)。

### 3. K3s 更新中心与 Deploy Helper

这里要分清楚两层：

- **主 Metapi 后台里的日常更新中心配置**：优先在 UI 里填
- **主服务访问 helper 的 token / helper 自己的监听参数**：仍然是环境变量

#### 主 Metapi 服务

| 变量名 | 说明 | 默认值 |
|--------|------|--------|
| `DEPLOY_HELPER_TOKEN` | 主服务访问 Deploy Helper 的 Bearer Token | 空 |
| `UPDATE_CENTER_HELPER_TOKEN` | `DEPLOY_HELPER_TOKEN` 的兼容别名，二选一即可 | 空 |

#### Deploy Helper 服务

| 变量名 | 说明 | 默认值 |
|--------|------|--------|
| `DEPLOY_HELPER_HOST` | helper 监听地址 | `0.0.0.0` |
| `DEPLOY_HELPER_PORT` | helper 监听端口 | `9850` |
| `DEPLOY_HELPER_TOKEN` | helper Bearer Token，必须和主服务一致 | 空 |

#### 更新中心里真正建议在 UI 配的字段

这些字段不建议再教用户去改 env，而是直接去：

**设置 → 更新中心**

- `helperBaseUrl`
- `namespace`
- `releaseName`
- `chartRef`
- `imageRepository`
- `githubReleasesEnabled`
- `dockerHubTagsEnabled`
- `defaultDeploySource`

完整接入步骤见 [K3s 更新中心（高级）](./k3s-update-center.md)。

### 4. 当前没有 UI 的高级部署级参数

下面这些参数目前更偏部署级，仍然建议通过环境变量维护：

| 变量名 | 说明 | 默认值 |
|--------|------|--------|
| `TOKEN_ROUTER_CACHE_TTL_MS` | Token 路由缓存 TTL（毫秒） | `1500` |
| `PROXY_LOG_RETENTION_DAYS` | 代理日志保留天数 | `30` |
| `PROXY_LOG_RETENTION_PRUNE_INTERVAL_MINUTES` | 代理日志清理任务执行间隔（分钟） | `30` |
| `MODEL_AVAILABILITY_PROBE_INTERVAL_MS` | 批量测活间隔（毫秒） | `1800000` |
| `MODEL_AVAILABILITY_PROBE_TIMEOUT_MS` | 批量测活单次探测超时（毫秒） | `15000` |
| `MODEL_AVAILABILITY_PROBE_CONCURRENCY` | 批量测活并发数 | `1` |
| `PROXY_SITE_CONCURRENCY_QUEUE_LIMIT` | 单个进程中每个受限站点最多等待的请求数（queue cap） | `100` |
| `PROXY_SITE_CONCURRENCY_QUEUE_WAIT_MS` | 等待站点并发名额的最长时间（毫秒） | `1500` |
| `PROXY_SITE_CONCURRENCY_LEASE_TTL_MS` | 单个站点并发租约的最长存活时间（毫秒） | `90000` |
| `PROXY_SITE_CONCURRENCY_LEASE_KEEPALIVE_MS` | 流式响应续租间隔（毫秒） | `15000` |

#### 站点最大并发

在「控制台 → 站点」中可为每个站点设置 `maxConcurrency`。`maxConcurrency=0` means unlimited：`0` 会以 `NULL` 持久化，表示该站点不限制并发。

- 限制是 **process-local**：每个 Metapi 进程独立计算，不会跨多副本或多机器协调；部署多个副本时，每个副本都会各自执行同样的站点上限。
- 到达上限后，请求会在 queue cap 内等待，最多等待 `PROXY_SITE_CONCURRENCY_QUEUE_WAIT_MS`；队列已满或等待超时会返回 HTTP `503`，并带有 `Retry-After` 响应头。
- Dynamic site-limit changes take effect immediately：保存站点的新限制后，本进程中的后续准入和等待队列立即按新值处理，无需重启。
- 上游流式响应会持有 streaming lease，直到流读取结束、出错、取消、客户端断开或租约到期；因此流式请求会占用名额的整个响应生命周期。
- Internal flows are excluded：仅下游代理的上游站点请求参与限制；站内管理、备份、迁移、探测及其他内部流程不占用站点并发名额。

**回滚：**将所有站点限制设为 `0`/`NULL`（set every site limit to `0`/`NULL`）即可立即停用并发强制；migration 0029 may remain inert，无需回滚该加性迁移。

注意：

- **批量测活开关本身**已经在 UI 里有了
- 这里只剩下间隔、超时、并发这些更高级的细项还没有 UI

#### 人机验证求解器（云验，可选）

Metapi 提供默认关闭的显式人机验证求解能力，当前实现直接对接云验（`https://cloudflare.pigeonw.com/docs`）HTTP 协议（不是多供应商通用实现；多供应商抽象属于后续扩展）。管理员可在 **设置 → 系统代理** 下方的「人机验证求解器（云验）」区块直接配置与测试连通性，也可通过环境变量提供初始默认值：

| 变量名 | 说明 | 默认值 |
|--------|------|--------|
| `CAPTCHA_SOLVER_ENABLED` | 是否启用自动人机验证求解 | `false` |
| `CAPTCHA_SOLVER_BASE_URL` | 求解器 API 基地址（http/https；生产环境要求 HTTPS） | `https://cloudflare.pigeonw.com` |
| `CAPTCHA_SOLVER_API_TOKEN` | 求解器 API Token（页面仅回显掩码；与已保存 Base URL 绑定；不随偏好备份导出） | 空 |
| `CAPTCHA_SOLVER_TIMEOUT_SEC` | 单次求解超时时间（秒），有效范围 `10–180`（环境变量越界会被截断到范围或默认 60） | `60` |
| `CAPTCHA_SOLVER_USE_SYSTEM_PROXY` | 仅控制 Metapi 访问求解器 API 本身是否走系统代理 | `false` |
| `CAPTCHA_SOLVER_ALLOW_AUTHENTICATED_PROXY` | 是否允许将含用户名/密码的目标站点 HTTP(S) 代理 URL 共享给求解器 | `false` |
| `CAPTCHA_SOLVER_ALLOW_INSECURE_HTTP` | 仅本地测试例外：生产环境允许 `http://` 求解器地址，且只对回环主机（`localhost`、`127.0.0.0/8`、`::1`）生效；非 KV 设置、不可在 UI/API 修改 | `false` |

凭据生命周期与校验语义：

- **Base URL 绑定**：保存的 Token 只授权给保存时的规范化 Base URL。通过管理 API 修改 Base URL 时必须重新填写 Token 或显式清空（传空字符串），否则返回 `400 TOKEN_BASE_URL_MISMATCH`；连通性测试也只会对绑定匹配的地址复用已保存 Token，不会把旧 Token 发送到新地址。
- **生产 HTTPS**：`NODE_ENV=production` 时默认拒绝 `http://` 求解器地址（`INSECURE_BASE_URL`）；本地回环测试必须显式设置 `CAPTCHA_SOLVER_ALLOW_INSECURE_HTTP=true`，且远程 HTTP 地址仍会被拒绝。
- **地址校验**。求解器地址可以带路径，不能带用户名、密码、查询参数或片段。客户端拒绝跟随重定向。环境变量中明确填写的地址无效时，页面显示默认地址，服务停用，原 Token 和认证代理授权不会转给默认地址。启动时发现无效的已保存地址也会停用并清除运行时授权。
- **超时校验**：环境变量超时按整数截断并夹紧到 `10–180`（默认 `60`）；管理 API 对非整数或越界值直接返回 `400`；启动水合（hydration）与备份导入运行时应用会忽略非法超时值并保留基线/原值。
- **备份与恢复**。偏好备份不包含 Token、绑定地址和认证代理共享授权。导入时忽略备份中的启用开关和共享授权。地址相同时保留本机凭据及开关。地址变化时，在同一事务中清空 Token 和绑定、关闭求解器并撤销认证代理共享授权。无效的地址和超时值不会覆盖现有设置。
- **恢复出厂设置**：会清空业务/设置数据库行、清理求解器运行时缓存并把运行时配置恢复为环境变量基线（`buildConfig(process.env)`）。若未配置 `CAPTCHA_SOLVER_*` 环境变量，重置后求解器关闭且 Token 为空；若环境变量中配置了启用/Token/Base URL，重置后这些环境变量基线会重新生效（不是强制清空环境变量配置）。

行为说明：

- **覆盖范围（控制面）**：仅作用于控制面请求——账号登录、凭证/健康验证、模型发现、余额、自动签到、控制面定价元数据查询，以及 Sub2API 签到 Turnstile。
- **数据面隔离**：不介入 `proxy-core` 的流式与非流式模型转发，也不介入下游完成流程中的内联计费（`proxyBilling` → `modelPricingService`）与响应后用量补查（`proxyUsageFallbackService`）；这些路径显式禁用第三方求解器（`allowCaptchaSolver: false` / `allowCloudflareSolver: false`）。流式/非流式转发不会增加求解延迟，但完成路径上的定价查询与用量补查各自有 8 秒共享截止时间，最坏情况下仍可能带来约 16 秒的有界网络等待（不触发求解器、不代表完全零延迟隔离）。
- **第三方数据共享边界**：启用后 Metapi 仅向配置的求解器发送：去除了 userinfo、查询参数与片段的 URL（协议+主机+路径）、Turnstile sitekey（及调用方显式提供的 action/cdata）、超时时间、任务 ID，以及目标站点生效的 HTTP(S) 代理地址。绝不会发送账号会话 Token/Cookie、目标站点 Authorization 请求头、密码、请求/响应正文、敏感查询参数或无关业务数据；错误信息中的 API Token 与 URL 凭据会被脱敏。设置页面会明确提示上述共享范围。
- **认证代理限制**：若目标站点生效的 HTTP(S) 代理地址包含用户名/密码，默认跳过求解（`proxy_auth_not_authorized`，不向求解器发请求）；只有管理员显式开启「允许共享认证代理」/`CAPTCHA_SOLVER_ALLOW_AUTHENTICATED_PROXY=true` 后才会共享。
- **代理要求**：`cf_clearance` 与求解出口 IP 及 `User-Agent` 强绑定，且云验不支持 SOCKS5 代理。目标站点需配置 HTTP/HTTPS 代理（站点专用代理或开启系统代理）才会触发整页 Cloudflare 验证求解；直连或 SOCKS 代理会直接跳过，避免无效扣费。`CAPTCHA_SOLVER_USE_SYSTEM_PROXY` 仅用于 Metapi 访问求解器自身的传输连接，该传输代理凭据不会写入求解请求体。
- **缓存与熔断**：按 `(origin, HTTP(S) 代理)` 做进程内 20 分钟缓存（提前 30 秒过期）并合并并发求解；仅在 `402 ERROR_ZERO_BALANCE` 或因每日额度触发的 `429 ERROR_DAILY_LIMIT` 时打开 10 分钟熔断。普通 `429 ERROR_RATE_LIMIT`、`ERROR_CONCURRENCY_LIMIT`、`ERROR_NO_SLOT_AVAILABLE` 与 `503` 不会触发 10 分钟熔断。保存求解器设置或使用当前已绑定的地址与 Token 成功查询余额后重置熔断。测试其他凭据不影响当前熔断状态。
- **端到端超时与费用边界**：按业务任务统计求解提交预算（单次业务任务最多 1 次求解提交；签到/登录任务 240 秒，验证/健康/模型发现 10 秒，定价与用量补查 8 秒）。若调用方剩余截止时间小于配置的求解超时时间、任务已取消或预算已用尽，会在提交前直接跳过（不调用求解器）。注意：本地取消/超时只能停止轮询与缓存，已提交并被云验受理的任务仍可能被上游处理或计费，因此不做绝对的“零费用”承诺；`/balance` 连通性测试按云验文档说明不计费（未由自动化测试独立验证）。
- **失败降级**：未启用、未配置、Token 未绑定当前地址或求解失败时保持 Fail-closed。真正的 Turnstile/人工验证与“站点不支持签到”等场景会降级为 `skipped`（`manual_turnstile_required` / `checkin_not_supported`，健康状态 `degraded`，不发失败告警）；普通 HTTP 403、上游 5xx、网络超时、令牌失效以及 Cloudflare Tunnel / Error 1033 属于 `failed`（正常失败告警），其中隧道故障归为独立网络故障分类，不会被当作可求解 Cloudflare 挑战或 `shieldBlocked` 登录挑战。

### 5. 请求速率限制

请求限流分为两层：全局粗粒度保护，以及认证成功后的身份级保护。三个限流环境变量如下：

| 变量名 | 说明 | 默认值 |
|--------|------|--------|
| `REQUEST_RATE_LIMIT_MAX` | 每个 TCP socket 在一个窗口内允许的全局请求数 | `12000` |
| `REQUEST_RATE_LIMIT_WINDOW_MS` | 全局和认证限流共用的窗口长度（毫秒） | `60000` |
| `AUTHENTICATED_RATE_LIMIT_MAX` | 每个认证身份在一个窗口内允许的请求数 | `1200` |

#### 限流身份与覆盖范围

- **全局层**使用 `REQUEST_RATE_LIMIT_MAX` 和 `REQUEST_RATE_LIMIT_WINDOW_MS`，按 TCP socket 的 `remoteAddress` 计数。这是有意保守的粗粒度保护：同一个 socket 共享一个桶，不按用户、Token 或 provider 细分。
- **管理员 API**在管理员认证成功后，使用固定的 `admin` 身份计数。因此当前进程内所有已认证的管理员 API 请求共享一个 `AUTHENTICATED_RATE_LIMIT_MAX` 桶。
- **下游代理**在代理认证成功后按认证结果计数：托管下游密钥使用 `managed:<managed-key-id>` 身份，各托管密钥相互独立；全局 `PROXY_TOKEN` 使用 `global` 身份，使用该全局 Token 的代理请求共享一个桶。
- **Responses 原始 WebSocket**升级在提取令牌和数据库认证之前，先按 TCP socket `remoteAddress` 进入全局粗粒度边界；认证成功后，连接创建和每个请求 frame 分别使用认证身份桶，并共享 `AUTHENTICATED_RATE_LIMIT_MAX` 上限。连接桶与 frame 桶相互独立，frame 被拒绝时返回 WebSocket `429` 错误和重试秒数，不会继续路由或消耗托管配额。
- 认证失败的请求不会进入上述认证身份桶，但仍会受到全局层保护。

全局层直接使用 socket 地址，不使用 `X-Forwarded-For` 作为限流身份；管理员、托管密钥和全局代理 Token 的认证身份也不由 `X-Forwarded-For` 决定。反向代理即使改变该请求头，也不会为这些限流边界生成新的桶。现有的 IP 白名单和路由专属保护仍按各自既有语义工作。

限流计数器和 Responses WebSocket 的内部 HTTP fallback 上下文都保存在当前 Node.js 进程内。多进程、多容器或多副本部署时，每个实例都有独立计数，不能自动形成集群级上限；需要跨实例统一限制时，建议接入共享限流存储（例如 Redis），或在服务前使用具备共享状态的网关、WAF 或负载均衡器。

`GET /api/desktop/health` 是健康探测例外，不要求认证，也不参与全局限流。其他更靠近敏感操作的路由仍保留更严格的路由级 guard；例如修改管理员 Token 的路由仍限制为每个来源地址每 60 秒最多 3 次。这些更严格的限制与全局、认证边界叠加，不会因新增全局限流而取消。

全局边界超限时返回 HTTP `429`，JSON 固定为 `{"statusCode":429,"error":"Too many requests","retryAfter":"..."}`，并设置秒数形式的 `Retry-After` 响应头。既有路由级 guard 保持项目兼容的 `{"success":false,"message":"请求过于频繁，请稍后再试"}` JSON 形状，同时设置 `Retry-After`；两种形状都表示同一类 429 限流结果。

根插件会在注册 API 和 proxy 路由之前安装全局限流；根级 enforcement hook 在 CORS 之后、退休路由 guard 和认证之前执行。因此未来新增 provider 或在根插件之后注册的新路由会自动受到全局保护，无需为每个 provider 或路由另行配置 limiter；认证代理路由仍沿用其既有的认证身份级保护。

---

## 常见配置与入口对照

### 通常已经有 UI 的配置

- 管理员令牌
- 下游访问令牌
- 系统代理
- 人机验证求解器（云验，可选）
- 定时任务
- 路由策略
- 批量测活开关
- 安全白名单
- 通知渠道
- 下游密钥
- 数据库运行配置
- 更新中心主体配置

### 通常仍需看环境变量的配置

- 端口
- 数据目录
- 时区
- 账号凭证加密密钥
- OAuth client 覆盖
- Deploy Helper token
- helper 进程自身监听参数
- 少数高级部署级性能 / 清理参数

---

## UI 与环境变量的关系

Metapi 当前的配置关系可以概括为：

1. **环境变量负责启动默认值和部署参数**
2. **UI 负责用户日常操作和运行时调整**
3. **UI 保存后的值会持久化到当前运行数据库**
4. **大多数 UI 设置会覆盖原始默认值**

例外主要有两类：

- **纯部署级参数**：例如端口、数据目录
- **保存后需重启的配置**：例如运行数据库类型 / 连接串 / SSL

---

## 通知渠道详细说明

虽然我更推荐直接去「通知设置」页面，但为了方便查字段，这里保留一个速查表。

### Webhook

| UI / 变量 | 说明 | 默认值 |
|--------|------|--------|
| `WEBHOOK_ENABLED` | 启用 Webhook 通知 | `true` |
| `WEBHOOK_URL` | Webhook 推送地址 | 空 |

### Bark（iOS 推送）

| UI / 变量 | 说明 | 默认值 |
|--------|------|--------|
| `BARK_ENABLED` | 启用 Bark 推送 | `true` |
| `BARK_URL` | Bark 推送地址 | 空 |

### Server酱

| UI / 变量 | 说明 | 默认值 |
|--------|------|--------|
| `SERVERCHAN_ENABLED` | 启用 Server酱 通知 | `true` |
| `SERVERCHAN_KEY` | Server酱 SendKey | 空 |

### Telegram Bot

| UI / 变量 | 说明 | 默认值 |
|--------|------|--------|
| `TELEGRAM_ENABLED` | 启用 Telegram 通知 | `false` |
| `TELEGRAM_BOT_TOKEN` | Telegram Bot Token（形如 `123456:abc`） | 空 |
| `TELEGRAM_CHAT_ID` | 接收消息的 Chat ID（如 `-100xxxx` 或 `@channel`） | 空 |
| `TELEGRAM_API_BASE_URL` | Telegram Bot API 基地址；会去除首尾空白和末尾 `/` | `https://api.telegram.org` |
| `TELEGRAM_MESSAGE_THREAD_ID` | Telegram Topic ID | 空 |
| `TELEGRAM_USE_SYSTEM_PROXY` | Telegram 请求是否使用系统代理 | `false` |

这些环境变量用于提供首次启动默认值；在「通知设置」中保存的持久化配置仍然优先。

**配置步骤：**

1. **创建 Bot**：在 Telegram 中搜索 [@BotFather](https://t.me/BotFather)，发送 `/newbot`，按提示设置名称后获取 Bot Token
2. **获取 Chat ID**：
   - 个人聊天：给 Bot 发消息后，通过 `getUpdates` 或 @userinfobot / @getmyid_bot 查看 `chat.id`
   - 群组：把 Bot 拉进群并发送消息后，通过 `getUpdates` 查看群组 Chat ID
   - 频道：可直接使用 `@your_channel`（前提是 Bot 是频道管理员）
3. **填入位置**：优先去 **通知设置** 页面填写
4. **大陆服务器反代**：如果服务器不能直连 Telegram，可在 UI 里填写 `Telegram API Base URL`
5. **测试**：保存后直接点“发送测试通知”

### SMTP 邮件

| UI / 变量 | 说明 | 默认值 |
|--------|------|--------|
| `SMTP_ENABLED` | 启用邮件通知 | `false` |
| `SMTP_HOST` | SMTP 服务器地址 | 空 |
| `SMTP_PORT` | SMTP 端口 | `587` |
| `SMTP_SECURE` | 使用 SSL/TLS | `false` |
| `SMTP_USER` | SMTP 用户名 | 空 |
| `SMTP_PASS` | SMTP 密码 | 空 |
| `SMTP_FROM` | 发件人地址 | 空 |
| `SMTP_TO` | 收件人地址 | 空 |

### 告警控制

| UI / 变量 | 说明 | 默认值 |
|--------|------|--------|
| `NOTIFY_COOLDOWN_SEC` | 相同告警冷静期（秒），防止同一事件重复通知 | `300` |

---

## 站点公告

管理后台新增了「站点公告」页面，用于保存和浏览 Metapi 已同步到本地的上游公告记录。

- 首次发现的上游公告会写入站内通知，并按现有通知渠道外发一次
- 后续重复同步只更新本地公告记录，不会重复外发同一条公告
- 当前支持的上游公告来源包括 `new-api`、`done-hub` 与 `sub2api`
- 「清空公告」只删除 Metapi 本地保存的公告记录，不会修改上游站点数据

## 更新提醒

更新中心现在会在后台定时检查 GitHub Releases / Docker Hub 的可部署候选，并把结果保存为本地运行时状态。

- 首次发现新的版本候选或新的 Docker digest 时，会写入站内通知，并按现有通知渠道外发一次
- 相同候选后续重复检查只更新本地运行时状态，不会重复外发同一条提醒
- 这类提醒不会自动触发部署，只是把用户带到「设置 → 更新中心」继续手动确认和执行
- K3s 用户可以在收到提醒后直接去更新中心部署；Compose 用户也可以收到提醒，但仍按自己的升级方式处理

## 下一步

- [部署指南](./deployment.md) — Docker Compose 与反向代理
- [K3s 更新中心（高级）](./k3s-update-center.md) — K3s / Helm 用户的后台升级入口
- [客户端接入](./client-integration.md) — 对接下游应用
- [上游接入](./upstream-integration.md) — 添加和管理上游平台
- [OAuth 管理](./oauth.md) — 授权 Codex / Claude / Gemini CLI / Antigravity
- [运维手册](./operations.md) — 备份、日志与健康检查
