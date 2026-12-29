# 自定义域名与边缘 HTTPS 接入（v0.16 绑定验证 + v0.17 自检 + v0.18 自助激活）

fd-pages v0.16 提供自定义域名的**归属校验、Host 路由、内容服务与 TLS 状态如实回报**；v0.17 增加**域名边缘激活自检**（DNS A、DNS CNAME、边缘 HTTPS 证书、Host 路由四项公网探测）；v0.18 增加**自助激活与自动 HTTPS 闭环**：TXT 归属验证通过后，通过激活 API/CLI/管理台「一键激活」触发激活流程，平台按域向独立自定义域名边缘授权（`GET /v1/edge/ask`），由边缘按域 ACME 自动签发/续期证书并把 Host 请求经 tailnet 转发回 fd-pages，激活状态以 `pending`/`provisioning`/`active`/`blocked` 与阻塞项如实持久化和展示。

## 1. 用户侧流程

1. 创建域名绑定（需 `sites:write`，owner 令牌只能为自己的站点操作）：

```http
POST /v1/sites/<siteId>/domains
Content-Type: application/json

{ "hostname": "shop.example.com" }
```

返回 `201`，包含：

- `id` / `domainId`、`siteId`、`hostname`（小写、去端口、IDNA 转 ASCII 后存储）
- `status`：初始为 `pending`；TXT 验证通过后变为 `active`（表示归属已验证）
- `verification.txtName`：`_fd-pages-verify.<hostname>`
- `verification.txtValue`：`fd-pages-verify=<token>`
- `verification.cnameName`：`<hostname>`
- `verification.cnameTarget`：自定义域名边缘 CNAME 目标，默认 `pages.finddatatech.cloud`（`PAGES_CUSTOM_DOMAIN_CNAME_TARGET` 覆盖）
- `verification.edgeIps`：自定义域名边缘 A 记录 IP 列表（`PAGES_CUSTOM_DOMAIN_EDGE_IPS`，逗号分隔；供 apex 域名直连边缘）
- `tlsStatus` 与 `tls`：未验证时为 `pending_domain_verification`；TXT 验证通过后为 `edge_activation_required`；只有激活流程四项探测全部通过才会变为 `active`。`tls` 含 `checkedAt`、`blockers`、`summary` 与 `note`。
- `activationStatus`（`pending` / `provisioning` / `active` / `blocked`）、`activationBlockers`（阻断项数组，如 `dnsA`、`dnsCname`、`httpsCertificate`、`httpsHost`、`site_suspended`、`site_expired`）、`activationUpdatedAt`（ISO8601 或 `null`）与 `activated`（布尔，终态视图在 `activationStatus=active` 且 `tlsStatus=active` 时为 `true`）。初始为 `pending`、`[]`、`false`。

约束：每站点最多 `maxDomainsPerSite`（默认 10，`PAGES_MAX_DOMAINS_PER_SITE`）；拒绝保留后缀（默认 `finddatatech.cloud` 及其子域，`400 reserved_hostname`）；hostname 全局唯一，冲突返回 `409 domain_taken`；格式非法 `400 invalid_hostname`；配额超限 `429 domain_limit`。

2. 在 DNS 服务商添加 TXT 记录：

```
_fd-pages-verify.shop.example.com  TXT  "fd-pages-verify=<token>"
```

3. 触发验证（`POST /v1/sites/<siteId>/domains/<domainId>/verify`，需 `sites:write`）。
   验证器通过 DNS TXT 查询比对精确值；成功后 `status=active`、返回 `verified=true`、`verifiedAt`，`tlsStatus=edge_activation_required`，写事件 `site.domain.verified`；**此时 `activationStatus` 仍为 `pending`**。失败/未查到返回 `409 domain_not_verified`，不改变已验证状态。验证通过前调用激活接口同样返回 `409 domain_not_verified`，且不向边缘发起证书授权或任何公网探测。

4. 配置域名解析到**自定义域名边缘入口**：

   - CNAME：`shop.example.com -> <PAGES_CUSTOM_DOMAIN_CNAME_TARGET>`（默认 `pages.finddatatech.cloud`）
   - A（apex 或直连）：指向 `PAGES_CUSTOM_DOMAIN_EDGE_IPS` 列出的自定义域名边缘 IP
   - 自定义域名边缘与 SafeLine → 主站链路相互独立，不修改 SafeLine 既有站点/证书配置（部署路径见第 4 节）。

5. **一键自助激活（v0.18）**：

```http
POST /v1/sites/<siteId>/domains/<domainId>/activate
Content-Type: application/json

{}
```

- 需 `sites:write`；owner 令牌只能激活自己的站点，跨 owner 返回 `404 site_not_found`，不存在的域名返回 `404 domain_not_found`；未通过 TXT 归属验证返回 `409 domain_not_verified`（不探测、不入队、不写成功审计）。
- 未处于 `active` 时返回 `202 Accepted`，响应体固定包含：`domainId`、`hostname`、`activationStatus="provisioning"`、`activationBlockers=[]`、`activationUpdatedAt`（ISO8601）、`activated=false`、`tlsStatus` 与 `tls.{status,checkedAt,blockers,summary}`。平台在后台执行与自检相同的四项探测并持久化终态。
- 轮询 `GET /v1/sites/<siteId>/domains/<domainId>`（需 `sites:read`）返回同一份域名视图（`{ domain: <view> }`，含 `activationStatus`、`activationBlockers`、`activationUpdatedAt`、`activated`、`tlsStatus` 与 `tls.*`）：终态为 `activationStatus=active`、`activationBlockers=[]`、`activated=true`、`tlsStatus=active`、`tls.status=active`；或 `activationStatus=blocked`、`activationBlockers` 列出失败项、`activated=false`、`tlsStatus=edge_activation_required`。
- 阻塞项 `activationBlockers` 与自检 `checks` 一一对应（`dnsA`、`dnsCname`、`httpsCertificate`、`httpsHost`）；站点暂停/过期期间触发激活也会以 `activationStatus=blocked` 结束并带 `site_suspended`/`site_expired` 阻塞项。修复 DNS/边缘证书/站点状态后**对同一 domainId 原地重试**即可，不需要重建域名。
- 首次非 `active`→`active` 翻转：写审计 `site.domain.activate`（含 `domainId`、`hostname`、`activated=true`、`activationStatus`、`tlsStatus`、`blockers`）并只发送一次 Webhook `site.domain.activated`（payload 含 `siteId` 与域名视图）。阻塞/失败也写 `site.domain.activate` 审计（`activated=false` 与 `blockers`），不发 `site.domain.activated`。
- 幂等与并发：域名已 `active` 时再次调用激活接口返回 `200 OK`，响应字段同上（`activationStatus=active`、`activationBlockers=[]`、`activated=false`、`tlsStatus=active`），刷新 `activationUpdatedAt`/`tls.checkedAt` 但不重复发事件；重复调用 `POST .../check` 同样返回 `activated=false`；并发触发激活/自检时只有一次非 `active`→`active` 翻转会返回 `activated=true` 并只发一条事件。激活不会修改站点内容、版本或分享。

6. **激活自检（v0.17，保留可用）**：

```http
POST /v1/sites/<siteId>/domains/<domainId>/check
Content-Type: application/json

{}
```

- 需 `sites:write`（owner 令牌只能检查自己的站点，跨 owner 返回 `404 site_not_found`）；域名必须先通过 TXT 归属验证，否则返回 `409 domain_not_verified` 且不发起任何公网探测。
- 与激活流程共用同一份 `tlsStatus`、`tls.*` 与 `activationStatus`/`activationBlockers` 状态；返回 `200` 与 `{ ok, tlsStatus, activated, checkedAt, blockers, checks, activationStatus, activationBlockers, activationUpdatedAt, tls, domain }`。已激活域名自检失败会如实降级为 `edge_activation_required`/`activationStatus=blocked`，修复后再次转为 `active` 时只再发一次 `site.domain.activated`。
- 四项探测：

| 检查项 | 判定内容 | 可能原因（`reason`） |
|---|---|---|
| `checks.dnsA` | 解析主机名 A 记录，要求全部命中平台入口地址（`PAGES_CUSTOM_DOMAIN_EDGE_IPS` 未配置时解析 `PAGES_CUSTOM_DOMAIN_CNAME_TARGET` 的 A 记录） | `ok` / `platform_target_unresolved` / `dns_a_missing` / `dns_a_mismatch` / `dns_lookup_failed` |
| `checks.dnsCname` | 解析主机名 CNAME 并比对平台目标；apex 主机名无 CNAME 但 A 记录已直连平台入口时视为通过（`a_record_direct`） | `ok` / `a_record_direct` / `dns_cname_missing` / `dns_cname_mismatch` / `dns_lookup_failed` |
| `checks.httpsCertificate` | 对 `hostname:443` 发起 TLS 握手，校验证书链受信任、SAN/CN 覆盖主机名（`*.example.com` 仅匹配单层子域）且在当前有效期内 | `ok` / `tls_connect_failed` / `certificate_missing` / `certificate_invalid` / `certificate_hostname_mismatch` / `certificate_expired` / `certificate_not_yet_valid` |
| `checks.httpsHost` | 请求 `https://<hostname>/`（超时 `PAGES_DOMAIN_CHECK_TIMEOUT_MS`，默认 5000ms），要求返回非 5xx 响应且带平台自定义域名路由标识响应头 `X-FD-Pages-Edge: custom-domain` | `ok` / `https_host_unreachable` / `https_host_route_mismatch` / `https_host_http_error` / `https_host_probe_unavailable` |

7. 访问效果（域名激活后）：
   - Host 命中 `status=active` 的自定义域名时，根路径 `/` 直接服务站点当前版本（支持 SPA、根相对 redirect、自定义 404、ETag、Range、HEAD）；非 GET/HEAD 返回 `405`。
   - 站点暂停返回 `410`；站点过期或域名/站点被删除返回带 `X-FD-Pages-Edge: custom-domain` 与 `Cache-Control: no-store` 的 `404`。**任何 Host 既不是平台主机名（`publicBaseUrl`）也不是已绑定未删除自定义域名的请求一律返回该 404，不再落入平台路由返回平台首页**；`localhost` 与 IP Host 仍走平台路由（本地探针/健康检查）。
   - 分享口令 / max_views / 白名单**不适用于自定义域名**（自定义域名是站点级公开访问入口，不经过分享门禁）；HTML 注入绝对地址举报 badge（`token=site:<siteId>`）。
   - SEO：`allow_index=true` 时移除 `X-Robots-Tag` 并在站点没有自定义 `robots.txt` 时输出允许抓取的 `robots.txt`；默认 `allow_index=false` 继续 `noindex`。平台 `/p/<ident>/` 分享链接仍强制 `noindex`。

8. 删除域名：`DELETE /v1/sites/<siteId>/domains/<domainId>` 幂等返回 `{ ok: true, domain }` 并写事件 `site.domain.deleted`。删除后边缘按域授权立即拒绝（`domain_not_found`），Host 返回 404（不再落入平台首页）；重新创建同一 hostname 需重新 TXT 验证后才重新获得授权。修改/删除站点会级联清理域名绑定。

## 2. 自定义域名边缘按域授权端点（v0.18）

专用于自定义域名边缘（Caddy on-demand TLS ask / 路由授权）的服务令牌端点：

```http
GET /v1/edge/ask?domain=shop.example.com
X-FD-Pages-Edge-Token: <PAGES_EDGE_ASK_TOKEN>
```

- 仅接受专用请求头 `X-FD-Pages-Edge-Token`，值必须等于环境变量 `PAGES_EDGE_ASK_TOKEN`（常量时间比较）；**不接受普通管理员/owner Bearer 令牌**。缺失令牌返回 `401`，错误令牌或普通管理员/owner Bearer 令牌返回 `403`，均为结构化拒绝 `{ "allowed": false, "reason": ... }`；`PAGES_EDGE_ASK_TOKEN` 未配置时端点 fail-closed（`503`，任何域名都不被授权）。鉴权失败不产生允许审计或状态变更，响应与审计不出现令牌明文。
- 域名参数缺失/非法（含端口、路径、通配符、`localhost`、IP 等）返回 `400 { allowed: false, reason: "invalid_domain" }`；hostname 按小写、去末尾点、IDNA ASCII 规范化（`SHOP.Example.COM.` 与 `shop.example.com` 等价）。
- 放行判定（仅当全部满足）：域名已绑定到未删除站点、TXT 归属已验证（`status=active` 且 `verifiedAt` 非空；**已通过 TXT 验证但尚未激活 `tlsStatus=edge_activation_required` 也允许**，以便边缘签发证书后激活通过）、hostname 不属于平台保留后缀/平台主机、站点未暂停且未过期。允许返回 `200 { "allowed": true, "domain": "<normalized>", "reason": "ok" }`，仅含这三个字段，不回显站点 id/owner/名称。
- 拒绝原因（`allowed=false`，除非法域名为 `400` 外均为 `403`）：`reserved_hostname`、`domain_not_verified`、`site_suspended`、`site_expired`、`domain_not_found`（域名或站点已删除/不存在）；另有鉴权原因 `missing_token`/`invalid_token`/`edge_ask_unconfigured`。每次请求（含放行与策略拒绝）写审计 `edge.ask`（subject_type=`domain`，subject_id=hostname，detail 含 `hostname`、`allowed`、`reason`，不含令牌）。站点暂停/恢复/过期/删除与域名删除后授权立即失效；边缘必须只对显式 `200` 且 `allowed=true` 的响应放行，网络失败/超时/非 200/非 JSON 一律拒绝（fail-closed）。
- 客户端缓存：边缘侧不做正向授权缓存（或 TTL ≤ 30s）；撤销后新握手立即被拒。

## 3. 管理面、配置与可观测性

- 端点：`GET /v1/domains`（全局，owner 令牌 `403 forbidden_owner_scope`）；`GET/POST /v1/sites/<siteId>/domains`；`GET /v1/sites/<siteId>/domains/<domainId>`（单域名视图）；`POST .../<domainId>/verify`；`POST .../<domainId>/check`；`POST .../<domainId>/activate`（`202`/`200`/`409 domain_not_verified`/`404 site_not_found`/`404 domain_not_found`）；`DELETE .../<domainId>`；`GET /v1/edge/ask`（服务令牌）。
- 域名视图稳定包含：`domainId`/`id`、`siteId`、`hostname`、`status`、`verified`、`verification.{txtName,txtValue,cnameName,cnameTarget,edgeIps}`、`tlsStatus`、`tls.{mode,status,checkedAt,blockers,summary,note}`、`activationStatus`、`activationBlockers`、`activationUpdatedAt`、`activated`、`url`、`createdAt`。
- `/v1/meta`：capabilities 增补 `sites.domain_activate`；webhookEvents 含 `site.domain.activated`；limits 含 `customDomainCnameTarget`、`customDomainEdgeIps`、`domainCheckTimeoutMs`；任何响应/审计/日志均不包含 `PAGES_EDGE_ASK_TOKEN` 或 `PAGES_API_TOKEN`。
- 配置：`PAGES_CUSTOM_DOMAIN_CNAME_TARGET`（默认 `pages.finddatatech.cloud`）、`PAGES_CUSTOM_DOMAIN_EDGE_IPS`（逗号分隔边缘 A 记录 IP）、`PAGES_DOMAIN_CHECK_TIMEOUT_MS`（默认 `5000`）、`PAGES_EDGE_ASK_TOKEN`（边缘按域授权共享令牌；为空时 `/v1/edge/ask` fail-closed）、`PAGES_RESERVED_DOMAIN_SUFFIXES`（默认 `finddatatech.cloud`）。
- Webhook 事件：`site.domain.created`、`site.domain.verified`、`site.domain.activated`、`site.domain.deleted`。
- 审计：`site.domain.create`、`site.domain.verify`、`site.domain.check`、`site.domain.activate`（`domainId`/`hostname`/`activated`/`activationStatus`/`tlsStatus`/`blockers`）、`site.domain.delete`、`edge.ask`（`hostname`/`allowed`/`reason`）。
- 持久化：`pages_site_domains` 新增 `activation_status`、`activation_blockers`、`activation_updated_at`（启动时 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` 原地迁移旧库，并按既有 `tls_status`/`tls_summary` 回填 `active`/`blocked`，保留原域名与 TLS 字段）；`beginSiteDomainActivation` 记录 `provisioning`；`recordSiteDomainActivation`/`recordSiteDomainCheck` 在同一事务（`SELECT ... FOR UPDATE`）内原子更新并返回旧状态，保证并发只有一次非 `active`→`active` 翻转触发事件。
- 管理台 `/admin` 站点详情：域名行显示 TXT + CNAME/A 指引（`cnameTarget` 与 `edgeIps`）、`activationStatus`、`activated`、`activationBlockers`、`activationUpdatedAt`、`tls.status` 与最近自检摘要；提供「一键激活」按钮（调用 `/activate` 后每 500ms 轮询 GET 单域名端点直到 `active`/`blocked`）与保留的「激活自检」按钮。
- CLI：`fd-pages domain list <siteId>|--all`、`domain add <siteId> <hostname>`（输出 TXT、CNAME 与边缘 A 指引）、`domain verify`、`domain check`、`domain activate <siteId> <domainId> [--json]`（轮询到终态：`active` 退出码 0、`blocked` 退出码 2；`--json` 输出终态域名视图）、`domain delete`。
- SDK：`listDomains` / `addDomain` / `verifyDomain` / `checkDomain` / `getDomain(siteId, domainId)` / `activateDomain(siteId, domainId)`（`202` provisioning 响应对应或已 `active` 时 `200`）/ `deleteDomain`。

## 4. 部署仓边缘配置与回滚（v0.18）

自定义域名边缘是**独立入口**，与既有 `pages.finddatatech.cloud` → SafeLine 雷池 → cheap-1 Caddy → fd-pages 主站链路隔离，**不修改 SafeLine 主站配置与既有证书**。

- 部署仓路径（fd-infra-deploy）：`edge/custom-domains/Caddyfile`（Caddy v2.11 on-demand TLS，`:443` 用 TLS-ALPN-01；证书存储 `/var/lib/custom-domain-edge/caddy-data`；按 Host 反代到 tailnet 内 fd-pages NodePort `100.64.0.11/100.64.0.12:31924`，保留原始 Host 与 `X-FD-Pages-Edge: custom-domain`）与 `tools/host/custom-domain-edge/`（`ask-shim.py`、两个 systemd 单元、`install.sh install|check|health|rollback`、README）。Caddy 的 `on_demand_tls ask` 回调不能附加自定义请求头，因此由边缘本机 `127.0.0.1:20199` 的 `ask-shim.py` 接收 `?domain=`，再以 `X-FD-Pages-Edge-Token` 调用 fd-pages `GET /v1/edge/ask`；仅当上游返回 `200` 且 JSON `allowed=true` 时回 `200`，超时（2s）/非 200/非 JSON/`allowed!=true` 一律 `403`（fail-closed）。shim 日志只记录 hostname/decision/reason，不记录令牌。
- 主机侧现状（cheap3，`103.236.94.60`）：Caddy v2.11.4 安装到 `/usr/local/bin/caddy`，配置 `/etc/custom-domain-edge/Caddyfile`，令牌在 root 0600 `/etc/custom-domain-edge/edge.env`，`custom-domain-caddy.service` + `custom-domain-ask-shim.service` 以 `custom-edge` 用户运行；`:443` 监听，`http_port 18080`（cheap3 的 80 被既有 `dl-caddy` docker-proxy 占用，未改动）。
- 边缘故障/异常策略：ask 回调超时（2s）、非 `200`、非 JSON、`allowed!=true` 一律拒绝签发/复用；不绕过 fd-pages 的 TXT 归属验证、保留后缀与 owner 隔离。
- 健康与可观测：`install.sh check` 检查两个 systemd 单元、`:443`/`127.0.0.1:20199` 监听、ask shim 健康、保留域被拒绝（`403`）、fd-pages `/v1/edge/ask` 直连契约（`allowed=false` 且响应不含令牌）、Caddy 数据目录可写、可选 hostname 证书到期 ≥ 30 天，以及 `https://pages.finddatatech.cloud/healthz` 主站仍 `200`。
- 部署/校验/回滚：1) 部署仓变更应用并 `caddy validate`；2) 灰度验证保留后缀拒绝、测试域名 TXT→DNS→自动签发→激活 active→暂停/删除撤销返回 410/404；3) 确认主站健康与证书不受影响；4) 回滚由 `install.sh rollback [backup-ts]` 恢复 `/var/lib/custom-domain-edge/backups/<ts>` 中上一版 Caddyfile/单元/shim 并重启两单元、复用 `check`；fd-pages 侧删除域名/暂停站点立即撤销按域授权，必要时清空 `PAGES_EDGE_ASK_TOKEN` 使 ask 端点 fail-closed。
- 已知网络约束（2026-12-30 实测）：cheap3 为国内节点，未备案测试域名（`*.sslip.io`）从境外 ACME 验证端访问会被跨境/SafeLine 前链路重置（Let's Encrypt TLS-ALPN/HTTP-01 与 ZeroSSL HTTP-01 均 `Connection reset by peer`，且 80 端口由既有 `dl-caddy` 占用）；国内访问该未备案域名可到达 Caddy。因此「任意未备案客户域名自动签发公共可信证书」在国内边缘无法完成生产验收，需要 ICP 备案域名入口或境外边缘主机；部署仓 README 已记录该限制与后续安装步骤。

## 5. 后续自动化条件

自动签发任意客户域名证书由独立自定义域名边缘按域 ACME 完成：边缘通过 `GET /v1/edge/ask` 以 `X-FD-Pages-Edge-Token` 向 fd-pages 授权，fd-pages 只对 TXT 已验证且站点未暂停/未过期/未删除的域名返回允许；激活接口/管理台/CLI 轮询 `GET /v1/sites/<siteId>/domains/<domainId>` 确认 DNS/证书/Host 路由全部通过后才持久化为 `active`。相关稳定性与备份方案见 [STABILITY.md](./STABILITY.md)，动态运行时边界见 [RUNTIME_BOUNDARY.md](./RUNTIME_BOUNDARY.md)。