# Tasks

## 1. v0.19 备份自动化

- [x] 1.1 部署仓新增 `tools/host/cron.d-cheap3/fd-pages-backup` 与主机脚本，每日 04:47 执行备份并上传外部 windows-laptop，每日 09:23 检查远端最新备份与心跳，周日 05:41 自动恢复演练
- [x] 1.2 生产实测备份 bundle `20261229T221301Z` / `20261229T221713Z`，确认外部留存与状态/心跳更新
- [x] 1.3 恢复演练核验 `COUNTS_OK`、`healthz=200`、`readyz=200`、`publicShare=200`、`publicShareTitleMatch=true` 并清理临时资源
- [x] 1.4 更新 fd-pages `README.md` 与 `docs/STABILITY.md`、部署仓 `docs/volume-and-db-backup-restore.md` §6

## 2. v0.20 可观测性与主动告警

- [x] 2.1 fd-pages 发布 `3a0f08d`（版本 0.20.0），CI `52632903847`、镜像构建 `52632904969` 通过，部署仓提交 `8d1ef8c2` 上线
- [x] 2.2 生产 Pod `fd-pages-85484749d-d4pm5` 1/1 Running，`/healthz` 返回 `{"ok":true,"service":"fd-pages","version":"0.20.0"}`，`/metrics` 覆盖请求/时延/存储/配额/积压/自定义域名
- [x] 2.3 部署仓上线 `fd-pages-alerts.py`（14 条规则）与 `/etc/cron.d/fd-pages-alerts`，生产稳定输出 `evaluated=14 firing=0 unknown=0 sent=0 delivery_failures=0`，`unknown` 不被当作健康
- [x] 2.4 真实 Mattermost 告警送达、去重与恢复通知自证通过，验收后清理测试数据与临时 Pod
- [x] 2.5 补充部署仓 `docs/fd-pages-observability-alerts.md` §5 与 fd-pages `docs/STABILITY.md` §2.1

## 3. 产品蓝图与归档

- [x] 3.1 更新 `product-blueprints/fd-pages.yaml`：新增 `us-fp-backup-automation` 与 `us-fp-observability-alerts` 注册到归档 change `fd-pages-v019-v020-production-operations`，`version: 4`、`updated: 2026-12-30`
- [x] 3.2 同步 paas-tide 镜像 `product-blueprints/fd-pages.yaml`，保持双侧一致
- [x] 3.3 运行产品蓝图严格校验与联邦 changes 校验并推送双仓