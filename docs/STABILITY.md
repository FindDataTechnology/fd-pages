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