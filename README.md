# fd-pages — 受控页面分享服务

`https://pages.finddatatech.cloud/p/<token>/`

用户把自己 / AI harness 做好的静态页面（zip 包）上传后，平台生成一个不可猜测的路径型分享链接。
链接默认不可被搜索引擎收录（`X-Robots-Tag: noindex` + `robots.txt`），可设有效期、可随时撤销、可删除站点；
页面底部带「AI 辅助创建 · 举报」标识，举报入口 `/report` 写入站内工单，管理 API 可查看、通知与一键下架。

## 能力边界（v0.4）

- 只托管**静态文件**（HTML / CSS / JS / 图片 / 字体等），不执行服务端代码、不做反向代理；动态 ERP 店铺属于应用运行时产品线，不在 fd-pages 范围内。
- 只支持**平台自有域名下的路径型链接**，不提供用户自绑域名。
- 单机存储：数据目录 `PAGES_DATA_DIR`（生产为 PVC），状态在共享 PostgreSQL 的 `fd_pages` 库（role `fd_pages`，与平台其他组件共用同一 PG 实例，逻辑隔离）。
- 管理 API 只走 `Authorization: Bearer $PAGES_API_TOKEN`；受访问口令保护的分享在解锁后下发限定到 `/p/<token>` 路径的 `HttpOnly` + `SameSite=Lax` Cookie（不用于任何管理操作）。
- 配额与上传限流：站点数、存储总量、每 IP 上传频率均可在环境变量中配置；超限返回 `429 {"error":{"code":"quota_exceeded"|"rate_limited"}}`。
- 站点版本化：每次上传新版本存到 `sites/<id>/versions/v<N>/` 并保留历史记录，可激活回滚、删除非当前版本、按 `PAGES_MAX_SITE_VERSIONS` 自动清理旧版本；v0.2 的扁平目录旧站点会在首次上传新版本时自动迁移为 v1。
- 分享管理：创建后可续期（`ttl_hours`）、改标签（`label`）、设置/更换/清除访问口令（`access_code`，scrypt 哈希存储）、设置/清除文档访问次数上限（`max_views`），撤销后的分享不能再修改；另有全局 `GET /v1/shares` 按状态/归属元数据过滤与分页查询。
- 访问口令门禁：带口令的分享直接访问返回 `401` 解锁页，`POST /p/<token>/unlock` 支持 HTML 表单（303 跳转）和 JSON（200 + 返回分享摘要），校验通过后写入作用域 Cookie；`POST /p/<token>/lock` 清除解锁 Cookie；解锁按 IP 限流防爆破。
- 访问次数限制：设置 `max_views` 后只有实际 HTML 文档 GET 消耗次数（HEAD 与静态资源请求不消耗，已渲染页面的资源在最后一次访问后仍可加载），用尽后返回 `410` 页面；支持随时调高、调低或清除（`null`）。
- 静态资源支持 HTTP `Range` 请求（单段 `bytes=start-end`、`bytes=start-`、后缀 `bytes=-N`，返回 `206`/`Content-Range`，越界返回 `416`），适合站点内音视频与大文件；HTML/CSS 因需注入标识与路径改写仍返回完整响应。
- 可观测性：记录分享日访问量（`pages_share_daily_views`），提供按日访问统计（可按 `site_id` 过滤）、站点/分享访问排行、可按动作/对象过滤的审计查询、以及公开只读 Prometheus `/metrics`。
- 过期自动 GC：后台每小时清理超过保留期的过期/已撤销分享记录，再清理没有任何分享的孤儿站点（DB + 磁盘文件），同时清理陈旧临时上传文件；启动 3 秒后先跑一次。
- 举报闭环：举报创建与下架都会写结构化日志；配置 `PAGES_ALERT_WEBHOOK_URL` 后推送带 `text` 字段的 JSON（兼容 Mattermost / Slack incoming webhook）；管理 API 可一键撤销分享或删除站点并将工单置为 `actioned`。
- 平台集成：提供一次性发布接口 `POST /v1/publish`、站点归属元数据（`owner` / `project_id` / `task_id` / `source`）和零依赖 Node 客户端 `sdk/fd-pages-client.js`（覆盖版本、分享编辑、访问口令/次数上限、访问统计、全局分享列表与审计）。

## 环境变量

| 变量 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `DATABASE_URL` | 是 | — | PostgreSQL 连接串（库 `fd_pages`） |
| `PAGES_API_TOKEN` | 是 | — | 管理 API 的 Bearer 令牌（缺省启动即失败，fail-closed） |
| `PORT` | 否 | `8080` | 监听端口 |
| `PAGES_DATA_DIR` | 否 | `/data` | 站点文件与临时上传目录 |
| `PAGES_PUBLIC_BASE_URL` | 否 | `https://pages.finddatatech.cloud` | 生成分享链接用的公网基址 |
| `PAGES_MAX_SITE_BYTES` | 否 | `104857600` (100MB) | 单站点 zip 上传上限（也是解压后总大小上限） |
| `PAGES_MAX_FILES` | 否 | `2000` | 单站点文件数上限 |
| `PAGES_MAX_FILE_BYTES` | 否 | `26214400` (25MB) | 单文件上限 |
| `PAGES_DEFAULT_TTL_HOURS` | 否 | `72` | 默认分享有效期（小时） |
| `PAGES_MAX_TTL_HOURS` | 否 | `720` | 分享有效期上限（30 天） |
| `PAGES_MAX_SITES` | 否 | `500` | 全站活跃站点数配额 |
| `PAGES_MAX_TOTAL_BYTES` | 否 | `4294967296` (4GiB) | 全站站点文件总大小配额（5GiB PVC 留余量） |
| `PAGES_UPLOAD_LIMIT` | 否 | `30` | 每 IP 每窗口最多上传次数 |
| `PAGES_UPLOAD_WINDOW_MS` | 否 | `600000` | 上传限流窗口（毫秒） |
| `PAGES_REPORT_LIMIT` | 否 | `20` | 每个 IP 每窗口最多举报次数 |
| `PAGES_REPORT_WINDOW_MS` | 否 | `600000` | 举报限流窗口（毫秒） |
| `PAGES_GC_INTERVAL_MS` | 否 | `3600000` | 后台 GC 周期（毫秒）；`0` 关闭周期任务（仍可手动 `POST /v1/gc`） |
| `PAGES_SHARE_RETENTION_HOURS` | 否 | `24` | 过期/撤销分享记录在删除前的保留小时数；`0` 表示到期/撤销后即可清理 |
| `PAGES_ORPHAN_SITE_RETENTION_HOURS` | 否 | `24` | 无分享站点在清理前的保留小时数（创建时间起算） |
| `PAGES_TMP_RETENTION_HOURS` | 否 | `24` | 临时上传目录中陈旧文件的保留小时数 |
| `PAGES_MAX_SITE_VERSIONS` | 否 | `10` | 每个站点最多保留的版本数（当前版本永不被清理） |
| `PAGES_UNLOCK_LIMIT` | 否 | `30` | 每 IP 每窗口最多解锁尝试次数 |
| `PAGES_UNLOCK_WINDOW_MS` | 否 | `600000` | 解锁限流窗口（毫秒） |
| `PAGES_ALERT_WEBHOOK_URL` | 否 | 空 | 举报/下架通知 webhook 地址；为空时只写结构化日志 |
| `PAGES_TRUST_PROXY` | 否 | `1` | 是否信任 `X-Forwarded-For`（在 Caddy/雷池后面设为 1） |

## API

管理接口均需 `Authorization: Bearer $PAGES_API_TOKEN`。

> 生产环境建议从集群内调用管理 API（`http://fd-pages.fd-prod.svc.cluster.local`）；公网入口 `pages.finddatatech.cloud` 的雷池 WAF 会拦截二进制 zip 上传（403），这是预期防护，公网只开放分享页与 `/v1/reports`。

### 上传站点（zip）

```bash
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites?name=my-site&owner=tenant-1&project_id=prj-1&task_id=task-1&source=wanxing" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" \
  -H "Content-Type: application/zip" \
  --data-binary @dist.zip
# 201 {"site":{"id":"sit_...","name":"my-site","sha256":"...","fileCount":12,"totalBytes":34567,"owner":"tenant-1","projectId":"prj-1","taskId":"task-1","source":"wanxing",...}}
```

- zip 根目录须有 `index.html`；如果 zip 只有一个顶层目录（如 `dist/` 包着所有文件），会自动剥掉这一层。
- 新上传的站点即 `currentVersion=1`，文件存储在 `sites/<siteId>/versions/v1/`；返回体含 `"currentVersion":1`。
- 构建时用根绝对路径的站点（Vite / CRA / Next 静态导出，如 `/assets/app.js`、CSS `url(/assets/x.png)`）无需改构建配置：服务端在返回 HTML / CSS 时会把单斜杠根路径自动改写到 `/p/<token>/` 前缀下（JS 文件内硬编码的根绝对路径不改写，需要站点自己用相对路径或配 base）。
- SPA（前端路由）站点上传时加 `&spa=1`：找不到文件且路径无扩展名时回退到 `index.html`（200）；缺资源（`.js`/`.css` 等）仍返回 404。
- 自动跳过 `__MACOSX/`、`.DS_Store`、`._*`。
- 拒绝绝对路径、`..` 路径穿越、符号链接；超限返回 400/413；站点数/存储量超配额返回 429 `quota_exceeded`；同一 IP 上传过快返回 429 `rate_limited`。

### 站点版本、回滚与元数据编辑

```bash
# 上传新版本（保留历史，成功后自动成为当前版本）；可选 note 与 spa=1/0 覆盖 SPA 设置
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/versions?note=build-2026-12-29" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" \
  -H "Content-Type: application/zip" \
  --data-binary @dist-v2.zip
# 201 {"site":{...,"currentVersion":2},"version":{"version":2,"note":"build-2026-12-29","isCurrent":true,...}}

# 版本列表（含当前版本与 isCurrent 标记）
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/versions" -H "Authorization: Bearer $PAGES_API_TOKEN"
# 回滚/激活指定版本
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/versions/1/activate" -H "Authorization: Bearer $PAGES_API_TOKEN"
# 删除非当前版本（删当前版本返回 409 cannot_delete_current_version）
curl -sS -X DELETE "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/versions/2" -H "Authorization: Bearer $PAGES_API_TOKEN"
# 编辑站点元数据：name / spa / owner / projectId / taskId / source（也接受 project_id/task_id）
curl -sS -X PATCH "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"ERP 演示站","spa":true,"owner":"tenant-1"}'
```

- `GET /v1/sites/<siteId>` 返回 `{site, shares, versions}`。
- 历史扁平目录旧站点在首次上传新版本时会把旧文件迁移到 `versions/v1` 并写入 legacy 版本记录，再写入新版本；迁移完成前旧链接保持可用。
- 超过 `PAGES_MAX_SITE_VERSIONS` 时保留最新版本与当前版本，清理最旧的其余版本（DB 行 + 磁盘目录），记审计 `site.version.prune`；版本创建/激活/删除分别记 `site.version.create` / `site.version.activate` / `site.version.delete`，元数据编辑记 `site.update`。

### 一次性发布（平台/内部调用推荐）

上传 zip 并同时创建分享，返回 `{site, share}`；支持与上传相同的 zip 参数，另可带 `ttl_hours` / `label` / `access_code` / `max_views`。

```bash
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/publish?name=erp-demo&spa=1&ttl_hours=72&label=客户预览&owner=tenant-1&project_id=prj-1&task_id=task-1&source=facet" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" \
  -H "Content-Type: application/zip" \
  --data-binary @dist.zip
# 201 {"site":{...},"share":{"id":"sh_...","token":"...","url":"https://pages.finddatatech.cloud/p/<token>/","expiresAt":"..."}}
```

### 创建 / 编辑 / 撤销分享与访问口令

```bash
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/shares" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"ttl_hours":72,"label":"客户预览","access_code":"1234","max_views":100}'
# 201 {"share":{"id":"sh_...","token":"...","url":"https://pages.finddatatech.cloud/p/<token>/","expiresAt":"...","hasAccessCode":true,"viewCount":0,"maxViews":100,"remainingViews":100}}

# 续期（从现在重算 ttl_hours）、改标签、更换/清除访问口令（null 或 "" 表示清除）、调整/清除访问次数上限（null 清除）
curl -sS -X PATCH "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/shares/<shareId>" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"ttl_hours":168,"label":"客户预览-续期","access_code":"new-code","max_views":50}'

curl -sS -X DELETE "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/shares/<shareId>" \
  -H "Authorization: Bearer $PAGES_API_TOKEN"
```

- `access_code` 长度 4–64 字符；服务端只保存 scrypt 哈希，接口返回只暴露 `hasAccessCode` 布尔值，不返回明文或哈希。
- `max_views` 为 1–1,000,000 的整数或 `null`（不限制）；只有实际 HTML 文档 GET 计入 `viewCount`（HEAD/资源不计数），用尽后返回 `410` 访问次数已达上限页；已渲染页面的 CSS/JS/图片等资源仍可加载。调低 `max_views` 到当前 `viewCount` 以下会立即生效。
- 已撤销的分享 `PATCH` 返回 `409 share_revoked`。
- 受保护分享的公开访问：`GET/HEAD /p/<token>/...` 未解锁返回 `401` 解锁页；`POST /p/<token>/unlock` 提交 `code` 表单字段（或 `Content-Type: application/json` 提交 `{"code":"..."}`，成功返回 `200 {"ok":true,"unlocked":true,"share":{...}}`），校验通过后下发 `fd_pages_unlock` Cookie（`HttpOnly`、`SameSite=Lax`、`Path=/p/<token>`，HTTPS 时带 `Secure`，Cookie 绑定当前 token 与口令哈希，更换口令后旧 Cookie 立即失效）；解锁尝试按 IP 限流返回 `429`。`POST /p/<token>/lock` 清除该 Cookie（JSON 返回 `{"ok":true,"locked":true}`，表单返回 303）。
- 全局分享列表：`GET /v1/shares?status=active|expired|revoked|all&site_id=&owner=&project_id=&task_id=&source=&limit=50&offset=0`，返回 `{shares,total,limit,offset}`，每条含站点摘要 `site`。

### 查看、配额与 GC

```bash
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/sites" -H "Authorization: Bearer $PAGES_API_TOKEN"
# 支持来源过滤：?owner=tenant-1&project_id=prj-1&task_id=task-1&source=wanxing
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>" -H "Authorization: Bearer $PAGES_API_TOKEN"
curl -sS -X DELETE "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>" -H "Authorization: Bearer $PAGES_API_TOKEN"

# 站点数/字节/版本数/今日访问、配额、活跃分享数、待处理举报数与 GC 配置
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/stats" -H "Authorization: Bearer $PAGES_API_TOKEN"

# 按日访问统计（days 1-90，默认 7；按 UTC 日期补零；可选 site_id 过滤）
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/analytics/views?days=7&site_id=<siteId>" -H "Authorization: Bearer $PAGES_API_TOKEN"

# 站点/分享访问排行（days 1-90，limit 1-100 默认 20）
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/analytics/sites?days=7&limit=20" -H "Authorization: Bearer $PAGES_API_TOKEN"
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/analytics/shares?days=7&limit=20&site_id=<siteId>" -H "Authorization: Bearer $PAGES_API_TOKEN"

# 全局分享查询（status=active|expired|revoked|all；可按 site_id/owner/project_id/task_id/source 过滤；limit 1-200 默认 50，offset>=0）
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/shares?status=active&owner=tenant-1&limit=50&offset=0" \
  -H "Authorization: Bearer $PAGES_API_TOKEN"

# 审计查询（limit 1-500 默认 100；可按 action 与 subject_id 过滤）
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/audit?limit=50&action=site.version.activate&subject_id=<siteId>" \
  -H "Authorization: Bearer $PAGES_API_TOKEN"

# 公开只读 Prometheus 指标（sites/bytes/versions/shares/reports/viewsToday/uptime/gc）
curl -sS "https://pages.finddatatech.cloud/metrics"

# 手动触发一次 GC（周期任务由 PAGES_GC_INTERVAL_MS 控制，默认每小时）
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/gc" -H "Authorization: Bearer $PAGES_API_TOKEN"
```

删除站点会级联删除其分享并移除磁盘文件。GC 的语义：

1. 删除 `expires_at < now - PAGES_SHARE_RETENTION_HOURS` 或 `revoked_at < now - PAGES_SHARE_RETENTION_HOURS` 的分享记录；
2. 删除创建时间早于 `now - PAGES_ORPHAN_SITE_RETENTION_HOURS` 且已经没有任何分享记录的站点（DB 行 + `sites/<id>` 目录），记审计 `gc.site.delete`；
3. 清理 `tmp/` 中修改时间早于 `now - PAGES_TMP_RETENTION_HOURS` 的残留上传文件。

### 举报与处置

```bash
# 公开（页面右下角标识 / /report 表单调用）
curl -sS -X POST "https://pages.finddatatech.cloud/v1/reports" -H "Content-Type: application/json" \
  -d '{"token":"<share token>","reason":"侵权/抄袭","detail":"...","contact":"..."}'

# 管理（Bearer）
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/reports?status=open" -H "Authorization: Bearer $PAGES_API_TOKEN"
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/reports/<reportId>" -H "Authorization: Bearer $PAGES_API_TOKEN"
curl -sS -X PATCH "http://fd-pages.fd-prod.svc.cluster.local/v1/reports/<reportId>" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"status":"actioned"}'   # open | reviewed | actioned | dismissed

# 一键下架：撤销该举报对应的分享（默认 scope=share）；scope=site 则删除整个站点与文件
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/reports/<reportId>/takedown" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"scope":"share"}'
# scope=site 用于删站点；分享已撤销时重复调用是幂等的（target.alreadyRevoked=true）
```

举报通知：配置 `PAGES_ALERT_WEBHOOK_URL` 后，`POST /v1/reports` 创建成功会异步 POST JSON，`event=report.created`，包含 `reportId`、`siteId`、`reason`、`detail`、`contact` 和可直接在 Mattermost/Slack 展示的 `text` 字段；下架时发送 `event=report.takedown`。Webhook 内容**不包含**分享 token。投递失败只记录错误日志，不影响举报接口返回。

### Node SDK（供萬星 / FACET / harness 后端调用）

`sdk/fd-pages-client.js` 为零依赖 ESM，Node 22 原生 `fetch` 即可使用，默认从集群内 Service 地址调用：

```js
import { createPagesClient, PagesApiError } from './sdk/fd-pages-client.js';

const pages = createPagesClient({
  baseUrl: 'http://fd-pages.fd-prod.svc.cluster.local',
  token: process.env.PAGES_API_TOKEN,
});

const { site, share } = await pages.publish(zipBuffer, {
  name: 'erp-demo',
  spa: true,
  ttlHours: 72,
  label: '客户预览',
  accessCode: '1234', // 可选：设置访问口令
  maxViews: 100, // 可选：HTML 文档最大访问次数
  owner: 'tenant-1',
  projectId: 'prj-1',
  taskId: 'task-1',
  source: 'wanxing',
});
console.log(share.url); // https://pages.finddatatech.cloud/p/<token>/

// 其他方法：uploadSite / updateSite / uploadVersion / listVersions
// / activateVersion / deleteVersion / createShare / updateShare / revokeShare
// / deleteSite / listSites / getSite / getDailyViews / listAudit
// / getSiteAnalytics / getShareAnalytics / listShares
// / listReports / getReport / updateReport / takedownReport / stats / runGc
```

### 其他公开端点

- `GET /healthz`、`GET /readyz`：服务与数据库健康检查
- `GET /`：服务说明页（noindex）
- `GET /robots.txt`：`Disallow: /`
- `GET /metrics`：公开只读 Prometheus 文本指标（不暴露 token 或站点内容）
- `GET /p/<token>/...`：分享页面（HTML 会注入「AI 辅助创建 · 举报」标识；支持 `/about` → `about.html` / `about/index.html`；站点含 `404.html` 时作为自定义 404；受口令保护时未解锁返回 401 解锁页；超过 `max_views` 返回 410 上限页；非 HTML/CSS 静态文件支持单段 `Range` 请求）
- `POST /p/<token>/unlock`：提交 `application/x-www-form-urlencoded` 的 `code` 解锁受保护分享；`Content-Type: application/json` 时返回 JSON
- `POST /p/<token>/lock`：清除当前分享的解锁 Cookie

## 本地开发

```bash
npm ci
npm test                      # 30 pass + 1 skip（MemoryStore + HTTP 全链路；PG 集成测试需 TEST_DATABASE_URL）
# 可选：真实 PG 的 PgStore 集成测试 + v0.2→v0.4 迁移测试（会 DROP 目标库里的 pages_* 表）
TEST_DATABASE_URL=postgresql://fd_pages:<pwd>@127.0.0.1:15432/fd_pages_test node --test test/pg-store.test.js
```

v0.4.0 本地验证：`npm test` 30 pass + 1 skip（含新增 `test/iteration4.test.js` 5 项：access limit、Range、JSON unlock/lock、analytics 排行、全局 shares）；真实 PG 的 `PgStore` CRUD、max_views 原子限额、站点/分享排行、全局 shares 过滤分页、站点级联删除及 v0.2 旧表结构 → v0.4 DDL 原地迁移均通过（临时库 `fd_pages_test` 用完已删除）。

## 部署

- 镜像：GitHub Actions `image.yml` → `FindDataTechnology/fd-ci` 共享工作流 → `hkccr.ccs.tencentyun.com/finddata-business/fd-pages:sha-<7>` → cheap9 relay → `ccr.ccs.tencentyun.com/finddata-business/fd-pages:sha-<7>`（cheap9 离线时从 cheap1 节点用 `skopeo copy` 手动同步）。
- 部署清单：`fd-infra-deploy/all-services/prod/fd-pages.yaml`（ns `fd-prod`，NodePort 31924，PVC `fd-pages-data`，Secret `fd-pages-env` 在集群内单独维护；`PAGES_ALERT_WEBHOOK_URL` 引用 `mattermost-alert-webhook` 的 `url` 键）。
- 边缘：`pages.finddatatech.cloud` A → 103.236.89.212，雷池 site 31 加域并重签 SAN 证书，cheap1 Caddy 增加 `pages.finddatatech.cloud:8080` → 各节点 `:31924`。
- 健康检查：`GET /healthz`。
- 生产状态（2026-12-29）：已部署 `fd-prod/fd-pages` v0.4.0（镜像 `sha-2a7fda3`，部署仓 `50ad8aef`），`https://pages.finddatatech.cloud/healthz` 返回 `{"ok":true,"service":"fd-pages","version":"0.4.0"}`；PostgreSQL 已完成 v0.4 DDL 迁移（`pages_shares.max_views` 存在）；公网 `/metrics` 正常。
- v0.4.0 生产验收（2026-12-29）：管理 API 经集群 port-forward 调用、公网 `https://pages.finddatatech.cloud` 实测：① SDK 发布带 `max_views=2` 的分享，公网 HEAD 不计数、前两次 GET 200、随后 GET/HEAD 410 上限页、静态资源仍 200；`PATCH max_views=null` 重新开放（viewCount=3）、设为 1 立即 410；`max_views=0` 返回 400 `invalid_max_views`；② 公网静态资源 Range：`bytes=2-5` / `bytes=-3` / `bytes=0-` 返回 206 与正确 `Content-Range`，越界 `bytes=50-60` 返回 416 `bytes */10`，HEAD Range 206；③ 公网 JSON 解锁错误口令 401 `invalid_access_code`，正确口令 200 返回分享摘要（不含 token）并下发 `HttpOnly; Secure; SameSite=Lax; Path=/p/<token>` Cookie，带 Cookie GET 200，JSON lock 返回 `Max-Age=0` 清除 Cookie，表单解锁 303 跳回；④ 日访问按 `site_id` 过滤、站点排行、分享排行均与真实访问一致（站点 views=4、分享 views=3/1）；⑤ 全局 `/v1/shares` 按 owner/site/project/task/source、状态过滤与 limit/offset 分页正确，非法 status 返回 400 `invalid_status`；⑥ `share.create` 审计记录 `maxViews=2`；⑦ SDK `/v1/publish` + 零依赖客户端全链路可用。验收后删除测试站点，生产 DB 计数 `sites/shares/daily_views/reports` 均为 0、`/data/sites` 为空、`/v1/stats` 归零，审计保留 92 条；ArgoCD 同步后仅剩无关资源 OutOfSync。
- v0.2.0 生产验收：公网 `https://pages.finddatatech.cloud/` 与分享页 200；`/v1/publish` + 零依赖 SDK 发布、按 `owner/project_id/task_id/source` 过滤通过；举报创建与下架通知均投递到 `mattermost-alert-webhook`（pod 日志 `alert webhook delivered`）；`takedown` 后分享页 404、工单 `actioned`；`POST /v1/gc` 对回填过期分享与孤儿站点完成 DB + 磁盘清理（审计含 `gc.site.delete` / `admin.gc`）；验收数据已清理，`sites/shares/reports` 均回到 0。
- v0.3.0 生产验收（2026-12-29）：管理 API 经集群 port-forward 调用、公网 `https://pages.finddatatech.cloud` 实测：① 新站点 `currentVersion=1`；② 访问口令分享未解锁返回 401，错误口令 401，正确口令经公网 `POST /p/<token>/unlock` 返回 303 + `HttpOnly; Secure; SameSite=Lax; Path=/p/<token>` Cookie，带 Cookie 访问 200 且保留 noindex 与 AI 标识，自定义 404 生效；③ `PATCH` 分享续期/改标签/换口令后旧 Cookie 与旧口令失效；④ 上传 v2（含 `spa=1`）立即生效且 SPA 路由回退 200，v3 上传后激活 v1 回滚生效，删除 v3 成功、删除当前版本返回 409，再激活 v2；⑤ `PATCH` 站点元数据生效；⑥ 日访问统计、按 action/subject_id 过滤审计、`/v1/stats`（含 versions/viewsToday/limits.maxSiteVersions）与公网 `/metrics`（sites/versions/shares/views/gc 时间戳）均有真实数据；⑦ `/v1/publish` + `access_code` 发布并解锁 200。验收后清理全部测试站点，生产 DB 计数 `sites/versions/shares/daily_views/reports` 均为 0、`/data/sites` 为空、`/v1/stats` 与 `/metrics` 归零，审计保留 68 条；应用部署清单后 ArgoCD 仅剩无关的 `Deployment/facet` OutOfSync。
