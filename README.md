# fd-pages — 受控页面分享与静态站点托管服务

`https://pages.finddatatech.cloud/p/<token>/`

用户把自己 / AI harness 做好的静态页面（zip 包）上传后，平台生成一个不可猜测的路径型分享链接；
也可以绑定自定义域名（v0.16 DNS TXT 验证 + Host 路由；v0.17 激活自检；v0.18 一键自助激活 + 独立自定义域名边缘按域自动 HTTPS，详见 `docs/CUSTOM_DOMAINS.md`）作为站点入口。
分享链接默认不可被搜索引擎收录（`X-Robots-Tag: noindex` + `robots.txt`），可设有效期、可随时撤销、可删除站点；
页面底部带「AI 辅助创建 · 举报」标识，举报入口 `/report` 写入站内工单，管理 API 可查看、通知与一键下架。

## 能力边界（v0.16）

- 只托管**静态文件**（HTML / CSS / JS / 图片 / 字体等），不执行服务端代码、不做反向代理；动态 ERP 店铺属于应用运行时产品线，不在 fd-pages 范围内。
- 支持**平台自有域名下的路径型链接**，并支持**自定义域名绑定**（v0.16）：DNS TXT 归属验证、Host 路由、每站点最多 10 个；公网 HTTPS 证书仍由平台边缘配置，边缘就绪后用 v0.17 激活自检确认并持久化 `tls.status=active`（未通过检查时如实保持 `edge_activation_required` 与阻塞项，详见 `docs/CUSTOM_DOMAINS.md`）。
- 搜索引擎收录开关 `allow_index` 仅对已验证自定义域名生效；平台 `/p/<ident>/` 分享链接保持强制 `noindex` 且根 `robots.txt` 禁止抓取。
- 稳定性、CDN/HA/备份边界见 `docs/STABILITY.md`；动态 ERP / 店铺运行时不在本服务范围，见 `docs/RUNTIME_BOUNDARY.md`。
- 分享支持下载次数上限 `max_downloads`（独立于 `max_views`，按日记录下载量）；站点版本支持定时发布（后台 worker 自动激活）；部署令牌支持轮换与草稿部署。
- 单机存储：数据目录 `PAGES_DATA_DIR`（生产为 PVC），状态在共享 PostgreSQL 的 `fd_pages` 库（role `fd_pages`，与平台其他组件共用同一 PG 实例，逻辑隔离）。
- 管理 API 认证：根令牌 `Authorization: Bearer $PAGES_API_TOKEN`（全权），以及数据库持久化的作用域 API 令牌（`fda_` 前缀，默认管理作用域、可选 TTL、可轮换/撤销，库里只存 SHA-256 哈希与末 6 位 `hint`）；受访问口令保护的分享在解锁后下发限定到 `/p/<token>` 路径的 `HttpOnly` + `SameSite=Lax` Cookie（不用于任何管理操作）。
- 配额与上传限流：站点数、存储总量、每 IP 上传频率均可在环境变量中配置，另可按 `owner` 设置站点数/存储字节/有效分享数专属配额（见 v0.10）；超限返回 `429 {"error":{"code":"quota_exceeded"|"rate_limited"}}`。
- 站点版本化：每次上传新版本存到 `sites/<id>/versions/v<N>/` 并保留历史记录，可激活回滚、删除非当前版本、按 `PAGES_MAX_SITE_VERSIONS` 自动清理旧版本；v0.2 的扁平目录旧站点会在首次上传新版本时自动迁移为 v1。
- 分享管理：创建后可续期（`ttl_hours`）、改标签（`label`）、设置/更换/清除访问口令（`access_code`，scrypt 哈希存储）、设置/清除文档访问次数上限（`max_views`），撤销后的分享不能再修改；另有全局 `GET /v1/shares` 按状态/归属元数据过滤与分页查询。
- 分享短路径别名（`slug`）：创建、`PATCH`、`/v1/publish` 可设置 3–48 位小写字母/数字/连字符（首尾字母或数字）的 `slug`，`/p/<slug>/` 与 `/p/<token>/` 等价且 `url` 优先使用 slug；`null`/空串清除；格式错误 `400 invalid_slug`，与已有 slug 或 token 冲突 `409 slug_taken`；修改/清除后旧 slug 立即 404，token 路径始终可用。
- 分享批量操作：`POST /v1/shares/batch` 支持批量撤销（`revoke`）与批量续期（`renew`，必须带 `ttl_hours`），每次 1–100 个分享，逐项返回结果与汇总。
- 全局分享搜索：`GET /v1/shares?q=` 按标签/ slug / ID / token / 站点名 / 归属元数据大小写不敏感匹配，可与状态/站点/归属过滤及分页组合。
- 站点 ZIP 导出：`GET /v1/sites/<id>/export?version=N` 导出指定版本（默认当前版本）的可存储 ZIP 包，响应 `application/zip` 附件下载并记审计 `site.export`。
- 能力发现：`GET /v1/meta` 返回服务名、版本、公网基址、能力列表与限制参数，供平台/客户端协商使用。
- 访问口令门禁：带口令的分享直接访问返回 `401` 解锁页，`POST /p/<token>/unlock` 支持 HTML 表单（303 跳转）和 JSON（200 + 返回分享摘要），校验通过后写入作用域 Cookie；`POST /p/<token>/lock` 清除解锁 Cookie；解锁按 IP 限流防爆破。
- 访问次数限制：设置 `max_views` 后只有实际 HTML 文档 GET 消耗次数（HEAD 与静态资源请求不消耗，已渲染页面的资源在最后一次访问后仍可加载），用尽后返回 `410` 页面；支持随时调高、调低或清除（`null`）。
- 静态资源支持 HTTP `Range` 请求（单段 `bytes=start-end`、`bytes=start-`、后缀 `bytes=-N`，返回 `206`/`Content-Range`，越界返回 `416`），适合站点内音视频与大文件；HTML/CSS 因需注入标识与路径改写仍返回完整响应。
- 可观测性：记录分享日访问量（`pages_share_daily_views`），提供按日访问统计（可按 `site_id` 过滤）、站点/分享访问排行、可按动作/对象过滤的审计查询、以及公开只读 Prometheus `/metrics`。
- 过期自动 GC：后台每小时清理超过保留期的过期/已撤销分享记录，再清理没有任何分享的孤儿站点（DB + 磁盘文件），同时清理陈旧临时上传文件；启动 3 秒后先跑一次。
- 举报闭环：举报创建与下架都会写结构化日志；配置 `PAGES_ALERT_WEBHOOK_URL` 后推送带 `text` 字段的 JSON（兼容 Mattermost / Slack incoming webhook）；管理 API 可一键撤销分享或删除站点并将工单置为 `actioned`。
- 平台集成：提供一次性发布接口 `POST /v1/publish`、站点归属元数据（`owner` / `project_id` / `task_id` / `source`）和零依赖 Node 客户端 `sdk/fd-pages-client.js`（覆盖版本、分享编辑、slug/批量操作/搜索、导出、访问口令/次数上限、访问统计、全局分享列表、能力元数据与审计）。
- 单文件 HTML 发布：`POST /v1/sites`、`POST /v1/publish`、`POST /v1/sites/<id>/versions` 在 `Content-Type: text/html` 时直接接收单个 HTML 文档并保存为 `index.html`（无需打 zip，最大取 `PAGES_MAX_FILE_BYTES` / `PAGES_MAX_SITE_BYTES` 较小值）；空内容 400 `empty_site`，其他媒体类型 415；同样支持版本化、slug、口令、`max_views` 与 SPA 等全部站点/分享能力。
- 分享二维码：`GET /p/<ident>/qr.svg?size=240` 返回当前分享链接的 SVG 二维码（`<ident>` 为 slug 或 token；二维码内容优先使用规范 slug 链接；`size` 限制 96–1024，非法 400 `invalid_size`；HEAD 支持；已撤销/过期 404；受口令保护分享也可获取二维码）。
- 分享链接轮换：`POST /v1/sites/<siteId>/shares/<shareId>/rotate-token` 生成新 token 并立即让旧 token 与旧解锁 Cookie 失效，slug、label、口令哈希、`max_views`、到期时间等设置保持不变，返回新 `share`（含新 `url`/`token`）；已撤销分享 409 `share_revoked`；审计 `share.rotate_token`（不记录 token）。
- 站点复制：`POST /v1/sites/<siteId>/clone` 把指定版本（默认当前版本，可选 JSON `version` 或 `?version=N`；可为历史版本或草稿版本）文件复制为新站点 v1（可选 JSON `name`，默认 `<原名> copy`），保留 `spa` 与 `owner/project/task/source`，不复制分享；返回 `{site, source:{siteId,version}}`，记审计 `site.clone`；受站点数/存储配额约束；源站已暂停返回 409 `site_suspended`。
- 站点列表检索：`GET /v1/sites?q=&sort=created|name|bytes|files&limit=50&offset=0` 新增按名称/ID/归属元数据的大小写不敏感 `q` 搜索、排序与分页，返回 `{sites,total,limit,offset,sort,q}`（仍兼容按 `owner/project_id/task_id/source` 过滤）；非法 sort 返回 400 `invalid_sort`。
- 部署令牌（deploy tokens）：`POST /v1/sites/<siteId>/deploy-tokens` 创建站点级发布令牌（`fdp_` 前缀 24 字节随机串，仅创建时返回一次明文，数据库只存 SHA-256 哈希与末 6 位 `hint`；支持 `label` 与可选 `ttl_hours`），`GET` 列表、`DELETE /v1/sites/<siteId>/deploy-tokens/<tokenId>` 撤销；公开部署入口 `POST /deploy/<token>` 无需 Bearer，接收 zip 或 `text/html` 创建新版本并自动激活，可带 `note`、`spa` 覆盖，成功后更新 `lastUsedAt`；无效/过期/已撤销令牌 401 `invalid_deploy_token`，站点已过期 410 `site_expired`；审计 `deploy_token.create` / `deploy_token.use` / `deploy_token.revoke`（不记录明文 token）。
- 站点过期生命周期：站点新增 `expires_at`（API 返回 `expiresAt` 与 `expired`），上传/发布用 query `expires_at` 设置，`PATCH /v1/sites/<siteId>` 用 `expires_at` 设置或 `null` 清除（非法 400 `invalid_expires_at`），`clone` 保留源站过期时间；过期站点的公开页面、解锁、二维码（SVG/PNG）均 404，令牌部署返回 410；GC 清理过期超过 `PAGES_EXPIRED_SITE_RETENTION_HOURS`（默认 24 小时）的站点（DB + 文件），记审计 `gc.site.expire`，GC 结果含 `expiredSitesDeleted` 与 `expiredSiteIds`。
- 站点批量操作：`POST /v1/sites/batch` 支持 `delete`、`set_expires`（必须带合法 `expires_at`）、`clear_expires`、`suspend`（可选 `reason`）、`resume`，`site_ids` 1–100 自动去重，逐项返回 `{siteId, ok, code|site}`（重复暂停/恢复时带 `alreadySuspended`/`alreadyActive` 幂等标记）与汇总 `{action,total,succeeded,failed,results}`；每项记 `site.delete` / `site.update` / `site.suspend` / `site.resume`（`batch:true`）并记汇总审计 `sites.batch`。
- 分享预览元数据：分享新增 `title`（≤120）与 `description`（≤300），创建/PATCH/`/v1/publish` 支持，`null`/空串清除；公开 HTML 响应会注入 `meta name=description`、`og:title`、`og:description`、`og:url`、`og:type`（属性正确转义、插入 `</head>` 前，无 head 则前置），便于聊天/社交链接预览；非法输入 400 `invalid_title` / `invalid_description`。
- 分享二维码 PNG：`GET/HEAD /p/<ident>/qr.png?size=240` 返回 `image/png`（`Content-Disposition: inline; filename="<slug|shareId>-qr.png"`、`Cache-Control: no-store`），与 SVG 共用 96–1024 大小校验、过期/撤销 404 与受保护分享可直接取码规则。
- 命令行工具：`bin/fd-pages.js`（package `bin` 名 `fd-pages`）封装发布目录/zip/单文件 HTML、站点与分享查询、更新站点、轮换 token、撤销、删除、复制、导出、二维码（`--format svg|png`）、部署令牌（`create/list/revoke`）、令牌部署（`deploy <token> ...`）与 meta，支持 `--json`，通过 `FD_PAGES_URL` / `PAGES_API_TOKEN` / `FD_PAGES_PUBLIC_URL` 配置。
- v0.8 站点交付规则：`PATCH /v1/sites/<siteId>` 支持 `redirects`（最多 100 条，精确路径或 `/*` 通配，301/302/307/308 默认 302，支持 `:splat` 路径段替换，目标可为内部 `/...` 或 `http(s)://...`）与 `headers`（最多 20 条，仅允许 CSP / X-Frame-Options / Referrer-Policy / Permissions-Policy / COOP / CORP / COEP 白名单响应头）；重定向在口令校验通过后、文件解析前执行，自定义响应头作用于重定向、公开文件（含 Range/304）、自定义 404 与 410 页面；`clone` 保留源站规则。
- v0.8 发布预检：`POST /v1/sites/preflight?strict=1` 接收 zip 或单文件 HTML 做发布前检查（不创建站点/分享），返回 `{ok,strict,errors,warnings,links,summary,upload}`：检查根 `index.html`、大小写不一致、HTML 本地引用断链（`src`/`href`/`action`/`poster`，忽略外链/锚点/模板表达式）、根相对链接统计与文件/站点体积、HTML 扫描截断；`strict=1` 时任何 warning 使 `ok=false`；记审计 `site.preflight`。
- v0.8 访问流量明细：公开 HTML GET 成功访问时记录站点内路径、来源与匿名访客标识（`HMAC-SHA256(apiToken, ip + "\n" + userAgent)` 前 32 位，不存原始 IP），来源归类 `direct` / `internal` / 外部 hostname；`GET /v1/analytics/overview?days=&site_id=&share_id=&limit=` 返回 `totals.views/uniqueVisitors`、按日 `daily`、`topPaths`、`topReferrers`；`GET /v1/analytics/export?...&format=csv` 导出 `section,period,dimension,value` CSV；明细保留期由 `PAGES_ANALYTICS_RETENTION_DAYS`（默认 90 天）控制，GC 清理并记审计 `gc.analytics`。
- v0.8 版本差异：`GET /v1/sites/<siteId>/diff?from=<n>&to=<n>` 流式 SHA-256 比较两个版本目录，返回 `summary`（added/removed/changed/unchanged/totalDeltaBytes/fromTotalBytes/toTotalBytes）及三类变更文件列表（每类最多 500 条并标记 `truncated`）；版本不存在 404 `version_not_found`。
- v0.8 工具与元数据：SDK 新增 `preflightZip` / `preflightHtml` / `diffVersions` / `getAnalyticsOverview` / `exportAnalyticsCsv`，`updateSite` 支持 `redirects` / `headers`；CLI 新增 `preflight <dir|zip|html> [--strict] [--json]`、`diff <siteId> <from> <to>`、`analytics [--days N] [--site ID] [--share ID] [--limit N] [--csv] [--out file]`，`update` 支持 `--redirects-file` / `--headers-file`；`/v1/meta` 版本 `0.8.0`，capabilities 增补 `sites.redirects` / `sites.headers` / `sites.preflight` / `sites.version_diff` / `analytics.traffic` / `analytics.export` 共 26 项，limits 增补 `maxRedirects:100` / `maxHeaderRules:20` / `analyticsRetentionDays`。
- v0.9 站点标签：站点新增 `tags`（最多 10 个、每个 ≤32 字符，统一小写去重，支持各语种字母/数字/下划线与连字符，必须以字母或数字开头）；上传/发布 query 用 `tags=a,b` 或重复 `tag=`，`PATCH /v1/sites/<id>` 接受数组或逗号字符串，`POST /v1/sites/batch` 新增 `set_tags`，`GET /v1/sites?tag=` 过滤且 `q` 搜索包含 tags，`clone` 复制标签；非法输入 400 `invalid_tags`。
- v0.9 事件 Webhook：管理 API 可配置最多 20 个 HTTP(S) 订阅（`GET/POST /v1/webhooks`、`GET/PATCH/DELETE /v1/webhooks/<id>`、`POST /v1/webhooks/<id>/test`、`rotate-secret`、`GET /v1/webhooks/<id>/deliveries`、`POST /v1/webhooks/<id>/deliveries/<deliveryId>/retry`）；订阅事件含 `site.created` / `site.deleted` / `site.version.created` / `site.version.activated` / `share.created` / `share.revoked` / `report.created` / `report.takedown` / `webhook.test`（或 `["*"]`）；投递 payload `{id,event,createdAt,data}`，请求头带 `X-FD-Pages-Event` / `X-FD-Pages-Delivery` / `X-FD-Pages-Attempt` / `X-FD-Pages-Timestamp` 与 `X-FD-Pages-Signature: sha256=HMAC_SHA256(secret, timestamp + "." + rawBody)`；失败按指数退避重试至 `PAGES_WEBHOOK_MAX_ATTEMPTS`（默认 5），投递记录落库、可查 200 条、可手动重试，投递保留期由 `PAGES_WEBHOOK_DELIVERY_RETENTION_DAYS`（默认 30 天）控制并纳入 GC；secret 只在创建/轮换时返回一次，列表仅返回 `secretHint`。
- v0.9 审计 CSV 导出：`GET /v1/audit/export?format=csv&action=&subject_id=&limit=`（limit 默认 5000、最大 10000）返回 `text/csv; charset=utf-8` 附件 `fd-pages-audit-YYYY-MM-DD.csv`，表头 `id,at,action,subject_type,subject_id,detail`（JSON 字段按 RFC4180 转义），非 csv 返回 400 `invalid_format`。
- v0.9 管理控制台 `/admin`：单文件公开壳页面（无业务数据、无内嵌 Token，`Cache-Control: no-store` 与只允许自身连接的 CSP），登录时由管理员输入 Bearer Token 仅存 `sessionStorage`；覆盖概览、站点（上传 zip/HTML、搜索/标签过滤/排序、创建分享、改标签、详情、删除）、分享（过滤/撤销/轮换/复制）、举报处置、流量分析、Webhooks（增删改/测试/启停/轮换密钥/投递记录与重试）和审计（筛选/CSV 下载），所有动态内容经转义渲染。
- v0.9 工具与元数据：SDK 新增 `verifyWebhookSignature(secret,timestamp,rawBody,signature)`、`exportAuditCsv` 与全部 Webhook 方法，站点方法支持 tags；CLI 新增 `publish --tags`、`sites --tag`、`update --tags/--clear-tags`、`audit [--action --subject --limit --csv --out --json]` 与 `webhook list|create|update|delete|rotate-secret|test|deliveries|retry`；`/v1/meta` 版本 `0.9.0`，capabilities 增补 `sites.tags` / `webhooks.events` / `webhooks.deliveries` / `audit.export` / `admin_console` 共 31 项，顶层新增 `webhookEvents`，limits 增补 `maxTags:10` / `maxWebhooks:20` / `maxWebhookEvents:20` / `webhookMaxAttempts:5` / `webhookTimeoutMs:5000` / `webhookDeliveryRetentionDays:30`。
- v0.10 作用域 API 令牌：新增表 `pages_api_tokens` 与接口 `GET/POST /v1/tokens`、`GET/DELETE /v1/tokens/<id>`、`POST /v1/tokens/<id>/rotate`；创建请求 `{name, scopes, ttl_hours?}`，返回一次性 `token`（`fda_` 前缀 24 字节随机串）与 `hint`（末 6 位），列表/详情/审计不回显明文或哈希；作用域集合 `sites:read`、`sites:write`、`shares:read`、`shares:write`、`analytics:read`、`audit:read`、`reports:manage`、`webhooks:manage`、`admin`（含 `admin` 时归一为 `["admin"]`，可管理令牌/配额/GC/未知管理路由）；`/v1/meta` 与 `/v1/stats` 任意有效令牌可读，其余管理路由按集中映射校验（`/v1/publish` 需 `sites:write`+`shares:write`，站点部署令牌管理需 `sites:write`，未知 `/v1/*` 默认要求 `admin`）；无效/过期/撤销返回 401 `unauthorized`，作用域不足返回 403 `forbidden`，已撤销令牌不可轮换（409 `token_revoked`），撤销幂等（`alreadyRevoked`）；活跃令牌数受 `PAGES_MAX_API_TOKENS`（默认 50）限制（429 `token_limit`）；轮换替换哈希但保留原到期时间；审计 `api_token.create/rotate/revoke`（不含明文）。
- v0.10 Owner 级配额：新增表 `pages_owner_quotas` 与 `GET /v1/quotas`、`GET/PUT/DELETE /v1/quotas/<owner>`（需 `admin` 作用域）；`PUT` 接受 `max_sites`、`max_total_bytes`、`max_shares`（整数 ≥0 或 `null` 清除；省略字段保留原值；每次至少提供一个），返回配额与实时 `usage {sites, bytes, shares, activeShares}`（`bytes` 为活跃站点全部版本/legacy 体积之和，`activeShares` 未撤销且未过期）；`DELETE` 幂等；`owner` 为空不受 owner 配额约束，默认只受全局限制；在站点上传、站点新版本/部署令牌部署、一次性发布（站点+分享）、克隆、创建分享、站点 `PATCH` 转移 `owner` 时强制校验，超限返回 429 `quota_exceeded`（消息区分 owner site/storage/active share quota）；审计 `owner_quota.set/delete`。
- v0.10 站点清单 CSV 导出：`GET /v1/sites/export.csv`（需 `sites:read`）支持 `GET /v1/sites` 的过滤与排序参数（`q`/`tag`/`owner`/`project_id`/`task_id`/`source`/`sort`/`suspended`），返回 `text/csv; charset=utf-8`、附件 `fd-pages-sites-YYYY-MM-DD.csv`、`Cache-Control: no-store`，表头 `id,name,owner,project_id,task_id,source,tags,created_at,expires_at,expired,current_version,bytes,files,versions,shares,active_shares,suspended`（v0.11 追加 `suspended` 列；tags 以 `;` 连接，字段按 RFC4180 转义）；非法 `tag` 400 `invalid_tags`、非法 `sort` 400 `invalid_sort`、非法 `suspended` 400 `invalid_suspended`。
- v0.10 管理控制台扩展：`/admin` 新增「API 令牌」面板（创建/轮换/撤销，明文仅显示一次）与「Owner 配额」面板（列表展示配额与实时用量、载入编辑、保存、清除），站点面板新增按当前搜索/标签/排序条件的「导出 CSV」按钮；仍为无业务数据、无内嵌 Token 的公开壳，动态内容全量转义。
- v0.10 工具与元数据：SDK 新增 `exportSitesCsv`、`listApiTokens/createApiToken/getApiToken/rotateApiToken/revokeApiToken` 与 `listOwnerQuotas/getOwnerQuota/setOwnerQuota/deleteOwnerQuota`；CLI 新增 `sites --csv [--out FILE]`、`tokens list|create|get|rotate|revoke`、`quotas list|get|set|delete`；`/v1/meta` 版本 `0.10.0`，capabilities 增补 `api_tokens` / `quotas.owner` / `sites.export_csv` 共 34 项，limits 增补 `maxApiTokens:50` / `apiTokenMaxTtlHours:8760`。
- v0.11 站点暂停/恢复：`PATCH /v1/sites/<siteId>` 新增 `suspended`（布尔）与 `suspend_reason`（≤300 字符；仅暂停状态可单独修改，否则 409 `site_not_suspended`），返回 `suspended`/`suspendedAt`/`suspendReason`；暂停期间管理 API 全部可用（读取/更新/版本/清单/配额仍正常），但公开页面、解锁（HTML 与 JSON）、SVG/PNG 二维码均返回 410 暂停页/错误 `site_suspended`，部署令牌部署 410 `site_suspended`，新建部署令牌与克隆源站 409 `site_suspended`，恢复后立即恢复访问；`POST /v1/sites/batch` 支持 `suspend`（可带 `reason`）/`resume`；`GET /v1/sites` 与 `export.csv` 支持 `?suspended=1|0` 过滤；审计 `site.suspend` / `site.resume`，Webhook 新增 `site.suspended` / `site.resumed`。
- v0.11 草稿版本：`POST /v1/sites/<siteId>/versions?activate=0`（接受 `0|false|no` 与 `1|true|yes`，非法 400 `invalid_activate`）上传版本但**不切换当前版本**，响应含 `activated:false`，站点公开内容保持旧版本；版本记录新增 `spa` 列（`versions`/`site` 响应返回 `spa` 布尔或历史版本 `null`），草稿的 `spa` 在显式 `POST /v1/sites/<siteId>/versions/<n>/activate` 时生效；`site.version.created` 事件与审计含 `activated`/`spa`；部署令牌部署始终强制激活；当前版本仍不可删除（409 `cannot_delete_current_version`）。
- v0.11 站点内容清单与校验：`GET /v1/sites/<siteId>/manifest?version=N`（需 `sites:read`，默认当前版本）返回 `{manifestVersion:1, siteId, version, currentVersion, suspended, digest, fileCount, totalBytes, files:[{path,size,sha256}]}`；文件按 POSIX 相对路径字典序排序，`digest` 为按该顺序逐行 `<sha256>  <path>\n` 拼接后的 SHA-256；版本不存在 404 `version_not_found`，非法版本 400 `invalid_version`，文件缺失 404 `site_files_missing`；暂停站点仍可由管理员读取清单。
- v0.11 举报可逆暂停：`POST /v1/reports/<id>/takedown` 的 `scope` 新增 `suspend`（在 `share` 撤销与 `site` 删除之间提供可逆处置），暂停关联站点并记 `suspend_reason=report_takedown`，重复调用幂等（`target.alreadySuspended=true`），后续可 `PATCH {"suspended":false}` 恢复；工单置 `actioned`；举报管理台同步新增「暂停关联站点」按钮。
- v0.11 管理控制台扩展：站点列表新增状态筛选（全部/正常/已暂停）与状态徽标、暂停/恢复按钮、暂停原因与时间展示，详情展示暂停状态与草稿/历史版本标记（含 SPA 标记），导出 CSV 同步携带状态筛选；举报列表新增「暂停关联站点」。
- v0.11 工具与元数据：SDK 新增 `suspendSite` / `resumeSite` / `getSiteManifest`，`updateSite` 支持 `suspended`/`suspendReason`、`batchSites` 支持 `reason`、`cloneSite` 支持 `version`、`uploadVersion`/`uploadHtmlVersion` 支持 `activate:false`、`listSites`/`exportSitesCsv` 支持 `suspended` 过滤；CLI 新增 `suspend <siteId> [--reason R]`、`resume <siteId>`、`version upload <siteId> <dir|zip|html> [--note] [--spa|--no-spa] [--no-activate]`、`manifest <siteId> [--version N]`，`sites` 支持 `--active|--suspended`，`clone` 支持 `--version N`，`export --version N` 修复为正常解析；`/v1/meta` 版本 `0.11.0`，capabilities 增补 `sites.suspend` / `sites.draft_versions` / `sites.manifest` / `sites.clone_version` 共 38 项，limits 增补 `maxSuspendReasonLength:300`，顶层 `webhookEvents` 共 11 项（新增 `site.suspended` / `site.resumed`）。
- v0.12 固定版本预览分享：分享新增 `pinned_version`（创建 `POST /v1/sites/<siteId>/shares` 接受 `pinned_version`，也接受 `version` 别名；`PATCH` 可设置或传 `null` 解除），固定到当前、历史或草稿版本；公开页面、静态资源、SPA 路由回退、二维码与解锁校验均从固定版本目录读取（SPA 优先使用该版本记录的 `spa`），固定版本缺少文件时 HTML 410 `pinnedVersionUnavailableHtml()`、`/unlock` JSON 410 `pinned_version_unavailable`；固定到不存在版本 404 `version_not_found`，非法值 400 `invalid_pinned_version`；有未撤销且未过期分享固定的版本禁止删除（409 `version_pinned_by_share`），版本自动裁剪（`PAGES_MAX_SITE_VERSIONS`）同样保留被固定版本。
- v0.12 分享 IP/CIDR 白名单：分享新增 `allowed_cidrs`（数组或逗号分隔字符串；IPv4/IPv6、裸 IP 自动规范为 `/32` 或 `/128`、IPv4-mapped IPv6 CIDR 归并为 IPv4 网段、去重保序；`null`/`""`/`[]` 清空；默认最多 20 条 `PAGES_MAX_ALLOWED_CIDRS`）；格式非法 400 `invalid_allowed_cidrs`、超限 400 `too_many_allowed_cidrs`；公开页面/静态资源/SPA/404/QR SVG/PNG 未命中返回 HTML 403（`Cache-Control: no-store`），`POST /p/<ident>/unlock` JSON 返回 403 `ip_not_allowed`、表单 HTML 403；白名单在口令与 Cookie 校验之前执行，带合法解锁 Cookie 但 IP 不匹配仍 403；客户端地址沿用 `clientIp()`（`PAGES_TRUST_PROXY=1` 时取 `X-Forwarded-For` 第一段），IPv4-mapped 地址归一后匹配 IPv4 白名单。
- v0.12 分享批量访问策略：`POST /v1/shares/batch` 新增 `action=set_access`（可同时设置 `allowed_cidrs` 与 `pinned_version`，至少提供一个否则 400 `empty_update`；`null` 表示清空/解除固定；只传 `allowed_cidrs` 保留原固定版本）；逐项结果错误码 `share_not_found` / `share_revoked` / `version_not_found`，汇总 `total/succeeded/failed/results`；每项记 `share.update`（`fields`/`batch:true`）并记 `shares.batch`。
- v0.12 分享策略 Webhook 与审计：新增 Webhook 事件 `share.updated`（支持 `["*"]`），在 `PATCH /v1/sites/:id/shares/:shareId`、批量 `set_access` 与批量 `renew` 后触发，payload 含 `share` 与 `fields`（批量带 `batch:true`，续期带 `ttlHours`）。
- v0.12 分享清单 CSV 导出：`GET /v1/shares/export.csv`（需 `shares:read`；`sites:read`/`shares:write` 403）支持与 `GET /v1/shares` 相同的 `status`/`site_id`/`owner`/`project_id`/`task_id`/`source`/`q` 过滤，limit 1–10000 默认 5000，非法 status 400 `invalid_status`；返回 `text/csv; charset=utf-8`、附件 `fd-pages-shares-YYYY-MM-DD.csv`、`Cache-Control: no-store`，固定 20 列：`id,site_id,site_name,owner,project_id,task_id,source,slug,label,title,status,url,created_at,expires_at,revoked_at,view_count,max_views,has_access_code,allowed_cidrs,pinned_version`（v0.13 追加 `starts_at,banner_text` 共 22 列，见下；状态新增 `scheduled`）；状态优先级 revoked > expired > active，`url` 仅 active 有值，`allowed_cidrs` 以 `;` 连接，按 RFC4180 转义。
- v0.12 管理控制台与工具：管理台概览配额行展示“分享 IP 上限 N 条”，分享面板新增「策略」列（`固定 vN` / `IP 白名单 N 条` / `公开`）、「编辑策略」按钮（两次 prompt 修改 CIDR 白名单与固定版本并 PATCH）与「导出 CSV」按钮（下载 `fd-pages-shares.csv`）；SDK `createShare`/`updateShare` 支持 `pinnedVersion`/`allowedCidrs`（也接受 `version`），`batchShares` 支持 `action:'set_access'`，新增 `exportSharesCsv({status,siteId,owner,projectId,taskId,source,q,limit})`；CLI 新增 `share create <siteId> [--pinned-version N] [--allowed-cidrs ...]`、`share update <siteId> <shareId> [...] [--pinned-version N|none] [--allowed-cidrs ...|none]`（`--version none` 等价解除固定）与 `shares --csv --out FILE`；`/v1/meta` 版本 `0.12.0`，capabilities 增补 `shares.pinned_version` / `shares.ip_allowlist` / `shares.batch_access` / `shares.export_csv` 共 42 项，limits 增补 `maxAllowedCidrs:20`，`webhookEvents` 共 12 项。
- v0.13 分享定时生效：分享新增 `starts_at`（创建/PATCH 接受 `starts_at`/`startsAt`，ISO 时间；`null`/空串/`"none"` 清除），响应含 `startsAt` 与派生 `status`（`revoked > expired > scheduled > active`）；未到 `starts_at` 的分享状态为 `scheduled`，公开页面/静态资源/SPA/404/二维码均返回 404 且不消耗访问次数，`POST /p/<ident>/unlock` 返回 404 `share_not_found`；`starts_at >= expires_at` 返回 400 `starts_at_after_expiry`（创建/PATCH/batch 逐项），非法时间 400 `invalid_starts_at`；`GET /v1/shares` 与 CSV 支持 `status=scheduled`，CSV `url` 仅 active 有值，新增第 21/22 列 `starts_at,banner_text`；`POST /v1/shares/batch` 的 `set_access` 支持 `starts_at`（`null` 清除），`renew` 若已有未来 `starts_at` 且不早于新到期时间则逐项拒绝 `starts_at_after_expiry`；口径：`shareIsActive` 仍表示未撤销且未过期（含 scheduled，用于配额与固定版本保护），公开可访问按 `starts_at <= now` 判定。
- v0.13 评审横幅：分享新增 `banner_text`（创建/PATCH 接受 `banner_text`/`bannerText`，≤200 字符，`null`/空串清除，超长或非字符串 400 `invalid_banner_text`）；公开 HTML 页面、自定义 404 与口令解锁页顶部注入固定横幅 `#fd-pages-banner`（`position:fixed;top:0;z-index` 置顶、`pointer-events:none` 不阻挡交互，文本 HTML 转义并插入 `<body>` 后，无 body 时前置）；空值不注入。
- v0.13 Webhook 站点过滤：Webhook 新增 `site_ids`（创建/PATCH 接受 `site_ids`/`siteIds`，数组或逗号分隔字符串，去重保序，最多 20 个合法 site id，格式非法 400 `invalid_site_ids`，超限 400 `too_many_site_ids`，`null`/`""`/`[]` 清空为全部站点）；仅投递事件归属站点命中列表的事件（从 `data.site.id` / `siteId` / `share.siteId` / `report.siteId` / `target.siteId` 解析），`webhook.test` 不受过滤；响应与列表返回 `siteIds`。
- v0.13 站点版本保留：站点新增 `max_versions`（`PATCH /v1/sites/<siteId>` 接受 `max_versions`/`maxVersions`，1–100 整数；`null`/空串/`"none"` 清除并继承全局 `PAGES_MAX_SITE_VERSIONS`；非法 400 `invalid_max_versions`）；设置/下调以及新版本上传后立即裁剪，保留当前版本以及仍被有效（含 `scheduled`）分享固定（`pinned_version`）的版本；`clone` 复制 `maxVersions`，响应与站点列表返回 `maxVersions`（`number|null`）。
- v0.13 审计时间范围与分页：`GET /v1/audit` 新增 `from`/`to`（ISO 时间或 `YYYY-MM-DD` 日期，日期按 UTC 日界 `00:00:00.000Z`–`23:59:59.999Z`；非法或 `from > to` 400 `invalid_time_range`）与 `offset`（≥0），返回 `{events,total,limit,offset,from,to}`；`GET /v1/audit/export` 同样支持 `from`/`to`/`offset` 并返回 `X-Total-Count` 响应头。
- v0.13 管理控制台与工具：修复 `/metrics` 中 `fd_pages_uptime_seconds` 恒为 0 的 bug（改为进程启动至今秒数）；管理台分享筛选新增「待生效」、策略列展示 `定时 <时间>` 与 `横幅：...`、「编辑策略」改为 4 次 prompt（白名单/固定版本/定时 ISO/横幅文本），站点详情展示并可设置「版本保留」（`site-version-limit`），Webhook 表单与列表支持站点过滤，审计面板新增起止时间与 `offset` 并展示总数；SDK/CLI 支持 `startsAt`/`bannerText`、`maxVersions`、`siteIds`、审计 `from`/`to`/`offset` 及 `shares --status scheduled`；`/v1/meta` 版本 `0.13.0`，capabilities 增补 `shares.schedule` / `shares.review_banner` / `webhooks.site_filter` / `sites.version_retention` / `audit.time_range` / `audit.pagination` 共 48 项，limits 增补 `maxBannerTextLength:200` / `maxSiteVersionLimit:100` / `maxWebhookSiteIds:20`。
- v0.14 交付包下载：分享新增 `allow_download`（创建/PATCH 接受 `allow_download`/`allowDownload`，布尔值；字符串 `on|yes|true|1` / `off|no|false|0|none|""` 亦可，`null` 清除为 false；非法 400 `invalid_allow_download`）；开启后分享响应带 `downloadUrl`（`<url>download`），公开端点 `GET/HEAD /p/<ident>/download`（保留路径）返回该分享当前生效版本（固定版本分享为 `pinned_version`）的 ZIP 交付包（`Content-Type: application/zip`、附件 `filename="<站点名>-v<N>.zip"`、`Cache-Control: no-store`、`X-Robots-Tag`），复用公开访问的全部门禁（暂停站点 410、过期/定时/已撤销 404、IP/CIDR 403、访问口令 401 解锁页并在解锁后跳回 `/download`）；未开启返回 403 `download_disabled`；下载单独累计 `downloadCount`（不消耗 `max_views`、不增加 `viewCount`，HEAD 不计数），`GET /v1/stats` 的 `shares.downloads` 与 `/metrics` 的 `fd_pages_share_downloads_total` 暴露总下载次数；分享 CSV 追加第 23/24 列 `allow_download,download_count`（共 24 列）。
- v0.14 分享克隆：`POST /v1/sites/<siteId>/shares/<shareId>/clone` 复制已有分享的访问策略（标题/描述、访问口令哈希、`max_views`、`allowed_cidrs`、`pinned_version`、`starts_at`、`banner_text`、`allow_download`、`max_downloads`），生成新 id/token，访问与下载计数清零；默认标签为 `<原标签> 副本`、slug 为空、到期时间保留源分享剩余时长（源已过期或永不过期时取默认 TTL，源 `starts_at` 在未来时至少覆盖到该时间之后）；JSON 可选覆盖 `label`、`slug`、`ttl_hours`；源已撤销 409 `share_revoked`，固定版本已不存在 404 `version_not_found`，slug 冲突 409 `slug_taken`，非法标签 400 `invalid_label`、非法 slug 400 `invalid_slug`、`starts_at >= expires_at` 400 `starts_at_after_expiry`；成功返回 201 并记审计 `share.clone`（含 `sourceShareId`）与 `share.created` Webhook（`data.clonedFrom` 为源分享 id）。
- v0.14 批量访问策略扩展：`POST /v1/shares/batch` 的 `set_access` 现可同时设置 `allowed_cidrs`、`pinned_version`、`starts_at`、`banner_text` 与 `allow_download`（至少提供其一否则 400 `empty_update`）；`banner_text` 传 `null`/空串清除，超长 400 `invalid_banner_text`；`allow_download` 按布尔/字符串规则解析，非法 400 `invalid_allow_download`；所有校验在逐项执行前完成，逐项结果 `share` 与审计 `share.update`（`fields`/`batch:true`）包含新增字段与最终值。
- v0.14 管理控制台与工具：管理台分享策略列展示 `可下载`（含已下载次数），有效/待生效分享新增「下载开关」按钮（prompt `on/off`）、已开启时显示「复制下载链接」按钮，未撤销分享新增「复制分享」按钮（prompt 新标签后调用 clone）；SDK 新增 `cloneShare`，`createShare`/`updateShare`/`batchShares` 支持 `allowDownload`/`bannerText`；CLI `share create|update` 新增 `--allow-download [on|off]`、新增 `share clone <siteId> <shareId> [--label L] [--slug S] [--ttl-hours H] [--json]`，`shares` 列表与 `share create/update` 输出展示 `dl` / `download_url` / 下载次数；`/v1/meta` 版本 `0.14.0`，capabilities 增补 `shares.download` / `shares.clone` 共 50 项。
- v0.15 分享最大下载次数与按日下载统计：分享新增 `max_downloads`（1–1,000,000 整数或 `null` 清除；创建/PATCH/`/v1/publish`/`clone`/batch `set_access` 均支持，非法 400 `invalid_max_downloads`），响应新增 `maxDownloads` 与派生 `remainingDownloads`（`null` 表示不限）；下载达到上限后 `GET/HEAD /p/<ident>/download` 返回 410 `download_limit_reached`（HEAD 无响应体），页面访问与静态资源不受影响，HEAD 不计数；调低到已下载次数以下立即生效，清除后恢复；下载成功时同时累计 `downloadCount` 与 `pages_share_daily_downloads` 当日下载量（新增表，随分享删除级联）；`GET /v1/analytics/overview` 的 `totals.downloads`、`daily[].downloads` 与 `/v1/analytics/export` CSV（`summary`/`daily` 的 `downloads` 行）新增下载维度；GC `deleteAnalyticsBefore` 同步清理日下载明细并返回 `downloads`；分享 CSV 追加第 25/26 列 `max_downloads,remaining_downloads`（共 26 列）。
- v0.15 站点版本定时发布：站点新增 `scheduled_version` / `scheduled_activate_at`（响应 `scheduledVersion` / `scheduledActivateAt`）；`POST /v1/sites/<siteId>/versions/<n>/schedule` 设置未来激活时间（ISO 或 `activate_at`/`activateAt`；非法 400 `invalid_activate_at`、过去时间 400 `activate_at_in_past`、当前版本 400 `version_already_current`、缺失版本 404 `version_not_found`、目录缺失 409 `version_files_missing`、晚于站点到期 400 `activate_at_after_site_expiry`），`DELETE /v1/sites/<siteId>/schedule` 取消（返回 `cancelled`，幂等）；新增 `src/schedule-runner.js` 由 `server.js` 自动启动/停止（`PAGES_SCHEDULE_INTERVAL_MS` 默认 5000，首轮延迟 1s），到期用条件更新 `(scheduled_version, scheduled_activate_at)` 原子激活并清空 schedule（多副本安全），写审计 `site.version.schedule_activate` 并发送 `site.version.activated`（`scheduled:true`/`scheduledFor`）；版本或目录缺失时清空 schedule 并审计 `site.version.schedule_failed`；手动激活、新版本激活或删除版本会取消/覆盖 pending schedule 并记审计 `site.version.schedule_cancel`/`cancelledSchedule`（原因 `manual`/`new_version_activated`/`version_deleted`）；版本保留裁剪会保留已定时版本。
- v0.15 部署令牌轮换与草稿部署：`POST /v1/sites/<siteId>/deploy-tokens/<tokenId>/rotate` 生成新明文 `fdp_` token 与 hint，旧 token 立即失效，审计 `deploy_token.rotate`（仅记录 previousHint/hint，不记录明文；不存在 404 `deploy_token_not_found`、已撤销 409 `deploy_token_revoked`、hash 冲突 409 `token_taken`）；`POST /deploy/<token>` 新增 `activate=0`（默认激活；非法 400 `invalid_activate`），响应与 `deploy_token.use` 审计带 `activated`，草稿部署不切换当前版本。
- v0.15 管理控制台与工具：管理台站点列表显示 `定时 vN @ ...`，站点详情新增「设置定时发布」/「取消定时」按钮（`site-schedule`/`site-unschedule`），分享行与详情展示下载上限/剩余下载并提供「下载上限」按钮（`share-max-downloads`），分析面板新增「交付包下载」总计/每日下载列；SDK 新增 `scheduleVersion` / `cancelScheduledVersion` / `rotateDeployToken`，`createShare`/`updateShare`/`batchShares`/`cloneShare` 支持 `maxDownloads`，`deployHtml`/`deployZip` 支持 `activate:false`；CLI 新增 `version schedule <siteId> <version> <activateAt> [--json]`、`version unschedule <siteId> [--json]`、`deploy-token rotate <siteId> <tokenId> [--json]`，`deploy --no-activate`，`publish --max-downloads`、`share create|update --max-downloads N|none`、`share clone` 与 `analytics` 展示下载数据；`/v1/meta` 版本 `0.15.0`，capabilities 增补 `shares.max_downloads` / `analytics.downloads` / `sites.version_schedule` / `sites.deploy_token_rotate` / `sites.deploy_draft` 共 55 项，limits 新增 `maxShareMaxDownloads:1000000`。

- v0.16 自定义域名与 SEO：新增 `pages_site_domains` 表与 `GET /v1/domains`、`GET/POST /v1/sites/<siteId>/domains`、`POST /v1/sites/<siteId>/domains/<domainId>/verify`、`DELETE /v1/sites/<siteId>/domains/<domainId>`；hostname 规范化小写去端口/IDNA，每站点上限 `PAGES_MAX_DOMAINS_PER_SITE`（默认 10），拒绝保留后缀 `finddatatech.cloud`（`400 reserved_hostname`），全局唯一（`409 domain_taken`）；创建返回 TXT 记录 `_fd-pages-verify.<hostname>` = `fd-pages-verify=<token>` 与 CNAME 目标 `pages.finddatatech.cloud`（`PAGES_CUSTOM_DOMAIN_CNAME_TARGET` 可覆盖）；验证通过 DNS TXT，未验证 409 `domain_not_verified`；`status=active`（已验证）且 Host 命中时根路径直接服务站点当前版本（SPA、根相对 redirect、自定义 404、ETag、Range、HEAD；非 GET/HEAD 405；暂停站点 410），HTML 注入绝对地址举报 badge（`token=site:<siteId>`）；站点 `allow_index=true` 时自定义域名响应移除 `X-Robots-Tag` 且无自定义 `robots.txt` 时输出允许抓取规则，默认仍 `noindex`；域名响应 `tls:{mode:'platform_edge',status:'pending_domain_verification'|'edge_activation_required',note}` 如实提示边缘激活；Webhook 事件新增 `site.domain.created/verified/deleted`（共 15 项）；详见 `docs/CUSTOM_DOMAINS.md`。
- v0.16 内容安全扫描：新增 `src/content-scan.js` 与 `PAGES_SCAN_MODE`（`off|warn|block`，默认 `block`）、`PAGES_SCAN_MAX_FILES`（500）、`PAGES_SCAN_MAX_FILE_BYTES`（1MB）；上传/版本上传/发布/Git 部署时扫描危险扩展名、外部 action 密码表单、`data:text/html;base64`、`eval(atob/unescape(...))`、`document.write(unescape(...))`、钱包助记词/私钥采集组合；命中在 `block` 模式返回 `422 content_blocked` 并写审计 `site.scan_blocked`（不产生站点/版本），`warn` 模式允许但标记 `scanStatus=flagged`；preflight 返回 `securityScan`，`strict=1` 且 flagged 时 `ok=false` 并追加 `content_blocked`；支持 `POST /v1/sites/<siteId>/scan` / `rescan` 重扫当前版本并更新 `scanStatus/scanFindings/scannedAt`；站点/版本响应含 `scanStatus/scanFindings/scannedAt`。
- v0.16 租户/owner 作用域：`pages_api_tokens.owner`、`POST /v1/tokens` 支持 `owner`；新增 `GET /v1/auth/whoami` 返回 `{auth:{root,id,name,owner,scopes}}`；owner-bound 令牌访问全局端点（stats/tokens/quotas/webhooks/audit/reports/domains 等）返回 403 `forbidden_owner_scope`，列表/创建/发布强制注入 owner，参数指定其他 owner 返回 403 `forbidden_owner`，跨 owner 站点/分享/域名返回 404，analytics 必须带自有 `site_id`（否则 403 `owner_scope_required`），禁止将站点转移给其他 owner。
- v0.16 WAF 兼容 base64 上传：`Content-Type: text/plain` + `X-FD-Pages-Encoding: base64` + `X-FD-Pages-Content-Type: application/zip|text/html` 接收任意上传端点（含 deploy 令牌部署），上限 `PAGES_BASE64_UPLOAD_MAX_BYTES`（默认 25MB，取站点上限较小值），流式解码校验，非法 `400 invalid_base64`、缺少内容类型 `400 invalid_upload`、超限 `413 too_large`；管理台与 CLI 遇公网 WAF 无 JSON 的 403 自动改走 base64 重试。
- v0.16 Git 部署：`POST /deploy/<token>/git`，JSON `{provider:'github'|'gitee', repo:'owner/name', ref?, branch?, subdir?, spa?, activate?, note?}`，服务端拉取对应仓库 archive zip（超时 `PAGES_GIT_FETCH_TIMEOUT_MS` 默认 30s，可注入 `fetchImpl`），解压/子目录抽取/内容扫描后创建版本（`activate` 默认 true），写审计 `deploy_token.use`（via=git）；错误码 `invalid_provider/invalid_repo/invalid_ref/invalid_subdir/subdir_not_found`(400)、`git_fetch_failed`(502)、`content_blocked`(422)。
- v0.16 管理控制台与工具：管理台 v0.16 上传增加「允许搜索引擎收录」、收录开关、重新扫描、自定义域名列表/TXT 指引/TLS 状态/添加验证删除、令牌 owner 输入；SDK 新增 `listDomains/addDomain/verifyDomain/deleteDomain/listAllDomains/scanSite/whoami/deployGit` 并支持 base64 上传与 `allowIndex`；CLI v0.16 新增 `whoami`、`scan`、`domain list [--all]` / `add` / `verify` / `delete`、`deploy-git`、`--allow-index/--no-index`、`--base64`、`tokens create --owner`；`/v1/meta` 版本 `0.16.0`，capabilities 增补 `sites.custom_domains` / `sites.domain_verify` / `sites.allow_index` / `content.safety_scan` / `sites.rescan` / `sites.git_deploy` / `uploads.base64` / `api_tokens.owner_scope` / `auth.whoami` 共 64 项，limits 增补 `maxDomainsPerSite:10` / `scanMode` / `scanMaxFiles:500` / `scanMaxFileBytes:1048576` / `base64UploadMaxBytes:26214400` / `gitFetchTimeoutMs:30000`。
- v0.17 自定义域名边缘激活自检：新增 `POST /v1/sites/<siteId>/domains/<domainId>/check`（需 `sites:write`，未通过 TXT 归属验证返回 `409 domain_not_verified` 且不探测），对 `dnsA`/`dnsCname`/`httpsCertificate`/`httpsHost` 四项做公网探测并返回 `{ok,tlsStatus,activated,checkedAt,blockers,checks,domain}`；`dnsA` 校验主机名 A 记录全部命中平台入口（`PAGES_CUSTOM_DOMAIN_EDGE_IPS` 未配置时解析 `PAGES_CUSTOM_DOMAIN_CNAME_TARGET` 的 A 记录），`dnsCname` 校验 CNAME 指向平台目标（apex 直连 A 记录视为 `a_record_direct`），`httpsCertificate` 校验 `hostname:443` 证书链/主机名覆盖/有效期，`httpsHost` 请求 `https://<hostname>/` 并校验平台路由响应头 `X-FD-Pages-Edge: custom-domain`（自定义域名路由所有响应均带该头）；四项全部通过才持久化 `tlsStatus=active`（含 `tls.checkedAt`、`tls.summary`、`tls.blockers` 空），任一失败保持 `edge_activation_required` 并带 `blockers`；仅在非 `active`→`active` 翻转时返回 `activated=true` 并写一次 Webhook `site.domain.activated`（共 16 项），重复自检幂等不重复发事件，已激活域名探测失败会如实降级并在修复后再次激活；审计 `site.domain.check`，不修改站点内容/版本/发布状态；CLI `fd-pages domain check <siteId> <domainId> [--json]`（未通过退出码 2）、SDK `checkDomain`、管理台站点详情「激活自检」按钮与阻塞项/最近自检摘要展示；`/v1/meta` capabilities 增补 `sites.domain_activation_check` 共 65 项，limits 增补 `domainCheckTimeoutMs`；新增环境变量 `PAGES_CUSTOM_DOMAIN_EDGE_IPS`、`PAGES_DOMAIN_CHECK_TIMEOUT_MS`；详见 `docs/CUSTOM_DOMAINS.md`。
- v0.17 站点全量备份与可移植恢复：新增 `GET /v1/sites/<siteId>/backup`（需 `sites:read`，跨 owner 404）导出 `application/zip` 全量备份包，含 `manifest.json`（`kind=fd-pages-site-backup`、`manifestVersion=1`、站点配置与 metadata、按版本升序的 `versions[]` 元数据、`currentVersion`、每文件 `path/size/sha256`、版本 digest、`fileCount`、`totalBytes` 与包级 `digest`）及 `versions/v<N>/<path>` 全部保留版本文件（旧版平铺站点归一化为 v1，`source.legacy=true`），响应头 `X-FD-Pages-Backup-Digest` 与包级 digest 一致，记审计 `site.backup`；新增 `POST /v1/sites/restore`（需 `sites:write`，支持 raw ZIP 与 `X-FD-Pages-Encoding: base64`；query `name`/`rename=1`/`owner`）恢复为**新站点 id**（不改写原站点），完整保留站点配置、全部保留版本内容/备注/版本级 SPA/当前版本与 owner 归属，恢复时逐版本重做内容安全扫描（block 命中 `422 content_blocked` 并记 `site.scan_blocked`；warn 标记 `flagged`）并执行全局/owner 配额（`429 quota_exceeded`）与 owner 作用域校验（跨 owner `403 forbidden_owner`）；同名冲突返回 `409 site_name_conflict`，`rename=1` 显式改名为 `<name> (restored)`/`<name> (restored 2)`…；篡改或 manifest 校验失败返回 `422 backup_integrity_failed`，非法/缺失 manifest 或路径穿越返回 `400 invalid_backup`/`invalid_zip`；审计 `site.restore` 并触发 `site.created` Webhook；SDK 新增 `exportSiteBackup`/`restoreSiteBackup`，CLI 新增 `backup export <siteId> <out.zip>`、`backup verify <file.zip>`（离线校验摘要，篡改退出码非 0）、`backup restore <file.zip> [--name N] [--rename] [--owner O]`；`/v1/meta` capabilities 增补 `sites.backup`/`sites.restore` 共 67 项，limits 增补 `maxBackupBytes`（`PAGES_MAX_BACKUP_BYTES`，默认 512MiB）。详见下文「站点全量备份与可移植恢复」。
- v0.18 自定义域名自助激活与自动 HTTPS 闭环：新增 `POST /v1/sites/<siteId>/domains/<domainId>/activate`（需 `sites:write`；未通过 TXT 归属验证返回 `409 domain_not_verified` 且不探测/不入队；未激活时返回 `202 Accepted` 且响应固定包含 `domainId`、`hostname`、`activationStatus="provisioning"`、`activationBlockers=[]`、`activationUpdatedAt`、`activated=false`、`tlsStatus` 与 `tls.{status,checkedAt,blockers,summary}`，后台完成 DNS/证书/Host 探测并落终态 `active`/`blocked`；已 active 重复调用返回 `200 OK`、`activated=false` 且刷新时间戳；首次 non-active→active 写审计 `site.domain.activate` 并只发一次 `site.domain.activated`，阻塞/失败写 `activated=false` 与 `blockers`，支持修复后原地重试；并发触发只有一次翻转）；新增 `GET /v1/sites/<siteId>/domains/<domainId>`（单域名视图 `{domain}`）；域名视图稳定含 `activationStatus`（`pending`/`provisioning`/`active`/`blocked`）、`activationBlockers`、`activationUpdatedAt`、`activated`、`tlsStatus`、`tls.*`、`domainId` 与 `verification.{txtName,txtValue,cnameName,cnameTarget,edgeIps}`；新增边缘按域授权端点 `GET /v1/edge/ask?domain=<host>`（专用头 `X-FD-Pages-Edge-Token` 比对 `PAGES_EDGE_ASK_TOKEN`，缺失 401/错误或普通管理员或 owner Bearer 403/未配置 503 fail-closed，不泄露域名或站点存在性；合法域名规范化小写去尾点/IDNA；仅对 TXT 已验证且站点未暂停/未过期/未删除的自定义域名返回 `200 {allowed:true,domain,reason:"ok"}`，否则 400/403 `{allowed:false,reason}` 含 `reserved_hostname`/`domain_not_verified`/`site_suspended`/`site_expired`/`domain_not_found`/`invalid_domain`；每次请求写 `edge.ask` 审计且不含令牌明文）；未绑定/已删除/撤销的 Host 不再落入平台首页，统一返回带 `X-FD-Pages-Edge: custom-domain` 与 `Cache-Control: no-store` 的 404（localhost/IP Host 仍走平台路由）；`POST .../check` 与激活共用同一份 `tlsStatus`/`tls.*`/`activationStatus`/`activationBlockers` 状态；CLI 新增 `fd-pages domain activate <siteId> <domainId> [--json]`（轮询终态，active 退出码 0、blocked 退出码 2）、`domain add` 输出 CNAME 与边缘 A 指引；SDK 新增 `getDomain`/`activateDomain`；管理台新增「一键激活」按钮与激活状态/阻塞项/更新时间展示以及 CNAME/A 指引；`/v1/meta` capabilities 增补 `sites.domain_activate`，limits 增补 `customDomainEdgeIps`；新增环境变量 `PAGES_EDGE_ASK_TOKEN`；部署仓边缘配置路径为 fd-infra-deploy `edge/custom-domains/Caddyfile` 与 `tools/host/custom-domain-edge/`，含健康检查与回滚方案（不改 SafeLine 主站），详见 `docs/CUSTOM_DOMAINS.md` 与 `docs/STABILITY.md`。

- v0.20 可观测性与主动告警：`/metrics` 新增低基数 HTTP 请求计数器 `fd_pages_http_requests_total{route,status_class}`（route 仅 `public/custom_domain/admin/deploy/system/report/other`，不暴露分享 token）、请求耗时直方图 `fd_pages_http_request_duration_seconds{route,le}`（含 sum/count）、数据盘容量 `fd_pages_data_fs_free_bytes/total_bytes`、站点配额 `fd_pages_storage_quota_bytes`、定时发布积压 `fd_pages_scheduled_activations_pending/overdue/oldest_overdue_seconds`、Webhook 积压/失败 `fd_pages_webhook_deliveries_pending/oldest_pending_seconds/failed_recent_24h`、已激活自定义域名数 `fd_pages_custom_domains_active`。部署仓 `fd-infra-deploy` 的 cheap3 告警线 `tools/host/fd-pages-alerts.py` 每 5 分钟检查公网/内网 `/healthz`/`/readyz`、`/metrics` 抓取、5xx 比例、管理接口 P95、数据盘/配额、备份心跳、恢复演练、定时发布/Webhook 积压与失败、自定义域名边缘证书到期、GC 停滞，经既有 Mattermost webhook 发送告警与恢复通知（30 分钟重复提醒、状态文件去重，指标缺失保持 UNKNOWN 不误报恢复）。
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
| `PAGES_EXPIRED_SITE_RETENTION_HOURS` | 否 | `24` | 站点过期后在删除前的保留小时数；`0` 表示过期即可清理 |
| `PAGES_TMP_RETENTION_HOURS` | 否 | `24` | 临时上传目录中陈旧文件的保留小时数 |
| `PAGES_MAX_SITE_VERSIONS` | 否 | `10` | 每个站点最多保留的版本数（当前版本永不被清理） |
| `PAGES_UNLOCK_LIMIT` | 否 | `30` | 每 IP 每窗口最多解锁尝试次数 |
| `PAGES_UNLOCK_WINDOW_MS` | 否 | `600000` | 解锁限流窗口（毫秒） |
| `PAGES_ALERT_WEBHOOK_URL` | 否 | 空 | 举报/下架通知 webhook 地址；为空时只写结构化日志 |
| `PAGES_TRUST_PROXY` | 否 | `1` | 是否信任 `X-Forwarded-For`（在 Caddy/雷池后面设为 1） |
| `PAGES_ANALYTICS_RETENTION_DAYS` | 否 | `90` | 路径/来源/匿名访客流量、按日下载明细保留天数，GC 清理更早数据（基础日访问表不在此清理范围） |
| `PAGES_SCHEDULE_INTERVAL_MS` | 否 | `5000` | 站点版本定时发布 worker 轮询间隔（毫秒）；`0` 关闭周期任务（仍可通过 `app.schedules.runOnce()` 手动触发） |
| `PAGES_MAX_WEBHOOKS` | 否 | `20` | 事件 Webhook 订阅数量上限 |
| `PAGES_WEBHOOK_TIMEOUT_MS` | 否 | `5000` | 单次 Webhook HTTP 投递超时（毫秒） |
| `PAGES_WEBHOOK_MAX_ATTEMPTS` | 否 | `5` | Webhook 投递最大尝试次数（含首次） |
| `PAGES_WEBHOOK_RETRY_BASE_MS` | 否 | `2000` | Webhook 重试退避基数（毫秒，`base * 2^(attempt-1)`，上限 1 小时） |
| `PAGES_WEBHOOK_INTERVAL_MS` | 否 | `15000` | Webhook 投递 worker 轮询间隔（毫秒）；`0` 关闭周期轮询（仍可手动重试触发） |
| `PAGES_WEBHOOK_DELIVERY_RETENTION_DAYS` | 否 | `30` | 已结束 Webhook 投递记录保留天数，GC 清理更早数据 |
| `PAGES_MAX_API_TOKENS` | 否 | `50` | 活跃（未撤销且未过期）作用域 API 令牌数量上限 |
| `PAGES_API_TOKEN_MAX_TTL_HOURS` | 否 | `8760` | 创建 API 令牌时可选 `ttl_hours` 的最大值（默认 365 天） |
| `PAGES_MAX_ALLOWED_CIDRS` | 否 | `20` | 单个分享可配置的 IP/CIDR 白名单条数上限 |

| `PAGES_MAX_DOMAINS_PER_SITE` | 否 | `10` | 单站点自定义域名数量上限 |
| `PAGES_CUSTOM_DOMAIN_CNAME_TARGET` | 否 | `pages.finddatatech.cloud` | 自定义域名 CNAME 建议目标 |
| `PAGES_CUSTOM_DOMAIN_EDGE_IPS` | 否 | 空 | 自定义域名边缘 A 记录 IP 列表 / 激活自检期望入口 IP（逗号分隔）；为空时解析 `PAGES_CUSTOM_DOMAIN_CNAME_TARGET` 的 A 记录 |
| `PAGES_EDGE_ASK_TOKEN` | 否 | 空 | 自定义域名边缘按域授权共享令牌（`GET /v1/edge/ask` 的 `X-FD-Pages-Edge-Token`）；为空时该端点 fail-closed 返回 503 |
| `PAGES_DOMAIN_CHECK_TIMEOUT_MS` | 否 | `5000` | 域名激活自检/激活单项探测超时（毫秒） |
| `PAGES_SCAN_MODE` | 否 | `block` | 上传内容安全扫描模式 `off`/`warn`/`block` |
| `PAGES_SCAN_MAX_FILES` | 否 | `500` | 内容安全扫描最多检查文件数 |
| `PAGES_SCAN_MAX_FILE_BYTES` | 否 | `1048576` | 内容安全扫描单文件上限（1MB） |
| `PAGES_BASE64_UPLOAD_MAX_BYTES` | 否 | `26214400` | base64 上传解码后大小上限（25MB） |
| `PAGES_MAX_BACKUP_BYTES` | 否 | `536870912` | 站点全量备份导出/恢复包大小上限（512MiB，全部保留版本合计） |
| `PAGES_GIT_FETCH_TIMEOUT_MS` | 否 | `30000` | Git archive 拉取超时（毫秒） |

## API

管理接口均需 `Authorization: Bearer $PAGES_API_TOKEN`（根令牌，全权）或具有对应作用域的有效 API 令牌（见 v0.10）。

> 生产环境建议从集群内调用管理 API（`http://fd-pages.fd-prod.svc.cluster.local`）；公网入口 `pages.finddatatech.cloud` 的雷池 WAF 会拦截二进制 zip 上传（403），这是预期防护，公网只开放分享页与 `/v1/reports`。

### 上传站点（zip / 单文件 HTML）

```bash
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites?name=my-site&owner=tenant-1&project_id=prj-1&task_id=task-1&source=wanxing" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" \
  -H "Content-Type: application/zip" \
  --data-binary @dist.zip
# 201 {"site":{"id":"sit_...","name":"my-site","sha256":"...","fileCount":12,"totalBytes":34567,"owner":"tenant-1","projectId":"prj-1","taskId":"task-1","source":"wanxing",...}}
```

- 单文件 HTML：把 `Content-Type` 改为 `text/html` 直接提交 HTML 正文（`POST /v1/sites`、`/v1/publish`、`/v1/sites/<siteId>/versions` 均支持），服务端保存为 `index.html`，`fileCount=1`、`totalBytes` 为文档字节数；HTML 同样走根路径改写、AI 标识注入、版本化与分享能力。空文档 400 `empty_site`，超过 25MB（`PAGES_MAX_FILE_BYTES`）413 `too_large`，非 zip/HTML 媒体类型 415 `unsupported_media_type`。

```bash
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites?name=my-single-page" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" \
  -H "Content-Type: text/html; charset=utf-8" \
  --data-binary @index.html
```

- zip 根目录须有 `index.html`；如果 zip 只有一个顶层目录（如 `dist/` 包着所有文件），会自动剥掉这一层。
- 新上传的站点即 `currentVersion=1`，文件存储在 `sites/<siteId>/versions/v1/`；返回体含 `"currentVersion":1`。
- 构建时用根绝对路径的站点（Vite / CRA / Next 静态导出，如 `/assets/app.js`、CSS `url(/assets/x.png)`）无需改构建配置：服务端在返回 HTML / CSS 时会把单斜杠根路径自动改写到 `/p/<token>/` 前缀下（JS 文件内硬编码的根绝对路径不改写，需要站点自己用相对路径或配 base）。
- SPA（前端路由）站点上传时加 `&spa=1`：找不到文件且路径无扩展名时回退到 `index.html`（200）；缺资源（`.js`/`.css` 等）仍返回 404。
- 自动跳过 `__MACOSX/`、`.DS_Store`、`._*`。
- 拒绝绝对路径、`..` 路径穿越、符号链接；超限返回 400/413；站点数/存储量超配额返回 429 `quota_exceeded`；同一 IP 上传过快返回 429 `rate_limited`。

### 站点版本、回滚与元数据编辑

```bash
# 上传新版本（保留历史，默认成为当前版本）；可选 note 与 spa=1/0 覆盖 SPA 设置
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/versions?note=build-2026-12-29" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" \
  -H "Content-Type: application/zip" \
  --data-binary @dist-v2.zip
# 201 {"site":{...,"currentVersion":2},"version":{"version":2,"note":"build-2026-12-29","isCurrent":true,"spa":true,...},"activated":true}
# 草稿版本：暂不切换当前版本，待验证后显式激活
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/versions?activate=0&note=draft&spa=1" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" \
  -H "Content-Type: application/zip" \
  --data-binary @dist-v3.zip
# 201 {"site":{...,"currentVersion":2},"version":{"version":3,"isCurrent":false,"spa":true,...},"activated":false}

# v0.15 定时发布 / 取消（到点由 schedule worker 自动激活；DELETE 幂等）
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/versions/3/schedule" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"activate_at":"2026-12-30T09:00:00Z"}'
# 200 {"ok":true,"site":{...,"scheduledVersion":3,"scheduledActivateAt":"2026-12-30T09:00:00.000Z"},"schedule":{"version":3,"activateAt":"2026-12-30T09:00:00.000Z"}}
curl -sS -X DELETE "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/schedule" \
  -H "Authorization: Bearer $PAGES_API_TOKEN"
# 200 {"ok":true,"cancelled":true,"site":{...}}

# 版本列表（含当前版本与 isCurrent 标记）
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/versions" -H "Authorization: Bearer $PAGES_API_TOKEN"
# 回滚/激活指定版本
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/versions/1/activate" -H "Authorization: Bearer $PAGES_API_TOKEN"
# 删除非当前版本（删当前版本返回 409 cannot_delete_current_version）
curl -sS -X DELETE "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/versions/2" -H "Authorization: Bearer $PAGES_API_TOKEN"
# 导出站点 ZIP（可选 ?version=N，默认当前版本；返回 application/zip 附件，审计 site.export）
curl -sS -OJ "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/export?version=1" -H "Authorization: Bearer $PAGES_API_TOKEN"

# 编辑站点元数据：name / spa / owner / projectId / taskId / source / expires_at / redirects / headers（也接受 project_id/task_id；expires_at 传 ISO 时间或 null 清除）
curl -sS -X PATCH "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"ERP 演示站","spa":true,"owner":"tenant-1","redirects":[{"from":"/old","to":"/new","status":301}],"headers":[{"source":"/*","headers":{"X-Frame-Options":"DENY"}}]}'
```

- `GET /v1/sites/<siteId>` 返回 `{site, shares, versions}`。
- 站点复制：`POST /v1/sites/<siteId>/clone`（JSON 可选 `{"name":"新站名"}` 与 `{"version":N}`，或 query `?version=N`）默认复制当前版本，也可复制指定历史/草稿版本为新站点的 v1，保留 `spa` 与归属元数据，不复制分享；副本可独立上传新版本/创建分享；记审计 `site.clone`；源站已暂停 409 `site_suspended`。

```bash
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/clone" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"ERP 演示站副本","version":2}'
# 201 {"site":{...},"source":{"siteId":"sit_...","version":2}}
```

- 历史扁平目录旧站点在首次上传新版本时会把旧文件迁移到 `versions/v1` 并写入 legacy 版本记录，再写入新版本；迁移完成前旧链接保持可用。
- 超过 `PAGES_MAX_SITE_VERSIONS` 时保留最新版本与当前版本，清理最旧的其余版本（DB 行 + 磁盘目录），记审计 `site.version.prune`；版本创建/激活/删除分别记 `site.version.create` / `site.version.activate` / `site.version.delete`，元数据编辑记 `site.update`。

### 站点全量备份与可移植恢复

- 导出全量备份：`GET /v1/sites/<siteId>/backup` 返回 `application/zip`（`X-FD-Pages-Backup-Digest` 为包级摘要），包含 `manifest.json`（站点配置、全量版本元数据与逐文件 `sha256`/大小）和 `versions/v<N>/<path>` 全部保留版本文件（含草稿/历史版本，旧版平铺站点归一化为 v1 并标记 `legacy`）；记审计 `site.backup`；跨 owner 返回 404，缺 `sites:read` 返回 403。
- 校验备份：`node bin/fd-pages.js backup verify <file.zip>` 离线校验 manifest 结构、路径安全、每个文件 sha256/大小、版本级与包级摘要；发现篡改或损坏返回 `422 backup_integrity_failed`。
- 恢复：`POST /v1/sites/restore`（`Content-Type: application/zip` 直接传 ZIP，或 `X-FD-Pages-Encoding: base64`；query 可带 `name=<新名称>`、`rename=1`、`owner=<归属>`）创建**新站点 id** 与版本记录，不改写原站点，可恢复到当前或另一 fd-pages 实例；完整保留站点配置（name/spa/owner/projectId/taskId/source/tags/allowIndex/maxVersions/expiresAt/redirects/headers）、各版本备注与 `spa`、当前版本；恢复时重新执行内容安全扫描（block 命中 422 `content_blocked` 并记 `site.scan_blocked`）与配额校验（429 `quota_exceeded`）；记审计 `site.restore` 并触发 `site.created` Webhook。
- 重名与归属：目标实例已存在同名站点且未传 `name`/`rename` 返回 `409 site_name_conflict`；`rename=1` 自动生成 `<name> (restored)`、`<name> (restored 2)`…；owner 作用域令牌跨 owner 恢复返回 `403 forbidden_owner`。
- 备份包不含回收站站点/分享/自定义域名/分析数据/审计/接口令牌/部署令牌/Webhook；恢复不保留 `suspended`、`scheduledVersion` 与 `createdAt`。
- CLI：`fd-pages backup export <siteId> <out.zip>`、`backup verify <file.zip>`、`backup restore <file.zip> [--name <名称>] [--rename] [--owner <owner>]`。

### 站点规则（重定向与自定义安全响应头）

站点规则保存在站点记录上，通过 `PATCH /v1/sites/<siteId>` 的 `redirects` / `headers` 设置并整体替换（传 `[]` 清空）；规则格式错误返回 `400 invalid_redirects` / `invalid_headers`。

```json
{
  "redirects": [
    { "from": "/old", "to": "/new", "status": 301 },
    { "from": "/docs/*", "to": "/guide/:splat", "status": 302 },
    { "from": "/shop", "to": "https://shop.example.com/", "status": 302 }
  ],
  "headers": [
    {
      "source": "/*",
      "headers": {
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "strict-origin-when-cross-origin",
        "Content-Security-Policy": "default-src 'self'"
      }
    }
  ]
}
```

- `redirects` 最多 100 条：`from` 必须为 `/` 开头的精确路径或尾部 `/*` 通配（不带 query/`#`/空白/`\`，不能重复）；`to` 为 `/` 开头的站内路径或 `http(s)://` URL；`status` 仅 301/302/307/308，缺省 302。`/docs/*` 的 `:splat` 仅允许出现在通配规则目标中，按路径段 URL 编码替换；站内目标自动加 `/p/<ident>` 前缀，原 query 在目标未自带 query 时保留。第一次匹配生效，在分享口令/Cookie 校验通过后、文件解析前返回 `3xx Location`（对 HEAD 同样生效）。
- `headers` 最多 20 条规则、每条规则最多 20 个头；格式 `{source, headers}`，`source` 规则同上（匹配去掉 `/p/<ident>` 后的站点内路径）。只允许白名单响应头：`Content-Security-Policy`、`X-Frame-Options`、`Referrer-Policy`、`Permissions-Policy`、`Cross-Origin-Opener-Policy`、`Cross-Origin-Resource-Policy`、`Cross-Origin-Embedder-Policy`；禁止 `Cache-Control` 等平台控制头。多规则按顺序合并（后者覆盖同名头）；值 1–2000 字符且不含 CR/LF/NUL。自定义头会作用于重定向响应、公开 HTML/CSS/静态资源（含 Range/304）、自定义 404 与 410 响应。

### 发布预检（preflight）

```bash
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/preflight?strict=1" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" \
  -H "Content-Type: application/zip" --data-binary @dist.zip
# 200 {"ok":true|false,"strict":true,"errors":[],"warnings":[],"warningsTruncated":false,
#      "links":{"broken":[],"brokenTruncated":false},
#      "summary":{"fileCount":12,"totalBytes":...,"htmlFiles":2,"assetFiles":10,"indexPresent":true,"localLinksChecked":18,"brokenLinks":0,"rootRelativeRefs":3,"largestFile":{"path":"assets/app.js","bytes":...},"scanTruncatedFiles":0},
#      "upload":{"sha256":"...","fileCount":12,"totalBytes":...}}
```

- 请求体与上传站点相同（zip 或 `text/html` 单文件），只做校验与清理，**不创建站点/分享、不占配额**；审计 `site.preflight` 记录 ok/strict/文件数/错误与警告数/断链数（不保存页面内容）。
- 错误（`errors`）：缺少根目录小写 `index.html` → `missing_index`（`ok=false`）。
- 警告（`warnings`）：大小写不一致的 index → `index_case_mismatch`；HTML 中 `src`/`href`/`action`/`poster` 的本地引用找不到对应文件 → `broken_local_link`（支持无扩展名解析 `.html`、目录 `index.html`、相对/根相对路径；忽略外链、`data:`/`mailto:`/`javascript:`、`//`、锚点和模板表达式）；单文件 >10 MiB → `large_file`；站点总大小 >50 MiB → `large_site`；HTML >1 MiB 仅扫描前 1 MiB → `html_scan_truncated`。最多返回 200 条 warnings、50 条断链 warnings 与 100 条 `links.broken` 明细，超出置 `warningsTruncated` / `links.brokenTruncated`。
- `strict=1`（或 `strict=true`）时任意 warning 都会使 `ok=false`；预检失败不影响直接上传。

### 访问流量明细（UV / 路径 / 来源 / CSV）

```bash
# 概览：days 1-90 默认 7；site_id / share_id 可选过滤；limit 为 topPaths/topReferrers 条数 1-100 默认 10
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/analytics/overview?days=7&site_id=<siteId>&limit=10" \
  -H "Authorization: Bearer $PAGES_API_TOKEN"
# 200 {"range":{"from":"YYYY-MM-DD","to":"YYYY-MM-DD","days":7},"siteId":"...","shareId":null,"limit":10,
#      "totals":{"views":12,"uniqueVisitors":5,"downloads":2},"daily":[{"day":"...","views":3,"visitors":2,"downloads":1},...],
#      "topPaths":[{"path":"/","views":8}...],"topReferrers":[{"referrer":"direct","views":6}...]}

# 导出 CSV（默认 format=csv；其他 format 返回 400 invalid_format）
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/analytics/export?days=7&site_id=<siteId>&format=csv" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -o analytics.csv
# text/csv; charset=utf-8；Content-Disposition: attachment; filename="fd-pages-analytics-<from>-<to>.csv"
# 表头 section,period,dimension,value（summary / daily / path / referrer；summary 与 daily 含 downloads 行）
```

- 仅对公开 HTML 文档 GET（成功返回 200 且未触发重定向/401/410）记录：站点内路径（去掉 `/p/<ident>` 前缀，根为 `/`）、来源（无 Referer=`direct`，同 Host=`internal`，其余为小写 hostname 截断 120 字符）、匿名访客标识（`HMAC-SHA256(apiToken, clientIp + "\n" + User-Agent)` base64url 前 32 位，不存原始 IP；按 UTC 日去重 UV）；HEAD、二维码、静态资源不计数；记录失败只写日志不阻断访问。
- 三张明细表 `pages_share_path_daily_views` / `pages_share_referrer_daily_views` / `pages_share_daily_visitors` 随分享删除级联清理；GC 按 `PAGES_ANALYTICS_RETENTION_DAYS`（默认 90 天，0 表示每次清理全部早于今天的明细）删除 cutoff 之前记录并写审计 `gc.analytics`（含 paths/referrers/visitors 删除数），GC 结果包含 `analyticsRowsDeleted`。基础日访问表 `pages_share_daily_views` 不在此清理中删除。

### 版本差异对比

```bash
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/diff?from=1&to=2" \
  -H "Authorization: Bearer $PAGES_API_TOKEN"
# 200 {"siteId":"sit_...","from":{...version 1...},"to":{...version 2...},
#      "summary":{"added":1,"removed":1,"changed":1,"unchanged":4,"totalDeltaBytes":123,"fromTotalBytes":...,"toTotalBytes":...},
#      "added":[{"path":"new.png","bytes":123,"sha256":"..."}],"removed":[{"path":"old.txt","bytes":45,"sha256":"..."}],
#      "changed":[{"path":"index.html","fromBytes":...,"toBytes":...,"fromSha256":"...","toSha256":"..."}],"truncated":false}
```

- `from` / `to` 必须为正整数版本号（非法 400 `invalid_version`）；站点不存在 404 `site_not_found`，任一侧版本记录不存在 404 `version_not_found`，文件目录缺失 404 `site_files_missing`。
- 按文件内容 SHA-256 流式比较，桶内列表每类最多 500 条（超出时 `truncated=true`；`summary` 计数始终完整）；`totalDeltaBytes` = to 总字节 − from 总字节。

### 站点部署令牌（CI/外部发布）

```bash
# 创建（明文 token 只在创建响应中出现一次；可选 label 与 expires_at 由 ttl_hours 换算）
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/deploy-tokens" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"label":"CI pipeline","ttl_hours":168}'
# 201 {"deployToken":{"id":"dpt_...","siteId":"sit_...","label":"CI pipeline","hint":"abc123","createdAt":"...","expiresAt":"...","lastUsedAt":null,"revokedAt":null,"active":true,"token":"fdp_...","deployUrl":"https://pages.finddatatech.cloud/deploy/fdp_..."}}

# 列表（不返回明文 token，只有 hint/状态/最后使用时间）
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/deploy-tokens" -H "Authorization: Bearer $PAGES_API_TOKEN"

# 撤销（幂等：已撤销再删返回 alreadyRevoked=true）
curl -sS -X DELETE "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/deploy-tokens/<tokenId>" \
  -H "Authorization: Bearer $PAGES_API_TOKEN"

# v0.15 轮换（旧 token 立即失效；新明文仅本次响应返回；已撤销 409 deploy_token_revoked）
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/deploy-tokens/<tokenId>/rotate" \
  -H "Authorization: Bearer $PAGES_API_TOKEN"
# 200 {"ok":true,"deployToken":{...,"hint":"new123","token":"fdp_...","deployUrl":"https://pages.finddatatech.cloud/deploy/fdp_..."}}

# v0.15 草稿部署（activate=0 只创建版本不切当前版本，默认 activate=1）
curl -sS -X POST "https://pages.finddatatech.cloud/deploy/fdp_...?activate=0&note=draft" \
  -H "Content-Type: text/html; charset=utf-8" --data-binary @index.html
# 201 {"ok":true,"activated":false,"site":{...,"currentVersion":1},"version":{"version":2,...}}

# 公开部署（无需 Bearer；zip 或 text/html 均可；可选 note、spa=1/0）
curl -sS -X POST "https://pages.finddatatech.cloud/deploy/fdp_..." \
  -H "Content-Type: text/html; charset=utf-8" --data-binary @index.html
curl -sS -X POST "https://pages.finddatatech.cloud/deploy/fdp_...?note=ci-build-42&spa=1" \
  -H "Content-Type: application/zip" --data-binary @dist.zip
# 201 {"ok":true,"activated":true,"site":{...,"currentVersion":2},"version":{"version":2,"note":"ci-build-42","isCurrent":true,...}}
```

- 令牌格式 `fdp_<32 位 base64url>`；数据库只保存 `token_hash` 与末 6 位 `token_hint`，列表接口只返回 `hint`，不返回 token 或 hash；管理令牌清单不可用时无法撤销，请按站点归属保存创建时的明文 token。
- 部署走与 `/v1/sites/<siteId>/versions` 相同的上传限流、配额、版本创建/清理与审计逻辑，额外带 `via=deploy_token` 与 `deployTokenId`；部署令牌作用域仅限单个站点，不能创建/修改/删除站点或分享。
- 生产公网入口的雷池 WAF 可能拦截二进制上传（参见本节开头提示）；若公网 `/deploy` 对 zip 返回 403，请从集群内调用（或使用 HTML/由内部服务调用）并在验收记录中注明实际路径。

### 一次性发布（平台/内部调用推荐）

上传 zip（或 `Content-Type: text/html` 单文件 HTML）并同时创建分享，返回 `{site, share}`；支持与上传相同的参数，另可带 `ttl_hours` / `label` / `slug` / `title` / `description` / `access_code` / `max_views` / `allow_download` / `max_downloads`；`expires_at` 可设置站点过期时间。

```bash
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/publish?name=erp-demo&spa=1&ttl_hours=72&label=客户预览&slug=erp-demo&owner=tenant-1&project_id=prj-1&task_id=task-1&source=facet" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" \
  -H "Content-Type: application/zip" \
  --data-binary @dist.zip
# 201 {"site":{...},"share":{"id":"sh_...","token":"...","slug":"erp-demo","url":"https://pages.finddatatech.cloud/p/erp-demo/","expiresAt":"..."}}
```

### 创建 / 编辑 / 撤销分享与访问口令

```bash
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/shares" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"ttl_hours":72,"label":"客户预览","slug":"erp-preview","title":"ERP 演示","description":"客户预览页面","access_code":"1234","max_views":100}'
# 201 {"share":{"id":"sh_...","token":"...","slug":"erp-preview","url":"https://pages.finddatatech.cloud/p/erp-preview/","expiresAt":"...","hasAccessCode":true,"viewCount":0,"maxViews":100,"remainingViews":100}}

# v0.12 固定版本预览 + IP/CIDR 白名单（pinned_version 可为当前/历史/草稿版本，null 解除固定）
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/shares" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"label":"客户验收版","pinned_version":2,"allowed_cidrs":["203.0.113.0/24","198.51.100.7"]}'
# 201 {"share":{...,"pinnedVersion":2,"allowedCidrs":["203.0.113.0/24","198.51.100.7/32"]}}

# v0.13 定时生效 + 评审横幅（starts_at 到点前状态 scheduled，公开访问 404；banner_text 注入公开页/404/解锁页）
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/shares" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"label":"评审中","starts_at":"2026-12-30T09:00:00Z","banner_text":"评审版本，请勿外传 · Review only"}'
# 201 {"share":{...,"status":"scheduled","startsAt":"2026-12-30T09:00:00.000Z","bannerText":"评审版本，请勿外传 · Review only"}}

# v0.14 交付包下载（allow_download 开启后自动返回 downloadUrl = <url>download；支持访问口令/白名单/定时/固定版本）
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/shares" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"label":"交付包","pinned_version":2,"allow_download":true}'
# 201 {"share":{...,"allowDownload":true,"downloadCount":0,"maxDownloads":null,"remainingDownloads":null,"url":"https://pages.finddatatech.cloud/p/<slug>/","downloadUrl":"https://pages.finddatatech.cloud/p/<slug>/download"}}

# v0.15 下载次数上限（达到上限后 GET/HEAD 返回 410 download_limit_reached；null 清除；调低立即生效）
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/shares" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"label":"限次交付包","allow_download":true,"max_downloads":5}'
# 201 {"share":{...,"allowDownload":true,"downloadCount":0,"maxDownloads":5,"remainingDownloads":5,...}}
# 公开下载（GET/HEAD；/download 为保留路径；口令分享未解锁先返回 401 解锁页，解锁后 303 回到 /download）
curl -sS -OJ "https://pages.finddatatech.cloud/p/<slug>/download"

# v0.14 分享克隆（复制访问策略；默认标签 <原标签> 副本、保留剩余有效期；可选覆盖 label/slug/ttl_hours）
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/shares/<shareId>/clone" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"label":"副本-渠道A","slug":"erp-copy-a","ttl_hours":48}'

# 续期（从现在重算 ttl_hours）、改标签、改预览 title/description（null 或 "" 清除）、改/清除 slug、更换/清除访问口令、调整/清除访问次数上限
curl -sS -X PATCH "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/shares/<shareId>" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"ttl_hours":168,"label":"客户预览-续期","title":"新标题","description":"新描述","slug":"erp-preview-v2","access_code":"new-code","max_views":50}'

# 批量撤销 / 批量续期 / 批量访问策略（share_ids 1-100 自动去重；renew 必须带 ttl_hours）
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/shares/batch" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"action":"renew","share_ids":["sh_a","sh_b"],"ttl_hours":168}'
# 200 {"action":"renew","total":2,"succeeded":2,"failed":0,"results":[{"shareId":"sh_a","ok":true,"share":{...}},...]}

# v0.12 批量设置固定版本/白名单（allowed_cidrs/pinned_version/starts_at/banner_text/allow_download 至少提供一个；null 清空/解除）
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/shares/batch" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"action":"set_access","share_ids":["sh_a","sh_b"],"pinned_version":2,"allowed_cidrs":["198.51.100.0/24"],"banner_text":"Review only","allow_download":true}'
# 200 {"action":"set_access","total":2,"succeeded":2,"failed":0,"results":[{"shareId":"sh_a","ok":true,"share":{...}},...]}

# v0.12 分享清单 CSV（与 GET /v1/shares 相同过滤；需 shares:read 作用域）
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/shares/export.csv?status=active&q=erp" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -o shares.csv
# text/csv; charset=utf-8；Content-Disposition: attachment; filename="fd-pages-shares-YYYY-MM-DD.csv"
# 表头（v0.15 共 26 列）id,site_id,site_name,owner,project_id,task_id,source,slug,label,title,status,url,created_at,expires_at,revoked_at,view_count,max_views,has_access_code,allowed_cidrs,pinned_version,starts_at,banner_text,allow_download,download_count,max_downloads,remaining_downloads

# 轮换分享 token（旧 token / 旧 Cookie 立即失效；slug 与其它设置保留）
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/shares/<shareId>/rotate-token" \
  -H "Authorization: Bearer $PAGES_API_TOKEN"

curl -sS -X DELETE "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/shares/<shareId>" \
  -H "Authorization: Bearer $PAGES_API_TOKEN"
```

- `access_code` 长度 4–64 字符；服务端只保存 scrypt 哈希，接口返回只暴露 `hasAccessCode` 布尔值，不返回明文或哈希。
- `max_views` 为 1–1,000,000 的整数或 `null`（不限制）；只有实际 HTML 文档 GET 计入 `viewCount`（HEAD/资源不计数），用尽后返回 `410` 访问次数已达上限页；已渲染页面的 CSS/JS/图片等资源仍可加载。调低 `max_views` 到当前 `viewCount` 以下会立即生效。
- 已撤销的分享 `PATCH` 返回 `409 share_revoked`。
- 分享预览字段 `title`（≤120 字符）与 `description`（≤300 字符）会随公开 HTML 注入 `<meta name="description">`、`og:title`、`og:description`、`og:url`、`og:type`；`null` 或空串清除；超长/非字符串 400 `invalid_title` / `invalid_description`。
- 轮换 token：`POST /v1/sites/<siteId>/shares/<shareId>/rotate-token` 生成新 token 并返回 `{share}`（`url` 优先使用 slug；无 slug 时 URL 变为新 token）；旧 token 访问立即 404，旧解锁 Cookie 因 HMAC 绑定 token 立即失效；slug/标签/口令/次数上限/到期时间保持不变；已撤销分享 409 `share_revoked`，不存在 404 `share_not_found`；审计 `share.rotate_token` 不记录 token 值。
- `slug`：3–48 位 `[a-z0-9-]`，首尾必须是字母或数字；非法 `400 invalid_slug`，与其他分享的 slug 或 token 冲突 `409 slug_taken`。公开页、解锁/锁定、Range、举报与下架都同时支持 `/p/<slug>` 和 `/p/<token>`；举报/下架定位支持 token 或 slug；修改/清除 slug 后旧 slug 立即 404。
- 定时分享与评审横幅（v0.13）：分享响应包含 `startsAt`（ISO 或 `null`）、`bannerText`（字符串，空串表示无横幅）与派生 `status`（`active`/`scheduled`/`expired`/`revoked`）；`status=scheduled` 仅表示未撤销、未过期且尚未到 `starts_at`；`GET /v1/shares`、CSV 与 CLI `shares --status scheduled` 均可过滤。`banner_text` 最多 200 字符，公开 HTML（含固定版本页、自定义 404）与解锁页均注入顶部横幅且文本转义；非 HTML 静态资源不注入。
- 交付包下载（v0.14/v0.15）：分享响应含 `allowDownload`、`downloadCount`、`maxDownloads`、`remainingDownloads`，开启且在有效期内时含 `downloadUrl`（`<url>download`）；达成 `max_downloads` 后下载端返回 410 `download_limit_reached`（HEAD 返回 410 空响应体），调低到已下载次数以下立即生效、清除立即恢复，页面与静态资源访问不受影响；每天成功下载写入 `pages_share_daily_downloads` 并汇总进 `/v1/analytics/overview` 与 CSV；`GET/HEAD /p/<ident>/download`（保留路径，优先于站点静态文件与规则）仅在 `allow_download=true` 时返回 ZIP（固定版本分享打包 `pinned_version` 目录，否则当前版本目录），`allow_download=false` 返回 403 `download_disabled`；下载请求不执行站点重定向/自定义响应头、不计入 `viewCount` 与 `max_views`，GET 成功后 `downloadCount + 1`（HEAD 不计数）；访问口令分享未解锁时返回 401 解锁页并带隐藏 `next=download`，表单或 JSON 解锁提交 `next:"download"` 后重定向到 `/p/<ident>/download`；`/v1/stats.shares.downloads` 与 `/metrics` 的 `fd_pages_share_downloads_total` 为全站下载总数；分享 CSV 第 23/24 列为 `allow_download,download_count`，v0.15 追加第 25/26 列 `max_downloads,remaining_downloads`。
- 分享克隆（v0.14）：`POST /v1/sites/<siteId>/shares/<shareId>/clone` 复制源分享策略并生成新 id/token，计数清零；默认标签 `<原标签> 副本`、无 slug、到期时间保留源分享剩余时长（源已过期或永不过期取默认 TTL，源 `starts_at` 在未来时至少覆盖 `starts_at` 之后）；可选覆盖 `label`/`slug`/`ttl_hours`；错误码 `share_not_found` / `site_not_found` / `share_revoked` (409) / `version_not_found` / `slug_taken` (409) / `invalid_label` / `invalid_slug` / `invalid_ttl` / `starts_at_after_expiry`；审计 `share.clone`（含 `sourceShareId`），`share.created` Webhook payload 含 `clonedFrom`。
- 固定版本与访问策略（v0.12）：分享响应包含 `pinnedVersion`（`number|null`）与 `allowedCidrs`（规范化后的 `string[]`）；`pinned_version` 也可写作 `version`，传 `null`/`""`/`"none"` 解除固定；不存在的版本 404 `version_not_found`，非法值 400 `invalid_pinned_version`；删除被有效分享固定的版本返回 409 `version_pinned_by_share`。白名单默认最多 20 条（`PAGES_MAX_ALLOWED_CIDRS`），支持 IPv4/IPv6 单地址与 CIDR，裸 IP 规范化为 `/32` 或 `/128`，IPv4-mapped IPv6 CIDR 归并为 IPv4；非法 400 `invalid_allowed_cidrs`、超限 400 `too_many_allowed_cidrs`。未命中的公开请求（含页面、静态资源、SPA 回退、404、QR SVG/PNG）返回 HTML 403 且 `Cache-Control: no-store`，JSON 解锁返回 403 `ip_not_allowed`；白名单校验先于口令/Cookie 校验。
- 批量操作 `POST /v1/shares/batch`：`action=revoke|renew|set_access`；`renew` 缺少或非法 `ttl_hours` 返回 `400 invalid_ttl`，若分享已有未来 `starts_at` 且不早于新到期时间则逐项返回 `starts_at_after_expiry`；`set_access` 至少需要 `allowed_cidrs`、`pinned_version`、`starts_at`、`banner_text`、`allow_download`、`max_downloads` 之一否则 400 `empty_update`；`max_downloads` 支持整数或 `null` 清除，非法 400 `invalid_max_downloads`，且校验在逐项执行前完成；逐项错误码 `share_not_found` / `already_revoked` / `share_revoked` / `version_not_found` / `starts_at_after_expiry`，单条失败不影响其他项；每项记 `share.revoke`/`share.update`（`batch:true`）并记汇总审计 `shares.batch`。
- 受保护分享的公开访问：`GET/HEAD /p/<token>/...`（或 `/p/<slug>/...`）未解锁返回 `401` 解锁页；`POST /p/<token>/unlock` 提交 `code` 表单字段（或 `Content-Type: application/json` 提交 `{"code":"..."}`，成功返回 `200 {"ok":true,"unlocked":true,"share":{...}}`），校验通过后下发 `fd_pages_unlock` Cookie（`HttpOnly`、`SameSite=Lax`、`Path=/p/<token>` 或 `/p/<slug>`，HTTPS 时带 `Secure`，Cookie 绑定当前分享与口令哈希，更换口令后旧 Cookie 立即失效）；解锁尝试按 IP 限流返回 `429`。`POST /p/<token>/lock` 清除该 Cookie（JSON 返回 `{"ok":true,"locked":true}`，表单返回 303）。
- 全局分享列表：`GET /v1/shares?q=&status=active|scheduled|expired|revoked|all&site_id=&owner=&project_id=&task_id=&source=&limit=50&offset=0`，返回 `{shares,total,limit,offset}`，每条含 `slug` 与站点摘要 `site`；`q` 对 label / slug / id / token / 站点名 / owner / project / task / source 做大小写不敏感子串匹配（SQL LIKE 特殊字符已转义）。

### 查看、配额与 GC

```bash
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/sites?q=erp&sort=name&limit=20&offset=0" -H "Authorization: Bearer $PAGES_API_TOKEN"
# 支持 q（名称/ID/owner/project/task/source 大小写不敏感子串）、sort=created|name|bytes|files、limit/offset（返回 total/limit/offset/sort/q）
# 以及来源过滤：?owner=tenant-1&project_id=prj-1&task_id=task-1&source=wanxing
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>" -H "Authorization: Bearer $PAGES_API_TOKEN"
curl -sS -X DELETE "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>" -H "Authorization: Bearer $PAGES_API_TOKEN"

# 站点数/字节/版本数/今日访问、配额、活跃分享数、分享下载总数、待处理举报数与 GC 配置
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/stats" -H "Authorization: Bearer $PAGES_API_TOKEN"

# 按日访问统计（days 1-90，默认 7；按 UTC 日期补零；可选 site_id 过滤）
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/analytics/views?days=7&site_id=<siteId>" -H "Authorization: Bearer $PAGES_API_TOKEN"

# 站点/分享访问排行（days 1-90，limit 1-100 默认 20）
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/analytics/sites?days=7&limit=20" -H "Authorization: Bearer $PAGES_API_TOKEN"
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/analytics/shares?days=7&limit=20&site_id=<siteId>" -H "Authorization: Bearer $PAGES_API_TOKEN"

# 全局分享查询（status=active|expired|revoked|all；可按 site_id/owner/project_id/task_id/source 过滤；limit 1-200 默认 50，offset>=0）
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/shares?status=active&owner=tenant-1&limit=50&offset=0" \
  -H "Authorization: Bearer $PAGES_API_TOKEN"

# 审计查询（limit 1-500 默认 100；可按 action/subject_id/时间范围过滤，from/to 支持 ISO 或 YYYY-MM-DD，offset 分页并返回 total）
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/audit?limit=50&offset=0&from=2026-12-01&to=2026-12-31&action=site.version.activate&subject_id=<siteId>" \
  -H "Authorization: Bearer $PAGES_API_TOKEN"
# 200 {"events":[...],"total":N,"limit":50,"offset":0,"from":"2026-12-01T00:00:00.000Z","to":"2026-12-31T23:59:59.999Z"}

# 审计 CSV 同样支持 from/to/offset，并返回 X-Total-Count
curl -sS -D - "http://fd-pages.fd-prod.svc.cluster.local/v1/audit/export?format=csv&from=2026-12-01&to=2026-12-31&offset=0" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -o audit.csv

# 公开只读 Prometheus 指标（sites/bytes/versions/shares/share_downloads/reports/viewsToday/uptime/gc）
curl -sS "https://pages.finddatatech.cloud/metrics"

# 能力元数据（需 Bearer）：name/version/publicBaseUrl/capabilities/limits
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/meta" -H "Authorization: Bearer $PAGES_API_TOKEN"

# 手动触发一次 GC（周期任务由 PAGES_GC_INTERVAL_MS 控制，默认每小时）
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/gc" -H "Authorization: Bearer $PAGES_API_TOKEN"
```

删除站点会级联删除其分享并移除磁盘文件。GC 的语义：

1. 删除 `expires_at < now - PAGES_SHARE_RETENTION_HOURS` 或 `revoked_at < now - PAGES_SHARE_RETENTION_HOURS` 的分享记录；
2. 删除站点过期时间早于 `now - PAGES_EXPIRED_SITE_RETENTION_HOURS` 的过期站点（DB 行 + `sites/<id>` 目录），记审计 `gc.site.expire`；
3. 删除创建时间早于 `now - PAGES_ORPHAN_SITE_RETENTION_HOURS` 且已经没有任何分享记录的站点（DB 行 + `sites/<id>` 目录），记审计 `gc.site.delete`；
4. 清理 `tmp/` 中修改时间早于 `now - PAGES_TMP_RETENTION_HOURS` 的残留上传文件。
5. 清理日期早于 `今天 - PAGES_ANALYTICS_RETENTION_DAYS`（默认 90 天）的路径/来源/匿名访客流量明细，记审计 `gc.analytics` 并计入 `analyticsRowsDeleted`。
6. 清理创建时间早于 `now - PAGES_WEBHOOK_DELIVERY_RETENTION_DAYS`（默认 30 天）的已结束 Webhook 投递记录（不清理 pending），记审计 `gc.webhooks` 并计入 `webhookDeliveriesDeleted`。

### 站点标签、事件 Webhook、审计导出与管理控制台（v0.9）

```bash
# 站点标签：上传/发布带 tags=a,b；PATCH 接受 tags 数组或逗号字符串；?tag= 过滤列表
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites?name=erp&tags=erp,preview" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/zip" --data-binary @site.zip
curl -sS -X PATCH "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" -d '{"tags":["店铺","erp"]}'
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/sites?tag=erp" -H "Authorization: Bearer $PAGES_API_TOKEN"

# 事件 Webhook（secret 只在创建/轮换时返回一次；列表仅返回 secretHint）
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/webhooks" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"url":"https://example.com/hook","description":"通知","events":["site.created","share.created"]}'
# 201 {"webhook":{...,"secretHint":"ab12"},"secret":"whsec_..."}
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/webhooks/<id>/deliveries?limit=50" -H "Authorization: Bearer $PAGES_API_TOKEN"
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/webhooks/<id>/test" -H "Authorization: Bearer $PAGES_API_TOKEN"
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/webhooks/<id>/rotate-secret" -H "Authorization: Bearer $PAGES_API_TOKEN"
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/webhooks/<id>/deliveries/<deliveryId>/retry" -H "Authorization: Bearer $PAGES_API_TOKEN"

# 审计 CSV 导出（limit 默认 5000，最大 10000）
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/audit/export?format=csv&action=site.create&limit=1000" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -o fd-pages-audit.csv

# 管理控制台（公开壳，无业务数据；浏览器打开后输入管理员 Bearer Token）
open "https://pages.finddatatech.cloud/admin"
```

- Webhook 重试：失败按 `PAGES_WEBHOOK_RETRY_BASE_MS * 2^(attempt-1)`（上限 1 小时）退避，超过 `PAGES_WEBHOOK_MAX_ATTEMPTS` 后置 `failed`；Webhook 被禁用/删除时将待处理投递标记 `failed`（禁用不计 attempt），已成功投递不可重试（409 `delivery_already_succeeded`）；禁用状态测试返回 409 `webhook_disabled`；审计记录 `webhook.create/update/delete/test/rotate_secret/delivery.retry`（不含 secret）。
- `/admin` 页面响应 `Cache-Control: no-store`，CSP 为 `default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'`；Token 仅保存在浏览器 `sessionStorage`。

### 作用域 API 令牌、Owner 配额与站点清单导出（v0.10）

```bash
# 管理 API 令牌（需根令牌或 admin 作用域；token 明文只在创建/轮换响应出现一次）
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/tokens" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"facet-publisher","scopes":["sites:write","shares:write"],"ttl_hours":720}'
# 201 {"token":{"id":"tok_...","name":"facet-publisher","hint":"...","scopes":["sites:write","shares:write"],"active":true,"expiresAt":"...","lastUsedAt":null,"revokedAt":null,"token":"fda_..."}}
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/tokens" -H "Authorization: Bearer $PAGES_API_TOKEN"
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/tokens/<tokenId>/rotate" -H "Authorization: Bearer $PAGES_API_TOKEN"
curl -sS -X DELETE "http://fd-pages.fd-prod.svc.cluster.local/v1/tokens/<tokenId>" -H "Authorization: Bearer $PAGES_API_TOKEN"
# 作用域令牌调用：只读令牌不能写，403 forbidden；无效/过期/已撤销 401 unauthorized
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/sites" -H "Authorization: Bearer fda_..."

# Owner 配额（需 admin 作用域；字段可传整数或 null，省略字段保留原值）
curl -sS -X PUT "http://fd-pages.fd-prod.svc.cluster.local/v1/quotas/tenant-1" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"max_sites":20,"max_total_bytes":524288000,"max_shares":50}'
# 200 {"quota":{"owner":"tenant-1","maxSites":20,"maxTotalBytes":524288000,"maxShares":50,"updatedAt":"..."},"usage":{"sites":0,"bytes":0,"shares":0,"activeShares":0}}
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/quotas" -H "Authorization: Bearer $PAGES_API_TOKEN"
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/quotas/tenant-1" -H "Authorization: Bearer $PAGES_API_TOKEN"
curl -sS -X DELETE "http://fd-pages.fd-prod.svc.cluster.local/v1/quotas/tenant-1" -H "Authorization: Bearer $PAGES_API_TOKEN"
# 清除单项限制：PUT {"max_sites":null}（其余字段保留）

# 站点清单 CSV：支持 q/tag/owner/project_id/task_id/source/sort，字段 RFC4180 转义
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/export.csv?owner=tenant-1&tag=erp&sort=name" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -o fd-pages-sites.csv
```

- **作用域映射**（`src/api-tokens.js` 集中定义）：`/v1/meta`、`/v1/stats` 任意有效令牌可读；`/v1/tokens*`、`/v1/quotas*`、`/v1/gc` 与未知管理路由需 `admin`；站点读/写（列表、预检、详情、版本列表/激活/删除、导出、diff、创建/更新/删除/克隆、批量、部署令牌管理）分别需 `sites:read`/`sites:write`；分享读/写（全局分享、站点分享创建/修改/撤销/轮换、分享批量操作）分别需 `shares:read`/`shares:write`（`/v1/publish` 同时需 `sites:write` 与 `shares:write`）；流量分析、审计、举报处置、Webhook 分别需 `analytics:read`、`audit:read`、`reports:manage`、`webhooks:manage`。
- **Owner 配额执行点**：上传新站点、上传新版本/部署令牌部署、一次性发布 `POST /v1/publish`、克隆站点、创建分享、`PATCH /v1/sites/<id>` 修改 `owner` 均会校验目标 owner 的站点数/存储字节/有效分享数；有效分享数仅统计未撤销且未过期分享，撤销/过期后释放额度；`owner` 为空跳过 owner 配额。`usage.bytes` 统计该 owner 活跃站点全部保留版本（含 legacy 站点）的体积之和。
- **CSV 列**（v0.11 共 17 列）：`id,name,owner,project_id,task_id,source,tags,created_at,expires_at,expired,current_version,bytes,files,versions,shares,active_shares,suspended`；`tags` 以 `;` 连接，`expired`/`suspended` 为 `true|false`，`versions`/`shares`/`active_shares` 为站点的版本数、总分享数、当前有效分享数。
- **管理控制台**：`/admin` 的「API 令牌」面板可创建/轮换/撤销令牌（明文仅显示一次），「Owner 配额」面板展示配额与实时用量并支持载入编辑/保存/清除，站点面板的「导出 CSV」按当前筛选条件下载清单。

### 站点暂停、草稿版本、内容清单与版本克隆（v0.11）

```bash
# 暂停/恢复站点（可带原因；幂等；暂停后公开页面/解锁/QR 返回 410，部署令牌部署 410，新建部署令牌/克隆 409）
curl -sS -X PATCH "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"suspended":true,"suspend_reason":"内容复核中"}'
curl -sS -X PATCH "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"suspended":false}'
# 单独更新暂停原因（仅已暂停站点）
curl -sS -X PATCH "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"suspend_reason":"复核完成前保持暂停"}'

# 批量暂停/恢复与状态筛选
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/batch" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"action":"suspend","site_ids":["sit_a","sit_b"],"reason":"批量复核"}'
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/batch" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"action":"resume","site_ids":["sit_a","sit_b"]}'
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/sites?suspended=1" -H "Authorization: Bearer $PAGES_API_TOKEN"
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/export.csv?suspended=1" -H "Authorization: Bearer $PAGES_API_TOKEN"

# 站点内容清单（默认当前版本，可指定任意版本；sites:read 可读）
curl -sS "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/manifest?version=2" \
  -H "Authorization: Bearer $PAGES_API_TOKEN"
# 200 {"manifestVersion":1,"siteId":"sit_...","version":2,"currentVersion":3,"suspended":false,"digest":"<64位hex>","fileCount":2,"totalBytes":1234,"files":[{"path":"index.html","size":...,"sha256":"..."}]}

# 克隆指定版本（历史/草稿版本均可）
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/sites/<siteId>/clone?version=1" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"v1 副本"}'
```

- 暂停状态保存在 `pages_sites.suspended_at` / `suspend_reason`（不改写既有 `status` 字段；列表、配额统计与存储保留不变）；`serializeSite` 返回 `suspended` / `suspendedAt` / `suspendReason`；`/v1/sites?x` 与 CSV 的 `suspended` 过滤非法值 400 `invalid_suspended`。
- 草稿版本文件存放在正常版本目录 `sites/<id>/versions/v<N>/`，因此可被 `diff`、`export?version=N`、`manifest?version=N` 与指定版本 `clone` 直接使用；`spa` 随版本记录持久化（旧版本该列为 `null`，激活时仅当非空才更新站点 `spa`）。
- 清单 `digest` 计算规则：把 `files` 按 `path` 字典序排列后，对每条 `${sha256}  ${path}\n` 依次做 SHA-256。
- 固定版本与白名单状态保存在 `pages_shares.pinned_version`（可空整数）与 `pages_shares.allowed_cidrs`（`TEXT[] NOT NULL DEFAULT '{}'`），`serializeShare` 统一返回 `pinnedVersion` 与 `allowedCidrs`；版本裁剪 `pruneSiteVersions` 与 `DELETE /v1/sites/<id>/versions/<n>` 均保护有效分享固定的版本。
- Webhook 事件现为 12 类：`site.created` / `site.deleted` / `site.version.created` / `site.version.activated` / `site.suspended` / `site.resumed` / `share.created` / `share.updated` / `share.revoked` / `report.created` / `report.takedown` / `webhook.test`。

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

# 一键处置：scope=share 撤销关联分享（默认）；scope=suspend 可逆暂停关联站点；scope=site 删除站点与文件
curl -sS -X POST "http://fd-pages.fd-prod.svc.cluster.local/v1/reports/<reportId>/takedown" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"scope":"suspend"}'
# scope=share 重复调用幂等（target.alreadyRevoked=true）；scope=suspend 重复调用幂等（target.alreadySuspended=true），站点可后续 PATCH suspended=false 恢复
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
  slug: 'erp-demo', // 可选：自定义短路径别名
  accessCode: '1234', // 可选：设置访问口令
  maxViews: 100, // 可选：HTML 文档最大访问次数
  owner: 'tenant-1',
  projectId: 'prj-1',
  taskId: 'task-1',
  source: 'wanxing',
});
console.log(share.url); // https://pages.finddatatech.cloud/p/erp-demo/（未设 slug 时为 /p/<token>/）

// v0.6 新增/扩展：publishHtml(html, opts) / uploadHtmlSite(html, opts) / uploadHtmlVersion(siteId, html, {note,spa})
// readModify / cloneSite(siteId,{name}) / rotateShareToken(siteId,shareId)
// listSites({owner,projectId,taskId,source,q,sort,limit,offset})
// v0.7 新增/扩展：createDeployToken(siteId,{label,ttlHours}) / listDeployTokens(siteId) / revokeDeployToken(siteId,tokenId)
// deployZip(token, zip, {note,spa}) / deployHtml(token, html, {note,spa})（不需要管理 Bearer）
// batchSites({action,siteIds,expiresAt})；updateSite 支持 {expiresAt}；createShare/updateShare 支持 {title,description}；
// publish/publishHtml/uploadSite/uploadHtmlSite 支持 {title,description,expiresAt}
// v0.8 新增/扩展：preflightZip(zip,{strict}) / preflightHtml(html,{strict})（不创建站点）
// diffVersions(siteId,{from,to}) / getAnalyticsOverview({days,siteId,shareId,limit})
// exportAnalyticsCsv({days,siteId,shareId,limit})；updateSite 支持 {redirects,headers}
// v0.9 新增/扩展：verifyWebhookSignature(secret,timestamp,rawBody,signature) / exportAuditCsv({limit,action,subjectId})
// listWebhooks() / createWebhook({url,description,events,enabled,secret}) / getWebhook(id) / updateWebhook(id,{url,description,events,enabled})
// deleteWebhook(id) / rotateWebhookSecret(id) / testWebhook(id) / listWebhookDeliveries(id,{limit}) / retryWebhookDelivery(id,deliveryId)
// listSites 支持 {tag}；publish/uploadSite/updateSite/batchSites 支持 {tags}；batchSites 支持 {action:'set_tags',tags}
// v0.14 新增/扩展：cloneShare(siteId,shareId,{label,slug,ttlHours})；createShare/updateShare/batchShares 支持 {allowDownload}
// （batchShares 同时支持 bannerText；allowDownload 映射到 allow_download，开启后分享返回 downloadUrl）
// v0.15 新增/扩展：scheduleVersion(siteId,version,activateAt) / cancelScheduledVersion(siteId) / rotateDeployToken(siteId,tokenId)
// createShare/updateShare/batchShares/cloneShare 支持 {maxDownloads}；deployHtml/deployZip 支持 {activate:false}（草稿部署）
// 其他方法：uploadSite / updateSite / uploadVersion / listVersions
// / activateVersion / deleteVersion / createShare / updateShare / revokeShare
// / deleteSite / getSite / getDailyViews / listAudit
// / getSiteAnalytics / getShareAnalytics / listShares({q,...}) / batchShares({action,shareIds,ttlHours})
// / exportSite(siteId,{version}) / meta()
// / listReports / getReport / updateReport / takedownReport / stats / runGc
```

### 命令行工具（CLI）

`bin/fd-pages.js` 使用同一套零依赖 SDK，安装/直接调用均可；通过环境变量 `FD_PAGES_URL`（默认集群内 Service）、`PAGES_API_TOKEN`（或 `FD_PAGES_TOKEN`）、`FD_PAGES_PUBLIC_URL`（默认 `https://pages.finddatatech.cloud`）配置。

```bash
# 发布目录 / zip / 单文件 HTML（目录会自动打成存储型 zip）
node bin/fd-pages.js publish ./dist --name erp-demo --slug erp-demo --ttl-hours 72 --owner tenant-1 --json
node bin/fd-pages.js publish ./index.html --name one-pager
node bin/fd-pages.js publish ./site.zip --name site --spa --access-code 1234 --max-views 100

node bin/fd-pages.js sites --q erp --sort name --limit 20 --json
node bin/fd-pages.js shares --q erp-demo --status active --json
node bin/fd-pages.js share create <siteId> --pinned-version 2 --allowed-cidrs 203.0.113.0/24,198.51.100.7 --label "验收预览" --json
node bin/fd-pages.js share update <siteId> <shareId> --pinned-version 2 --allowed-cidrs none --json
node bin/fd-pages.js share update <siteId> <shareId> --version none --json
node bin/fd-pages.js share create <siteId> --label "交付包" --pinned-version 2 --allow-download on --banner-text "Review only" --json
node bin/fd-pages.js share update <siteId> <shareId> --allow-download off --json
# v0.15：下载上限、版本定时发布、部署令牌轮换与草稿部署
node bin/fd-pages.js share create <siteId> --label "限次包" --allow-download on --max-downloads 5 --json
node bin/fd-pages.js share update <siteId> <shareId> --max-downloads 2 --json
node bin/fd-pages.js share update <siteId> <shareId> --max-downloads none --json
node bin/fd-pages.js version schedule <siteId> 2 2026-12-30T09:00:00Z --json
node bin/fd-pages.js version unschedule <siteId> --json
node bin/fd-pages.js deploy-token rotate <siteId> <tokenId> --json
node bin/fd-pages.js deploy <token> ./dist --no-activate --json
node bin/fd-pages.js share clone <siteId> <shareId> --label "渠道副本" --slug erp-copy --ttl-hours 48 --json
node bin/fd-pages.js shares --status active --csv --out shares.csv
node bin/fd-pages.js rotate <siteId> <shareId>
node bin/fd-pages.js clone <siteId> --name "副本" --version 2 --json
node bin/fd-pages.js suspend <siteId> --reason "内容复核" --json
node bin/fd-pages.js resume <siteId> --json
node bin/fd-pages.js version upload <siteId> ./dist --note draft --no-activate --json
node bin/fd-pages.js manifest <siteId> --version 2 --json
node bin/fd-pages.js sites --suspended --json
node bin/fd-pages.js sites --active --json
node bin/fd-pages.js export <siteId> out.zip --version 1
node bin/fd-pages.js qr <token|slug> --size 240 --out qr.svg
node bin/fd-pages.js qr <token|slug> --format png --out qr.png
node bin/fd-pages.js update <siteId> --expires-at 2027-01-31T00:00:00Z --no-spa
node bin/fd-pages.js deploy-token create <siteId> --label ci --ttl-hours 168 --json
node bin/fd-pages.js deploy-token list <siteId>
node bin/fd-pages.js deploy-token revoke <siteId> <tokenId>
node bin/fd-pages.js deploy <token> ./dist --note build-42 --spa
node bin/fd-pages.js preflight ./dist --strict --json
node bin/fd-pages.js update <siteId> --redirects-file redirects.json --headers-file headers.json
node bin/fd-pages.js diff <siteId> 1 2
node bin/fd-pages.js analytics --days 7 --site <siteId> --limit 10
node bin/fd-pages.js analytics --days 7 --csv --out analytics.csv
node bin/fd-pages.js publish ./dist --name erp-demo --tags erp,preview
node bin/fd-pages.js sites --tag erp
node bin/fd-pages.js update <siteId> --tags erp,shop
node bin/fd-pages.js update <siteId> --clear-tags
node bin/fd-pages.js audit --action site.create --limit 100 --csv --out audit.csv
node bin/fd-pages.js webhook create --url https://example.com/hook --events site.created,share.created --description 通知 --json
node bin/fd-pages.js webhook list
node bin/fd-pages.js webhook test <webhookId>
node bin/fd-pages.js webhook deliveries <webhookId> --limit 20
node bin/fd-pages.js webhook retry <webhookId> <deliveryId>
node bin/fd-pages.js webhook rotate-secret <webhookId>
node bin/fd-pages.js webhook update <webhookId> --disable
node bin/fd-pages.js webhook delete <webhookId>
node bin/fd-pages.js sites --owner tenant-1 --csv --out sites.csv
node bin/fd-pages.js tokens create ci-reader --scopes sites:read --ttl-hours 24 --json
node bin/fd-pages.js tokens list
node bin/fd-pages.js tokens rotate <tokenId>
node bin/fd-pages.js tokens revoke <tokenId>
node bin/fd-pages.js quotas set tenant-1 --max-sites 20 --max-bytes 524288000 --max-shares 50 --json
node bin/fd-pages.js quotas get tenant-1
node bin/fd-pages.js quotas list
node bin/fd-pages.js quotas delete tenant-1
node bin/fd-pages.js revoke <siteId> <shareId>
node bin/fd-pages.js delete <siteId>
node bin/fd-pages.js meta
```

### 其他公开端点

- `GET /healthz`、`GET /readyz`：服务与数据库健康检查
- `GET /`：服务说明页（noindex）
- `GET /robots.txt`：`Disallow: /`
- `GET /metrics`：公开只读 Prometheus 文本指标（不暴露 token 或站点内容）
- `GET /p/<token>/...` 或 `GET /p/<slug>/...`：分享页面（HTML 会注入「AI 辅助创建 · 举报」标识；支持 `/about` → `about.html` / `about/index.html`；站点含 `404.html` 时作为自定义 404；受口令保护时未解锁返回 401 解锁页；超过 `max_views` 返回 410 上限页；非 HTML/CSS 静态文件支持单段 `Range` 请求）
- `POST /p/<token>/unlock` 或 `POST /p/<slug>/unlock`：提交 `application/x-www-form-urlencoded` 的 `code` 解锁受保护分享；`Content-Type: application/json` 时返回 JSON
- `POST /p/<token>/lock` 或 `POST /p/<slug>/lock`：清除当前分享的解锁 Cookie
- `GET/HEAD /p/<token>/qr.svg` 或 `GET/HEAD /p/<slug>/qr.svg?size=240`：返回该分享链接的 SVG 二维码（编码规范 slug 链接；`size` 96–1024；已撤销/过期/站点过期 404；受口令保护分享不要求先解锁）
- `GET/HEAD /p/<token>/qr.png` 或 `GET/HEAD /p/<slug>/qr.png?size=240`：返回该分享链接的 PNG 二维码（`image/png`，`Content-Disposition: inline; filename="<slug|shareId>-qr.png"`，`Cache-Control: no-store`；其余规则同 SVG）
- `POST /deploy/<token>`：站点部署令牌公开部署入口（见“站点部署令牌”章节）

## 本地开发

```bash
npm ci
npm test                      # 98 tests：95 pass + 3 skip（MemoryStore + HTTP 全链路 + CLI；PG 集成测试需 TEST_DATABASE_URL）
# 可选：真实 PG 的 PgStore 集成测试 + 旧表结构迁移测试（会 DROP 目标库里的 pages_* 表）
TEST_DATABASE_URL=postgresql://fd_pages:<pwd>@127.0.0.1:15432/fd_pages_test node --test test/pg-store.test.js
```

- v0.16.0 本地验证：`npm test` 98 tests（95 pass + 3 skip，0 fail；含新增 `test/iteration16.test.js` 6 项：自定义域名规范化/保留后缀/每站上限/TXT 验证与未验证 409、Host 路由（SPA、根相对重定向、自定义 404、ETag/Range/HEAD、非 GET/HEAD 405、暂停 410）、自定义域名下的 `allow_index`/robots 与平台分享强制 noindex、内容安全扫描（危险扩展名/外部密码表单/混淆脚本/钱包助记词组合、block 422、warn 标记、rescan）、owner 作用域令牌（whoami/全局端点 403/跨 owner 404-403/analytics 必须带 site_id）、base64 上传解码与非法/超限校验、Git 部署（github/gitee archive、subdir/spa/activate/note、错误码与内容阻断）、SDK/CLI 全链路）；真实 PG 的 `PgStore` 对 v0.16 新表 `pages_site_domains`、`pages_api_tokens.owner` 与 `pages_sites.allow_index/scan_status/scan_findings` 的旧库原地迁移、域名 CRUD/验证、扫描字段与 owner 令牌均通过（临时库 `fd_pages_test` 3 pass，用完已删除）；本轮所有基础设施边界与后续方案见 `docs/CUSTOM_DOMAINS.md`、`docs/STABILITY.md`、`docs/RUNTIME_BOUNDARY.md`。

v0.13.0 本地验证：`npm test` 80 pass + 1 skip（新增 `test/iteration13.test.js` 5 项：横幅注入/转义与站点过滤 helper 单测；定时分享 `starts_at` 公开访问/解锁/QR 404 且不计数、状态筛选与 CSV 22 列、校验与清除、固定版本、`unlock` 页与自定义 404 横幅、batch `set_access`/`renew` 定时校验；Webhook `site_ids` 过滤/更新/清空/`webhook.test` 绕过/校验；站点 `max_versions` 立即裁剪、pinned 与 scheduled 分享版本保护、继承全局与 `clone` 复制；审计 `from`/`to`/`offset`/`total`、CSV `X-Total-Count`、管理台控件与脚本语法、`/metrics` uptime 递增；`test/cli.test.js` 新增 v0.13 CLI 测试覆盖定时/横幅分享、`--max-versions`、`audit --from/--to/--offset` 与 `webhook --site-ids`）；真实 PG 的 `PgStore` 对 v0.13 新列 `pages_shares.starts_at/banner_text`、`pages_sites.max_versions`、`pages_webhooks.site_ids`、`listAllShares` 的 `scheduled` 过滤、`listAudit/countAudit` 范围分页及旧表原地迁移均通过（临时库 `fd_pages_test` 用完已删除），`test/pg-store.test.js` 单跑在设置 `TEST_DATABASE_URL` 时为 1 pass。

v0.12.0 本地验证：`npm test` 74 pass + 1 skip（含新增 `test/iteration12.test.js` 4 项：access policy 纯函数对 IPv4/IPv6/裸 IP/映射地址/非法输入与 20 条上限的解析匹配；固定版本分享读取历史/草稿版本及版本级 SPA、解除固定、删除被固定版本 409 与保留裁剪、固定缺失版本时页面 410 与解锁 410；IP/CIDR 白名单公开页面/静态资源/SPA/404/QR 403 与解锁 JSON/表单 403、Cookie 不能绕过白名单、`X-Forwarded-For` 与映射地址匹配；batch `set_access` 成功/缺失/已撤销/版本不存在/仅清空字段与审计 Webhook `share.updated`、分享 CSV 20 列/筛选/状态/转义/作用域、管理台控件与脚本语法；`test/cli.test.js` 新增 v0.12 CLI 测试覆盖 `share create/update` 新参数、`--version none`、CSV 导出与非法固定版本报错）；真实 PG 的 `PgStore` 对 v0.12 新列 `pages_shares.allowed_cidrs` / `pinned_version` 的创建、更新、清空与重新设置及 `listAllShares` 字段验收通过（临时库 `fd_pages_test` 用完已删除），`test/pg-store.test.js` 单跑在设置 `TEST_DATABASE_URL` 时为 1 pass。

v0.11.0 本地验证：`npm test` 69 pass + 1 skip（含新增 `test/iteration11.test.js` 3 项：清单确定性与版本级输出/嵌套排序/SDK/作用域权限；草稿版本 `activate=0` 不切换 currentVersion、SPA 延迟到激活生效、公共页保持旧版、diff/export/audit、指定版本克隆；站点暂停/恢复的公开 410（页面/QR/unlock JSON）、部署/新建部署令牌/克隆阻断、批量暂停恢复、举报 `scope=suspend` 可逆处置、Webhook `site.suspended`/`site.resumed` 事件、CSV `suspended` 列与过滤、管理台控件及脚本语法；`test/cli.test.js` 新增 v0.11 CLI 测试覆盖 `version upload --no-activate`、`manifest`、`suspend/resume`、`sites --suspended/--active`、`clone --version`、`export --version` 解析与版本输出）；真实 PG 的 `PgStore` 对 v0.11 新列/DDL 迁移（`pages_sites.suspended_at/suspend_reason` + 部分索引、`pages_site_versions.spa`）及列表暂停过滤、版本 `spa` 持久化、暂停/恢复更新全部通过（临时库 `fd_pages_test` 用完已删除），`test/pg-store.test.js` 单跑在设置 `TEST_DATABASE_URL` 时为 1 pass。

v0.10.0 本地验证：`npm test` 65 pass + 1 skip（含新增 `test/iteration10.test.js` 5 项：作用域映射/归一化/fail-closed；API 令牌创建/作用域隔离/仅返回一次明文/列表不回显/过期/轮换/撤销/审计无 secret/上限；owner 配额在站点数、存储字节、有效分享数、publish、clone、owner 转移上的强制校验与配额合并/清除/幂等删除；站点 CSV 列/转义/过滤/响应头/SDK/作用域权限/管理台 inline script 语法检查；`test/cli.test.js` 新增 v0.10 CLI 测试覆盖 `sites --csv`、`tokens` 与 `quotas` 子命令）；真实 PG 的 `PgStore` 新增 `pages_api_tokens`/`pages_owner_quotas` 建表、令牌 CRUD/轮换/触摸/撤销、owner 用量汇总（versions+activeShares）与配额 CRUD 全部通过（临时库 `fd_pages_test` 用完已删除）。`test/pg-store.test.js` 单跑在设置 `TEST_DATABASE_URL` 时为 1 pass。

v0.9.0 本地验证：`npm test` 59 pass + 1 skip（含新增 `test/iteration9.test.js` 5 项：站点标签上传/PATCH/过滤/搜索/批量 `set_tags`/clone/校验/SDK；审计 CSV 表头/RFC4180 转义/过滤/SDK/错误码；Webhook CRUD、全生命周期事件、HMAC 验签、投递记录、secret 轮换与删除级联；失败重试/耗尽/手动重试/禁用/配额/GC 清理；`/admin` 页面头/CSP/无 Token 嵌入/meta 31 项 capabilities/stats/新环境变量；`test/cli.test.js` 新增 v0.9 CLI 测试覆盖 tags、audit CSV 与 webhook 子命令及真实本地接收器验签）；真实 PG 的 `PgStore` CRUD、`tags` JSONB 列/GIN 索引与过滤/搜索、v0.2 旧表原地迁移补列、`pages_webhooks`/`pages_webhook_deliveries` 建表级联、CRUD、due 查询、更新、保留期清理与 `listAudit maxLimit` 均通过（临时库 `fd_pages_test` 用完已删除）。`test/pg-store.test.js` 单跑在设置 `TEST_DATABASE_URL` 时为 1 pass。

v0.8.0 本地验证：`npm test` 53 pass + 1 skip（含新增 `test/iteration8.test.js` 5 项：站点重定向/自定义安全头与受保护分享/克隆、preflight 断链/strict/SDK/审计、访问流量 UV/路径/来源/CSV 与 GC 保留期、版本 diff/参数错误、meta/capabilities/limits/环境变量；新增 `test/cli.test.js` 1 项覆盖 CLI preflight、规则文件更新、analytics CSV 与 diff）；真实 PG 的 `PgStore` CRUD、`redirects`/`headers` 新列迁移、三张流量明细表、`recordTraffic`/UV/路径/来源查询与 `deleteAnalyticsBefore` 均通过（临时库 `fd_pages_test` 用完已删除）。`test/pg-store.test.js` 单跑在设置 `TEST_DATABASE_URL` 时为 1 pass。

v0.7.0 本地验证：`npm test` 47 pass + 1 skip（含新增 `test/iteration7.test.js` 5 项：部署令牌创建/列表/撤销与公开 HTML/zip 部署、令牌过期/撤销/审计、站点过期公开隐藏与克隆/GC 清理、站点批量 set/clear/delete 与审计、分享二维码 PNG 与大小校验、分享预览 title/description 注入与转义；新增 `test/cli.test.js` 1 项覆盖 CLI 预览/过期更新/PNG 二维码/部署令牌/令牌部署）；真实 PG 的 `PgStore` CRUD、v0.7 deploy token 表/CRUD/级联、站点 expires_at/listExpiredSites、分享 title/description 及 v0.2 旧表结构 → v0.7 DDL 原地迁移均通过（临时库 `fd_pages_test` 用完已删除）。

v0.6.0 本地验证：`npm test` 41 pass + 1 skip（含新增 `test/iteration6.test.js` 5 项：单文件 HTML 上传/发布/版本/SDK、分享二维码 SVG、token 轮换与旧 Cookie 失效、站点复制当前版本、站点列表 q/排序/分页；新增 `test/cli.test.js` 1 项覆盖 CLI 发布 HTML/目录、列表、轮换、复制、导出、二维码与删除）；真实 PG 的 `PgStore` CRUD、v0.6 站点 q 搜索/转义、分享 token 轮换与 `token_taken` 冲突、站点级联删除及 v0.2 旧表结构 → v0.5 DDL 原地迁移均通过（临时库 `fd_pages_test` 用完已删除）。

v0.5.0 本地验证：`npm test` 35 pass + 1 skip（含新增 `test/iteration5.test.js` 5 项：slug 校验/公开访问/改名/清除与 SDK publish、slug 下的口令+max_views+Range+举报、全局 q 搜索/转义/slug 排行、batch revoke/renew 校验与审计、ZIP 导出各版本/legacy/SDK/meta）；真实 PG 的 `PgStore` CRUD、v0.5 slug 唯一约束/改名/清空、全局 q 搜索与 LIKE 转义、分享排行 slug、站点级联删除及 v0.2 旧表结构 → v0.5 DDL 原地迁移（补 `slug` 列 + 部分唯一索引）均通过（临时库 `fd_pages_test` 用完已删除）。

## 部署

- 镜像：GitHub Actions `image.yml` → `FindDataTechnology/fd-ci` 共享工作流 → `hkccr.ccs.tencentyun.com/finddata-business/fd-pages:sha-<7>` → cheap9 relay → `ccr.ccs.tencentyun.com/finddata-business/fd-pages:sha-<7>`（cheap9 离线时从 cheap1 节点用 `skopeo copy` 手动同步）。
- 部署清单：`fd-infra-deploy/all-services/prod/fd-pages.yaml`（ns `fd-prod`，NodePort 31924，PVC `fd-pages-data`，Secret `fd-pages-env` 在集群内单独维护；`PAGES_ALERT_WEBHOOK_URL` 引用 `mattermost-alert-webhook` 的 `url` 键）。
- 边缘：`pages.finddatatech.cloud` A → 103.236.89.212，雷池 site 31 加域并重签 SAN 证书，cheap1 Caddy 增加 `pages.finddatatech.cloud:8080` → 各节点 `:31924`。
- v0.19.0 稳定性运维（2026-12-30，代码无改动，运维自动化落部署仓）：fd-pages 备份与一键恢复演练已落地并生产实测。cheap3 cron `/etc/cron.d/fd-pages-backup`（真源 `fd-infra-deploy/tools/host/cron.d-cheap3/fd-pages-backup`）每日 04:47 CST 执行 `fd-pages-backup.sh run`：`pg_dump -U fd_pages -d fd_pages -Fc -Z6` + `/data/sites` tar.gz + `manifest.json`（大小/sha256/业务计数/站点文件数），经受限 SA `fd-prod/fd-pages-backup` 与专用 SSH key 上传到 windows-laptop 外部落点 `D:/fd-backups/fd-pages/<UTC-ts>/`（最后上传 manifest，远端 helper `C:\fd-tools\fd-pages-sink.ps1` 双端 size+sha256 核验；远端 KEEP 7、cheap3 staging KEEP 1；不建集群内 backup PVC/卷），失败 POST `[fd-pages]` 到 `fd-prod/mattermost-alert-webhook`；成功后写 `/var/lib/fd-pages-backup.last` 心跳，每日 09:23 `check` 校验心跳新鲜度（≤26h）、远端最新完整包一致与 D: 可用空间。每周日 05:41 `restore-test` 从远端最新完整包恢复临时库 `fd_pages_restore_test` + 临时 Pod `fd-pages-restore-test`（生产镜像 + 改写 DATABASE_URL + hostPath 临时站点目录），校验 manifest sha256、业务计数、站点文件数、`/healthz`、`/readyz` 与公开分享页 `<title>` 内容匹配，报告写 `/var/lib/fd-pages-backup-drill.last` 并留档远端 `drills/`，自动清理临时资源。生产实测：带临时站点（2 版本 + 固定 v1 公开分享）bundle `20261229T221301Z` 备份 `db.dump=80439B`/`sites.tar.gz=364B/2 files` 双端 sha256 通过，恢复演练 `COUNTS_OK`/`files=2`/`healthz=200`/`readyz=200`/`publicShare=200`/`publicShareTitleMatch=true`；清理后最终 bundle `20261229T221713Z` 计数归零 `verify=sha256-ok`、`check OK`；注入心跳过期（`FD_PAGES_BACKUP_MAX_AGE_HOURS=0.000001`）`check` exit 1 且 Mattermost `[fd-pages]` 告警发送成功；Windows 合成夹具验证 `prune -Keep 7` 保留最新 7 完整目录并清理超期完整/不完整目录；测试站点清理后生产 `pages_sites/pages_site_versions/pages_shares/pages_site_domains=0`、`/data/sites` 空、无残留临时 Pod/库/目录。详见 `docs/STABILITY.md` §5 与部署仓 `docs/volume-and-db-backup-restore.md` §6（v0.18 生产可信证书验收仍挂起，未计入本轮完成）。
- 健康检查：`GET /healthz`。
- v0.20.0 可观测性与主动告警生产验收（2026-12-30）：代码提交 `3a0f08d`，GitHub Actions `ci`（52632903847）与 `image`（52632904969）成功，镜像 `sha-3a0f08d`（部署时先确认已回灌 ccr 并以一次性 Pod 验证可拉；同时把 `finddata-business/fd-pages` 补登入 `fd-infra-deploy/tools/relay/repos.conf`，避免后续新 tag 不再回灌），部署仓提交 `8d1ef8c2`；生产 `fd-prod/fd-pages` Pod `fd-pages-85484749d-d4pm5` 1/1 Running 0 重启，公网 `/healthz` 返回 `{"ok":true,"service":"fd-pages","version":"0.20.0"}`，ArgoCD 中 `fd-pages` Deployment/PVC/Service 均 `Synced/Healthy`（应用级 `OutOfSync/Progressing` 由其他无关资源导致）。`/metrics` 实测返回新指标：`fd_pages_http_requests_total{route,status_class}`、`fd_pages_http_request_duration_seconds_{bucket,sum,count}`、`fd_pages_storage_quota_bytes 4294967296`、`fd_pages_data_fs_free_bytes/total_bytes`、`fd_pages_scheduled_activations_pending/overdue`、`fd_pages_webhook_deliveries_pending/failed_recent_24h`、`fd_pages_custom_domains_active 0`（分享 token 未进入指标标签，单测断言）。cheap3 告警脚本 `/usr/local/sbin/fd-pages-alerts.py` sha256 `19092a7e…15ac9`、cron `/etc/cron.d/fd-pages-alerts` sha256 `dd490d45…f4a3f`（每 5 分钟）；dry-run 14 条规则中 12 条 OK、2 条首次基线 UNKNOWN；07:30:01 cron 首次自动触发日志 `evaluated=14 firing=0 unknown=2 delivery_failures=0`；临时状态注入备份心跳缺失实测发出 Mattermost `[fd-pages][告警] 备份心跳异常`，同状态重复运行不重复发送（sent=0），恢复后发出 `[fd-pages][恢复] 备份心跳异常`；证书夹具 60 天 OK、5 天 FIRING，其他规则红/绿判定由本地仿真断言覆盖。详见 `docs/STABILITY.md` §2.1 与部署仓 `docs/fd-pages-observability-alerts.md`。
- v0.16 文档：自定义域名与边缘激活见 `docs/CUSTOM_DOMAINS.md`；全球访问/HA/备份边界见 `docs/STABILITY.md`；动态 ERP/店铺运行时边界见 `docs/RUNTIME_BOUNDARY.md`。
- v0.17.0 本地验证：Tide BDD sprint `sprint-1798558281512` 完成 `pkt-001`/`pkt-002` 实现与串行集成（集成分支 head `254916de`），发布提交 `68ed361` 将版本号升级到 `0.17.0`；`npm test` 120 tests / 117 pass / 3 skip / 0 fail（含新增 `test/domain-activation.test.js` 与 `test/iteration17.test.js`，覆盖域名激活 TXT 门禁、四项公网探测、持久化/幂等/降级与 `site.domain.activated` 一次事件、CLI/管理台，备份 manifest/逐文件 sha256/版本与包级摘要、CLI 离线校验、篡改与非法包拒绝、内容扫描、重名冲突与 `rename=1`、owner 隔离与配额）；真实 PG 专项 `PgStore v0.16` 1 pass（临时库 `fd_pages_v017_verify_1798560979764` 已删除；全量 PG 测试在本地跨午夜时命中既有 `test/pg-store.test.js:283` 日期断言 flake，与本次改动无关）。
- 生产状态（2026-12-30，v0.17.0）：已部署 `fd-prod/fd-pages` v0.17.0（代码 `68ed361`，镜像 `sha-68ed361`，部署仓 gitee/main 与 GitHub origin/main 提交 `357d43df`），`https://pages.finddatatech.cloud/healthz` 返回 `{"ok":true,"service":"fd-pages","version":"0.17.0"}`，`/v1/meta` 返回 `0.17.0`、capabilities 67 项（含 `sites.domain_activation_check`/`sites.backup`/`sites.restore`）、webhookEvents 16 项（含 `site.domain.activated`）、limits 含 `domainCheckTimeoutMs:5000`/`maxBackupBytes:536870912`；GitHub Actions `ci`（52561979689）与 `image`（52561981349）成功，镜像从 hkccr 经 `skopeo` 同步到 ccr；ArgoCD `all-services-prod` 为 `Synced / Healthy`（revision `357d43df`，operationState `Succeeded`，finishedAt `2026-12-29T16:25:14Z`），`fd-pages` Deployment 1/1 Running（Pod `fd-pages-7d4c98ddcd-tv6ns`，镜像 `sha-68ed361`，0 重启）；`PgStore.init()` 已自动应用 v0.17 DDL：`pages_site_domains.tls_status/tls_checked_at/tls_summary`。
- v0.17.0 生产验收（2026-12-30）：管理 API 经集群 port-forward 与公网 `https://pages.finddatatech.cloud` 实测通过：① 公网 `/healthz`、`/v1/meta`（无认证 401 + `WWW-Authenticate: Bearer`，认证 200）返回 `0.17.0`、capabilities 67 项、webhookEvents 16 项与 limits 上述字段齐全；`/admin` 200、`Cache-Control: no-store`、含 v0.17 `激活自检`/`阻塞项`/`最近自检` 文案与控件且无管理员 Token，内联脚本语法通过；② 自定义域名自检：未验证域名调用 `check` 返回 409 `domain_not_verified`，保留后缀返回 400 `reserved_hostname`；对 `check-<suffix>.103.236.89.212.sslip.io`（公网 DNS A 指向平台入口；因无 TXT 控制权，按 v0.16 同类方式在测试窗口模拟 TXT 已验证状态后立即清理）执行真实公网探测，返回 `ok=false`、`tlsStatus=edge_activation_required`、`activated=false`、`dnsA=ok`（records `["103.236.89.212"]`）、`dnsCname=a_record_direct`、`httpsCertificate=certificate_invalid`（实链 `ERR_TLS_CERT_ALTNAME_INVALID`，证书主体 `file.finddatatech.cloud`）、`httpsHost=https_host_unreachable`、blockers `["httpsCertificate","httpsHost"]`；重复自检保持失败并持久化 `tls.blockers/checkedAt`，/v1/domains 与站点详情同步；审计 `site.domain.check` 2 条；已验收 Webhook 订阅 `site.domain.activated` 可创建/查询/删除；完整四项通过→active 与 `site.domain.activated` 仅触发一次/重复自检不发事件/降级再激活由本地确定性测试覆盖（当前生产边缘为单张多 SAN 平台证书且保留 `finddatatech.cloud` 后缀，任意客户域名无法在边缘自动签发证书，见 `docs/CUSTOM_DOMAINS.md`）；③ 备份导出：`GET /v1/sites/<id>/backup` 返回 `application/zip`、`Content-Disposition: attachment; filename="<name>-backup.zip"`、`X-FD-Pages-Backup-Digest` 与 manifest 一致（摘要 `8eb2709d...b34b75`，2 版本 6 文件 361 字节），zip 含 `manifest.json` 与全部 `versions/v1`/`v2` 文件，manifest site 配置（owner/projectId/taskId/source/tags/allowIndex/maxVersions/expiresAt/redirects/headers）、版本级 note/spa/currentVersion 与逐文件 sha256/大小、版本 digest 与包级 digest 本地复算一致，审计 `site.backup`；④ CLI：`backup export`、`backup verify`、`backup restore --name` 对生产通过；篡改备份 `backup verify` 非 0 退出并报 `backup_integrity_failed`，`POST /v1/sites/restore` 对篡改包返回 422 `backup_integrity_failed`；⑤ 恢复：`POST /v1/sites/restore?name=<copy>` raw ZIP 返回 201 新站点 id，完整保留站点配置、全部版本内容、当前 v2、SPA、备注与 owner，原站点与 manifest 不变，恢复后站点创建分享经公网 `/p/<token>/` 返回 v2 页面且 `assets/app.js` sha256 与 manifest 一致，审计 `site.restore`；同名再恢复返回 409 `site_name_conflict`，`?rename=1` 返回 201 并命名为 `<name> (restored)`；公网 base64 恢复路径（`Content-Type:text/plain` + `X-FD-Pages-Encoding:base64`）返回 201；构造合法但含恶意 HTML 的备份（重算文件 sha256、版本 digest 与包级 digest 通过完整性校验）恢复返回 422 `content_blocked`（`credential_form_external:index.html`、`obfuscated_script:index.html`）并写 `site.scan_blocked`、不产生站点；owner 作用域令牌：alpha 导出 beta 站点 404 `site_not_found`，alpha 恢复 beta 备份 403 `forbidden_owner`，beta 恢复 alpha 备份 403 `forbidden_owner`，alpha 恢复自身备份 201 且 `?owner=beta` 返回 403；⑥ 管理控制台（无头 Chrome，登录显示「已登录 · 0.17.0」）：站点详情显示自定义域名与「激活自检」按钮；点击后提示「域名激活自检：未通过（edge_activation_required），阻塞项：httpsCertificate, httpsHost」，详情同步显示 `TLS edge_activation_required`、阻塞项与「最近自检 …（dnsA=ok dnsCname=… httpsCertificate=fail:certificate_invalid httpsHost=fail:https_host_unreachable）」，截图 `/tmp/fd-pages-v017-admin.png`；⑦ 验收后清理：删除全部 API/CLI/UI 测试站点、Webhook 与暂存 owner 令牌并硬删除 v0.17 测试令牌，生产库 `pages_sites=0`、`pages_site_versions=0`、`pages_shares=0`、`pages_site_domains=0`、`pages_api_tokens=0`、`pages_webhooks=0`，`pages_audit_log` 保留含 v0.17 验收审计。
- v0.18.0 本地验证：Tide BDD sprint `sprint-fd-pages-v018` `pkt-001` 实现并提交（`24899997`/`cc5388ab`，feature-spec 0.4.0，scenario-review 通过），发布提交 `1e3f91c` 将版本号升到 `0.18.0`；`npm test` 136 tests / 133 pass / 3 skip / 0 fail（新增 `test/domain-self-service.test.js`，覆盖 `/v1/edge/ask` 鉴权/fail-closed/保留后缀/暂停过期撤销、激活 202/200/409 与阻塞重试、`site.domain.activated` 一次事件、SDK/CLI/管理台「一键激活」；真实 PG 临时库冒烟在 verify 阶段 44 pass）；`docs/CUSTOM_DOMAINS.md`、`docs/STABILITY.md` 已更新。生产状态（2026-12-30，v0.18.0）：已部署 `fd-prod/fd-pages` v0.18.0（代码 `1e3f91c`，镜像 `sha-1e3f91c`，部署仓 gitee/main 与 GitHub origin/main 提交 `98ec1a0a`），`https://pages.finddatatech.cloud/healthz` 返回 `{"ok":true,"service":"fd-pages","version":"0.18.0"}`；`/v1/meta` 返回 version 0.18.0、capabilities 68 项（含 `sites.domain_activate`）、webhookEvents 16 项、limits `customDomainCnameTarget=custom-edge.finddatatech.cloud`/`customDomainEdgeIps=["103.236.94.60"]`/`domainCheckTimeoutMs=5000`；GitHub Actions ci `52614247076` 与 image `52614248390` 成功，镜像经 cheap9 relay 同步 ccr；ArgoCD `all-services-prod` 已应用 revision `98ec1a0a`（operationState `Succeeded`，`fd-pages` Deployment/Pod 1/1 Running 无重启；应用级 `OutOfSync` 来自既有的无关资源 `fd-open-data-crawl-runner`）；Secret `fd-pages-env` 已增加 `PAGES_EDGE_ASK_TOKEN`，生产清单增加 `PAGES_CUSTOM_DOMAIN_CNAME_TARGET=custom-edge.finddatatech.cloud`、`PAGES_CUSTOM_DOMAIN_EDGE_IPS=103.236.94.60` 与该 Secret 引用。自定义域名边缘已部署到 cheap3（`103.236.94.60`:443，Caddy v2.11.4 + 本机 ask shim `127.0.0.1:20199` + tailnet 回源 NodePort `31924`，systemd `custom-domain-caddy`/`custom-domain-ask-shim` active；`caddy validate`、重复 install、rollback 演练与 `install.sh check` 通过，主站 healthz 200 且证书 serial 前后一致 `063B10EE0D28CE4C68F545482248946BAE6C`）。生产已实测：`/v1/edge/ask` 缺令牌 401 `missing_token`、错误令牌/普通 Bearer 403 `invalid_token`、保留域 403 `reserved_hostname`、非法域 400 `invalid_domain`、未知域 403 `domain_not_found`；未验证域名 `POST .../activate` 409 `domain_not_verified`；测试域名 `v018-*.103.236.94.60.sslip.io`（模拟测试窗口 TXT 已验证后清理）ask 返回 `200 allowed=true`，激活 `202 provisioning` 后因证书未签发持久化 `blocked`/blockers `httpsCertificate,httpsHost`，DNS A/CNAME 探测通过；经 NodePort `Host` 直连验证自定义域名路由返回页面 200 + `X-FD-Pages-Edge: custom-domain`、静态资源 200、POST 405、暂停 410、恢复 200、过期 404、删除域名/未知 Host 404（不回退平台首页）；暂停/恢复/过期/删除后 ask 依次返回 `site_suspended`/`ok`/`site_expired`/`domain_not_found`，审计 `edge.ask` 14 条；验收后生产业务表 sites/versions/shares/site_domains/api_tokens/webhooks 归零，审计保留，临时 `/tmp/fd-pages-edge-token.txt` 与 port-forward 清理。**未完成/阻塞**：生产全链路未达到 active——cheap3 为国内节点，未备案测试域名（`*.sslip.io`）由境外 Let's Encrypt/ZeroSSL 验证时 TLS-ALPN/HTTP-01 均被跨境链路 `Connection reset by peer`（80 端口还被既有 `dl-caddy` docker-proxy 占用），Caddy 日志已留证；因此公共可信证书未签发、CLI/管理台 active 展示与证书续期/重启复用未能在生产验收；任意未备案客户域名需 ICP 备案域名入口或境外边缘主机，v0.18 蓝图故事保持 ready 未归档。
- v0.15.0 本地验证：`npm test` 89 pass + 2 skip（共 91 tests；新增 `test/iteration15.test.js` 5 项覆盖最大下载次数与 410/HEAD/清算/克隆/批量/CSV 26 列/发布 query/分析 downloads/GC 日下载清理、版本定时发布校验与自动激活/覆盖/取消/删除/保留/失败审计、部署令牌轮换旧 token 失效与草稿部署、配置 env 与管理台 v0.15 文案/脚本语法（含 served HTML 保留 /^\d+$/ 版本号正则转义回归断言）、CLI 全部 v0.15 子命令；`test/pg-store.test.js` 扩展旧库迁移与新增 1 项 v0.15 PG 专测：最大下载原子计数与按日下载 upsert、定时激活条件更新与旧库迁移、部署令牌轮换及 `token_taken`），真实 PG 临时库 `fd_pages_test` 跑通 2 pass，临时库已删除。
- v0.14.0 本地验证：`npm test` 84 pass + 1 skip（PG，85 tests），新增 `test/iteration14.test.js` 4 项覆盖交付包下载（开关/非法值/当前版本与固定版本 ZIP/HEAD 不计数/不消耗访问次数/口令解锁保留 next=download/CIDR/定时 404/暂停 410/CSV 24 列/stats 与 metrics/管理台文案）、分享克隆（策略复制/默认与覆盖 label/slug/ttl_hours/默认剩余有效期/固定版本与 banner 生效/定时克隆/撤销与参数校验/审计 share.clone/Webhook share.created clonedFrom）、批量 `set_access` 支持 `banner_text`+`allow_download`（校验前置/逐项失败/清空/组合定时/审计最终值）、CLI `--allow-download` 与 `share clone`；`test/pg-store.test.js` 对 v0.14 新列 `pages_shares.allow_download/download_count`、`recordDownload`、`listAllShares` 字段与旧表原地迁移验证在真实 PG 临时库 `fd_pages_test` 跑通（1 pass），临时库已删除。
- 生产状态（2026-12-29，v0.16.0）：已部署 `fd-prod/fd-pages` v0.16.0（代码 `273ce91`，镜像 `sha-273ce91`，部署仓 gitee/main 与 GitHub origin/main 提交 `80322890`），`https://pages.finddatatech.cloud/healthz` 返回 `{"ok":true,"service":"fd-pages","version":"0.16.0"}`，`/v1/meta` 返回 `0.16.0`、capabilities 64 项、webhookEvents 15 项（含 `site.domain.created/verified/deleted`），limits 含 `maxDomainsPerSite:10`/`customDomainCnameTarget:pages.finddatatech.cloud`/`scanMode:block`/`scanMaxFiles:500`/`scanMaxFileBytes:1048576`/`base64UploadMaxBytes:26214400`/`gitFetchTimeoutMs:30000`；GitHub Actions `ci`/`image` 成功（最终修复版 `273ce91`），镜像经手动 `skopeo` 从 hkccr 同步到 ccr；ArgoCD `all-services-prod` 为 `Synced / Healthy`（revision `80322890`，operationState `Succeeded`，finishedAt `2026-12-29T15:19:12Z`），`fd-pages` Deployment 1/1 Running（Pod `fd-pages-d84ffb8bc-8j25d`，镜像 `sha-273ce91`，0 重启）；`PgStore.init()` 已自动应用 v0.16 DDL：新表 `pages_site_domains`（`id,site_id,hostname,verification_token,status,verified_at,last_checked_at,created_at`）、`pages_api_tokens.owner`、`pages_sites.allow_index/scan_status/scan_findings`。
- v0.16.0 生产验收（2026-12-29）：管理 API 经集群 port-forward（`Host` 路由与内容扫描直连）与公网 `https://pages.finddatatech.cloud` 实测通过：① `/healthz`、`/v1/meta`（无认证 401 + `WWW-Authenticate: Bearer`，认证 200）返回 `0.16.0`、capabilities 64 项与 limits 上述字段齐全；`/admin` 200、`Cache-Control: no-store`、含 v0.16 文案与控件且无管理员 Token，served 内联脚本 `node --check` 通过；② 自定义域名：创建 `v16-acc-my8sytvi.example.com` 返回 `pending` + TXT `_fd-pages-verify.v16-acc-my8sytvi.example.com = fd-pages-verify=<token>` 与 CNAME 目标 `pages.finddatatech.cloud`，未验证 verify 返回 409 `domain_not_verified`，`x.finddatatech.cloud` 返回 400 `reserved_hostname`，重复主机返回 409 `domain_taken`；模拟 TXT 验证后返回 `active`、`url=https://<host>/`、`tls.status=edge_activation_required` 及说明；经 port-forward 带 `Host` 请求验证页面 200 并含原内容、无 `X-Robots-Tag`、`/robots.txt` 为 `User-agent: *\nAllow: /`、`/assets/app.js` 200、POST 405 `method_not_allowed`，而平台 `/p/<slug>/` 仍强制 `noindex`；③ SEO 开关：公网 base64 上传带 `allow_index=1` 返回 201、`allowIndex=true`、`scanStatus=clean`，公网页面 200 但 `X-Robots-Tag: noindex, nofollow, noarchive`（平台分享路径强制禁止收录）；管理台将站点收录开关从禁止切为允许后后端 `allowIndex=true`，详情保持可见；④ 内容安全：恶意 HTML（`eval(atob(...))` + 外部表单采集密码/助记词）公网被雷池 WAF 直接 403，经 port-forward 直连管理 API 返回 422 `content_blocked`（`credential_form_external:index.html`、`obfuscated_script:index.html`）并写审计 `site.scan_blocked`；clean 站点 `POST /v1/sites/<id>/rescan` 返回 200 `scan.status=clean`；⑤ owner 作用域令牌：`/v1/auth/whoami` root 返回 `root:true, scopes:['admin']`，owner 令牌返回 `root:false` 且 owner 正确；owner 令牌访问 `/v1/tokens`、`/v1/domains`、`/v1/stats` 均 403 `forbidden_owner_scope`，PATCH 站点转移给他人 403 `forbidden_owner`，无 `site_id` 的 analytics 403 `owner_scope_required`，另一 owner 令牌读站点 404 `site_not_found`、列表 0；⑥ WAF 兼容 base64 上传：公网 `Content-Type:text/plain` + `X-FD-Pages-Encoding:base64` + `X-FD-Pages-Content-Type:application/zip|text/html` 流式上传 ZIP 返回 201，站点与资源 200，owner 令牌上传单文件 HTML 自动注入 owner；⑦ Git 部署：`POST /deploy/<token>/git` 的 `provider:'bitbucket'` 400 `invalid_provider`，GitHub `mdn/beginner-html-site-styled@main` 返回 201、`activated:true`、`currentVersion:2`、`fileCount:10`、`totalBytes:68187`、`scanStatus:clean`，公网页面与自定义域名 Host 均切到新版本（`<title>My test page</title>`）；⑧ 真实 CLI 对生产完成 `--version`（0.16.0）、`whoami --json`（root:true）、`publish --base64 --allow-index`（公网 200、clean、allowIndex true）、`scan --json`（clean）、`domain add/list/delete`（pending/TXT、删除成功）、`tokens create --owner`/`tokens revoke`、`delete` 站点；⑨ 管理控制台（无头 Chrome，登录显示「已登录 · 0.16.0」）：站点面板存在「允许搜索引擎收录」上传复选框，站点详情显示「搜索引擎收录：禁止（noindex）」「内容扫描：clean」「自定义域名（暂无自定义域名）」；点击「允许收录」确认后提示「已允许搜索引擎收录」且详情立即更新为「允许（allow-index）」；点击「重新扫描」提示「重新扫描完成：clean」；点击「添加域名」输入 `ui-<suffix>.example.com` 后提示「域名已添加…（pending）」且在详情显示 TXT/TLS `pending_domain_verification`；首次 UI 验收发现「切换收录后详情被列表重绘清空」的刷新顺序缺陷，已修复（先 `loadSites()` 再 `siteDetail()`，提交 `273ce91`）并重新出片/同步/部署后复验通过，截图 `/tmp/fd-pages-v016-admin.png`；⑩ 验收后清理：删除全部 API/CLI/UI 测试站点（域名随站点级联删除），撤销并硬删除 v0.16 测试令牌，生产库 `pages_sites=0`、`pages_site_versions=0`、`pages_shares=0`、`pages_site_domains=0`、`pages_api_tokens=0`、`pages_deploy_tokens=0`、`pages_reports=0`、`pages_webhooks=0`，`pages_audit_log` 保留含 v0.16 验收审计；本轮基础设施层（全球 CDN/对象存储/多副本 HA/外部备份定时任务）与动态 ERP/店铺运行时未实施，方案与运维边界见 `docs/STABILITY.md`、`docs/RUNTIME_BOUNDARY.md`，自定义域名公网 HTTPS 证书仍需按 `docs/CUSTOM_DOMAINS.md` 在边缘激活。
- 生产状态（2026-12-29，v0.15.0）：已部署 `fd-prod/fd-pages` v0.15.0（最终代码 `50be6b8`，镜像 `sha-50be6b8`，部署仓 gitee/main 与 GitHub origin/main 提交 `82a63e78`），`https://pages.finddatatech.cloud/healthz` 与 `/v1/meta` 返回 `0.15.0`，capabilities 55 项、limits `maxShareMaxDownloads=1000000`/`maxShareMaxViews=1000000`；首发镜像 `sha-63c80c8`（部署提交 `076ed8d5`）上线后管理台验收发现服务端 HTML 中定时发布版本号正则被模板转义为 `/^d+$/`，修复提交 `50be6b8` 重新出片/同步并部署（部署提交 `82a63e78`），`ci`/`image` 成功；ArgoCD `all-services-prod` 最终为 `Synced Healthy`（revision `82a63e78`，operationState `Succeeded`，finishedAt `2026-12-29T13:46:49Z`），`fd-pages` Deployment 1/1 Running（Pod `fd-pages-89f4c59b9-9jp7s`，镜像 `sha-50be6b8`，0 重启）；`PgStore.init()` 已自动应用 v0.15 DDL：`pages_shares.max_downloads INTEGER`、`pages_sites.scheduled_version INTEGER`、`pages_sites.scheduled_activate_at TIMESTAMPTZ`、新表 `pages_share_daily_downloads`（`share_id,day,downloads`，PK(share_id,day) 与 `pages_share_daily_downloads_day_idx` 索引），生产库 `public` 共 15 张表。
- v0.15.0 生产验收（2026-12-29）：管理 API 经集群 port-forward（`X-Forwarded-For` 模拟来源以避免 30 次/10 分钟上传限流，未改生产阈值）与公网 `https://pages.finddatatech.cloud` 实测通过：① `/healthz`、`/v1/meta` 返回 0.15.0、55 项 capabilities 含 `shares.max_downloads`/`analytics.downloads`/`sites.version_schedule`/`sites.deploy_token_rotate`/`sites.deploy_draft`，无认证 `/v1/meta` 401 + `WWW-Authenticate: Bearer`；`/admin` 200、`no-store`、含 v0.15 文案控件且无管理员 Token，served HTML 中定时版本号正则为 `/^\d+$/`（修复后），内联脚本语法通过；`/metrics` uptime 正常递增；② 下载上限与分析：创建 `allow_download=true&max_downloads=2` 分享（`remainingDownloads=2`），公网 GET 下载 ZIP 两次 200（文件名 `<站点>-v1.zip`、PK 魔数、内容为 v1），第 3 次 GET/HEAD 410 `download_limit_reached`（HEAD 空响应体），页面仍 200；PATCH `max_downloads:null` 后第 3 次 200（count=3），降为 2 立即 410，升至 10 后 `remainingDownloads=7`；克隆复制上限 10 且计数 0；batch `set_access max_downloads:1` 对 3 项（2 有效+1 缺失）total=3/succeeded=2/failed=1，2 个分享各下载 1 次后第 2 次均 410；`/v1/publish?allow_download=1&max_downloads=2` 生效；非法 `max_downloads=0/1000001` 创建/PATCH/publish 均 400 `invalid_max_downloads`；分享 CSV 26 列表头末尾 `max_downloads,remaining_downloads`，上限行 `true,3,10,7`、克隆行 `10,10`、批量行 `1,0`；本轮 5 次成功下载使 `/v1/stats.shares.downloads`、概览 `totals.downloads`、今日 `daily[].downloads`（=5）、按分享（=3）、分析 CSV `summary/daily` 的 `downloads,5` 与 `/metrics` `fd_pages_share_downloads_total` 增量全部一致（+5）；③ 定时版本：非法版本 404 `version_not_found`、缺/非法时间 400 `invalid_activate_at`、过去时间 400 `activate_at_in_past`、当前版本 400 `version_already_current`、晚于站点到期 400 `activate_at_after_site_expiry`；设置约 2s 后激活 v2 草稿返回 `scheduledVersion=2`，公网先见 v1，生产 schedule worker 在约 5.8s 内自动切换 `currentVersion=2`、清空 `scheduledVersion/scheduledActivateAt`、公网切到 v2 并写审计 `site.version.schedule_activate`（`auto:true`）；DELETE `/schedule` 首次 `cancelled:true`、再次 `false`；新激活上传 v4 覆盖 v3 定时并审计 `cancelledSchedule`（`reason:new_version_activated`）；删除已定时 v5 清空 schedule；站点 `max_versions=1` 保留版本 `[3,2]`（已定时 v2 不被裁剪，v1 manifest 404）；④ 部署令牌：创建令牌，公网 `POST /deploy/<token>?activate=0` 返回 `activated:false`、当前版本保持 v4、版本为草稿、公网仍 v4、审计 `deploy_token.use.activated=false`；`activate=maybe` 400 `invalid_activate`；轮换生成新 `fdp_` token、旧 token 公网部署 401 `invalid_deploy_token`、新 token 默认部署 `activated:true` 并切换当前版本、公网更新；审计 `deploy_token.rotate` 记 `previousHint`/`hint` 且不含新旧明文；撤销后轮换 409 `deploy_token_revoked`、缺失 404 `deploy_token_not_found`；⑤ 真实 CLI 对生产完成 `--version`（0.15.0）、`meta --json`（55）、`publish --allow-download on --max-downloads 2`（公网两次 200、第三次 GET/HEAD 410）、`share create/update --max-downloads 3/1/none/abc` 与 `share clone`（上限 3/剩余 3/计数 0）、`version upload --no-activate`（v2 草稿、当前仍 v1）、`version schedule/unschedule`（`scheduledVersion` 正确、`cancelled` true→false）、`deploy-token create/rotate`（旧 token 401、hint 为尾 6 位）、`deploy --no-activate`（v3 草稿、当前 v1）与默认 `deploy`（v4 激活）、`deploy-token revoke` 后 rotate 报 `deploy_token_revoked`、`analytics --json`（totals.downloads=3）、文本 `downloads=3`、`--csv` 含 `downloads,3`、`delete`；⑥ 管理控制台（无头 Chrome）：登录显示「已登录 · 0.15.0」；分享行初始展示 `可下载 · 已下载 1 次 · 上限 2 次` 与 `剩余下载 1 次`，点「下载上限」依次输入 `5`（提示「下载上限已更新：最多 5 次（剩余 4 次）」且行/后端为 5/4）、`none`（提示「不限制」且上限/剩余消失、后端 null）、`2`（提示「最多 2 次（剩余 1 次）」且行/后端为 2/1）；站点行显示 `定时 v2 @ ...`，详情显示 `定时发布：v2 ...` 与「取消定时」/「设置定时发布」，点「取消定时」提示「已取消定时发布」且行内标记消失、后端 null，点「设置定时发布」输入 `2,<未来 ISO>` 提示「定时发布已设置：v2 @ ...」且详情/行/后端 `scheduledVersion=2`；流量分析面板显示「交付包下载」统计值 1、每日表含「下载」列且今日为 1；全程无 console error/未捕获异常，截图 `/tmp/fd-pages-v015-admin-shares.png`、`/tmp/fd-pages-v015-admin-sites.png`、`/tmp/fd-pages-v015-admin-analytics.png`；⑦ 验收后清理：删除全部 API/CLI/UI 测试站点，生产库 `pages_sites/pages_site_versions/pages_shares/pages_share_daily_downloads` 等业务表计数均为 0，`q=v15`/`q=cli-v15` 站点 0 条，`/v1/stats`（含 `shares.downloads:0`）与公网 `/metrics`（sites/shares/downloads 均 0）归零；`pages_audit_log` 保留含 v0.15 验收审计。
- 生产状态（2026-12-29，v0.14.0）：已部署 `fd-prod/fd-pages` v0.14.0（代码 `bc25540`，镜像 `sha-bc25540`，部署仓 gitee/main 与 GitHub origin/main 提交 `4e50db25`），`https://pages.finddatatech.cloud/healthz` 与 `/v1/meta` 返回 `0.14.0`；GitHub Actions `ci`/`image` 成功，镜像经 `skopeo` 从 hkccr 同步到 ccr；部署时 ArgoCD `all-services-prod` 对账为 `Synced Healthy`（revision `4e50db25`，operationState `Succeeded`，finishedAt `2026-12-29T13:12:52Z`），`fd-pages` Deployment 1/1 Running（`sha-bc25540`，Pod 无重启）；`PgStore.init()` 已自动应用 v0.14 DDL：`pages_shares.allow_download BOOLEAN NOT NULL DEFAULT false`、`pages_shares.download_count BIGINT NOT NULL DEFAULT 0`。
- v0.14.0 生产验收（2026-12-29）：管理 API 经集群 port-forward（受信任代理头 `X-Forwarded-For` 用于模拟 IP/规避上传限流，未改生产阈值）与公网 `https://pages.finddatatech.cloud` 实测全部通过：① 公网 `/healthz`、`/v1/meta` 返回 `0.14.0`，capabilities 50 项并含 `shares.download`/`shares.clone`，无身份 `/v1/meta` 401 + `WWW-Authenticate: Bearer`；公网 `/admin` 200、`Cache-Control: no-store`、含 `0.14.0`/`share-download`/`share-clone`/`复制下载链接`/`复制分享`/`可下载` 且无管理员 Token、内联脚本语法通过；公网 `/metrics` 含 `fd_pages_share_downloads_total` 且 `fd_pages_uptime_seconds` 正常递增（验收时 82→110→189）；② 交付包下载：创建 `allow_download=true` 分享返回 `downloadUrl=<url>download`、`downloadCount=0`，公网 `GET /p/<slug>/download` 200 返回 `application/zip`、`Content-Disposition: attachment; filename="<站点>-v2.zip"`、`Cache-Control: no-store`、`X-Robots-Tag: noindex`，ZIP 为 PK 魔数且内容为 v2 不含 v1；HEAD 200 返回 `Content-Length` 无响应体且不计数；公网页面访问 1 次后 `viewCount=1`、`downloadCount=1`；PATCH `allow_download:"off"` 后公网下载 403 `download_disabled` 且 `downloadUrl` 消失，PATCH `on` 后恢复并计数 2，非法值 400 `invalid_allow_download`；固定 v1 分享公网下载文件名为 `-v1.zip` 且 ZIP 内容为 v1 不含 v2；口令+横幅分享公网下载未解锁 401 解锁页带隐藏 `<input type="hidden" name="next" value="download">` 与转义横幅，错误口令表单 401 仍保留 `next=download`，正确口令表单提交 303 `Location: /p/<token>/download` 并下发 Cookie，带 Cookie 公网下载 200 且计数 1；JSON 解锁携带 `next:"download"` 后 Cookie 下载 200；CIDR 白名单分享公网真实 IP 403、本地代理带允许 IP 200；定时分享公开下载 404 且解锁 JSON 404 `share_not_found`；暂停站点公网下载 410、恢复后 200；③ 分享克隆：源分享含 title/description/access_code/max_views/slug/pinned_version/banner_text/allow_download 与 2h TTL，默认克隆返回新 id/token、`slug=null`、label `V14 Source 副本`、策略字段全部复制、计数为 0、到期时间与源相差 <5s、`downloadUrl` 正确；克隆页公网未解锁 401，解锁后公网页面 200 呈现固定 v1 内容与转义横幅 `Clone banner &lt;b&gt;&amp;`，带 Cookie 公网下载 200 返回 v1 ZIP（源分享下载计数仍 0、克隆计数 1）；覆盖 `label/slug/ttl_hours=1` 成功且到期约 1h，重复 slug 409 `slug_taken`、非法 slug 400 `invalid_slug`、非法 label 400 `invalid_label`、缺失分享 404 `share_not_found`；定时分享克隆保持 scheduled 且复制 `startsAt`，`ttl_hours=1` 小于未来开始时间 400 `starts_at_after_expiry`；已撤销源 409 `share_revoked`；审计 `share.clone` 含 `sourceShareId` 与 `allowDownload=true`；④ 批量策略：`set_access` 空更新 400 `empty_update`、横幅超 200 字 400 `invalid_banner_text`、非法下载值 400 `invalid_allow_download`；对 2 有效+1 缺失+1 已撤销分享设置 `banner_text` 与 `allow_download=true` 返回 total=4/succeeded=2/failed=2（`share_not_found`/`share_revoked`），公网页面注入转义后的 `Batch &lt;b&gt;notice&lt;/b&gt; &amp; &quot;v14&quot;` 横幅且位于 `<body` 之后，公网下载 200；批量清空 `bannerText:null`+`allowDownload:false` 后页面无横幅、下载 403 `download_disabled`；组合设置未来 `starts_at`+横幅+允许下载后状态 scheduled 且公网下载 404；⑤ 分享 CSV 24 列表头末尾 `allow_download,download_count`，测试站点下载分享行含 `true,3`；`/v1/stats` 的 `shares.downloads` 与 `/metrics` 的 `fd_pages_share_downloads_total` 均为 9；⑥ 真实 CLI 对生产公网 API 完成 `version`/`--version`（`0.14.0`）、`meta --json`（50 项含新能力）、`publish` 单文件 HTML（公网 200）、`share update --allow-download on --banner-text`（返回 `downloadUrl`、公网下载 ZIP 含页面内容、公网页面横幅转义注入）、`share clone --label --slug --ttl-hours`（保留 allowDownload/banner、`downloadUrl` 正确、公网页面 200 且横幅存在、公网下载 200、列表 `downloadCount=1`）、`share update --allow-download off`（公网下载 403 `download_disabled`）、非法 `--allow-download maybe` 报错退出、`share create --allow-download on --banner-text`（生成下载链接并公网 200）、`shares` 文本输出含 `dl`/`dl=1`、`delete` 站点；⑦ 管理控制台（无头 Chrome）：登录显示「已登录 · 0.14.0」，分享行展示 `横幅：UI v14 banner`、`可下载`、`复制下载链接`（data-text 精确等于 `downloadUrl`）与「复制分享」按钮；点击「下载开关」输入 `off` 提示「下载已关闭」且行内 `可下载` 消失、按钮 `data-allow=off`，再输入 `on` 提示「下载已开启：<downloadUrl>」且行恢复 `可下载`；点击「复制分享」输入 `UI v14 副本` 提示「分享已复制：<新链接>」，新行出现且复制了横幅与 `可下载`；全程无 console error/未捕获异常，截图 `/tmp/fd-pages-v014-admin.png`；⑧ 验收后清理：删除全部测试站点（含 UI 测试站点），生产库 14 张 `pages_*` 表中 13 张业务表计数全部为 0，`/data/sites` 与 `/data/tmp` 为空，`/v1/stats`（含 `shares.downloads:0`）与公网 `/metrics` 归零，`pages_audit_log` 保留 938 条含 v0.14 验收审计。
- 生产状态（2026-12-29，v0.13.0）：已部署 `fd-prod/fd-pages` v0.13.0（代码 `54e3fdd`，镜像 `sha-54e3fdd`，部署仓 gitee/main 与 GitHub origin/main 提交 `8c9f0092`），`https://pages.finddatatech.cloud/healthz` 与 `/v1/meta` 返回 `0.13.0`；部署时 ArgoCD `all-services-prod` 对账为 `Synced Healthy`（revision `8c9f0092`，operationState `Succeeded successfully synced (all tasks run)`），`fd-pages` Deployment 1/1 Running（`sha-54e3fdd`，Pod 无重启）；验收期间部署仓 main 又推进了与本服务无关的 `33018aba`（fd-open-data 滚动发布），验收结束时 `all-services-prod` 处于 Synced/Progressing，但 `fd-pages` 容器镜像仍为 `sha-54e3fdd`、1/1 Ready；`PgStore.init()` 已自动应用 v0.13 DDL：`pages_shares.starts_at TIMESTAMPTZ`、`pages_shares.banner_text TEXT NOT NULL DEFAULT ''`、`pages_sites.max_versions INTEGER`、`pages_webhooks.site_ids TEXT[] NOT NULL DEFAULT '{}'::text[]`。
- v0.13.0 生产验收（2026-12-29）：管理 API 经集群 port-forward（验收上传带受信任代理头 `X-Forwarded-For` 模拟客户端，未改生产阈值）与公网 `https://pages.finddatatech.cloud` 实测全部通过：① 公网 `/healthz`、`/v1/meta` 与 `/v1/stats` 校验：version `0.13.0`，capabilities 48 项并含 `shares.schedule`/`shares.review_banner`/`webhooks.site_filter`/`sites.version_retention`/`audit.time_range`/`audit.pagination`，limits `maxBannerTextLength=200`/`maxSiteVersionLimit=100`/`maxWebhookSiteIds=20`，`webhookEvents` 12 项；无身份 `/v1/meta` 401 + `WWW-Authenticate: Bearer`；公网 `/metrics` 的 `fd_pages_uptime_seconds` 为 78（随后复核 238），不再恒为 0；公网 `/admin` 200、`Cache-Control: no-store`、CSP `default-src 'none'` + `connect-src 'self'`、无管理员 Token、含 v0.13.0/待生效/横幅/定时/`webhook-site-ids`/`site-version-limit`/`audit-from`/`audit-to`/`audit-offset`/版本保留，内联脚本语法通过；② 站点版本保留：新建站点 `maxVersions=null`，上传 v1–v3 后 `PATCH max_versions=2` 立即裁剪为 [3,2]（v1 manifest 404 `version_not_found`），再上传 v4 保留 [4,3]，`max_versions` 非法值 0/101/abc 均 400 `invalid_max_versions`，克隆站点副本 `maxVersions=2`；③ 定时分享与横幅：创建 `starts_at`=未来 1 小时、`banner_text` 含 `<b>`/`&`/引号的分享返回 `status=scheduled`/`startsAt`/`bannerText`，公网与本地公开页/QR 均 404、解锁 JSON 404 `share_not_found`、`viewCount=0`，`status=scheduled` 列表命中而 active 排除；CSV 22 列表头末尾 `starts_at,banner_text`，scheduled 行 `url` 为空且字段完整；`starts_at >= expires_at` 创建/PATCH 均 400 `starts_at_after_expiry`，非法时间 400 `invalid_starts_at`，超 200 字横幅 400 `invalid_banner_text`；改 `starts_at` 到过去后状态 active、公网 200 返回 v4 内容并注入转义后的横幅（`Review &lt;b&gt;版&lt;/b&gt; &amp; &quot;验收&quot;`，位于 `<body` 之后、`<h1>` 之前），清空 `banner_text` 后不再注入；口令保护定时分享激活前公开 404，激活后解锁页 401 携带横幅、JSON 解锁下发 Cookie 后 200 且页面仍带横幅；batch `set_access` 设置未来 `starts_at` 对 2 个分享返回 total=2/succeeded=1/failed=1（1 小时 TTL 项 `starts_at_after_expiry`），成功项公网 404，再传 `starts_at:null` 恢复 active 公网 200；`renew` 对已有更晚 `starts_at` 的分享返回逐项 `starts_at_after_expiry`；④ Webhook 站点过滤：非法 `site_ids` 400 `invalid_site_ids`、21 个 400 `too_many_site_ids`；真实 Webhook `https://httpbin.org/post` 仅订阅站点 A 的 `share.created`/`share.updated`，A 建分享+更新产生 2 条投递（`success`/`lastStatusCode=200`/`attempts=1`），站点 B 的分享未产生投递；PATCH 改过滤为站点 B 后仅 B 新分享投递、站点 A 新分享被过滤；`webhook.test` 不受过滤正常入队，PATCH 清空 `site_ids` 后列表显示 `siteIds=[]`；⑤ 审计时间范围与分页：`GET /v1/audit?limit=3&offset=0` 返回 total=843、from/to=null，offset=3 与第一页无重叠且 total 一致；`from=2099-01-01` total=0；UTC 当日 date-only `from/to` 返回 total=821、from/to 自动展开为 `T00:00:00.000Z`/`T23:59:59.999Z`；非法 from 与 `from>to` 400 `invalid_time_range`；审计 CSV 带 `from/to/offset` 且 `X-Total-Count` 与查询 total 一致、表头 6 列，未来范围导出仅表头且 `X-Total-Count: 0`；⑥ 管理控制台（无头 Chrome）：登录显示「已登录 · 0.13.0」；站点详情显示「版本保留：跟随全局」，点击「设置版本保留」输入 3 后提示「版本保留已更新：3 个」并显示 3 个，再次留空后提示「版本保留已更新：跟随全局」；分享筛选「待生效」行显示 `固定 v1`/`定时 …`/`横幅：UI review banner`/`待生效`，4 次 prompt 编辑先清空定时并把横幅改为 `UI banner edited`（行变为有效并显示固定 v1/横幅），再次设置未来定时与恢复横幅后提示「待生效 … · 横幅已设置」且行回到待生效；Webhook 列表显示 `站点过滤：<siteId>`，通过 UI 清空提示「站点过滤已更新：全部站点」，重新填入 siteId 提示「站点过滤已更新：1 个站点」；审计面板填写当日 from/to、limit=2、offset=1 后摘要为「共 856 条 · 本页 2 条 · limit=2 · offset=1 · 时间范围 2026-12-29T00:00:00.000Z ~ 2026-12-29T23:59:59.999Z」，点击导出下载 `fd-pages-audit.csv`（856 行，表头 6 列）；全程无 console error/未捕获异常；⑦ 真实 CLI 对生产公网 API 完成 `version`/`--version`（`0.13.0`）、`publish` 单文件 HTML（公网 200）、`share create --slug --starts-at <未来> --banner-text`（状态 scheduled，公网 404，`shares --status scheduled --q` 命中 1 条）、`share update --starts-at none`（active，公网 200 且横幅转义注入）、`share update --banner-text none`（横幅移除）、`update --max-versions 2`/`none`（站点列表返回 2/null，非法值报错退出）、`audit --limit 2 --offset 1 --json`（total=853、offset=1、返回 2 条）、`audit --from 2099-01-01 --json`（total=0）、`audit --from bad-date` 报错、`audit --from/--to/--limit 1 --offset 0 --csv --out`（6 列表头 2 行）、`webhook create --site-ids <siteId>`/`update --site-ids none`/非法值报错/`list` 校验/`delete` 与 `delete` 站点；⑧ 验收后清理：删除全部测试站点、副本与 Webhook，14 张 `pages_*` 表中 13 张业务表（sites/versions/shares/deploy_tokens/reports/webhooks/deliveries/api_tokens/quotas/日访问/路径/来源/访客）计数全部为 0，`/data/sites` 与 `/data/tmp` 为空，`/v1/stats` 与公网 `/metrics` 归零，`pages_audit_log` 保留 880 条含 v0.13 验收审计。
- 生产状态（2026-12-29，v0.12.0）：已部署 `fd-prod/fd-pages` v0.12.0（代码 `b260d19`，镜像 `sha-b260d19`，部署仓 gitee/main 与 GitHub origin/main 均为 `50aa2a94`），`https://pages.finddatatech.cloud/healthz` 返回 `{"ok":true,"service":"fd-pages","version":"0.12.0"}`；部署时 ArgoCD `all-services-prod` 对账为 `Synced Healthy`（revision `50aa2a94`，operationState `Succeeded successfully synced (all tasks run)`），`fd-pages` Deployment 1/1 Running（`sha-b260d19`，Pod 无重启）；验收期间部署仓 main 又推进了与本服务无关的 `a066ce89`（facet 滚动发布），验收结束时 `all-services-prod` 处于 Progressing/Unknown，但 `fd-pages` 容器镜像仍为 `sha-b260d19`、1/1 Ready；`PgStore.init()` 已自动应用 v0.12 DDL：`pages_shares.allowed_cidrs TEXT[] NOT NULL DEFAULT '{}'` 与 `pages_shares.pinned_version INTEGER`。
- v0.12.0 生产验收（2026-12-29）：管理 API 经集群 port-forward（验收请求经受信任代理头 `X-Forwarded-For` 模拟客户端 IP 以验证白名单/绕过行为，未改生产阈值）与公网 `https://pages.finddatatech.cloud` 实测全部通过：① 公网 `/healthz` 与 `/v1/meta` 返回 `0.12.0`，capabilities 42 项并含 `shares.pinned_version`/`shares.ip_allowlist`/`shares.batch_access`/`shares.export_csv`，limits `maxAllowedCidrs=20`，`webhookEvents` 12 项并含 `share.updated`；无身份访问 `/v1/meta` 返回 401 且带 `WWW-Authenticate: Bearer`；② 固定版本预览：v1 + 草稿 v2（`activate:false`、`spa:true`）站点上创建 `pinnedVersion=2` 且带白名单的分享，白名单内 IP（`203.0.113.42`）访问页面与 SPA 路由均 200 且返回 v2 内容，公网真实来源 IP 与白名单外 IP 均 403，`198.51.100.7`、IPv6 `2001:db8::1` 与 IPv4-mapped `::ffff:203.0.113.9` 命中 200、邻近网段/地址 403，QR SVG 命中 200/未命中 403；非法/不存在固定版本分别 400 `invalid_pinned_version` / 404 `version_not_found`，非法 CIDR 400 `invalid_allowed_cidrs`、超过 20 条 400 `too_many_allowed_cidrs`；普通未固定分享跟随当前版本，激活 v2 后普通分享与 SPA 路由切到 v2，而固定 v1 的分享仍返回 v1 且 SPA 路由 404；删除被固定 v1 返回 409 `version_pinned_by_share`，撤销该分享后删除 v1 成功（manifest 404）；PATCH 清除固定后跟随当前版本，再恢复固定 v2 生效；③ 口令分享白名单：`access_code` + `allowed_cidrs` 分享对白名单外 IP 的 `GET /unlock` JSON 与表单均 403（JSON `ip_not_allowed`），白名单内 IP JSON 解锁 200 并下发 Cookie，带 Cookie 的白名单内访问 200、白名单外仍 403；④ 批量策略与 Webhook：`POST /v1/shares/batch` `action=set_access` 对 4 个分享（2 个有效、1 个缺失、1 个已撤销）返回 total=4/succeeded=2/failed=2，逐项 `share_not_found`/`share_revoked`，成功项同时写入 `pinnedVersion=2` 与 2 条白名单；批量设置不存在版本逐项 `version_not_found`，仅传 `allowed_cidrs:null` 清空白名单但保留固定版本，仅传 `pinned_version:null` 解除固定，`renew` 仍正常；缺字段 400 `empty_update`、非法 CIDR 400 `invalid_allowed_cidrs`；真实 Webhook 订阅 `share.updated` 指向 `https://httpbin.org/post`，PATCH 策略与批量操作产生投递 6 条，均 `success`/`lastStatusCode=200`，payload 含分享与更新字段；⑤ 分享 CSV：`GET /v1/shares/export.csv?site_id=<id>` 返回 20 列表头与站点 6 条分享，固定/白名单分享行状态 active、URL 以 `/p/<slug>/` 结尾、`allowed_cidrs` 以 `;` 连接、`pinned_version=2`，已撤销分享行状态 revoked 且 URL 为空，含逗号与引号的标签按 RFC4180 转义（经 SDK 与 CLI 两端解析校验）；`status=active` 排除已撤销、`q=<slug>` 只返回 1 行；非法 status 400 `invalid_status`、无认证 401；仅 `shares:read` 作用域令牌导出 200 且创建分享 403，仅 `sites:read` 作用域令牌导出 403；⑥ 管理控制台：公网 `/admin` 返回 200、`Cache-Control: no-store`、CSP `default-src 'none'` 且 `connect-src 'self'`，页面含 v0.12.0/导出按钮/编辑策略按钮/策略列/分享 IP 上限提示且不含管理员 Token，内联脚本语法检查通过；无头 Chrome 实测登录显示「已登录 · 0.12.0」与“分享 IP 上限 20 条”，分享面板存在策略列与「导出 CSV」按钮，点击「编辑策略」输入 CIDR `203.0.113.0/24,198.51.100.7` 与固定版本 `2` 后提示「分享策略已更新 · 固定 v2 · IP 白名单 2 条」，列表行显示 `固定 v2`/`IP 白名单 2 条`，点击导出实际下载 `fd-pages-shares.csv`（20 列且含测试分享），再次清空两次输入后提示「IP 白名单 0 条」且行恢复「公开」；全程无 console error/未捕获异常；⑦ 真实 CLI 对生产公网 API 完成 `version`/`--version`（`0.12.0`）、`publish` 单文件 HTML（公网 200）、`version upload --no-activate --spa`、`share create --pinned-version 2 --allowed-cidrs ...`（公网真实 IP 403、本地代理带允许 IP 200 且 SPA 路由返回 v2）、`share update --pinned-version none --allowed-cidrs none`（公网回到当前 v1 且 SPA 404）、`share update --pinned-version 2 --allowed-cidrs 198.51.100.7`（映射 IPv6 地址 200 返回 v2）、`share update --version none` 解除固定、清除白名单后公网固定 v2 200、`shares --site <id> --csv --out` 与 `shares --q <slug> --status active --csv --out`（表头 20 列/过滤正确）、`shares --json` 字段正确、`delete`；⑧ 验收后清理：删除全部测试站点与 Webhook，撤销验收用作用域令牌并硬删除 4 条已撤销测试令牌记录（API 仅提供撤销），14 张 `pages_*` 表中 13 张业务表（sites/versions/shares/deploy_tokens/reports/webhooks/deliveries/api_tokens/quotas/日访问/路径/来源/访客）计数全部为 0，`/data/sites` 与 `/data/tmp` 为空，`/v1/stats` 与公网 `/metrics` 全部归零，`pages_audit_log` 保留 809 条含 v0.12 验收审计。
- 生产状态（2026-12-29，v0.11.0）：已部署 `fd-prod/fd-pages` v0.11.0（代码 `0239ec1`，镜像 `sha-0239ec1`，部署仓 gitee/main 与 GitHub origin/main 均为 `5dff0a1d`），`https://pages.finddatatech.cloud/healthz` 返回 `{"ok":true,"service":"fd-pages","version":"0.11.0"}`；ArgoCD `all-services-prod` 对账为 `Synced Healthy`（revision `a916d60b`，历史链包含部署提交 `5dff0a1d`），`fd-pages` Deployment 1/1 Running；`PgStore.init()` 已自动应用 v0.11 DDL：`pages_sites.suspended_at/suspend_reason` 与部分索引 `pages_sites_suspended_idx`、`pages_site_versions.spa`（可空 boolean）。
- v0.11.0 生产验收（2026-12-29）：管理 API 经集群 port-forward（验收请求经受信任代理头 `X-Forwarded-For` 区分来源以避开 30 次/10 分钟上传限流，未改生产阈值）与公网 `https://pages.finddatatech.cloud` 实测全部通过：① 公网 `/healthz` 与 `/v1/meta` 返回 `0.11.0`，capabilities 38 项并含 `sites.suspend`/`sites.draft_versions`/`sites.manifest`/`sites.clone_version`，`limits.maxSuspendReasonLength=300`，`webhookEvents` 共 11 项并含 `site.suspended`/`site.resumed`；无身份访问 `/v1/meta` 返回 401 且带 `WWW-Authenticate: Bearer`；② 站点暂停/恢复：暂停前公网分享 HTML、静态 JS、SVG/PNG 二维码均 200；`PATCH suspended=true` 后返回 `suspended=true`/`suspendedAt`/`suspendReason`（`status` 仍 `active`），重复暂停幂等、单独更新 `suspend_reason` 生效、超 300 字符截断到 300、非法类型 400 `invalid_suspend_reason`、未暂停仅传原因 409 `site_not_suspended`、非法 suspended 值 400 `invalid_suspended`；暂停后公网与集群内页面/静态资源/QR SVG/QR PNG 均 410 暂停页，解锁 JSON 返回 410 `site_suspended`、表单解锁 410，部署令牌部署 410 `site_suspended`，新建部署令牌与克隆源站 409 `site_suspended`，管理员读取/详情/manifest 仍可用；列表与 CSV 支持 `suspended` 过滤且非法值 400，CSV 为 17 列（末尾 `suspended=true/false`）；恢复后公网页面/QR/解锁立即 200，原部署令牌成功部署 v2；`POST /v1/sites/batch` 的 `suspend`/`resume`（含缺失站点与重复调用幂等标记 `alreadySuspended`/`alreadyActive`）与公网 410→200 生效；举报 `takedown scope=suspend` 将工单置 `actioned`、公网 410、重复调用 `alreadySuspended=true`、站点保留且可 `PATCH suspended=false` 恢复；真实 Webhook 订阅 `site.suspended`/`site.resumed` 投递 `https://httpbin.org/post` 均 `success`/`lastStatusCode=200`，payload 含站点与暂停原因；③ 草稿版本与版本级 SPA：`uploadHtmlVersion(... activate:false, spa:true)` 返回 `activated=false`、站点 `currentVersion=1`/`spa=false`、版本 2 `isCurrent=false`/`spa=true`，公网仍显示 v1；版本列表含草稿 `spa=true`；v1/v2 manifest sha256 与 `digest` 本地复算一致且不同；diff 1→2 `changed=1`、`export?version=2` 返回有效 ZIP；非法 `activate=maybe` 400 `invalid_activate`、manifest `version=0` 400 `invalid_version`、不存在版本 404 `version_not_found`；按草稿版本 2 克隆得到新站 v1 且公网内容为 v2、note `cloned from <sourceId>@v2`；激活 v2 后站点 `spa=true` 且 SPA 路由 `/client/route` 200；再上传草稿 v3（`spa=false`）公网仍 v2，激活 v3 后 `spa=false` 且 SPA 路由 404；部署令牌强制激活 v4 成功，草稿 v5 可删除、删除当前版本 409 `cannot_delete_current_version`；④ 内容清单：嵌套 zip 两文件按 `assets/app.js`、`index.html` 排序，逐文件 sha256、`totalBytes=68` 与本地计算 `digest` 一致（`488d88b0...3ee955`），`sites:read` 作用域令牌可读、`shares:read` 令牌 403；⑤ 真实 CLI 对生产公网 API 完成 `version`/`--version`（`0.11.0`）、`publish` 单文件 HTML、`version upload --no-activate --spa --note`、`manifest --version 2`、`suspend --reason`（公网 410、`sites --suspended` 命中、`--active` 排除）、`resume`（公网 200）、`clone --version 2`（副本 manifest digest 与原草稿一致）、`export --version 2`（ZIP 魔数正确）、`delete`；⑥ 管理控制台：公网 `/admin` 200、`Cache-Control: no-store`、CSP 符合预期、页面不含管理员 Token；无头 Chrome 实测登录显示「已登录 · 0.11.0」且概览含新事件，站点面板存在状态筛选/导出按钮，UI 暂停（prompt 原因显示在行内、按钮切为恢复）、筛选「已暂停」命中/「正常」排除、UI 恢复、详情显示正常状态，举报面板对测试举报点击「暂停关联站点」后站点行显示已暂停且原因 `report_takedown`，随后 UI 恢复；全程无 console error/未捕获异常；⑦ 验收后清理：全部测试站点/版本/分享/部署令牌/Webhook/投递记录/API 令牌/举报已删除（14 张 `pages_*` 表中 13 张业务表计数为 0），`/data/sites` 与 `/data/tmp` 为空，`/v1/stats` 与公网 `/metrics` 全部归零，`pages_audit_log` 保留 730 条含 v0.11 验收审计。
- 生产状态（2026-12-29，v0.10.0）：已部署 `fd-prod/fd-pages` v0.10.0（代码 `1ccdcc7`，镜像 `sha-1ccdcc7`，部署仓 gitee/main 与 GitHub origin/main 均为 `f8afbed9`），`https://pages.finddatatech.cloud/healthz` 返回 `{"ok":true,"service":"fd-pages","version":"0.10.0"}`；ArgoCD `all-services-prod` 对账为 `Synced Healthy`（revision `f8afbed9`），`fd-pages` Deployment 1/1 Running；`PgStore.init()` 已自动应用 v0.10 DDL：`pages_api_tokens`（hash 唯一索引 + created 索引）与 `pages_owner_quotas`（生产库共 14 张 `pages_*` 表）。
- v0.10.0 生产验收（2026-12-29）：管理 API 经集群 port-forward 与公网 `https://pages.finddatatech.cloud` 实测全部通过：① `/healthz`、SDK `meta()` 与公网 `/v1/meta` 均返回 0.10.0，capabilities 共 34 项并含 `api_tokens`/`quotas.owner`/`sites.export_csv`，limits 含 `maxApiTokens=50`/`apiTokenMaxTtlHours=8760`；无身份/无效 Bearer 访问 `/v1/meta` 401 且带 `WWW-Authenticate: Bearer`；② 作用域令牌：创建 reader（`sites:read`、24h TTL）返回一次性 `fda_` 明文与尾号 `hint`，列表/详情不回显明文或 hash，`sites` 读 200、管理令牌/配额 403 `forbidden`、CSV 200；创建仅 `sites:write`+`shares:write` 的 writer 上传站点/上传版本/创建与撤销分享均成功，而 `GET /v1/sites` 与 CSV 403；empty/unknown scope 400 `invalid_scopes`、非法 TTL 400 `invalid_ttl`、空名称 400 `invalid_name`；轮换后旧 token 立即 401、原 `expiresAt` 保留且 `lastUsedAt` 清空，撤销幂等（`alreadyRevoked=false/true`）、已撤销令牌 401 且轮换 409 `token_revoked`；含 `admin` 的令牌归一为 `["admin"]` 并可访问 `/v1/quotas`、`/v1/tokens`；审计 `api_token.create/rotate/revoke` 存在且无任何 `fda_` 明文；③ Owner 配额：`PUT` 设置 `maxSites=2/maxTotalBytes=20000/maxShares=1` 后两个站点上传成功、第三站 429 `quota_exceeded`（owner site quota）；局部更新仅改 `maxTotalBytes` 保留 sites/shares，超存储上传新版本 429（owner storage quota），`max_total_bytes:null` 清除后上传 v2 成功；有效分享达到 1 后新建分享 429（owner active share quota），撤销唯一分享后 `usage.activeShares=0` 可再建；站点达到上限后 clone 429、向 `maxSites=0` 的目标 owner 转移 429、目标放宽到 1 后转移成功并回迁；`POST /v1/publish` 在目标 owner `maxShares=0` 时 429 且不残留站点，清除限制后发布成功；`GET /v1/quotas` 返回配额+实时用量与全局限制，含中文/空格 owner 经 URL 编码可正确解码，`GET /v1/quotas/<owner>`、`DELETE` 幂等（`deleted=true`/`false`）、空更新/非法值/非法 owner 分别 400 `empty_update`/`invalid_quota`/`invalid_owner`；④ 站点 CSV：`GET /v1/sites/export.csv` 返回 `text/csv; charset=utf-8`、`Cache-Control: no-store`、附件 `fd-pages-sites-2026-12-29.csv`，16 列表头与行字段完整（含逗号和引号的站点名按 RFC4180 转义、tags 以 `;` 连接、versions/shares/active_shares 统计正确），支持 owner/tag/q 过滤与 sort，非法 tag 400 `invalid_tags`、非法 sort 400 `invalid_sort`；SDK `exportSitesCsv` 与 CLI `sites --owner <...> --sort name --csv --out` 一致；⑤ 管理控制台：公网 `/admin` 200 且页面无管理员 Token，无头 Chrome 实测登录显示「已登录 · 0.10.0」，API 令牌标签页展示令牌列表与上限并完成 UI 创建（一次性明文）/撤销，Owner 配额标签页展示全局限制并完成 UI 保存/实时用量展示/清除，站点标签页存在 `sites-export-btn` 且列表加载正常，控制台无 console error/未捕获异常；⑥ 真实 CLI 对生产 API 完成 `sites --csv --out`（CSV 内容/表头校验）、`tokens create/list/rotate/revoke`（作用域令牌可 `meta`、轮换后旧明文 401、列表无明文）、`quotas set/get/list/delete`（幂等删除）；⑦ 验收后清理：删除全部测试站点（3 个）与配额，验收令牌先撤销再硬删除（API 仅提供撤销，测试数据清理直接删除行），生产库 14 张 `pages_*` 表中 `pages_api_tokens/pages_owner_quotas/pages_sites/pages_shares/pages_site_versions/pages_reports/pages_deploy_tokens/pages_share_daily_views` 等业务表计数均为 0（`pages_audit_log` 保留 469 条含 v0.10 审计），`/data/sites` 与 `/data/tmp` 为空，`/v1/stats` 与公网 `/metrics` 归零。
- 生产状态（2026-12-29，v0.9 基线）：已部署 `fd-prod/fd-pages` v0.9.0（代码 `76e18f6`，镜像 `sha-76e18f6`，部署仓 gitee/main `4170e72b`，GitHub 部署仓同步提交 `5a19e766`），`https://pages.finddatatech.cloud/healthz` 返回 `{"ok":true,"service":"fd-pages","version":"0.9.0"}`；ArgoCD `all-services-prod` 对账为 `Synced Healthy`（revision `4170e72b`），`fd-pages` Deployment 1/1 Running；`PgStore.init()` 已自动应用 v0.9 DDL：`pages_sites.tags JSONB` + GIN 索引 `pages_sites_tags_idx`，`pages_webhooks` / `pages_webhook_deliveries` 表及 due/webhook/created 索引（生产库共 12 张 `pages_*` 表）。
- v0.9.0 生产验收（2026-12-29）：管理 API 经集群 port-forward 与公网 `https://pages.finddatatech.cloud` 实测全部通过：① `/healthz` 与 SDK `meta()` 返回 0.9.0，capabilities 共 31 项并含 `sites.tags`/`webhooks.events`/`webhooks.deliveries`/`audit.export`/`admin_console`，`webhookEvents` 含 9 类事件，limits 含 `maxTags=10`/`maxWebhooks=20`/`maxWebhookEvents=20`/`webhookMaxAttempts=5`/`webhookTimeoutMs=5000`/`webhookDeliveryRetentionDays=30`，`/v1/stats.gc.webhookDeliveryRetentionDays=30`；② 站点标签：`publishHtml` 带 `tags=ERP,演示,erp` 规范化为 `['erp','演示']`，公网 `/p/<slug>/` 200，`listSites({tag:'erp'})` 与 `q=演示` 命中；PATCH 逗号字符串更新为 `['店铺','erp']` 并可按 `店铺` 过滤；非法标签 400 `invalid_tags`；batch `set_tags` total=2/succeeded=1/failed=1（缺失站点 `site_not_found`）；clone 保留 `['批量','erp']`；③ 审计 CSV：`GET /v1/audit/export?format=csv&action=site.update` 返回 `text/csv; charset=utf-8`、附件 `fd-pages-audit-2026-12-29.csv`、表头 `id,at,action,subject_type,subject_id,detail`，详情 JSON 双引号按 RFC4180 转义，SDK `exportAuditCsv` 与 CLI `audit --csv --out`/`--json` 通过，非 csv 返回 400 `invalid_format`；④ 事件 Webhook：创建以 `https://httpbin.org/post` 为接收端返回一次性 `whsec_` secret 与 `secretHint`，列表/详情不回显 secret；`webhook.test`、`site.created`（新站点）、`site.deleted`（删除站点）投递均 `status=success`/`attempts=1`/`lastStatusCode=200`，载荷结构与 `webhookId`/站点 ID 匹配；已成功投递手动重试 409 `delivery_already_succeeded`，空更新 400 `empty_update`，禁用后测试 409 `webhook_disabled`，轮换密钥生成新 secret，审计含 `webhook.create/test/update/rotate_secret` 且无 secret 泄漏；另用不可达目标 `http://127.0.0.1:8080/healthz` 验证首次投递 `lastStatusCode=404`、`attempts=1`、生成 `nextAttemptAt`，禁用后待处理投递置 `failed`/`lastError=webhook is disabled`/`attempts` 不增，禁用下重试 409 `webhook_disabled`，将失败投递 `created_at` 改为 2020-01-01 后 `POST /v1/gc` 清理并记审计 `gc.webhooks`；⑤ 管理控制台：公网 `/admin` 与 `/admin/` 200、`Cache-Control: no-store`、CSP 与预期一致、页面不含管理员 Token；无头 Chrome 实测登录成功（`已登录 · 0.9.0`），概览渲染站点数/存储/版本/今日访问/分享/举报统计与能力元数据，站点/Webhook/审计标签页正常加载；⑥ 真实 CLI 对生产 API 完成 `publish --tags`、`sites --tag`、`update --tags/--clear-tags`、`audit --csv/--json`、`webhook create/list/test/deliveries/rotate-secret/update --disable/delete`，本地接收端 CLI 测试中真实投递成功；⑦ 验收后清理全部测试站点与 Webhook，生产 DB `pages_sites/pages_shares/pages_site_versions/pages_reports/pages_webhooks/pages_webhook_deliveries/pages_share_daily_views/pages_share_path_daily_views` 均为 0，`/data/sites` 与 `/data/tmp` 为空，`/v1/stats` 与公网 `/metrics` 归零，审计日志保留 375 条（含 v0.9 验收产生的 `webhook.*`、`gc.webhooks` 等记录）。
- 生产状态（2026-12-29，v0.8 基线）：已部署 `fd-prod/fd-pages` v0.8.0（代码 `0ae87d8`，镜像 `sha-0ae87d8`，部署仓 `cc1bb2a9`），`https://pages.finddatatech.cloud/healthz` 返回 `{"ok":true,"service":"fd-pages","version":"0.8.0"}`；v0.8 新增 DDL 已由 `PgStore.init()` 自动应用：`pages_sites.redirects` / `headers`（JSONB）与 `pages_share_path_daily_views` / `pages_share_referrer_daily_views` / `pages_share_daily_visitors` 三张明细表及索引。部署过程：GitHub Actions `ci` 与 `image` 成功，镜像经 cheap1 `skopeo copy` 同步到 ccr；部署仓提交 `cc1bb2a9`；部署时 ArgoCD repo-server 短暂 CrashLoopBackOff，先用 `kubectl -n fd-prod set image` 完成滚动更新，repo-server 恢复后 ArgoCD `all-services-prod` 对账为 `Synced Healthy`（revision `d85ea3a7`，包含部署仓提交 `cc1bb2a9`），`fd-pages` Deployment 1/1 Running；公网 `/metrics` 正常且归零。
- v0.8.0 生产验收（2026-12-29）：管理 API 经集群 port-forward、公网 `https://pages.finddatatech.cloud` 实测 7 组场景全部通过：① `/healthz` 与 SDK `meta()` 返回 0.8.0，capabilities 共 26 项并含 `sites.redirects`/`sites.headers`/`sites.preflight`/`sites.version_diff`/`analytics.traffic`/`analytics.export`，limits 含 `maxRedirects=100`/`maxHeaderRules=20`/`analyticsRetentionDays=90`，`/v1/stats` gc 含 `analyticsRetentionDays=90`，生产 DB 已出现 `pages_sites.redirects`/`headers` 列与三张流量明细表；② 站点规则：PATCH 设置 3 条重定向与 CSP/X-Frame-Options/Referrer-Policy 响应头后，公网 `/old?x=1` 返回 301 `Location: /p/<slug>/new?x=1`、`/docs/foo/bar?q=1` 返回 302 `/p/<slug>/guide/foo/bar?q=1`、`/shop` 返回 308 外链，200 HTML、HEAD 与 404 均带自定义头；受口令分享未解锁 `/old` 返回 401，JSON 解锁带 Cookie 后 `/old` 返回 301 且 Location 指向受保护 slug；非法重定向 400 `invalid_redirects`、禁用头 `Cache-Control` 400 `invalid_headers`；clone 保留 3 条重定向与 1 条头规则，原站 `[]` 清空后 `/old` 404 且自定义头消失并恢复默认 `Referrer-Policy: no-referrer`；③ preflight：3 文件断链 zip 非严格 `ok=true`（1 条 `broken_local_link`、`rootRelativeRefs=2`）、严格 `ok=false`，合法单文件 HTML 严格 `ok=true`，缺少 `index.html` 返回 `missing_index` 且 `ok=false`，全程未新建站点且审计记录 `site.preflight`；④ 版本 diff：v1→v2 返回 added=1/removed=1/changed=1/unchanged=2，`fromTotalBytes`/`toTotalBytes`/`totalDeltaBytes` 与文件字节一致，变更项含 `fromSha256`/`toSha256`（64 位 hex），非法版本 400 `invalid_version`、不存在版本 404 `version_not_found`、不存在站点 404 `site_not_found`；⑤ 流量分析：新建站点含两个分享，按 UA 与 Referer 发起 4 次 HTML GET（静态 JS 与 HEAD 不计），站点概览 views=4/uniqueVisitors=3，topPaths `/`=3、`/about.html`=1，topReferrers `direct`=3、`ref.example`=1；按分享过滤分别为 3/2 与 1/1；CSV 响应 `text/csv; charset=utf-8`、附件名 `fd-pages-analytics-<from>-<to>.csv`、表头 `section,period,dimension,value` 且汇总/按日/路径/来源行与概览一致，非 csv 400 `invalid_format`；将测试分享的三张明细表记录日期改到 2020-01-01 后 `POST /v1/gc` 返回 `analyticsRowsDeleted=6`、该分享三表明细清零、另一分享明细保留，审计 `gc.analytics` 记录 cutoff（90 天前）、paths=2/referrers=2/visitors=2，清理后日访问 views 仍为 4、剩余分享贡献 UV=1/topPaths `/`=1/direct=1；⑥ 真实 CLI 对生产管理 API 完成 `preflight --strict --json`、`update --redirects-file/--headers-file`、`diff 1 2 --json`、`analytics --json` 与 `analytics --csv --out`（CSV 表头校验）全部通过；⑦ 验收后清理全部测试站点，生产 DB `pages_sites/pages_shares/pages_site_versions/pages_share_daily_views/pages_share_path_daily_views/pages_share_referrer_daily_views/pages_share_daily_visitors/pages_deploy_tokens/pages_reports` 均为 0、`/data/sites` 与 `/data/tmp` 为空、`/v1/stats` 与公网 `/metrics` 归零，审计日志保留 319 条（含 `site.preflight=21` 与 `gc.analytics=2`）。
- v0.7.0 生产验收（2026-12-29）：管理 API 经集群 port-forward、公网 `https://pages.finddatatech.cloud` 实测 8 组场景全部通过：① `/healthz` 与 SDK `meta()` 返回 0.7.0，capabilities 含 `sites.expire`/`sites.batch`/`sites.deploy_tokens`/`shares.preview`/`shares.qr_png` 共 20 项，`/v1/stats` GC 区块含 `expiredSiteRetentionHours=24`，生产 DB 已出现 `pages_deploy_tokens` 表与站点 `expires_at`、分享 `title`/`description` 列；② 部署令牌创建返回一次性 `fdp_` 明文、末 6 位 `hint` 与 `deployUrl`，列表不暴露明文；公网 `POST /deploy/<token>` 无需 Bearer 成功部署 HTML（v2、`spa=true`、note）与 ZIP（v3、`spa=false`、note，含 `app.js` 静态资源可访问），`lastUsedAt` 更新；无效/已撤销令牌 401 `invalid_deploy_token`，重复撤销幂等 `alreadyRevoked=true`，审计含 `deploy_token.create/use/revoke` 且不含明文 token；③ 站点过期与预览元数据：`/v1/publish` 带 `title`/`description`/`expires_at` 返回正确字段，公网 HTML 注入并转义 `og:title`/`og:description`/`name=description`/`og:url`/`og:type`（位于 `</head>` 前），PATCH 更新/清空生效、超长 121 字符 400 `invalid_title`，克隆保留 `expiresAt`，PATCH 过期后公网页面/`unlock`/QR SVG/QR PNG 均 404，令牌部署 410 `site_expired`，非法 `expires_at` 400；④ 站点批量操作：`set_expires`（含重复与缺失 ID）total=3/succeeded=2/failed=1，`clear_expires` 2 项成功并清空，`delete`（含缺失 ID）ok=1/fail=1，非法时间 400 `invalid_expires_at`，审计 `sites.batch` 与逐项记录存在；⑤ 公网 QR PNG（受口令分享）：`Content-Type: image/png`、PNG 魔数正确、`Content-Length` 匹配、`Cache-Control: no-store`、`Content-Disposition: inline; filename="<slug>-qr.png"`，HEAD 200 无响应体，受保护页面本身仍 401 而二维码可取，`size=95/1025/abc` 400 `invalid_size`，撤销分享后 404；⑥ `POST /v1/gc` 返回含 `expiredSitesDeleted` 与 `expiredSiteIds` 的新结构（生产保留期 24h，本次为 0，未构造超期旧站点；GC 过期清理与 `gc.site.expire` 已由本地测试覆盖）；⑦ 真实 CLI 对生产管理 API 完成 `publish`（带 title/description/expires-at）、`update --expires-at none --no-spa`、`deploy-token create/list/revoke`、无 `PAGES_API_TOKEN` 的 `deploy`（自动升 v2）、`qr --format png` 魔数校验与 `delete`；⑧ 验收后清理全部测试站点，生产 DB `pages_sites/pages_shares/pages_site_versions/pages_share_daily_views/pages_reports/pages_deploy_tokens` 均为 0、`/data/sites` 与 `/data/tmp` 为空、`/v1/stats` 归零，审计日志保留 217 条（含 v0.7 验收事件）。
- v0.6.0 生产验收（2026-12-29）：管理 API 经集群 port-forward、公网 `https://pages.finddatatech.cloud` 实测 9 组场景全部通过：① `/healthz`、SDK `meta()` 报 0.6.0 且 capabilities 含 `upload.html`/`shares.qr`/`shares.rotate_token`/`sites.clone`/`sites.search`，未带 Bearer 的 `/v1/meta` 401；② 单文件 HTML `uploadHtmlSite`（charset、归属元数据）与 `uploadHtmlVersion` 生成 v2，公网 slug 页展示 v2 且含 AI 标识/举报入口，v1 内容不可见；③ `publishHtml` 创建带口令+`max_views=2` 的站点与分享，未解锁 401、解锁后两次 GET 200、第三次 410，受保护分享 QR 仍 200；④ 分享二维码 SVG：slug/token 均可取、默认 240/自定义 96/1024/HEAD 正常、`Cache-Control: no-store`、`Content-Disposition: inline; filename="<slug|shareId>-qr.svg"`、`size=95/1025/abc` 返回 400 `invalid_size`、已撤销分享 404；⑤ `rotate-token` 后旧 token 404、旧解锁 Cookie 对新 token/slug 均 401，新 token 或 slug 重新解锁 200，slug/label/口令/`max_views`/`viewCount` 保留，缺失分享 404 `share_not_found`、已撤销 409 `share_revoked`，审计 `share.rotate_token` 存在且不含任何 token；⑥ `clone` 源站当前 v2 复制成新站 v1（仅当前版本），保留 `spa` 与 `owner/project/task/source`、无分享、version note `cloned from <sourceId>@v2`，默认名 `<name> copy`，不存在站点 404 `site_not_found`；源站随后上传 v3 后副本仍为 v2；⑦ `GET /v1/sites`：大小写不敏感 `q` 命中名称/owner/project/task/source，`%` 与 `_` 转义不误匹配，`sort=name|bytes|files|created` 顺序正确，`limit/offset` 分页不重叠且返回 `total/limit/offset/sort/q`，不合法 sort 400 `invalid_sort`；⑧ 真实 CLI 对生产管理 API 完成 `publish` 目录（3 文件、目录自动打存储型 zip）、`sites`、`qr --out`、`clone`、`export`（PK zip）、`rotate`（旧 token 404、新 token/slug 200）、`revoke`（slug 404）、`delete`；⑨ 验收后测试站点全部删除，生产 DB `pages_sites/pages_shares/pages_share_daily_views/pages_site_versions/pages_reports` 均为 0、`/data/sites` 与 `/data/tmp` 为空、`/v1/stats` 归零，审计日志保留 175 条。
- v0.5.0 生产验收（2026-12-29）：管理 API 经集群 port-forward、公网 `https://pages.finddatatech.cloud` 实测：① `/healthz` 报 0.5.0，未带 Bearer 的 `/v1/meta` 401，SDK `meta()` 返回 v0.5 能力列表与 limits；② SDK `/v1/publish` 带 `slug` 生成 `/p/<slug>/` 链接，公网 slug 页 200、CSS 重写、AI 标识与举报链接仍带真实 token、自定义 404、token 路径仍可用；③ 非法 slug 400 `invalid_slug`、重复 409 `slug_taken`，`PATCH` 改名后旧 slug 立即 404、新 slug/token 200，清除后 url 回到 token、旧 slug 404，恢复后正常；④ 口令+`max_views=2` 分享在 slug 路径下：未解锁 401 解锁页、错误口令 401、正确口令 200 且 Cookie `Path=/p/<slug>` + `HttpOnly; Secure; SameSite=Lax`；HEAD 不计数、两次 GET 后 410，静态二进制资源 Range 仍 206 且 `Content-Range: bytes 0-4/10`；lock 返回 `Max-Age=0` 后无 Cookie 再访 401；⑤ ZIP 导出：默认当前版本与 `version=1` 下载内容分别匹配 v2/v1，`Content-Type: application/zip`、`Content-Disposition: attachment; filename="V5_Acceptance-v2.zip"`，`version=0` 400 `invalid_version`、不存在版本 404 `version_not_found`、不存在站点 404 `site_not_found`，审计有 `site.export`；⑥ 批量操作 `renew`（含重复 ID 去重与缺失 ID）total=4/succeeded=3/failed=1，逐项返回含 slug 的分享与 `share_not_found`，`revoke` 去重后成功、重复撤销 `already_revoked`、对已撤销续期 `share_revoked`，非法 action/空 ID/缺 ttl 分别 400 `invalid_action`/`invalid_share_ids`/`invalid_ttl`，审计含 `shares.batch` 与带 `batch:true` 的 `share.update`；⑦ 全局 `q` 搜索按 slug/标签/owner/source 命中且大小写不敏感、`%` 与 `_nomatch_` 转义不误匹配、与 status/site_id 及 limit/offset 组合正确；⑧ 分享排行带 `slug` 且 views 与真实访问一致（主分享 >=2、口令分享 2）；⑨ 公网举报用 slug 提交 201 并按 slug 解析出正确站点，管理端 dismissed 成功；⑩ 验收后删除测试站点，生产 DB 计数 `sites/shares/daily_views/versions/reports` 均为 0、`/data/sites` 为空、`/v1/stats` 归零，审计保留 137 条。
- v0.4.0 生产验收（2026-12-29）：管理 API 经集群 port-forward 调用、公网 `https://pages.finddatatech.cloud` 实测：① SDK 发布带 `max_views=2` 的分享，公网 HEAD 不计数、前两次 GET 200、随后 GET/HEAD 410 上限页、静态资源仍 200；`PATCH max_views=null` 重新开放（viewCount=3）、设为 1 立即 410；`max_views=0` 返回 400 `invalid_max_views`；② 公网静态资源 Range：`bytes=2-5` / `bytes=-3` / `bytes=0-` 返回 206 与正确 `Content-Range`，越界 `bytes=50-60` 返回 416 `bytes */10`，HEAD Range 206；③ 公网 JSON 解锁错误口令 401 `invalid_access_code`，正确口令 200 返回分享摘要（不含 token）并下发 `HttpOnly; Secure; SameSite=Lax; Path=/p/<token>` Cookie，带 Cookie GET 200，JSON lock 返回 `Max-Age=0` 清除 Cookie，表单解锁 303 跳回；④ 日访问按 `site_id` 过滤、站点排行、分享排行均与真实访问一致（站点 views=4、分享 views=3/1）；⑤ 全局 `/v1/shares` 按 owner/site/project/task/source、状态过滤与 limit/offset 分页正确，非法 status 返回 400 `invalid_status`；⑥ `share.create` 审计记录 `maxViews=2`；⑦ SDK `/v1/publish` + 零依赖客户端全链路可用。验收后删除测试站点，生产 DB 计数 `sites/shares/daily_views/reports` 均为 0、`/data/sites` 为空、`/v1/stats` 归零，审计保留 92 条；ArgoCD 同步后仅剩无关资源 OutOfSync。
- v0.2.0 生产验收：公网 `https://pages.finddatatech.cloud/` 与分享页 200；`/v1/publish` + 零依赖 SDK 发布、按 `owner/project_id/task_id/source` 过滤通过；举报创建与下架通知均投递到 `mattermost-alert-webhook`（pod 日志 `alert webhook delivered`）；`takedown` 后分享页 404、工单 `actioned`；`POST /v1/gc` 对回填过期分享与孤儿站点完成 DB + 磁盘清理（审计含 `gc.site.delete` / `admin.gc`）；验收数据已清理，`sites/shares/reports` 均回到 0。
- v0.3.0 生产验收（2026-12-29）：管理 API 经集群 port-forward 调用、公网 `https://pages.finddatatech.cloud` 实测：① 新站点 `currentVersion=1`；② 访问口令分享未解锁返回 401，错误口令 401，正确口令经公网 `POST /p/<token>/unlock` 返回 303 + `HttpOnly; Secure; SameSite=Lax; Path=/p/<token>` Cookie，带 Cookie 访问 200 且保留 noindex 与 AI 标识，自定义 404 生效；③ `PATCH` 分享续期/改标签/换口令后旧 Cookie 与旧口令失效；④ 上传 v2（含 `spa=1`）立即生效且 SPA 路由回退 200，v3 上传后激活 v1 回滚生效，删除 v3 成功、删除当前版本返回 409，再激活 v2；⑤ `PATCH` 站点元数据生效；⑥ 日访问统计、按 action/subject_id 过滤审计、`/v1/stats`（含 versions/viewsToday/limits.maxSiteVersions）与公网 `/metrics`（sites/versions/shares/views/gc 时间戳）均有真实数据；⑦ `/v1/publish` + `access_code` 发布并解锁 200。验收后清理全部测试站点，生产 DB 计数 `sites/versions/shares/daily_views/reports` 均为 0、`/data/sites` 为空、`/v1/stats` 与 `/metrics` 归零，审计保留 68 条；应用部署清单后 ArgoCD 仅剩无关的 `Deployment/facet` OutOfSync。
