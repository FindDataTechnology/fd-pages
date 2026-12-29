# Tasks

## 1. 基线证据载体

- [x] 1.1 按能力面聚合 fd-pages v0.1–v0.16 四条基线故事并写入 `product-blueprints/fd-pages.yaml`
- [x] 1.2 新增本归档 change 并双侧登记 `links.changes: [fd-pages-v01-v16-baseline]`，不手改 `status: verified`
- [x] 1.3 为下一轮 BDD 迭代登记 2 条未挂 change 的故事：域名边缘激活自检、站点全量备份恢复

## 2. 验证

- [x] 2.1 用 Tide 蓝图校验器校验 `product-blueprints/fd-pages.yaml`
- [x] 2.2 用 Tide 蓝图缺口扫描确认基线故事不再被当作缺口，只有 2 条新故事进入候选
