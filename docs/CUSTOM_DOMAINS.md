# 自定义域名与边缘 HTTPS 接入（v0.16）

fd-pages v0.16 提供自定义域名的**归属校验、Host 路由、内容服务与 TLS 状态如实回报**；公网 HTTPS 证书仍需在平台公网边缘激活。本文说明完整链路和当前限制，避免把“API 创建域名成功”误认为“公网 HTTPS 已自动签发”。

## 1. 用户侧流程

1. 创建域名绑定（需 `sites:write`，owner 令牌只能为自己的站点操作）：

```http
POST /v1/sites/<siteId>/domains
Content-Type: application/json

{ "hostname": "shop.example.com" }
```

返回 `201`，包含：

- `id`、`siteId`、`hostname`（小写、去端口、IDNA 转 ASCII 后存储）
- `status`：初始为 `pending`（`tls.status=pending_domain_verification`）
- `verification.txtName`：`_fd-pages-verify.<hostname>`
- `verification.txtValue`：`fd-pages-verify=<token>`
- `verification.cnameName`：`<hostname>`
- `verification.cnameTarget`：默认 `pages.finddatatech.cloud`（可用 `PAGES_CUSTOM_DOMAIN_CNAME_TARGET` 覆盖）
- `tls.status`：未验证时为 `pending_domain_verification`，验证通过（`status=active`）后为 `edge_activation_required`，并附带 `tls.note` 说明需要边缘激活。

约束：每站点最多 `maxDomainsPerSite`（默认 10，`PAGES_MAX_DOMAINS_PER_SITE`）；拒绝保留后缀（默认 `finddatatech.cloud` 及其子域）；hostname 全局唯一，冲突返回 `409 domain_taken`；格式非法 `400 invalid_hostname`。

2. 在 DNS 服务商添加 TXT 记录：

```
_fd-pages-verify.shop.example.com  TXT  "fd-pages-verify=<token>"
```

3. 触发验证（`POST /v1/sites/<siteId>/domains/<domainId>/verify`，支持 `sites:write`）。
   验证器通过 DNS TXT 查询比对精确值；成功后 `status=active`、返回 `verified=true`、`verifiedAt`，并写事件 `site.domain.verified`。失败/未查到返回 `409 domain_not_verified`，不改变已验证状态。
   生产需保证 Pod 可访问 DNS TXT 查询（当前集群默认 DNS 可用）；本地测试通过 `dnsResolver` 注入。

4. **边缘激活（人工/运维步骤，当前未自动化）**：

   - 让域名 DNS A/CNAME 指向平台入口 `103.236.89.212`（或接入层 VIP）。
   - 在公网边缘（SafeLine → cheap-1 Caddy）为该 Host 增加转发与证书：`tools/edge_caddyfile.sh` 修改 Caddyfile，为 `shop.example.com:8080` 反代到 `100.64.0.11:31924`；证书需通过 ACME 或上传证书单独为该域名签发。
   - 当前线上边缘为单张多 SAN 平台证书 + 雷池社区版站点数上限 10，不能为任意客户域名自动签发证书，因此 **API 不会自动把 `tls.status` 标记为已激活**，而是明确返回 `edge_activation_required`。只有完成上述人工边缘配置后，公网 `https://shop.example.com/` 才能对外提供 HTTPS 服务。

5. 访问效果（边缘配置完成后）：
   - Host 命中 `status=active` 的自定义域名时，根路径 `/` 直接服务站点当前版本（支持 SPA、根相对 redirect、自定义 404、ETag、Range、HEAD）；非 GET/HEAD 返回 `405`。
   - 站点暂停返回 `410`；分享口令 / max_views / 白名单**不适用于自定义域名**（自定义域名是站点级公开访问入口，不经过分享门禁）。
   - HTML 注入绝对地址举报 badge（`token=site:<siteId>`）。
   - SEO：`allow_index=true` 时移除 `X-Robots-Tag` 并在站点没有自定义 `robots.txt` 时输出允许抓取的 `robots.txt`；默认 `allow_index=false` 继续 `noindex`。**平台 `/p/<ident>/` 分享链接仍然强制 `noindex` 且根 `robots.txt` 禁止抓取**，需要被搜索引擎收录的站点必须走已验证的自定义域名。

6. 删除域名：`DELETE /v1/sites/<siteId>/domains/<domainId>` 幂等返回 `{deleted}` 并写事件 `site.domain.deleted`。修改/删除站点会级联清理域名绑定。

## 2. 管理面与可观测性

- `GET /v1/domains`（全局，owner 令牌会被拒绝 `403 forbidden_owner_scope`）
- `GET /v1/sites/<siteId>/domains`、`POST ...`、`POST .../<domainId>/verify`、`DELETE .../<domainId>`
- Webhook 事件：`site.domain.created`、`site.domain.verified`、`site.domain.deleted`
- 管理台 `/admin` 站点详情内可添加/验证/删除域名，并显示 TXT 指引、`tls.status` 与说明。
- CLI：`fd-pages domain list <siteId>`、`fd-pages domain add <siteId> <hostname>`、`fd-pages domain verify <siteId> <domainId>`、`fd-pages domain delete <siteId> <domainId>`、`fd-pages domain list --all`（全部）。

## 3. 后续自动化条件

自动签发任意客户域名证书需要边缘具备按域 ACME 签发与动态站点配置能力（如 Caddy on-demand TLS + 按域白名单/自定义域名 API 授权，且雷池需支持按域路由或有独立入口）。在此之前，`edge_activation_required` 是有意设计的诚实状态，不是缺陷；运维按第 1.4 节操作即可。相关稳定性与备份方案见 [STABILITY.md](./STABILITY.md)，动态运行时边界见 [RUNTIME_BOUNDARY.md](./RUNTIME_BOUNDARY.md)。