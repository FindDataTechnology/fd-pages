---
stories:
  - us-fp-domain-self-service-activation
  - us-fp-custom-domain-edge-tls
---
# fd-pages v0.18 自定义域名自助 HTTPS 激活

## Stories

- us-fp-domain-self-service-activation
- us-fp-custom-domain-edge-tls

## Why

v0.17 已经能把「域名已创建」与「公网 HTTPS 真正激活」区分开：未完成边缘配置时保持 `edge_activation_required` 并列出阻塞项。但真实生产依然依赖运维手工改 SafeLine/Caddy 与静态多 SAN 证书清单：SafeLine 社区版站点上限 10，平台证书只覆盖固定平台域名，任意客户域名无法自助完成可信 HTTPS 激活。

下一轮把这件事收口成用户可自助、平台可自动、生产可验收的闭环：fd-pages 负责任务编排与按域授权，独立自定义域名边缘负责 on-demand TLS/ACME 签发与回源，不再受 SafeLine 站点上限与静态 SAN 清单限制。

## What Changes

1. **fd-pages 自定义域名自助激活**
   - 新增域名激活 API：`POST /v1/sites/<siteId>/domains/<domainId>/activate`（`sites:write`，owner 隔离），返回可查询的激活状态；CLI 新增 `domain activate <siteId> <domainId>`；SDK 新增对应方法；管理台域名行新增「一键激活」与进度/阻塞项展示。
   - 激活状态机：`pending` → `provisioning` → `active` / `blocked`，失败带具体 `blockers`，修复后支持原地重试；仅四项探测通过才写 `tlsStatus=active` 并触发一次 `site.domain.activated`，重复调用幂等。
   - 新增内部按域授权端点：`GET /v1/edge/ask?domain=<hostname>`（或等价路径），使用独立共享服务令牌 `PAGES_EDGE_ASK_TOKEN`（请求头校验），仅对 TXT 已验证、站点未暂停/未过期且未删除的域名返回允许；否则拒绝；fd-pages 不可用时边缘 fail-closed。该端点不做 owner 数据回显，不绕过既有域名归属、保留后缀与配额约束。
   - 域名激活/阻塞/撤销写审计（如 `site.domain.activate`）并保持 `site.domain.activated` Webhook 一次性语义；环境变量和 `/v1/meta` 能力/限制同步更新。
2. **独立自定义域名 HTTPS 边缘**
   - 在部署仓新增独立自定义域名边缘入口（候选为 Caddy on-demand TLS；不占用/不改动 SafeLine 现有主站站点与证书链路），按 fd-pages 的 ask 授权决定是否签发证书，自动完成 ACME HTTP-01（或 TLS-ALPN）签发与续期，证书存储持久化。
   - 边缘将 Host 请求经 tailnet 转发到 fd-pages NodePort，保留 Host 与 `X-FD-Pages-Edge: custom-domain` 响应头；不需要逐域重启，删除/暂停/过期后授权失效，fd-pages 路由返回明确 404/410。
   - 提供可重复部署、配置校验、健康/证书到期可观测检查与回滚手册；生产配置 `PAGES_CUSTOM_DOMAIN_CNAME_TARGET`/`PAGES_CUSTOM_DOMAIN_EDGE_IPS`/`PAGES_EDGE_ASK_TOKEN` 指向新边缘。
3. **文档与证据**
   - 更新 `docs/CUSTOM_DOMAINS.md`（用户自助流程、DNS 指引、激活状态与撤销语义）、`docs/STABILITY.md`（边缘拓扑与运维/回滚）、`README.md`（v0.18 证据）。
   - 生产使用真实可控测试域名完成 TXT→DNS→自动签发→active→删除/暂停撤销全链路验收并清理测试数据；本地/集成测试覆盖失败、幂等与边界路径。

## 目标架构与契约

- **自定义域名边缘**：独立公网 80/443 入口，具有 ACME CA 出网能力，经 tailnet 反向代理到 `fd-pages` NodePort；不得影响既有 `pages.finddatatech.cloud`/SafeLine 主站。
- **DNS 指引**：客户域名 TXT 验证记录沿用 `_fd-pages-verify.<hostname>`；CNAME/A 指向平台自定义域名边缘入口（由 `PAGES_CUSTOM_DOMAIN_CNAME_TARGET` 与 `PAGES_CUSTOM_DOMAIN_EDGE_IPS` 配置）。
- **按域授权**：边缘 on-demand TLS 的 ask 回调携带 `PAGES_EDGE_ASK_TOKEN` 调用 fd-pages；fd-pages 对 allow/deny 做结构化 JSON 返回并记录审计；边缘对 ask 失败/超时按拒绝处理（fail-closed）。
- **激活状态**：域名响应保留 `tlsStatus` 与 `tls.{status,checkedAt,blockers,summary}`，并暴露激活进度字段（如 `activationStatus`/`activationBlockers`/`activationUpdatedAt`）；CLI/SDK/管理台统一消费同一份状态。
- **前置验证（Phase 0 闸门）**：先验证候选边缘主机公网 80/443 可达、ACME CA 连通与 tailnet 回源可用，记录证据；若无法满足，标记 BLOCKED 并停止后续假实现，不伪造证书签发或生产验收。

## 验收口径

- 对应蓝图故事 `us-fp-domain-self-service-activation` 的 A1–A3 与 `us-fp-custom-domain-edge-tls` 的 A1–A3。
- 生产验收必须用真实可控测试域名跑通全链路，并验证未验证 409、ask 拒绝、站点暂停 410、删除/过期撤销、SafeLine 主站不受影响；验收后清理测试站点/域名/令牌/证书测试记录，生产业务表归零或回到基线。

## 非目标

- 不自研 WAF/CDN，不改 SafeLine 主站站点与平台证书链路，不承诺全球 CDN/多活。
- 不在 cheap 集群内保存备份，不改变既有备份裁决。
- 本轮不改造对象存储、多副本或备份定时任务。