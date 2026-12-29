# Tasks

## 1. 前置验证与契约冻结

- [ ] 1.1 （部分：host 可达/ACME 出网/tailnet/主站基线通过；未备案测试域境外 ACME 校验被跨境重置→BLOCKED）验证候选自定义域名边缘主机：公网 80/443 可达、ACME CA 可出网、可经 tailnet 访问 fd-pages NodePort、不影响既有 SafeLine/主站；记录实测证据，若前置不满足则 BLOCKED 并说明
- [x] 1.2 冻结契约：激活 API/状态字段/错误码、`GET /v1/edge/ask` 与 `PAGES_EDGE_ASK_TOKEN` 请求头、环境变量、DNS 指引字段与部署仓边缘配置路径
- [x] 1.3 在部署仓准备自定义域名边缘配置与回滚方案草稿，确认不修改 SafeLine 主站配置

## 2. fd-pages 应用层

- [x] 2.1 扩展域名持久化与 `PgStore` 迁移：激活状态字段、按域授权查询、状态转换幂等与并发安全，保持旧库原地迁移
- [x] 2.2 实现按域授权端点（服务令牌鉴权、TXT 已验证 + 站点可用校验、fail-closed、结构化拒绝原因与审计），覆盖 owner 隔离/保留后缀/暂停/过期/删除场景
- [x] 2.3 实现激活 API 与后台激活流程：未验证 409、pending/provisioning/active/blocked、阻塞项、原地重试、`site.domain.activated` 仅一次、`site.domain.activate` 审计与能力元数据
- [x] 2.4 扩展 SDK/CLI/管理台：`domain activate`、激活状态与阻塞项展示、「一键激活」按钮与轮询；保持 CLI 退出码与 JSON 输出语义
- [x] 2.5 补齐本地自动化测试：正常激活、证书未签发阻塞、DNS 未生效阻塞、重复激活幂等、未验证 409、owner 隔离、删除/暂停/过期撤销与失败恢复

## 3. 自定义域名边缘与部署

- [ ] 3.1 （部分：已实现并部署 cheap3 Caddy+ask shim+tailnet 回源与健康/回滚；公共 ACME 签发因未备案测试域跨境重置未在生产验收）实现并部署自定义域名边缘（Caddy on-demand TLS + ask 回调 + ACME HTTP-01/持久化证书存储 + tailnet 回源 fd-pages），保留 Host 与 `X-FD-Pages-Edge: custom-domain`
- [ ] 3.2 （部分：v0.18 生产清单与 Secret 参数已配置；未创建指向 cheap3 的共享域名 DNS 记录，待可用已备案域名）在生产配置域名边缘参数：`PAGES_CUSTOM_DOMAIN_CNAME_TARGET`、`PAGES_CUSTOM_DOMAIN_EDGE_IPS`、`PAGES_EDGE_ASK_TOKEN`，以及自定义域名目标 DNS 记录；既有主站与 SafeLine 配置不变
- [x] 3.3 边缘配置校验/重复部署/健康与证书到期检查/回滚演练，并写入部署仓与运维文档

## 4. 发布与生产验收

- [x] 4.1 版本升级到 0.18.0，运行 `npm test` 与真实 PG 专项，提交并推送 GitHub `origin/main`
- [ ] 4.2 （部分：CI/image 成功、镜像同步 ccr、清单已更新，fd-pages 资源 Synced/Healthy；all-services-prod 应用级 OutOfSync 由无关 `fd-open-data-crawl-runner` 导致）GitHub Actions `ci`/`image` 成功，镜像同步 ccr，更新 fd-infra-deploy 生产清单，ArgoCD 达到 `Synced/Healthy`
- [ ] 4.3 用真实可控测试域名完成生产全链路：创建→TXT 验证→DNS 指向自定义边缘→一键激活→自动签发可信证书→`tlsStatus=active`/`site.domain.activated` 一次→CLI/管理台同步展示
- [ ] 4.4 （部分：未验证 409、ask 鉴权 fail-closed、NodePort 路由暂停 410/过期/删除 404 与主站不受影响已实测；TLS 缓存证书撤销未能在生产验证）生产负向验收：未验证 409 不触发签发、错误令牌/异常 ask 拒绝、站点暂停 410、域名/站点删除或过期后授权失效、既有 `pages.finddatatech.cloud` 主站访问不受影响
- [ ] 4.5 （部分：README/docs 证据已更新、测试数据与临时凭据已清理；管理台截图与归档 change/蓝图故事归档待生产全链路）更新 README/docs 证据、管理台截图、归档 change 并把蓝图故事双侧登记到归档载体；清理测试数据与临时凭据

## 5. 文档与收尾

- [x] 5.1 更新 `docs/CUSTOM_DOMAINS.md` 与 `docs/STABILITY.md` 的自助流程、拓扑、证书与回滚说明
- [x] 5.2 平台蓝图镜像同步到 gitee/main，单文件 strict 与 changes 关系校验通过（fd-pages 无违规）