# Tasks

## 1. v0.17 实现与集成

- [x] 1.1 Tide BDD sprint `sprint-1798558281512` 完成 `us-fp-domain-edge-activation-check` 与 `us-fp-site-backup-restore` 两个 packet 的实现、门禁与串行集成（集成 head `254916de`）
- [x] 1.2 发布提交 `68ed361` 将版本号升级到 `0.17.0`，`npm test` 120 tests / 117 pass / 3 skip / 0 fail，合入 `main` 并推送 GitHub `origin/main`
- [x] 1.3 GitHub Actions `ci`/`image` 成功，镜像 `sha-68ed361` 同步到 ccr，部署仓提交 `357d43df` 更新生产清单，ArgoCD `all-services-prod` 达到 `Synced/Healthy`

## 2. 生产验收

- [x] 2.1 `/healthz`、`/v1/meta`、`/admin` 验证 v0.17.0、capabilities 67、webhookEvents 16、limits 与 v0.17 管理台控件
- [x] 2.2 域名激活自检验证未验证 409、保留后缀 400、真实公网 DNS A 通过、证书/Host 失败阻塞项持久化、重复自检与审计；完整四项通过/幂等/降级由本地确定性测试覆盖
- [x] 2.3 备份导出、CLI 导出/校验/恢复、篡改 422、恶意备份内容扫描 422、raw/base64 恢复、配置/版本/SPA/备注/owner 保留、重名冲突与改名、owner 隔离、公网页面与资源 sha256 验证
- [x] 2.4 管理台无头 Chrome 验证登录版本、域名「激活自检」按钮、失败提示与阻塞项/最近自检展示并保存截图
- [x] 2.5 清理全部测试站点、域名、分享、Webhook 与令牌，生产业务表计数归零，审计保留

## 3. 产品蓝图与归档

- [x] 3.1 更新 `product-blueprints/fd-pages.yaml`：两条故事登记本归档 change，版本 `version: 2`、`updated: 2026-12-30`
- [x] 3.2 更新 `README.md` 记录 v0.17.0 本地验证、生产状态与生产验收证据
- [x] 3.3 同步平台镜像蓝图并推送平台仓库 main