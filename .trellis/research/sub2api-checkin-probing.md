# Sub2API 自动签到十站只读探测调研

## 当前结论

1. **根因确认**：`Sub2ApiAdapter.checkin()` 原先直接返回 `{ success: false, message: 'Check-in is not supported by Sub2API' }`，且 `checkinService.ts` 未接入 Sub2API 托管 JWT 刷新，导致所有注册为 `sub2api` 的站点均无法自动签到。
2. **协议生态分裂为两大类**：原版 Sub2API 不含签到接口，但社区二开站点广泛实现了签到，可分为 **4 个原生 API 变体** 与 **3 个同域 `custom_menu_items` 独立插件变体**，另有一部分站点开启 Turnstile 人机校验或未开启签到。
3. **落地契约**：已将探测结论收敛为后端规格 [sub2api-checkin.md](../spec/backend/sub2api-checkin.md)，并在 `Sub2ApiAdapter`、`checkinService.ts`、`checkinMessageClassification.ts`、`failureReasonService.ts` 与用户文档（[docs/upstream-integration.md](../../docs/upstream-integration.md)、[docs/faq.md](../../docs/faq.md)）中实现。
4. **验证边界**：浏览器探测严格保持**只读**（仅读取 `/api/v1/settings/public` 与前端静态 JS/HTML 资源，未主动触发实站写操作签到）；实现已通过本地 HTTP 模拟服务端与 Vitest 单测验证，实站生产签到烟测需在部署后验证。

---

## 10 个实站只读探测矩阵（2026-12-30）

探测方式：在用户本地已登录的 10 个 Sub2API 浏览器标签页中，只读提取 `/api/v1/settings/public` 与前端构建产物中的签到请求路径和响应字段处理逻辑。

| # | 站点 | 域名 | Sub2API 版本 | 类型 | 签到端点 | 已知响应 / 错误特征 |
|---|---|---|---|---|---|---|
| 1 | LinkAI | `https://token.cdn01.us` | `0.2.33` | 原生 API | `POST /api/v1/user/checkin` | `Authorization: Bearer <auth_token>`；状态接口 `GET /api/v1/user/checkin` |
| 2 | 方舟Ai (ArcaBox) | `https://arcabox.org` | `0.2.30` | 原生 API | `POST /api/v1/user/checkin` | 请求体 `{}`（或 `{ date }` 补签）；`custom_menu_items` 含外域商铺链接 `https://catfk.com/...`，印证同源校验必要性 |
| 3 | 星驰API公益站 | `https://xingchiapi.com` | `0.2.33` | 原生 API | `POST /api/v1/user/checkin` | `{ code: 0, data: { amount, status: { claimed_today: true, ... } } }`；重复签到返回 `reason: "CHECKIN_ALREADY_CLAIMED"` |
| 4 | 轻享AI | `https://gogogo.aiqingxiang.xyz` | `0.2.28` | 原生 API | `POST /api/v1/check-in` | 状态 `GET /api/v1/check-in/status`；返回 `{ already_checked_in, reward_amount }` |
| 5 | NBAPI | `https://nbapi.moyuhut.top` | `0.2.30` | 原生 API | `POST /api/v1/user/daily-checkin/claim` | 返回 `{ claimed: boolean, reward }`（重复领取 `claimed: false`） |
| 6 | Hiyo Free | `https://free.hiyo.top` | — | 原生 API（含 Turnstile） | `POST /api/v1/checkin` | 请求体含 `{ turnstile_token }`；开启 Turnstile 时需人工验证，应优雅降级为 `skipped` |
| 7 | ChatflowsAI | `https://ai.chatflowsai.com` | `0.2.18` | 同域菜单插件 | 菜单 `/checkin/` -> `POST /api/checkin` | 信封格式 `{ code: 0, data: { amount } }`；重复签到 HTTP `409` `{ code: 409, message: "本轮已签到" }` |
| 8 | 贾维斯公益站 | `https://jarvisai.to` | `0.2.29` | 同域菜单插件 | 菜单 `/perks/` -> `POST /perks/api/checkin` | 直出 JSON `{ amount, streak, capped?, cap?, full? }` 或 `{ error }` |
| 9 | OpenMinds 公益站 | `https://openminds.one` | `0.2.29` | 同域菜单插件 | 菜单 `/claim/` -> `POST /claim/api/daily` | 直出 JSON `{ amount }` 或 `{ error }`（重复领取如 `今日已领取`） |
| 10 | 大肥鱼 | `https://apikey.casa` | `0.2.19` | 无签到 | 无（`custom_menu_items` 为空） | 全部端点返回未找到，优雅降级为 `skipped` |

---

## 关键设计取舍与已拒绝方案

1. **拒绝盲扫未声明的插件路径**：插件路径只在原生端点未命中时，根据 `/api/v1/settings/public` 中 `custom_menu_items` 的实际声明按 `sort_order` 顺序映射触发，减少无效 POST 请求和误命中风险。
2. **拒绝跨源或 `visibility: 'admin'` 菜单项**：如 ArcaBox 的 `custom_menu_items` 包含第三方域名 `https://catfk.com/...`。若不强制 `http:`/`https:` 且 `parsedItemUrl.origin === baseOrigin`，会将用户 Sub2API 会话 JWT 泄露给第三方站点。
3. **默认短路 Turnstile（可选求解扩展）**：默认遇到 `TURNSTILE*` 错误码或校验提示立即短路返回，由 `checkinService.ts` 归类为 `skipped`（`manual_turnstile_required`），不触发失败告警。后续新增的显式可选能力（管理员配置云验 Token 后单次求解并 `{ turnstile_token }` 重试、失败仍降级 `skipped`）见 [human-verification-solver.md](../spec/backend/human-verification-solver.md)。
4. **拒绝在失败语义上继续探测下一个端点**：仅在 HTTP `404`/`405`、HTTP 200 信封 `code` 为 `404`/`405`/`NOT_FOUND`/`METHOD_NOT_ALLOWED` 或非 JSON / SPA HTML 回退页时继续下一候选端点；对 `401`/`403`/`409`/`>=500`、Turnstile、`CHECKIN_DISABLED`、已签到或网络异常立即短路，避免放大上游压力或触发 401 误判。
5. **拒绝在无奖励的合成消息中拼接连续天数数字**：`checkinService.ts` 与 `accountsOverviewService.ts` 在 `log.reward` 为空时会回退调用 `parseCheckinRewardAmount(log.message)`；若封顶 0 奖励消息包含 `连续 N 天`，会把天数误解析为 USD 奖励金额。因此仅当存在有效 `reward` 时附带 `（连续 N 天）`，封顶无奖励固定返回 `签到成功（已达额度上限）`。
6. **拒绝三处重复维护消息关键词表**：将已签到、不支持/未开启、Turnstile 校验识别抽取至单一真源 `src/server/services/checkinMessageClassification.ts`，供 `Sub2ApiAdapter`、`checkinService.ts` 与 `failureReasonService.ts` 共用。

---

## 关联文档与实现位置

- 持久后端规格：[sub2api-checkin.md](../spec/backend/sub2api-checkin.md)
- 上游响应安全边界：[upstream-response-safety.md](../spec/backend/upstream-response-safety.md)
- 实现代码：
  - `src/server/services/platforms/sub2api.ts`
  - `src/server/services/checkinService.ts`
  - `src/server/services/checkinMessageClassification.ts`
  - `src/server/services/failureReasonService.ts`
- 用户文档：
  - `docs/upstream-integration.md`
  - `docs/faq.md`

---

## 遗留问题与后续观察

- **新二开变体**：后续若社区出现新的原生路径或同域插件路径，应先只读核实端点与响应结构，再按规格扩展 `SUB2API_NATIVE_CHECKIN_ENDPOINTS` 或 `SUB2API_MENU_PLUGIN_CHECKIN_ENDPOINTS` 并补齐单测。
- **实站生产验证**：实站浏览器探测严格保持只读；部署上线后应对不同变体（含需 `refresh_token` 续期、已签到、封顶 0 奖励、无签到、Turnstile 站）各做一次实站签到核验。
