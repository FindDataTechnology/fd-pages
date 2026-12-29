---
stories:
  - us-fp-site-publishing
  - us-fp-operations-governance
  - us-fp-custom-domain-seo
  - us-fp-content-safety-integrations
---
# fd-pages v0.1–v0.16 基线证据载体

## Stories

- us-fp-site-publishing
- us-fp-operations-governance
- us-fp-custom-domain-seo
- us-fp-content-safety-integrations

## Why

fd-pages 在 v0.1–v0.16 已上线并经过生产实测：站点发布与版本管理、受控分享与下载上限、配额/令牌/审计/Webhook/分析、自定义域名与 SEO 开关、内容安全扫描、base64 上传、Git 部署、SDK/CLI/管理台均已落地（代码 `273ce91`，生产镜像 `sha-273ce91`，生产验收记录见 `README.md` 与 `docs/CUSTOM_DOMAINS.md`）。

此前这些能力没有登记到 Tide 产品蓝图，Tide 的缺口扫描会把它们当作未建故事。本载体 change 用于把四条基线故事登记为已归档证据，使后续 Tide sprint 只关注新的故事缺口（域名激活自检、站点备份恢复等），而不是重复建设已上线能力。

## What Changes

本 change 只补蓝图与证据载体，不改产品代码：

1. 新增 `product-blueprints/fd-pages.yaml`：按能力面聚合 4 条基线故事 + 2 条下一轮故事，全部带 Given/When/Then 验收场景。
2. 将 4 条基线故事双侧登记到本归档 change（`links.changes: [fd-pages-v01-v16-baseline]` + 本文件 frontmatter `stories:`）。
3. 不手改 `status: verified`；基线故事保持 `ready`，由 Tide 看板按已归档证据与后续验收结算。

## 基线证据锚点

- 代码与文档：`/Users/chengsishi/finddata/fd-pages` main `273ce91`（README 记录了 v0.16.0 生产验收与本地测试 98 tests/95 pass/3 skip）。
- 本地测试：`test/iteration16.test.js` 6 项、真实 PG 集成 3 项、`npm test` 95 pass。
- 生产验收：自定义域名 DNS TXT/Host 路由/保留后缀/重复冲突、SEO allow_index 与 `/p/` 强制 noindex、内容安全 422 `content_blocked` 与审计、owner 令牌隔离、base64 公网上传、Git 部署 GitHub 归档、CLI 全链路、管理台无头 Chrome 交互均已实测并清理测试数据归零。
