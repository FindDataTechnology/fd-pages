# 全球访问与稳定性（v0.16 边界与运维手册）

本文记录 fd-pages 当前的生产拓扑、已具备的稳定性能力、以及全球 CDN / 高可用 / 备份的落地方式与边界。目标：对外承诺与现状一致。

## 1. 当前生产拓扑

```
用户 → pages.finddatatech.cloud (103.236.89.212)
     → SafeLine 雷池 WAF site 31 (社区版，站点上限 10，管理 API 仅 loopback)
     → cheap-1 (100.64.0.11) Caddy :8080 (单张多 SAN 平台证书，ACME 续期在 cheap3 写 /mnt/acme-c1)
     → cheap 集群 NodePort 31924
     → fd-prod/fd-pages Deployment (1 replica, PVC fd-pages-data 挂 /data)
     → 共享 PostgreSQL 5432 fd_pages 库 (role fd_pages，逻辑隔离)
```

单区单副本，当前不是全球多活，也没有自动 CDN。SLA 边界：服务可用性取决于 cheap 集群、cheap-1 边缘、SafeLine 与共享 PG。

## 2. 已具备的稳定性能力（v0.16 前已实现）

- 健康检查：`GET /healthz`（进程存活）、`GET /readyz`（数据库健康）、`/metrics` Prometheus 指标（含 uptime、站点/分享/下载/GC 统计）。
- 版本定时发布 worker 使用条件更新 `(scheduled_version, scheduled_activate_at)` 保证多副本安全；Webhook 投递 worker 与 GC 均落库，不依赖单进程内存状态（内存存储仅用于测试，生产强制 PG）。
- 站点文件版本化、回滚、导出 ZIP、清单 sha256；上传 zip 限制文件数与单文件大小；内容安全扫描默认 `block`。
- 管理 API 作用域令牌、owner 隔离、只存哈希；deploy token 只存哈希；分享可撤销/过期/暂停/口令/IP 白名单。
- 部署：镜像由 GitHub Actions 构建并同步到 ccr，部署仓 `all-services/prod/fd-pages.yaml`，ArgoCD `all-services-prod` 对账。

## 3. 全球访问（CDN）方案

现状：所有请求回源到单点 cheap 集群（中国国内），无 CDN，境外访问延迟与可用性无保障。

建议落地顺序（不改 fd-pages 代码即可先做）：
1. 将 `pages.finddatatech.cloud`（以及已激活的自定义域名）接入全球 CDN（如 Cloudflare 或国内可合规备案的 CDN），回源到 `103.236.89.212` 或集群稳定入口。
2. 缓存策略：静态资源（`/p/<slug>/...` 非 HTML、自定义域名静态资源）可按扩展名设长缓存；HTML 与 `/admin`、`/v1/*`、`/deploy/*`、`/healthz`、`/readyz`、`/metrics` 不缓存。当前响应 HTML 为 `Cache-Control: no-cache`（带 ETag 协商），静态资源同样 `no-cache`，CDN 侧可覆盖或后续版本按资源类型放开（需要同步调整测试与分享口令/次数语义）。
3. 若目标市场在中国大陆境外，需同步评估备案/域名与出口合规；cheap 集群出口受限，镜像同步走 cheap9 relay/skopeo。

## 4. 高可用（HA）与多副本

当前限制：`fd-pages` 为 1 replica + PVC `fd-pages-data`（ReadWriteOnce，站点文件落本地卷）。直接把 replica 调到 2 且共享同一 PVC 在多数云盘上会因 RWO 挂载失败或文件不一致出问题。

落地路径：
- 最小 HA（推荐下一步）：把站点文件存储从 PVC 迁到 S3 兼容对象存储（如集群外 RustFS/对象存储），DB 保持共享 PG；应用层已无进程内必需状态（schedule/webhook/GC 多副本安全），之后 Deployment 扩到 2+ replicas + PodDisruptionBudget + 反亲和，Service/NodePort 负载均衡。
- 过渡方案：至少对 PG 做定时备份与快速恢复演练；单副本故障时由 K8s 重启，RTO 取决于调度与卷挂载。
- 边缘：多入口 VIP/多 Caddy 实例 + SafeLine 高可用需单独规划；当前 SafeLine 社区版是单点。

## 5. 备份与恢复（遵守既有备份裁决）

**不要**在 cheap 集群（cheap-ts）内保存备份：不建 backup PVC、不写集群内卷。备份副本放集群外受控位置，如 windows-laptop（100.64.0.10）或 admin 的 RustFS（100.64.0.5）。

需要备份的两类数据：
1. PostgreSQL `fd_pages` 库：`pg_dump -Fc` 定期导出（业务表含 sites/shares/versions/domains/tokens/webhooks/audit 等），保留多代；导出文件校验后传输到外部备份位置。
2. 站点文件 PVC `fd-pages-data`（`/data/sites`）：可用 `kubectl cp` 或临时 Pod tar 打包同步到同一外部位置；恢复时解包回 PVC。

恢复演练步骤（至少季度一次，在非生产库/目录验证）：
1. 在临时库 `fd_pages_restore_test` 执行 `pg_restore --no-owner --role=fd_pages -d ...`（或先建库并授权）。
2. 解包站点文件到临时 `PAGES_DATA_DIR`，启动 fd-pages 指向该库与目录。
3. 调用 `/readyz`、`/v1/meta`、抽查站点页面/manifest/digest 与下载；确认后再切换生产。

备份脚本/计划（由运维在集群外定时执行）：

```bash
# 示例：在能访问集群的运维机执行，输出直接送到外部备份主机，不落 cheap 集群卷
kubectl -n postgres exec postgres-0 -- pg_dump -U app -Fc -d fd_pages > /tmp/fd_pages_$(date +%F).dump
scp /tmp/fd_pages_$(date +%F).dump backup-host:/backup/fd-pages/
# 站点文件
kubectl -n fd-prod exec deploy/fd-pages -- tar czf - -C /data sites > /tmp/fd_pages_sites_$(date +%F).tgz
scp /tmp/fd_pages_sites_$(date +%F).tgz backup-host:/backup/fd-pages/
rm -f /tmp/fd_pages_*.dump /tmp/fd_pages_sites_*.tgz
```

## 6. 本轮未自动化的部分（诚实边界）

- CDN 接入、对象存储文件后端、多副本 Deployment/PDB、SafeLine 多活、备份定时任务与恢复演练脚本**尚未在本轮实施**（涉及生产基础设施与外部账号，需单独变更窗口）。本轮交付的是明确的现状、方案与操作手册；如需我继续在部署仓实施其中某项，可按部署仓流程逐项落地。

## 7. 自定义域名独立边缘（v0.18 方案与回滚策略）

### 7.1 拓扑定位

自定义域名边缘是**独立于 SafeLine 主站链路**的新入口：用户域名 DNS（CNAME 到 `PAGES_CUSTOM_DOMAIN_CNAME_TARGET` 或 A 到 `PAGES_CUSTOM_DOMAIN_EDGE_IPS`）→ 自定义域名边缘（Caddy on-demand TLS，按域 ACME 自动签发/续期，持久化证书存储）→ 经 tailnet 转发到 fd-pages NodePort（保留原始 Host）。`pages.finddatatech.cloud` → SafeLine 雷池 → cheap-1 Caddy 的主站链路与配置**保持不变、不受影响**。

### 7.2 部署仓路径与配置契约

- fd-infra-deploy 仓 `edge/custom-domains/Caddyfile`：Caddy 自定义域名边缘配置，包含 `on_demand_tls` ask 回调指向 fd-pages `GET /v1/edge/ask?domain={host}` 并带请求头 `X-FD-Pages-Edge-Token`（值来自 `PAGES_EDGE_ASK_TOKEN`，不落日志/不提交明文）；ACME 账户与证书存储目录持久化；按 Host 反代到 fd-pages NodePort 并透传 `X-FD-Pages-Edge` 等响应头；ask 失败/超时/非 200/非 `allowed:true` 一律 fail-closed 拒绝签发。
- fd-infra-deploy 仓 `tools/host/custom-domain-edge/`：主机侧安装、`validate`/`check` 健康检查（Caddy 配置语法、ask 回调连通性与保留域拒绝校验、证书存储可写、证书到期时间告警阈值 ≥30 天）、证书续期巡检与 `rollback` 脚本；部署/回滚操作文档。
- fd-pages 侧环境变量：`PAGES_EDGE_ASK_TOKEN`（与边缘配置一致，空值 fail-closed）、`PAGES_CUSTOM_DOMAIN_CNAME_TARGET`、`PAGES_CUSTOM_DOMAIN_EDGE_IPS`、`PAGES_DOMAIN_CHECK_TIMEOUT_MS`、`PAGES_RESERVED_DOMAIN_SUFFIXES`。
- 认证与撤销：边缘只用专用服务令牌头 `X-FD-Pages-Edge-Token` 调 `GET /v1/edge/ask`；fd-pages 仅对 TXT 已验证、站点未暂停/未过期/未删除的域名返回 `allowed:true`（200）；暂停站点访问返回 410，过期/删除/未知 Host 返回带 `X-FD-Pages-Edge: custom-domain` 与 `Cache-Control: no-store` 的 404，不再落入平台首页；撤销立即生效（每次 ask 实时查库，边缘不长期缓存授权）。

### 7.3 发布、校验与回滚演练

1. 部署前：在 fd-infra-deploy 校验 `edge/custom-domains/Caddyfile` 语法并确认主站 SafeLine/Caddy 配置未被修改；边缘主机 `tools/host/custom-domain-edge/` 校验 ask 端点连通、保留后缀被拒、证书目录权限与磁盘空间充足。
2. 发布：部署边缘配置并重载服务；健康检查脚本验证进程监听、ask 回调返回结构符合契约、证书存储持久化；观察既有 `pages.finddatatech.cloud` `/healthz` 与主站证书无变化。
3. 验证（使用真实可控测试域名）：TXT 验证 → DNS 指向边缘 → `POST .../domains/<id>/activate` 返回 202 → 轮询到 `active` → HTTPS 返回正确站点内容与 `X-FD-Pages-Edge: custom-domain` → 暂停返回 410 → 恢复 200 → 过期/删除返回 404 且 `/v1/edge/ask` 拒绝；证书复用与续期不要求逐域重启。
4. **回滚**：部署前保留上一版配置与证书存储快照；故障时在部署仓 `git revert`/恢复 `edge/custom-domains/Caddyfile` 备份并执行 `tools/host/custom-domain-edge/` 的 rollback 流程重载边缘服务，确认主站 `pages.finddatatech.cloud` 与 SafeLine 链路恢复原状；如需立即停止所有自定义域名证书签发，清空 fd-pages 的 `PAGES_EDGE_ASK_TOKEN`（ask 端点 fail-closed 503），并在 fd-pages 删除/暂停对应域名使 Host 返回 404/410。回滚后重新运行健康检查与主站冒烟。

> 说明：以上部署仓与边缘主机侧落地（任务 1.3/3.x/4.x）涉及独立仓库与生产主机，不在 fd-pages 工作树内直接执行；本仓库提供应用侧契约、自动化测试与可操作的回滚方案，部署阶段按上述路径实施并留存实测证据。