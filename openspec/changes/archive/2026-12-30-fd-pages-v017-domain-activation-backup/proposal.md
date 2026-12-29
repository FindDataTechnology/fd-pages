---
stories:
  - us-fp-domain-edge-activation-check
  - us-fp-site-backup-restore
---
# fd-pages v0.17 域名边缘激活自检与站点全量备份恢复

## Stories

- us-fp-domain-edge-activation-check
- us-fp-site-backup-restore

## Why

fd-pages v0.17 已在 Tide BDD sprint `sprint-1798558281512` 中完成两条缺口故事的实现、门禁与串行集成，并发布到生产 v0.17.0：自定义域名边缘激活自检补齐了“TXT 已验证但公网 HTTPS 未必真正生效”的可见性缺口；站点全量备份与可移植恢复补齐了迁移、灾备演练依赖手工拷贝目录与拼数据库的缺口。

本归档 change 把这两条故事从“下一轮 Tide BDD 迭代候选”登记为已有实现与生产验收证据的归档故事，避免 Tide 缺口扫描继续把它们当作未建缺口。

## What Changes

本 change 只补蓝图与证据载体，不改产品代码：

1. 更新 `product-blueprints/fd-pages.yaml`：两条 v0.17 故事双侧登记到本归档 change（`links.changes: [fd-pages-v017-domain-activation-backup]`），版本 bump 到 2；不手改 `status: verified`，由 Tide 看板按已归档证据与验收结算。
2. 记录实现与验收证据：v0.17.0 代码 `68ed361`、Tide 集成 head `254916de`、生产镜像 `sha-68ed361`、部署仓提交 `357d43df`，生产验收详见 `README.md`。

## 证据锚点

- 代码与实现：`src/domain-activation.js`、`src/site-backup.js`、`src/app.js`、`sdk/fd-pages-client.js`、`bin/fd-pages.js`、`src/admin-console.js`，随发布提交 `68ed361` 合入 `main` 并推送 GitHub `origin/main`。
- 本地验证：`npm test` 120 tests / 117 pass / 3 skip / 0 fail（含 `test/domain-activation.test.js` 与 `test/iteration17.test.js`）；真实 PG 专项 `PgStore v0.16` 1 pass。
- 生产验收：`https://pages.finddatatech.cloud` v0.17.0；域名未验证 409 门禁、真实公网探测失败阻塞项与持久化、备份导出摘要与 manifest 校验、CLI 导出/校验/恢复、篡改 422、恶意备份内容扫描 422、恢复保留配置/版本/SPA/备注/owner、重名冲突与改名、公网 base64 恢复、owner 隔离、管理台无头 Chrome 激活自检交互均已实测并清理测试数据归零。
- 已知边界：当前生产边缘为单张多 SAN 平台证书且保留 `finddatatech.cloud` 后缀，任意客户域名无法在边缘自动签发证书；完整四项通过→`tlsStatus=active` 与 `site.domain.activated` 一次事件由本地确定性测试覆盖，生产验收覆盖真实 DNS A 通过与证书/Host 失败路径。