# 全球访问与稳定性（v0.19 边界与运维手册）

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

## 2.1 主动可观测与告警（v0.20）

- 应用 `/metrics` 在既有业务指标之外新增：
  - HTTP 请求计数 `fd_pages_http_requests_total{route,status_class}` 与耗时直方图 `fd_pages_http_request_duration_seconds{route,le}`（只按有限 route 分组，不把分享 token 写进标签）。
  - 数据盘容量 `fd_pages_data_fs_free_bytes` / `fd_pages_data_fs_total_bytes`、站点配额 `fd_pages_storage_quota_bytes`、已激活自定义域名 `fd_pages_custom_domains_active`。
  - 定时发布积压 `fd_pages_scheduled_activations_pending` / `_overdue` / `_oldest_overdue_seconds`、Webhook 积压与失败 `fd_pages_webhook_deliveries_pending` / `_oldest_pending_seconds` / `_failed_recent_24h`。
- 主动告警线在部署仓 `fd-infra-deploy`：`tools/host/fd-pages-alerts.py` 安装在 cheap3 `/usr/local/sbin/fd-pages-alerts.py`，cron `/etc/cron.d/fd-pages-alerts` 每 5 分钟运行一次，状态落 `/var/lib/fd-pages-alerts.state.json`，日志 `/var/log/fd-pages-alerts.log`。
- 检查规则：公网 `/healthz`+`/readyz`、内部 NodePort `/readyz`、`/metrics` 抓取、非 system 路由 5xx 比例（近 5 分钟 ≥20 请求且 ≥5%，或绝对 ≥3 个 5xx）、管理接口 P95（近 5 分钟 ≥10 请求且 >1s）、数据盘剩余（<20% 或 <512MiB）、站点配额（≥90%）、备份心跳（>26h 或 verify/consistency 异常）、恢复演练（>8 天或失败）、定时发布逾期 >0、Webhook 待投递超过 5 分钟或 >100 条、近 24h Webhook 最终失败 >0、自定义域名边缘证书到期 ≤14 天或 active 域名无证书、GC 超过 2h5m 未完成。
- 告警投递复用集群 `fd-prod` Secret `mattermost-alert-webhook` 的 `url`（通过受限 SA kubeconfig 读取，不落日志/仓库）；同一告警报文 30 分钟重复提醒，恢复时发一次恢复通知；指标缺失判 UNKNOWN 并保留上次 firing 状态，不伪造恢复。
- 备份与恢复仍有独立兜底：cron 每日 `check` 校验心跳/远端最新 bundle/磁盘余量，失败也直接 POST Mattermost。

生产验收（2026-12-30，v0.20.0 / 代码 `3a0f08d` / 镜像 `sha-3a0f08d`）：
- 应用公网 `/healthz` 返回 `0.20.0`；内部 `http://127.0.0.1:31924/metrics` 实测含上述全部新指标（配额 `4294967296`、数据盘 free/total、请求计数与直方图、积压指标等），且请求标签仅有限 route/status_class，不含分享 token。
- cheap3 dry-run 14 条规则：`service-public`、`service-internal`、`metrics-scrape`、`storage-disk`（15.3GiB/29.9GiB，51.1% 空闲）、`storage-quota`（0/4GiB）、`backup-heartbeat`（bundle `20261229T221713Z`）、`restore-drill`、`scheduled-backlog`、`webhook-backlog`、`webhook-failures`、`domain-cert-expiry`（无 active 域名）、`gc-stalled` 均 OK；`http-5xx-rate` 与 `admin-latency-p95` 仅首次基线 UNKNOWN，符合设计。
- cron 首次自动执行（07:30:01 CST）进入日志 `/var/log/fd-pages-alerts.log`：`evaluated=14 firing=0 unknown=2 delivery_failures=0`；状态 `/var/lib/fd-pages-alerts.state.json` 落盘。
- 真实告警闭环：用临时状态 + 不存在的备份心跳路径触发 `[fd-pages][告警] 备份心跳异常`，Mattermost webhook 返回成功；同状态立即重跑 `sent=0`（去重有效）；恢复正常心跳后发出 `[fd-pages][恢复] 备份心跳异常`，临时状态清理。
- 证书与规则红测：临时自签证书 60 天判 OK、5 天判 FIRING；本地 mock 验证 5xx 比例、管理接口 P95、`/metrics` 失败与 `/readyz` 失败告警，且指标缺失时保持原 firing 状态、不误发恢复；其余容量/配额/积压/GC/备份 verify 异常/演练失败判定由单元级断言覆盖。
- 镜像发布注意：`sha-3a0f08d` 首次在 ccr 尚未回灌时触发 `ImagePullBackOff`，已回滚保服务并在确认 ccr 可拉（一次性 Pod `pull-ok`）后重新部署；同时把 `finddata-business/fd-pages` 补入部署仓 `tools/relay/repos.conf` 并部署到 cheap9，后续构建的 `sha-*` tag 会自动回灌。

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

## 5. 备份与恢复（v0.19 已自动化）

**不在 cheap 集群（cheap-ts）内保存备份**：不建 backup PVC、不写集群内卷。最终副本落在集群外的 windows-laptop（`chengsi@100.64.0.10`）`D:\fd-backups\fd-pages`；cheap3 仅做短时 staging 与定时调度。部署仓真源与详细运维手册见 `fd-infra-deploy/docs/volume-and-db-backup-restore.md` §6。

### 5.1 自动化编排

- 调度（cheap3 宿主 cron `/etc/cron.d/fd-pages-backup`，真源 `fd-infra-deploy/tools/host/cron.d-cheap3/fd-pages-backup`，CST）：每日 **04:47** `run` 备份；每日 **09:23** `check` 心跳/最新包检查；每周日 **05:41** `restore-test` 一键恢复演练。
- 主脚本：cheap3 `/usr/local/sbin/fd-pages-backup.sh`（真源 `fd-infra-deploy/tools/host/fd-pages-backup.sh`）。
- 远端 helper：Windows `C:\fd-tools\fd-pages-sink.ps1`（真源 `fd-infra-deploy/tools/host/fd-pages-sink.ps1`），提供 `free/mkdir/verify/rmdir/rm/prune/latest`。

### 5.2 备份内容与落盘契约

每次 `run` 生成一个 UTC 时间戳 bundle（如 `20261229T221713Z`）：

1. **PostgreSQL `fd_pages` 库**：`kubectl -n postgres exec postgres-0 -- pg_dump -U fd_pages -d fd_pages -Fc -Z6 > db.dump`，并用 `pg_restore --list` 核对包含 `pages_sites`。
2. **站点文件 PVC `/data/sites`**：`kubectl -n fd-prod exec deploy/fd-pages -- tar czf - -C /data sites > sites.tar.gz`，并校验归档可读。
3. **`manifest.json`**：记录 `db.bytes/sha256`、`sites.bytes/sha256/files`、业务表计数 `sites/versions/shares/domains`、备份前后计数与 `consistency.stable`、生产镜像版本。
4. 上传到 `windows-laptop:D:/fd-backups/fd-pages/<ts>/`：先 `db.dump`、`sites.tar.gz`，**最后** `manifest.json`（manifest 存在才视为完整 bundle）；每个文件用 helper 做远端 `size+sha256` 双端核验。
5. 远端保留最近 **7** 个完整 bundle（按 bundle 名倒序，带 manifest 才计入），并清理超过 2 天的不完整目录；cheap3 本地 staging `/var/backups/fd-pages` 成功后只留最近 **1** 份。
6. 空间门：远端 D: 可用 ≥ 8 GiB、cheap3 staging 可用 ≥ 1 GiB；不足时失败并告警，不静默跳过。

### 5.3 失败告警与心跳

- 任一步失败（`pg_dump`、tar、上传、核验、轮转、心跳检查等）会 POST 一条 `[fd-pages]` 文本到集群既有 Mattermost webhook（Secret `fd-prod/mattermost-alert-webhook` 的 `url` 键），不打印任何 token/密码；该 webhook 读取权限仅授予备份 SA。
- 成功写心跳 `/var/lib/fd-pages-backup.last`（含 bundle、远端路径、大小/sha256、计数、`verify=sha256-ok`）；**只有远端双端核验通过后才写**。
- `check` 检查：心跳 ≤ 26 小时、Windows 远端最新完整 bundle 与心跳 bundle 一致、D: 可用 ≥ 8 GiB；任一不满足 exit 1 并告警。
- 最小权限凭据（已落地，不提交仓库）：`fd-prod` SA `fd-pages-backup` + Secret `fd-pages-backup-token` + Role/RoleBinding `fd-pages-backup`（Pod get/list/watch/create/delete、pods/exec、pods/portforward、pods/log、Deployment get、仅 `fd-pages-env` 与 `mattermost-alert-webhook` 两个 Secret get）；`postgres` namespace Role/RoleBinding `fd-pages-backup-postgres`（Pod get/list + pods/exec）；cheap3 `/etc/fd-pages-backup/kubeconfig`（600）；`/root/.ssh/fd_pages_backup` 已把公钥加入 Windows `C:\ProgramData\ssh\administrators_authorized_keys`。

### 5.4 一键恢复演练（`restore-test`）

`restore-test` 默认从 Windows 远端取最新完整 bundle（也可传历史 bundle 时间戳）：

1. 下载 `manifest.json`、`db.dump`、`sites.tar.gz`，本地重新计算 size/sha256 与 manifest 比对。
2. 在 `postgres-0` 建临时库 `fd_pages_restore_test`，`pg_restore -U fd --no-owner --role=fd_pages --dbname=fd_pages_restore_test --exit-on-error`；核对 `pages_sites/pages_site_versions/pages_shares/pages_site_domains` 计数与 manifest 完全一致。
3. 解包站点文件到 cheap3 `/var/tmp/fd-pages-restore-test.*/data`，`chown -R 1000:1000`，核对文件数与 manifest 一致。
4. 用**生产 Deployment 当前镜像**和 `fd-pages-env`（`DATABASE_URL` 改写为临时库）在 cheap3 节点起临时 Pod `fd-pages-restore-test`（hostPath 挂恢复目录），等待 Ready；在 Pod 内请求 `/healthz`、`/readyz` 均须 200。
5. 若恢复库存在未撤销/未过期的公开分享，在 Pod 内访问 `/p/<token>/` 校验 200，并把响应 `<title>` 与恢复出的对应版本 `index.html` 比对（同时覆盖固定版本分享）。
6. 报告写 `/var/lib/fd-pages-backup-drill.last` 并留档到 `D:/fd-backups/fd-pages/drills/restore-drill-<ts>.json`；无论成败清理临时 Pod、临时库（`DROP DATABASE ... WITH (FORCE)`）与临时目录。
7. 生产原地恢复切换（替换生产 PVC/库）尚未自动化，仍需维护窗口人工执行；恢复前先另备一份。

### 5.5 生产实测记录（2026-12-30）

- 备份：测试站点（2 版本 + 1 个固定 v1 公开分享）bundle `20261229T221301Z` 产出 `db.dump=80439B`、`sites.tar.gz=364B/2 files`，`counts={sites:1,versions:2,shares:1,domains:0}`，远端双端 `sha256` 核验通过。
- 一键恢复演练：同一 bundle 从 Windows 远端取回并核验通过，临时库恢复 `COUNTS_OK`、站点文件 `files=2`、`healthz=200`、`readyz=200`、公开分享页 `200`、`publicShareTitleMatch=true`（恢复页面确实来自固定 v1 的 `index.html`，605B）；演练后临时 Pod/库/目录清理干净。
- 清理后最终备份：测试站点删除后生产计数归零，bundle `20261229T221713Z` 备份 `verify=sha256-ok`；`check` 返回 `OK`；通过 `FD_PAGES_BACKUP_MAX_AGE_HOURS=0.000001` 注入心跳过期，`check` exit 1 且 Mattermost `[fd-pages]` 告警发送成功。
- 保留策略：Windows 临时根目录夹具自证 `prune -Keep 7` 保留最新 7 个完整目录、删除超期完整目录与 3 天前不完整目录、保留新的不完整目录；夹具已清理。
- 清理状态：生产库 `pages_sites=0`、`pages_site_versions=0`、`pages_shares=0`、`pages_site_domains=0`，`/data/sites` 为空，无残留临时 Pod/临时库/临时目录。

```bash
# 在 cheap3 上手动执行与排查
/usr/local/sbin/fd-pages-backup.sh run
/usr/local/sbin/fd-pages-backup.sh check
/usr/local/sbin/fd-pages-backup.sh restore-test
cat /var/lib/fd-pages-backup.last
cat /var/lib/fd-pages-backup-drill.last
```

## 6. 仍未自动化的部分（诚实边界）

- CDN 接入、站点文件对象存储后端、多副本 Deployment/PDB、SafeLine 多活**尚未实施**（需外部账号/架构变更窗口）。
- 备份自动化与一键恢复演练已在 v0.19 落地（见 §5），主动可观测与告警已在 v0.20 落地（见 §2.1）；生产原地回切切换仍需人工维护窗口。
- v0.18 自定义域名生产公共可信证书验收因 cheap3 为国内节点、未备案测试域名的跨境 ACME 链路被 reset 而挂起，等境外边缘主机到位后继续（见 §7 与 `docs/CUSTOM_DOMAINS.md`）。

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