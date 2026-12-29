# 自定义域名与边缘 HTTPS 接入（v0.16 + v0.17 激活自检）

fd-pages v0.16 提供自定义域名的**归属校验、Host 路由、内容服务与 TLS 状态如实回报**；v0.17 增加**域名边缘激活自检**：对 DNS A、DNS CNAME、边缘 HTTPS 证书与 Host 路由做公网探测，全部通过后才把域名持久化为 `tls.status=active`，否则保持 `edge_activation_required` 并给出阻塞项。公网 HTTPS 证书仍需在平台公网边缘配置，本文说明完整链路和当前限制，避免把“API 创建域名成功”或“TXT 验证通过”误认为“公网 HTTPS 已自动签发”。

## 1. 用户侧流程

1. 创建域名绑定（需 `sites:write`，owner 令牌只能为自己的站点操作）：

```http
POST /v1/sites/<siteId>/domains
Content-Type: application/json

{ "hostname": "shop.example.com" }
```

返回 `201`，包含：

- `id`、`siteId`、`hostname`（小写、去端口、IDNA 转 ASCII 后存储）
- `status`：初始为 `pending`；TXT 验证通过后变为 `active`（表示归属已验证）
- `verification.txtName`：`_fd-pages-verify.<hostname>`
- `verification.txtValue`：`fd-pages-verify=<token>`
- `verification.cnameName`：`<hostname>`
- `verification.cnameTarget`：默认 `pages.finddatatech.cloud`（可用 `PAGES_CUSTOM_DOMAIN_CNAME_TARGET` 覆盖）
- `tlsStatus` 与 `tls`：未验证时为 `pending_domain_verification`；TXT 验证通过后为 `edge_activation_required`；只有激活自检全部通过才会变为 `active`。`tls` 还带 `checkedAt`、`blockers`、`summary` 与 `note` 说明。

约束：每站点最多 `maxDomainsPerSite`（默认 10，`PAGES_MAX_DOMAINS_PER_SITE`）；拒绝保留后缀（默认 `finddatatech.cloud` 及其子域）；hostname 全局唯一，冲突返回 `409 domain_taken`；格式非法 `400 invalid_hostname`。

2. 在 DNS 服务商添加 TXT 记录：

```
_fd-pages-verify.shop.example.com  TXT  "fd-pages-verify=<token>"
```

3. 触发验证（`POST /v1/sites/<siteId>/domains/<domainId>/verify`，支持 `sites:write`）。
   验证器通过 DNS TXT 查询比对精确值；成功后 `status=active`、返回 `verified=true`、`verifiedAt`，并写事件 `site.domain.verified`。失败/未查到返回 `409 domain_not_verified`，不改变已验证状态。
   生产需保证 Pod 可访问 DNS TXT 查询（当前集群默认 DNS 可用）；本地测试通过 `dnsResolver` 注入。

4. **边缘激活（人工/运维配置 + 激活自检确认）**：

   - 让域名 DNS 的 A/CNAME 指向平台入口 `103.236.89.212`（或接入层 VIP）。
   - 在公网边缘（SafeLine → cheap-1 Caddy）为该 Host 增加转发与证书：`tools/edge_caddyfile.sh` 修改 Caddyfile，为 `shop.example.com:8080` 反代到 `100.64.0.11:31924`；证书需通过 ACME 或上传证书单独为该域名签发。
   - 当前线上边缘为单张多 SAN 平台证书 + 雷池社区版站点数上限 10，不能为任意客户域名自动签发证书，因此 **API 不会自动签发证书**；边缘证书与 Host 路由就绪前，`tls.status` 会如实保持 `edge_activation_required`。
   - 边缘配置完成后，运行**激活自检**确认公网 HTTPS 真正可用，并让域名状态持久化为 `active`。

5. **激活自检（v0.17）**：

```http
POST /v1/sites/<siteId>/domains/<domainId>/check
Content-Type: application/json

{}
```

- 需 `sites:write`（owner 令牌只能检查自己的站点，跨 owner 返回 `404 site_not_found`）；域名必须先通过 TXT 归属验证，否则返回 `409 domain_not_verified` 且不发起任何公网探测。
- 每次自检并行执行四项探测，返回 `200` 与结构化结果：

| 检查项 | 判定内容 | 可能原因（`reason`） |
|---|---|---|
| `checks.dnsA` | 解析主机名 A 记录，要求全部命中平台入口地址（`PAGES_CUSTOM_DOMAIN_EDGE_IPS` 未配置时解析 `PAGES_CUSTOM_DOMAIN_CNAME_TARGET` 的 A 记录） | `ok` / `platform_target_unresolved` / `dns_a_missing` / `dns_a_mismatch` / `dns_lookup_failed` |
| `checks.dnsCname` | 解析主机名 CNAME 并比对平台目标；apex 主机名无 CNAME 但 A 记录已直连平台入口时视为通过（`a_record_direct`） | `ok` / `a_record_direct` / `dns_cname_missing` / `dns_cname_mismatch` / `dns_lookup_failed` |
| `checks.httpsCertificate` | 对 `hostname:443` 发起 TLS 握手，校验证书链受信任、SAN/CN 覆盖主机名（`*.example.com` 仅匹配单层子域）且在当前有效期内 | `ok` / `tls_connect_failed` / `certificate_missing` / `certificate_invalid` / `certificate_hostname_mismatch` / `certificate_expired` / `certificate_not_yet_valid` |
| `checks.httpsHost` | 请求 `https://<hostname>/`（超时 `PAGES_DOMAIN_CHECK_TIMEOUT_MS`，默认 5000ms），要求返回非 5xx 响应且带平台自定义域名路由标识响应头 `X-FD-Pages-Edge: custom-domain` | `ok` / `https_host_unreachable` / `https_host_route_mismatch` / `https_host_http_error` / `https_host_probe_unavailable` |

响应体：

```json
{
  "ok": true,
  "tlsStatus": "active",
  "activated": true,
  "checkedAt": "2026-12-30T00:00:00.000Z",
  "blockers": [],
  "checks": {
    "dnsA": { "ok": true, "reason": "ok", "records": ["103.236.89.212"], "expected": ["103.236.89.212"], "detail": "..." },
    "dnsCname": { "ok": true, "reason": "ok", "records": ["pages.finddatatech.cloud"], "target": "pages.finddatatech.cloud", "detail": "..." },
    "httpsCertificate": { "ok": true, "reason": "ok", "subject": "...", "issuer": "...", "validTo": "...", "detail": "..." },
    "httpsHost": { "ok": true, "reason": "ok", "url": "https://shop.example.com/", "statusCode": 200, "platform": "custom-domain", "detail": "..." }
  },
  "domain": { "id": "dom_...", "hostname": "shop.example.com", "status": "active", "tlsStatus": "active", "tls": { "status": "active", "checkedAt": "...", "blockers": [], "summary": { "...": "..." }, "note": "..." } }
}
```

- 状态与幂等语义：
  - 四项全部 `ok=true`：`tlsStatus=active` 持久化到域名（`tlsStatus`、`tlsCheckedAt` 与探测摘要 `tlsSummary`），`activated=true`（仅当此前不是 `active`），写审计 `site.domain.check` 并发送一次 Webhook `site.domain.activated`（payload 含 `siteId` 与域名视图）。
  - 任一项失败：顶层 `ok=false`、`blockers` 列出失败项名称，`tlsStatus=edge_activation_required` 并持久化 `checkedAt`/`summary`/`blockers`，不写 `site.domain.activated`；此前若为 `active` 会如实降级。
  - 重复检查（探测仍全部通过）幂等：返回 `ok=true`、`tlsStatus=active`、`activated=false`，刷新 `checkedAt` 与摘要，不重复发 `site.domain.activated`。
  - 自检只更新域名的 TLS 激活字段与检查记录，不修改站点当前版本、版本列表、文件内容或触发发布。
- 自定义域名路由的所有响应（页面、重定向、404/410、`robots.txt`、静态资源）都会带 `X-FD-Pages-Edge: custom-domain` 响应头，`httpsHost` 依赖该标识区分平台路由与其他服务器/停放页；生产边缘（SafeLine/Caddy）需原样透传该响应头。
- CLI：`fd-pages domain check <siteId> <domainId> [--json]`（通过退出码 0，未通过退出码 2；人类可读输出逐项列出四项检查与原因）；SDK：`checkDomain(siteId, domainId)`；管理台站点详情：域名行显示 `TLS <status>`、阻塞项与最近自检时间/摘要，并提供「激活自检」按钮。

6. 访问效果（边缘配置完成且自检通过后）：
   - Host 命中 `status=active` 的自定义域名时，根路径 `/` 直接服务站点当前版本（支持 SPA、根相对 redirect、自定义 404、ETag、Range、HEAD）；非 GET/HEAD 返回 `405`。
   - 站点暂停返回 `410`；分享口令 / max_views / 白名单**不适用于自定义域名**（自定义域名是站点级公开访问入口，不经过分享门禁）。
   - HTML 注入绝对地址举报 badge（`token=site:<siteId>`）。
   - SEO：`allow_index=true` 时移除 `X-Robots-Tag` 并在站点没有自定义 `robots.txt` 时输出允许抓取的 `robots.txt`；默认 `allow_index=false` 继续 `noindex`。**平台 `/p/<ident>/` 分享链接仍然强制 `noindex` 且根 `robots.txt` 禁止抓取**，需要被搜索引擎收录的站点必须走已验证的自定义域名。

7. 删除域名：`DELETE /v1/sites/<siteId>/domains/<domainId>` 幂等返回 `{deleted}` 并写事件 `site.domain.deleted`。修改/删除站点会级联清理域名绑定。

## 2. 管理面与可观测性

- `GET /v1/domains`（全局，owner 令牌会被拒绝 `403 forbidden_owner_scope`）
- `GET /v1/sites/<siteId>/domains`、`POST ...`、`POST .../<domainId>/verify`、`POST .../<domainId>/check`、`DELETE .../<domainId>`
- 域名响应新增 `tlsStatus`（与 `tls.status` 一致）以及 `tls.{mode,status,checkedAt,blockers,summary,note}`；`serializeSiteDomain` 同时输出 `tlsStatus`、`tlsCheckedAt`、`tlsSummary`。
- Webhook 事件：`site.domain.created`、`site.domain.verified`、`site.domain.activated`（v0.17，共 16 项）、`site.domain.deleted`
- 审计：`site.domain.check`（含 `ok`、`tlsStatus`、`blockers`、`activated`），与 `site.domain.create` / `site.domain.verify` / `site.domain.delete` 并列。
- 配置：`PAGES_CUSTOM_DOMAIN_CNAME_TARGET`（默认 `pages.finddatatech.cloud`）、`PAGES_CUSTOM_DOMAIN_EDGE_IPS`（逗号分隔的平台入口期望 IP 列表；为空时按 `PAGES_CUSTOM_DOMAIN_CNAME_TARGET` 的 A 记录判定）、`PAGES_DOMAIN_CHECK_TIMEOUT_MS`（单次探测超时，默认 `5000`）。
- 持久化：`pages_site_domains` 新增 `tls_status`、`tls_checked_at`、`tls_summary` JSONB 列（启动时 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` 原地迁移旧库）；`PgStore.recordSiteDomainCheck` 在同一事务内读取旧 `tls_status` 并更新，保证并发自检只有一次非 `active`→`active` 翻转会触发 `site.domain.activated`。
- 管理台 `/admin` 站点详情内可添加/验证/自检/删除域名，并显示 TXT 指引、`tls.status`、阻塞项、最近自检摘要与说明。
- CLI：`fd-pages domain list <siteId>`、`fd-pages domain add <siteId> <hostname>`、`fd-pages domain verify <siteId> <domainId>`、`fd-pages domain check <siteId> <domainId> [--json]`、`fd-pages domain delete <siteId> <domainId>`、`fd-pages domain list --all`（全部）。

## 3. 后续自动化条件

自动签发任意客户域名证书需要边缘具备按域 ACME 签发与动态站点配置能力（如 Caddy on-demand TLS + 按域白名单/自定义域名 API 授权，且雷池需支持按域路由或有独立入口）。在此之前，激活自检确认前 `edge_activation_required` 是有意设计的诚实状态，不是缺陷；运维按第 1.4 节操作并运行自检即可。相关稳定性与备份方案见 [STABILITY.md](./STABILITY.md)，动态运行时边界见 [RUNTIME_BOUNDARY.md](./RUNTIME_BOUNDARY.md)。