---
stories:
  - us-fp-backup-automation
  - us-fp-observability-alerts
---
# fd-pages v0.19/v0.20 备份自动化与可观测性/告警

## Stories

- us-fp-backup-automation
- us-fp-observability-alerts

## Why

fd-pages 在 v0.17 已具备站点级备份导出/恢复，但平台级备份、远端备份检查与每周恢复演练此前仍靠人工执行；v0.18 之后补齐了生产运维底座：v0.19 把数据库与站点文件定时备份到集群外主机、每日检查远端最新备份、每周自动恢复演练并保留心跳；v0.20 增加 `/metrics` 指标、14 条主动告警规则与 Mattermost 送达/去重/恢复闭环。

这两项属于应用层运维闭环，不是云厂商基础设施（对象存储、CDN、多副本、WAF/DDoS、公网证书不在范围内）。本归档 change 把已经实现并在生产验收的 v0.19/v0.20 回填到 Tide 产品蓝图与证据载体，避免缺口扫描重复立项。

## What Changes

本 change 只补蓝图与证据载体，不改产品代码（v0.20 指标代码已随 `3a0f08d` 发布）：

1. 更新 `product-blueprints/fd-pages.yaml`：新增 `us-fp-backup-automation` 与 `us-fp-observability-alerts` 两条故事并双侧登记到本归档 change（`links.changes: [fd-pages-v019-v020-production-operations]`），版本 bump 到 4；不手改 `status: verified`，由 Tide 看板按已归档证据结算。
2. 澄清 `out_of_scope`：仅保留云厂商基础设施边界，不再把备份定时任务/告警列为待办缺口。
3. 记录实现与验收证据：v0.19 运维脚本与文档在部署仓；v0.20 代码 `3a0f08d`（CI `52632903847`、镜像构建 `52632904969`）、fd-pages 文档 `ef17950`、部署仓提交 `8d1ef8c2` 与文档补录 `dbdfa2c7`。

## 证据锚点

- v0.19 备份自动化：部署仓 `fd-infra-deploy` 的 `/etc/cron.d/fd-pages-backup`（源 `tools/host/cron.d-cheap3/fd-pages-backup`）每日 04:47 执行 `fd-pages-backup.sh run`、09:23 执行 `check`、周日 05:41 执行 `restore-test`；备份上传外部 windows-laptop `D:/fd-backups/fd-pages/<UTC-ts>/`。生产实测 bundle `20261229T221301Z` / `20261229T221713Z`，恢复演练记录 `COUNTS_OK`、`healthz=200`、`readyz=200`、`publicShare=200`、`publicShareTitleMatch=true`；文档见 fd-pages `README.md` v0.19 行、`docs/STABILITY.md` §5 与部署仓 `docs/volume-and-db-backup-restore.md` §6。
- v0.20 可观测性与告警：fd-pages 代码 `3a0f08d` 发布 v0.20.0，生产 Pod `fd-pages-85484749d-d4pm5` 1/1 Running 0 重启，`https://pages.finddatatech.cloud/healthz` 返回 `{"ok":true,"service":"fd-pages","version":"0.20.0"}`；`/metrics` 暴露请求计数/时延直方图、存储配额/数据盘、定时发布/Webhook 积压、active 自定义域名等指标。部署仓告警脚本 `/usr/local/sbin/fd-pages-alerts.py`（14 条规则）与定时器 `/etc/cron.d/fd-pages-alerts` 已上线；生产稳定运行输出 `evaluated=14 firing=0 unknown=0 sent=0 delivery_failures=0`，真实 Mattermost 告警送达、去重与恢复通知均已自证，验收后业务表零残留、临时测试 Pod 已清理；说明见部署仓 `docs/fd-pages-observability-alerts.md` §5 与 fd-pages `docs/STABILITY.md` §2.1。