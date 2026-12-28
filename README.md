# fd-pages — 受控页面分享服务

`https://pages.finddatatech.cloud/p/<token>/`

用户把自己 / AI harness 做好的静态页面（zip 包）上传后，平台生成一个不可猜测的路径型分享链接。
链接默认不可被搜索引擎收录（`X-Robots-Tag: noindex` + `robots.txt`），可设有效期、可随时撤销、可删除站点；
页面底部带「AI 辅助创建 · 举报」标识，举报入口 `/report` 写入站内工单，管理 API 可查看与处置。

## 能力边界（v1）

- 只托管**静态文件**（HTML / CSS / JS / 图片 / 字体等），不执行服务端代码、不做反向代理。
- 只支持**平台自有域名下的路径型链接**，不提供用户自绑域名。
- 单机存储：数据目录 `PAGES_DATA_DIR`（生产为 PVC），状态在共享 PostgreSQL 的 `fd_pages` 库（role `fd_pages`）。
- 没有 cookie / 会话；所有管理操作走 `Authorization: Bearer $PAGES_API_TOKEN`。

## 环境变量

| 变量 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `DATABASE_URL` | 是 | — | PostgreSQL 连接串（库 `fd_pages`） |
| `PAGES_API_TOKEN` | 是 | — | 管理 API 的 Bearer 令牌（缺省启动即失败，fail-closed） |
| `PORT` | 否 | `8080` | 监听端口 |
| `PAGES_DATA_DIR` | 否 | `/data` | 站点文件与临时上传目录 |
| `PAGES_PUBLIC_BASE_URL` | 否 | `https://pages.finddatatech.cloud` | 生成分享链接用的公网基址 |
| `PAGES_MAX_SITE_BYTES` | 否 | `104857600` (100MB) | 单站点 zip 上传上限（也是解压后总大小上限） |
| `PAGES_MAX_FILES` | 否 | `2000` | 单站点文件数上限 |
| `PAGES_MAX_FILE_BYTES` | 否 | `26214400` (25MB) | 单文件上限 |
| `PAGES_DEFAULT_TTL_HOURS` | 否 | `72` | 默认分享有效期（小时） |
| `PAGES_MAX_TTL_HOURS` | 否 | `720` | 分享有效期上限（30 天） |
| `PAGES_REPORT_LIMIT` | 否 | `20` | 每个 IP 每窗口最多举报次数 |
| `PAGES_TRUST_PROXY` | 否 | `1` | 是否信任 `X-Forwarded-For`（在 Caddy/雷池后面设为 1） |

## API

管理接口均需 `Authorization: Bearer $PAGES_API_TOKEN`。

> 生产环境建议从集群内调用管理 API（`http://fd-pages.fd-prod.svc.cluster.local`）；公网入口 `pages.finddatatech.cloud` 的雷池 WAF 会拦截二进制 zip 上传（403），这是预期防护，公网只开放分享页与 `/v1/reports`。

### 上传站点（zip）

```bash
curl -sS -X POST "https://pages.finddatatech.cloud/v1/sites?name=my-site" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" \
  -H "Content-Type: application/zip" \
  --data-binary @dist.zip
# 201 {"site":{"id":"sit_...","name":"my-site","sha256":"...","fileCount":12,"totalBytes":34567,...}}
```

- zip 根目录须有 `index.html`；如果 zip 只有一个顶层目录（如 `dist/` 包着所有文件），会自动剥掉这一层。
- 构建时用根绝对路径的站点（Vite / CRA / Next 静态导出，如 `/assets/app.js`、CSS `url(/assets/x.png)`）无需改构建配置：服务端在返回 HTML / CSS 时会把单斜杠根路径自动改写到 `/p/<token>/` 前缀下（JS 文件内硬编码的根绝对路径不改写，需要站点自己用相对路径或配 base）。
- SPA（前端路由）站点上传时加 `&spa=1`：找不到文件且路径无扩展名时回退到 `index.html`（200）；缺资源（`.js`/`.css` 等）仍返回 404。
- 自动跳过 `__MACOSX/`、`.DS_Store`、`._*`。
- 拒绝绝对路径、`..` 路径穿越、符号链接；超限返回 400/413。

### 创建 / 撤销分享

```bash
curl -sS -X POST "https://pages.finddatatech.cloud/v1/sites/<siteId>/shares" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"ttl_hours":72,"label":"客户预览"}'
# 201 {"share":{"id":"sh_...","token":"...","url":"https://pages.finddatatech.cloud/p/<token>/","expiresAt":"..."}}

curl -sS -X DELETE "https://pages.finddatatech.cloud/v1/sites/<siteId>/shares/<shareId>" \
  -H "Authorization: Bearer $PAGES_API_TOKEN"
```

### 查看与删除

```bash
curl -sS "https://pages.finddatatech.cloud/v1/sites" -H "Authorization: Bearer $PAGES_API_TOKEN"
curl -sS "https://pages.finddatatech.cloud/v1/sites/<siteId>" -H "Authorization: Bearer $PAGES_API_TOKEN"
curl -sS -X DELETE "https://pages.finddatatech.cloud/v1/sites/<siteId>" -H "Authorization: Bearer $PAGES_API_TOKEN"
```

删除站点会级联删除其分享并移除磁盘文件。

### 举报与处置

```bash
# 公开（页面右下角标识 / /report 表单调用）
curl -sS -X POST "https://pages.finddatatech.cloud/v1/reports" -H "Content-Type: application/json" \
  -d '{"token":"<share token>","reason":"侵权/抄袭","detail":"...","contact":"..."}'

# 管理（Bearer）
curl -sS "https://pages.finddatatech.cloud/v1/reports?status=open" -H "Authorization: Bearer $PAGES_API_TOKEN"
curl -sS -X PATCH "https://pages.finddatatech.cloud/v1/reports/<reportId>" \
  -H "Authorization: Bearer $PAGES_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"status":"actioned"}'   # open | reviewed | actioned | dismissed
```

### 其他公开端点

- `GET /healthz`、`GET /readyz`：服务与数据库健康检查
- `GET /`：服务说明页（noindex）
- `GET /robots.txt`：`Disallow: /`
- `GET /p/<token>/...`：分享页面（HTML 会注入「AI 辅助创建 · 举报」标识；支持 `/about` → `about.html` / `about/index.html`；站点含 `404.html` 时作为自定义 404）

## 本地开发

```bash
npm ci
npm test                      # 16 个单测（MemoryStore + HTTP 全链路）
# 可选：真实 PG 的 PgStore 集成测试（会 DROP 目标库里的 pages_* 表）
TEST_DATABASE_URL=postgresql://fd_pages:<pwd>@127.0.0.1:15432/fd_pages_test node --test test/pg-store.test.js
```

## 部署

- 镜像：GitHub Actions `image.yml` → `FindDataTechnology/fd-ci` 共享工作流 → `hkccr.ccs.tencentyun.com/finddata-business/fd-pages:sha-<7>` → cheap9 relay → `ccr.ccs.tencentyun.com/finddata-business/fd-pages:sha-<7>`。
- 部署清单：`fd-infra-deploy/all-services/prod/fd-pages.yaml`（ns `fd-prod`，NodePort 31924，PVC `fd-pages-data`，Secret `fd-pages-env` 在集群内单独维护）。
- 边缘：`pages.finddatatech.cloud` A → 103.236.89.212，雷池 site 31 加域并重签 SAN 证书，cheap1 Caddy 增加 `pages.finddatatech.cloud:8080` → 各节点 `:31924`。
- 健康检查：`GET /healthz`。
- 生产状态（2026-12-29）：已部署 `fd-prod/fd-pages`（镜像 `sha-047ff99`），`https://pages.finddatatech.cloud/` 返回 200；site31 证书 29 SAN（含 `pages.finddatatech.cloud`，不再含由 EdgeOne 托管证书的 `www`）。