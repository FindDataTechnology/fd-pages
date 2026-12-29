export function adminConsoleHtml({ version = '0.17.0', publicBaseUrl = '' } = {}) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive">
<title>fd-pages 管理控制台</title>
<style>
:root { color-scheme: light; --bg:#f5f7fb; --card:#fff; --line:#dde3ee; --ink:#1b2436; --muted:#667085; --brand:#2155d9; --danger:#c0392b; --ok:#127a4b; --warn:#a15c00; }
* { box-sizing: border-box; }
body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif; background:var(--bg); color:var(--ink); font-size:14px; }
button, input, select, textarea { font: inherit; }
button { cursor:pointer; border:1px solid var(--line); background:#fff; color:var(--ink); border-radius:6px; padding:6px 11px; }
button:hover { border-color:var(--brand); color:var(--brand); }
button.primary { background:var(--brand); color:#fff; border-color:var(--brand); }
button.primary:hover { background:#1a44b3; color:#fff; }
button.danger { color:var(--danger); }
button.small { padding:3px 8px; font-size:12px; }
input, select, textarea { border:1px solid var(--line); border-radius:6px; padding:6px 9px; background:#fff; color:var(--ink); }
input:focus, select:focus, textarea:focus { outline:2px solid #b9cdfb; border-color:var(--brand); }
.hidden { display:none !important; }
#login-view { min-height:100vh; display:flex; align-items:center; justify-content:center; padding:24px; }
.login-card { width:min(440px, 100%); background:var(--card); border:1px solid var(--line); border-radius:12px; padding:28px; box-shadow:0 12px 36px rgba(20,40,80,.08); }
.login-card h1 { margin:0 0 8px; font-size:22px; }
.login-card p { margin:0 0 18px; color:var(--muted); line-height:1.6; }
.login-card input { width:100%; margin-bottom:12px; }
.login-card button { width:100%; }
.error { color:var(--danger); margin-top:10px; white-space:pre-wrap; }
.muted { color:var(--muted); }
.small { font-size:12px; }
header.topbar { position:sticky; top:0; z-index:5; display:flex; flex-wrap:wrap; align-items:center; gap:12px; padding:12px 20px; background:#111827; color:#fff; }
header.topbar h1 { margin:0; font-size:17px; font-weight:600; }
.badge { display:inline-block; padding:2px 8px; border-radius:999px; background:#e8eefc; color:#1b3f9e; font-size:12px; }
header.topbar .badge { background:#28364d; color:#cfe0ff; }
nav.tabs { display:flex; flex-wrap:wrap; gap:6px; padding:10px 20px; background:#fff; border-bottom:1px solid var(--line); position:sticky; top:49px; z-index:4; }
nav.tabs button { border:1px solid transparent; background:transparent; }
nav.tabs button.active { background:#e8eefc; color:var(--brand); border-color:#c9d9fb; font-weight:600; }
main { max-width:1280px; margin:0 auto; padding:18px 20px 48px; }
section.tab { display:none; }
section.tab.active { display:block; }
.card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:16px; margin-bottom:14px; }
.card h2 { margin:0 0 12px; font-size:16px; }
.card h3 { margin:16px 0 8px; font-size:14px; }
.grid { display:grid; gap:12px; grid-template-columns:repeat(auto-fit, minmax(180px, 1fr)); }
.stat { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:14px; }
.stat .label { color:var(--muted); font-size:12px; }
.stat .value { font-size:24px; font-weight:650; margin-top:4px; }
.row { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
.row.spread { justify-content:space-between; }
.toolbar { display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin-bottom:12px; }
table { width:100%; border-collapse:collapse; font-size:13px; }
th, td { text-align:left; padding:8px 9px; border-bottom:1px solid var(--line); vertical-align:top; }
th { color:var(--muted); font-weight:600; background:#f8faff; }
.table-wrap { overflow-x:auto; border:1px solid var(--line); border-radius:8px; }
pre { margin:0; white-space:pre-wrap; word-break:break-word; font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:12px; background:#f8faff; border:1px solid var(--line); border-radius:6px; padding:8px; max-height:240px; overflow:auto; }
.tag { display:inline-block; margin:0 4px 4px 0; padding:1px 7px; border-radius:999px; background:#eef3ff; color:#2648a5; font-size:12px; }
.status { font-weight:600; }
.status.ok { color:var(--ok); }
.status.failed { color:var(--danger); }
.status.pending { color:var(--warn); }
.notice { padding:9px 12px; border-radius:8px; background:#eff6ff; border:1px solid #cbdcfb; margin:10px 0; white-space:pre-wrap; }
.notice.error { background:#fef1ef; border-color:#f3c4bd; color:var(--danger); }
.notice.ok { background:#eefaf3; border-color:#bfe5d0; color:var(--ok); }
.kv { display:grid; grid-template-columns:130px 1fr; gap:6px 10px; }
.kv .k { color:var(--muted); }
code { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:12px; background:#f1f4f9; padding:1px 4px; border-radius:4px; }
@media (max-width:700px) { header.topbar, nav.tabs { padding:10px 12px; } main { padding:12px; } nav.tabs { top:auto; position:static; } }
</style>
</head>
<body>
<div id="login-view">
  <div class="login-card">
    <h1>fd-pages 管理控制台</h1>
    <p>输入管理 API Bearer Token 登录。Token 只保存在当前标签页的 sessionStorage，关闭标签页即失效；页面本身不包含任何业务数据。</p>
    <input id="token-input" type="password" autocomplete="off" placeholder="PAGES_API_TOKEN">
    <button id="login-btn" class="primary" type="button">登录</button>
    <div id="login-error" class="error"></div>
    <p class="small muted" style="margin-top:16px">版本 ${escapeText(version)} · ${escapeText(publicBaseUrl || 'platform hosted')}</p>
  </div>
</div>

<div id="app-view" class="hidden">
  <header class="topbar">
    <h1>fd-pages 管理控制台</h1>
    <span class="badge">v${escapeText(version)}</span>
    <span style="flex:1"></span>
    <span id="who" class="small">已登录</span>
    <button id="refresh-all" class="small">刷新</button>
    <button id="logout-btn" class="small">退出登录</button>
  </header>
  <nav class="tabs" id="tabs">
    <button data-tab="overview" class="active">概览</button>
    <button data-tab="sites">站点</button>
    <button data-tab="shares">分享</button>
    <button data-tab="reports">举报</button>
    <button data-tab="analytics">流量分析</button>
    <button data-tab="webhooks">Webhooks</button>
    <button data-tab="audit">审计日志</button>
    <button data-tab="tokens">API 令牌</button>
    <button data-tab="quotas">Owner 配额</button>
  </nav>
  <main>
    <div id="global-notice"></div>

    <section id="tab-overview" class="tab active">
      <div class="toolbar row spread"><h2 style="margin:0">服务概览</h2><button data-action="refresh-tab">刷新</button></div>
      <div id="overview-stats" class="grid"></div>
      <div id="overview-meta" class="card" style="margin-top:14px"></div>
    </section>

    <section id="tab-sites" class="tab">
      <div class="card">
        <h2>上传站点</h2>
        <div class="toolbar">
          <input id="upload-name" placeholder="站点名称">
          <input id="upload-tags" placeholder="标签，逗号分隔（如 erp,demo）">
          <label class="small"><input id="upload-spa" type="checkbox"> SPA</label>
          <label class="small"><input id="upload-allow-index" type="checkbox"> 允许搜索引擎收录</label>
          <input id="upload-file" type="file" accept=".zip,.html,.htm,application/zip,text/html">
          <button id="upload-btn" class="primary" type="button">上传</button>
        </div>
        <div class="small muted">支持 zip 或单 HTML；标签最多 10 个，仅字母、数字、下划线、连字符（支持中文），自动转小写。上传时自动执行内容安全扫描；若公网 WAF 拦截原始上传会自动改用 base64 编码重试。默认禁止搜索引擎收录（noindex）。</div>
        <div id="upload-result"></div>
      </div>
      <div class="card">
        <div class="row spread"><h2>站点列表</h2><button data-action="refresh-tab">刷新</button></div>
        <div class="toolbar">
          <input id="sites-q" placeholder="搜索名称 / ID / owner / 标签">
          <input id="sites-tag" placeholder="按标签过滤（如 erp）">
          <select id="sites-sort"><option value="created">最新创建</option><option value="name">按名称</option><option value="bytes">按体积</option><option value="files">按文件数</option></select>
          <select id="sites-suspended"><option value="">全部状态</option><option value="0">正常</option><option value="1">已暂停</option></select>
          <button id="sites-search-btn" class="primary" type="button">查询</button>
          <button id="sites-export-btn" type="button">导出 CSV</button>
        </div>
        <div id="sites-list"></div>
      </div>
    </section>

    <section id="tab-shares" class="tab">
      <div class="card">
        <div class="row spread"><h2>分享链接</h2><button data-action="refresh-tab">刷新</button></div>
        <div class="toolbar">
          <select id="shares-status"><option value="all">全部</option><option value="active">有效</option><option value="scheduled">待生效</option><option value="expired">已过期</option><option value="revoked">已撤销</option></select>
          <input id="shares-q" placeholder="搜索标签 / slug / 站点名">
          <button id="shares-search-btn" class="primary" type="button">查询</button>
          <button id="shares-export-btn" type="button">导出 CSV</button>
        </div>
        <div id="shares-list"></div>
      </div>
    </section>

    <section id="tab-reports" class="tab">
      <div class="card">
        <div class="row spread"><h2>举报与处置</h2><button data-action="refresh-tab">刷新</button></div>
        <div id="reports-list"></div>
      </div>
    </section>

    <section id="tab-analytics" class="tab">
      <div class="card">
        <div class="row spread"><h2>访问流量概览</h2><div class="row">
          <select id="analytics-days"><option value="7">近 7 天</option><option value="30">近 30 天</option><option value="90">近 90 天</option></select>
          <button id="analytics-load-btn" type="button">刷新</button>
          <button id="analytics-export-btn" class="primary" type="button">导出 CSV</button>
        </div></div>
        <div id="analytics-content"></div>
      </div>
    </section>

    <section id="tab-webhooks" class="tab">
      <div class="card">
        <h2>新增 Webhook</h2>
        <div class="toolbar">
          <input id="webhook-url" placeholder="接收地址 https://example.com/hooks/fd-pages" style="min-width:300px">
          <input id="webhook-desc" placeholder="说明（可选）">
          <input id="webhook-events" placeholder="事件列表：* 或 site.created,share.created" style="min-width:280px">
          <input id="webhook-site-ids" placeholder="站点过滤（可选，逗号分隔 site id，留空=全部）" style="min-width:260px">
          <button id="webhook-create-btn" class="primary" type="button">创建</button>
        </div>
        <div class="small muted">签名头：X-FD-Pages-Signature: sha256=HMAC_SHA256(secret, timestamp + "." + 原始请求体)；同时发送 X-FD-Pages-Event / X-FD-Pages-Delivery / X-FD-Pages-Attempt / X-FD-Pages-Timestamp。</div>
        <div id="webhook-result"></div>
      </div>
      <div class="card">
        <div class="row spread"><h2>Webhook 列表</h2><button data-action="refresh-tab">刷新</button></div>
        <div id="webhooks-list"></div>
      </div>
      <div class="card" id="deliveries-card">
        <div class="row spread"><h2>投递记录 <span id="deliveries-title" class="muted small"></span></h2><button id="deliveries-refresh-btn" type="button">刷新投递记录</button></div>
        <div id="deliveries-panel" class="muted">点击某个 Webhook 的“投递记录”查看。</div>
      </div>
    </section>

    <section id="tab-audit" class="tab">
      <div class="card">
        <div class="row spread"><h2>审计日志</h2><div class="row">
          <input id="audit-action" placeholder="按 action 过滤，如 site.create">
          <input id="audit-subject" placeholder="按 subject_id 过滤">
          <input id="audit-from" placeholder="起始 ISO / 日期，如 2026-12-29">
          <input id="audit-to" placeholder="结束 ISO / 日期，如 2026-12-29">
          <input id="audit-limit" type="number" min="1" max="10000" value="100" style="width:90px">
          <input id="audit-offset" type="number" min="0" value="0" style="width:90px" title="偏移量">
          <button id="audit-load-btn" class="primary" type="button">查询</button>
          <button id="audit-export-btn" type="button">导出 CSV</button>
        </div></div>
        <div id="audit-content"></div>
      </div>
    </section>

    <section id="tab-tokens" class="tab">
      <div class="card">
        <h2>创建 API 令牌</h2>
        <div class="toolbar">
          <input id="token-name" placeholder="令牌名称（如 ci-deploy）">
          <input id="token-scopes" value="sites:read" placeholder="作用域，逗号分隔" style="min-width:320px">
          <input id="token-ttl" type="number" min="1" placeholder="有效期小时（可选）" style="width:150px">
          <input id="token-owner" placeholder="限定 owner（可选，租户隔离）" style="width:190px">
          <button id="token-create-btn" class="primary" type="button">创建令牌</button>
        </div>
        <div class="small muted">可用作用域：sites:read、sites:write、shares:read、shares:write、analytics:read、audit:read、reports:manage、webhooks:manage、admin（全权）。填写 owner 后该令牌只能读写该 owner 的站点/分享。令牌明文仅在创建或轮换时显示一次。</div>
        <div id="token-result"></div>
      </div>
      <div class="card">
        <div class="row spread"><h2>API 令牌列表</h2><button data-action="refresh-tab">刷新</button></div>
        <div id="tokens-list"></div>
      </div>
    </section>

    <section id="tab-quotas" class="tab">
      <div class="card">
        <h2>设置 Owner 配额</h2>
        <div class="toolbar">
          <input id="quota-owner" placeholder="Owner（如 team-a）">
          <input id="quota-sites" type="number" min="0" placeholder="最大站点数" style="width:120px">
          <input id="quota-bytes" type="number" min="0" placeholder="最大存储字节" style="width:150px">
          <input id="quota-shares" type="number" min="0" placeholder="最大有效分享数" style="width:150px">
          <button id="quota-save-btn" class="primary" type="button">保存配额</button>
        </div>
        <div class="small muted">留空表示不限制该维度；仅对设置了配额的 owner 生效。全局站点数与总容量见“概览”。</div>
        <div id="quota-result"></div>
      </div>
      <div class="card">
        <div class="row spread"><h2>Owner 配额列表</h2><button data-action="refresh-tab">刷新</button></div>
        <div id="quotas-list"></div>
      </div>
    </section>
  </main>
</div>

<script>
(function () {
  'use strict';
  var TOKEN_KEY = 'fd-pages-admin-token';
  var state = { token: '', meta: null, tab: 'overview', webhooks: [], selectedWebhookId: null };
  function $(id) { return document.getElementById(id); }
  function esc(v) {
    return String(v === null || v === undefined ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmtBytes(n) {
    var x = Number(n || 0);
    if (x < 1024) return x + ' B';
    if (x < 1024 * 1024) return (x / 1024).toFixed(1) + ' KiB';
    if (x < 1024 * 1024 * 1024) return (x / (1024 * 1024)).toFixed(2) + ' MiB';
    return (x / (1024 * 1024 * 1024)).toFixed(2) + ' GiB';
  }
  function fmtTime(v) { return v ? new Date(v).toLocaleString() : '-'; }
  function notice(el, message, kind) {
    var node = typeof el === 'string' ? $(el) : el;
    if (!node) return;
    if (!message) { node.innerHTML = ''; return; }
    node.innerHTML = '<div class="notice ' + (kind || '') + '">' + esc(message) + '</div>';
  }
  function errorText(j, fallback) {
    if (!j) return fallback;
    if (typeof j.error === 'string') return j.error;
    if (j.error && typeof j.error === 'object') return j.error.message || j.error.code || fallback;
    return j.message || fallback;
  }
  async function api(path, opts) {
    opts = opts || {};
    var headers = Object.assign({}, opts.headers || {});
    if (state.token) headers.Authorization = 'Bearer ' + state.token;
    var body = opts.body;
    if (body && typeof body === 'object' && !(body instanceof ArrayBuffer) && !(body instanceof Blob)) {
      headers['Content-Type'] = headers['Content-Type'] || 'application/json';
      body = JSON.stringify(body);
    }
    var res = await fetch(path, { method: opts.method || 'GET', headers: headers, body: body });
    var ct = res.headers.get('content-type') || '';
    if (!res.ok) {
      var parsed = null;
      try { parsed = await res.json(); } catch (e) { /* ignore */ }
      var apiErr = new Error(errorText(parsed, 'HTTP ' + res.status + (parsed ? '' : ' ' + (await res.text().catch(function () { return ''; })))));
      apiErr.status = res.status;
      if (parsed && parsed.error && parsed.error.code) apiErr.code = parsed.error.code;
      throw apiErr;
    }
    if (ct.indexOf('application/json') !== -1) return res.json();
    return res.text();
  }
  async function downloadCsv(path, filename) {
    var res = await fetch(path, { headers: { Authorization: 'Bearer ' + state.token } });
    if (!res.ok) {
      var parsed = null;
      try { parsed = await res.json(); } catch (e) { /* ignore */ }
      throw new Error(errorText(parsed, '导出失败 HTTP ' + res.status));
    }
    var blob = await res.blob();
    var a = document.createElement('a');
    var url = URL.createObjectURL(blob);
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  }
  function setTab(tab) {
    state.tab = tab;
    var buttons = document.querySelectorAll('#tabs button');
    for (var i = 0; i < buttons.length; i += 1) {
      buttons[i].classList.toggle('active', buttons[i].getAttribute('data-tab') === tab);
    }
    var sections = document.querySelectorAll('section.tab');
    for (var j = 0; j < sections.length; j += 1) {
      sections[j].classList.toggle('active', sections[j].id === 'tab-' + tab);
    }
    refreshTab().catch(showGlobalError);
  }
  function showGlobalError(err) { notice('global-notice', err && err.message ? err.message : String(err), 'error'); }
  function clearGlobalError() { notice('global-notice', ''); }

  async function loadOverview() {
    var stats = await api('/v1/stats');
    var cards = [
      ['站点数', stats.sites],
      ['存储占用', fmtBytes(stats.bytes)],
      ['版本总数', stats.versions],
      ['今日访问（PT）', stats.viewsToday],
      ['有效分享 / 总分享', stats.shares.active + ' / ' + stats.shares.total],
      ['待处理举报 / 总举报', stats.reports.open + ' / ' + stats.reports.total],
    ];
    $('overview-stats').innerHTML = cards.map(function (c) {
      return '<div class="stat"><div class="label">' + esc(c[0]) + '</div><div class="value">' + esc(c[1]) + '</div></div>';
    }).join('');
    var meta = state.meta || await api('/v1/meta');
    state.meta = meta;
    $('overview-meta').innerHTML =
      '<h2>服务信息</h2><div class="kv">' +
      '<div class="k">版本</div><div>' + esc(meta.version) + '</div>' +
      '<div class="k">公开地址</div><div>' + esc(meta.publicBaseUrl) + '</div>' +
      '<div class="k">能力</div><div>' + (meta.capabilities || []).map(function (c) { return '<span class="tag">' + esc(c) + '</span>'; }).join('') + '</div>' +
      '<div class="k">配额</div><div>站点 ' + esc(meta.limits.maxSites) + ' 个 · 总容量 ' + esc(fmtBytes(meta.limits.maxTotalBytes)) + ' · 标签上限 ' + esc(meta.limits.maxTags) + ' · 分享 IP 上限 ' + esc(meta.limits.maxAllowedCidrs) + ' 条 · Webhook ' + esc(meta.limits.maxWebhooks) + ' 个 · API 令牌 ' + esc(meta.limits.maxApiTokens) + ' 个</div>' +
      '<div class="k">Webhook 事件</div><div>' + (meta.webhookEvents || []).map(function (e) { return '<span class="tag">' + esc(e) + '</span>'; }).join('') + '</div>' +
      '<div class="k">GC</div><div>周期 ' + esc(stats.gc.intervalMs) + ' ms · 流量保留 ' + esc(stats.gc.analyticsRetentionDays) + ' 天 · Webhook 投递保留 ' + esc(stats.gc.webhookDeliveryRetentionDays) + ' 天</div>' +
      '</div>';
  }

  async function loadSites() {
    var qs = new URLSearchParams();
    var q = $('sites-q').value.trim();
    var tag = $('sites-tag').value.trim();
    if (q) qs.set('q', q);
    if (tag) qs.set('tag', tag);
    qs.set('sort', $('sites-sort').value);
    var suspendedFilter = $('sites-suspended').value;
    if (suspendedFilter) qs.set('suspended', suspendedFilter);
    qs.set('limit', '100');
    var data = await api('/v1/sites?' + qs.toString());
    if (!data.sites.length) { $('sites-list').innerHTML = '<div class="muted">没有匹配的站点。</div>'; return; }
    var rows = data.sites.map(function (s) {
      var tags = (s.tags || []).map(function (t) { return '<span class="tag">' + esc(t) + '</span>'; }).join('') || '<span class="muted">-</span>';
      var shares = (s.shares || []).length;
      return '<tr>' +
        '<td><div style="font-weight:600">' + esc(s.name) + (s.suspended ? ' <span class="status failed">已暂停</span>' : '') + '</div><div class="small muted"><code>' + esc(s.id) + '</code></div>' +
        (s.suspended ? '<div class="small muted">原因：' + esc(s.suspendReason || '-') + ' · ' + esc(fmtTime(s.suspendedAt)) + '</div>' : '') +
        (s.owner ? '<div class="small muted">owner: ' + esc(s.owner) + '</div>' : '') +
        (s.projectId ? '<div class="small muted">project: ' + esc(s.projectId) + '</div>' : '') + '</td>' +
        '<td>' + tags + '</td>' +
        '<td>' + esc(fmtBytes(s.totalBytes)) + '<div class="small muted">' + esc(s.fileCount) + ' 文件</div></td>' +
        '<td>v' + esc(s.currentVersion) + (s.spa ? ' · SPA' : '') +
          (s.scheduledVersion ? '<div class="small" style="color:var(--warn,#b45309)">定时 v' + esc(s.scheduledVersion) + ' @ ' + esc(fmtTime(s.scheduledActivateAt)) + '</div>' : '') +
          '<div class="small muted">分享 ' + esc(shares) + '</div></td>' +
        '<td class="small muted">' + esc(fmtTime(s.createdAt)) + '</td>' +
        '<td><div class="row">' +
        '<button class="small" data-action="site-share" data-id="' + esc(s.id) + '">创建分享</button>' +
        '<button class="small" data-action="site-tags" data-id="' + esc(s.id) + '" data-tags="' + esc((s.tags || []).join(',')) + '">改标签</button>' +
        '<button class="small" data-action="site-detail" data-id="' + esc(s.id) + '">详情</button>' +
        (s.suspended
          ? '<button class="small" data-action="site-resume" data-id="' + esc(s.id) + '" data-name="' + esc(s.name) + '">恢复</button>'
          : '<button class="small" data-action="site-suspend" data-id="' + esc(s.id) + '" data-name="' + esc(s.name) + '">暂停</button>') +
        '<button class="small danger" data-action="site-delete" data-id="' + esc(s.id) + '" data-name="' + esc(s.name) + '">删除</button>' +
        '</div></td></tr>';
    }).join('');
    $('sites-list').innerHTML = '<div class="small muted" style="margin-bottom:6px">共 ' + esc(data.total) + ' 个站点' + (data.tag ? '（标签：' + esc(data.tag) + '）' : '') + '</div>' +
      '<div class="table-wrap"><table><thead><tr><th>站点</th><th>标签</th><th>体积</th><th>版本</th><th>创建时间</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
      '<div id="site-detail"></div>';
  }
  async function siteDetail(id) {
    var data = await api('/v1/sites/' + encodeURIComponent(id));
    var versions = (data.versions || []).map(function (v) {
      return '<li>v' + esc(v.version) + (v.isCurrent ? '（当前）' : '（草稿/历史）') + (v.spa ? ' · SPA' : '') + ' · ' + esc(fmtBytes(v.totalBytes)) + ' · ' + esc(v.fileCount) + ' 文件 · ' + esc(v.note || '') + ' · ' + esc(fmtTime(v.createdAt)) + '</li>';
    }).join('');
    var shares = (data.shares || []).map(function (sh) {
      var meta = [];
      if (sh.pinnedVersion) meta.push('固定 v' + sh.pinnedVersion);
      if ((sh.allowedCidrs || []).length) meta.push('IP 白名单 ' + sh.allowedCidrs.length + ' 条');
      if (sh.status === 'scheduled' && sh.startsAt) meta.push('待生效 ' + fmtTime(sh.startsAt));
      if (sh.bannerText) meta.push('横幅：' + String(sh.bannerText).slice(0, 30));
      if (sh.allowDownload) meta.push('可下载' + (sh.downloadCount ? ' ' + sh.downloadCount + ' 次' : '') + (sh.maxDownloads ? ' / 上限 ' + sh.maxDownloads : ''));
      else if (sh.maxDownloads) meta.push('下载上限 ' + sh.maxDownloads + ' 次');
      return '<li>' + esc(sh.url || sh.slug || sh.token) + ' · 访问 ' + esc(sh.viewCount) + (meta.length ? ' · ' + esc(meta.join(' · ')) : '') + (sh.revokedAt ? ' · 已撤销' : '') + '</li>';
    }).join('');
    var maxVersions = data.site.maxVersions;
    var retentionText = maxVersions === null || maxVersions === undefined ? '跟随全局' : (maxVersions + ' 个');
    var maxVersionNum = (data.versions || []).reduce(function (m, v) { return Math.max(m, Number(v.version) || 0); }, 0);
    var scheduled = data.site.scheduledVersion !== null && data.site.scheduledVersion !== undefined;
    var scheduleText = scheduled
      ? ('定时发布：v' + esc(data.site.scheduledVersion) + ' @ ' + esc(fmtTime(data.site.scheduledActivateAt)) + ' <button class="small" data-action="site-unschedule" data-id="' + esc(data.site.id) + '">取消定时</button>')
      : '未设置定时发布';
    var allowIndex = Boolean(data.site.allowIndex);
    var scanFindings = data.site.scanFindings || [];
    var scanStatus = data.site.scanStatus || 'pending';
    var scanText = scanStatus + (scanFindings.length ? (' · ' + scanFindings.length + ' 项提示') : '');
    var domains = (data.domains || []).map(function (d) {
      var verification = d.verification || {};
      var edgeIps = Array.isArray(verification.edgeIps) && verification.edgeIps.length ? verification.edgeIps : [];
      var verifyText = d.verification ? ('TXT ' + verification.txtName + ' = ' + verification.txtValue + ' · CNAME ' + verification.cnameName + ' -> ' + verification.cnameTarget + (edgeIps.length ? (' · A ' + edgeIps.join(',')) : '')) : '';
      var tls = d.tls || {};
      var tlsStatus = tls.status || '-';
      var activationStatus = d.activationStatus || 'pending';
      var activationBlockers = Array.isArray(d.activationBlockers) ? d.activationBlockers : [];
      var activationText = ' · 激活状态 ' + activationStatus + ' · activated=' + (d.activated ? 'true' : 'false') + (activationBlockers.length ? (' · 阻塞项 ' + activationBlockers.join(',')) : '') + (d.activationUpdatedAt ? (' · 更新于 ' + fmtTime(d.activationUpdatedAt)) : '');
      var checkText = '';
      if (tls.checkedAt) {
        var parts = ['dnsA', 'dnsCname', 'httpsCertificate', 'httpsHost'].map(function (name) {
          var c = tls.summary && tls.summary.checks ? tls.summary.checks[name] : null;
          return name + '=' + (c ? (c.ok ? 'ok' : ('fail:' + (c.reason || 'failed'))) : '?');
        });
        checkText = ' · 最近自检 ' + fmtTime(tls.checkedAt) + '（' + parts.join(' ') + '）';
      }
      var blockers = Array.isArray(tls.blockers) && tls.blockers.length ? (' · 阻塞项 ' + tls.blockers.join(',')) : '';
      return '<li>' + esc(d.hostname) + ' · ' + esc(d.status) + ' · TLS ' + esc(tlsStatus) + esc(activationText) + esc(blockers) + esc(checkText) + (verifyText ? ' · ' + esc(verifyText) : '') + ' <button class="small" data-action="domain-activate" data-site-id="' + esc(data.site.id) + '" data-id="' + esc(d.id) + '">一键激活</button> <button class="small" data-action="domain-check" data-site-id="' + esc(data.site.id) + '" data-id="' + esc(d.id) + '">激活自检</button> <button class="small" data-action="domain-verify" data-site-id="' + esc(data.site.id) + '" data-id="' + esc(d.id) + '">验证域名</button> <button class="small" data-action="domain-delete" data-site-id="' + esc(data.site.id) + '" data-id="' + esc(d.id) + '">删除域名</button></li>';
    }).join('');
    $('site-detail').innerHTML = '<div class="card" style="margin-top:12px"><h3>站点详情 ' + esc(data.site.name) + '</h3>' +
      '<div class="small muted">ID: <code>' + esc(data.site.id) + '</code> · 状态：' + (data.site.suspended ? ('已暂停（' + esc(data.site.suspendReason || '无原因') + '）') : '正常') + ' · 版本保留：' + esc(retentionText) + ' <button class="small" data-action="site-version-limit" data-id="' + esc(data.site.id) + '" data-max="' + esc(maxVersions === null || maxVersions === undefined ? '' : maxVersions) + '">设置版本保留</button> · 规则：重定向 ' + esc((data.site.redirects || []).length) + ' 条，自定义头 ' + esc((data.site.headers || []).length) + ' 组</div>' +
      '<div class="small muted" style="margin-top:6px">' + scheduleText + ' <button class="small" data-action="site-schedule" data-id="' + esc(data.site.id) + '" data-max-version="' + esc(maxVersionNum) + '">设置定时发布</button></div>' +
      '<div class="small muted" style="margin-top:6px">搜索引擎收录：' + (allowIndex ? '允许（allow-index）' : '禁止（noindex）') + ' <button class="small" data-action="site-toggle-index" data-id="' + esc(data.site.id) + '" data-allow="' + (allowIndex ? '0' : '1') + '">' + (allowIndex ? '关闭收录' : '允许收录') + '</button> · 内容扫描：' + esc(scanText) + ' <button class="small" data-action="site-rescan" data-id="' + esc(data.site.id) + '">重新扫描</button></div>' +
      '<h3>自定义域名</h3><div class="small muted">域名绑定状态取值 pending_domain_verification / active；TLS 自检状态取值 edge_activation_required / active。配置 TXT 验证所有权，并按 TXT 与 CNAME/A（自定义域名边缘 CNAME 或边缘 IP）指引完成解析；激活状态会如实显示 pending、provisioning、active 或 blocked 与阻塞项。点击“一键激活”调用激活接口并轮询 GET /v1/sites/:siteId/domains/:domainId 直到终态，全部探测通过并持久化后才显示 active；也保留“激活自检”单次探测。</div><ul class="small">' + (domains || '<li>暂无自定义域名</li>') + '</ul><button class="small" data-action="domain-add" data-id="' + esc(data.site.id) + '">添加域名</button>' +
      '<h3>版本</h3><ul class="small">' + (versions || '<li>无版本记录</li>') + '</ul>' +      '<h3>分享</h3><ul class="small">' + (shares || '<li>暂无分享</li>') + '</ul>' +
      '<button class="small" data-action="site-detail-close">关闭详情</button></div>';
  }

  function shareStatus(sh) {
    if (sh.revokedAt) return { text: '已撤销', cls: 'failed' };
    if (sh.expiresAt && new Date(sh.expiresAt).getTime() <= Date.now()) return { text: '已过期', cls: 'pending' };
    if (sh.startsAt && new Date(sh.startsAt).getTime() > Date.now()) return { text: '待生效', cls: 'pending' };
    return { text: '有效', cls: 'ok' };
  }
  async function loadShares() {
    var qs = new URLSearchParams();
    qs.set('status', $('shares-status').value);
    qs.set('limit', '100');
    var q = $('shares-q').value.trim();
    if (q) qs.set('q', q);
    var data = await api('/v1/shares?' + qs.toString());
    if (!data.shares.length) { $('shares-list').innerHTML = '<div class="muted">暂无分享。</div>'; return; }
    var rows = data.shares.map(function (sh) {
      var st = shareStatus(sh);
      var policy = [];
      if (sh.pinnedVersion) policy.push('<div>固定 v' + esc(sh.pinnedVersion) + '</div>');
      if ((sh.allowedCidrs || []).length) policy.push('<div class="small muted" title="' + esc(sh.allowedCidrs.join(', ')) + '">IP 白名单 ' + esc(sh.allowedCidrs.length) + ' 条</div>');
      if (sh.startsAt) policy.push('<div class="small ' + (st.text === '待生效' ? '' : 'muted') + '">定时 ' + esc(fmtTime(sh.startsAt)) + '</div>');
      if (sh.bannerText) policy.push('<div class="small muted" title="' + esc(sh.bannerText) + '">横幅：' + esc(String(sh.bannerText).slice(0, 18)) + '</div>');
      if (sh.allowDownload) policy.push('<div class="small">可下载' + (sh.downloadCount ? ' · 已下载 ' + esc(sh.downloadCount) + ' 次' : '') + (sh.maxDownloads ? ' · 上限 ' + esc(sh.maxDownloads) + ' 次' : '') + '</div>');
      else if (sh.downloadCount) policy.push('<div class="small muted">已下载 ' + esc(sh.downloadCount) + ' 次</div>');
      if (sh.maxDownloads) policy.push('<div class="small muted">剩余下载 ' + esc(sh.remainingDownloads === null || sh.remainingDownloads === undefined ? '-' : sh.remainingDownloads) + ' 次</div>');
      var cidrsAttr = (sh.allowedCidrs || []).join(',');
      var manageable = st.text === '有效' || st.text === '待生效';
      var cloneable = st.text !== '已撤销';
      return '<tr>' +
        '<td><div>' + esc(sh.site && sh.site.name || '-') + '</div><div class="small muted"><code>' + esc(sh.id) + '</code></div></td>' +
        '<td>' + esc(sh.label || sh.title || '-') + '<div class="small muted">' + esc(sh.slug || 'token') + '</div></td>' +
        '<td class="small" style="word-break:break-all">' + esc(sh.url || '') + '</td>' +
        '<td class="small">' + (policy.length ? policy.join('') : '<span class="muted">公开</span>') + '</td>' +
        '<td><span class="status ' + st.cls + '">' + st.text + '</span><div class="small muted">访问 ' + esc(sh.viewCount) + '</div></td>' +
        '<td><div class="row">' +
        (sh.url ? '<button class="small" data-action="copy-text" data-text="' + esc(sh.url) + '">复制链接</button>' : '') +
        (sh.allowDownload && sh.url ? '<button class="small" data-action="copy-text" data-text="' + esc(sh.url + 'download') + '">复制下载链接</button>' : '') +
        (manageable ? '<button class="small" data-action="share-edit" data-site-id="' + esc(sh.siteId) + '" data-id="' + esc(sh.id) + '" data-cidrs="' + esc(cidrsAttr) + '" data-pinned="' + esc(sh.pinnedVersion || '') + '" data-starts="' + esc(sh.startsAt || '') + '" data-banner="' + esc(sh.bannerText || '') + '">编辑策略</button>' : '') +
        (manageable ? '<button class="small" data-action="share-download" data-site-id="' + esc(sh.siteId) + '" data-id="' + esc(sh.id) + '" data-allow="' + (sh.allowDownload ? 'on' : 'off') + '">下载开关</button>' : '') +
        (manageable ? '<button class="small" data-action="share-max-downloads" data-site-id="' + esc(sh.siteId) + '" data-id="' + esc(sh.id) + '" data-max="' + esc(sh.maxDownloads === null || sh.maxDownloads === undefined ? '' : sh.maxDownloads) + '">下载上限</button>' : '') +
        (cloneable ? '<button class="small" data-action="share-clone" data-site-id="' + esc(sh.siteId) + '" data-id="' + esc(sh.id) + '" data-label="' + esc(sh.label || sh.title || sh.slug || sh.id) + '">复制分享</button>' : '') +
        (manageable ? '<button class="small" data-action="share-rotate" data-site-id="' + esc(sh.siteId) + '" data-id="' + esc(sh.id) + '">轮换 token</button>' : '') +
        (manageable ? '<button class="small danger" data-action="share-revoke" data-site-id="' + esc(sh.siteId) + '" data-id="' + esc(sh.id) + '" data-label="' + esc(sh.label || sh.slug || sh.id) + '">撤销</button>' : '') +
        '</div></td></tr>';
    }).join('');
    $('shares-list').innerHTML = '<div class="small muted" style="margin-bottom:6px">共 ' + esc(data.total) + ' 条</div>' +
      '<div class="table-wrap"><table><thead><tr><th>站点</th><th>分享</th><th>链接</th><th>策略</th><th>状态</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  function reportStatusClass(status) {
    if (status === 'open') return 'pending';
    if (status === 'actioned') return 'ok';
    if (status === 'dismissed') return 'failed';
    return '';
  }
  async function loadReports() {
    var data = await api('/v1/reports');
    if (!data.reports.length) { $('reports-list').innerHTML = '<div class="muted">暂无举报。</div>'; return; }
    var rows = data.reports.map(function (r) {
      return '<tr>' +
        '<td><code>' + esc(r.id) + '</code><div class="small muted">' + esc(fmtTime(r.createdAt)) + '</div></td>' +
        '<td><span class="status ' + reportStatusClass(r.status) + '">' + esc(r.status) + '</span></td>' +
        '<td>' + esc(r.reason) + '<div class="small muted" style="white-space:pre-wrap">' + esc((r.detail || '').slice(0, 300)) + '</div></td>' +
        '<td><div class="small">site: ' + esc(r.siteId || '-') + '</div><div class="small muted" style="word-break:break-all">token: ' + esc(r.token || '-') + '</div></td>' +
        '<td><div class="row">' +
        (r.token ? '<button class="small danger" data-action="report-takedown" data-id="' + esc(r.id) + '" data-scope="share">撤销关联分享</button>' : '') +
        ((r.siteId || r.token) ? '<button class="small" data-action="report-takedown" data-id="' + esc(r.id) + '" data-scope="suspend">暂停关联站点</button>' : '') +
        ((r.siteId || r.token) ? '<button class="small danger" data-action="report-takedown" data-id="' + esc(r.id) + '" data-scope="site">删除关联站点</button>' : '') +
        (r.status === 'open' ? '<button class="small" data-action="report-status" data-id="' + esc(r.id) + '" data-status="reviewed">标记已复核</button>' : '') +
        (r.status !== 'dismissed' && r.status !== 'actioned' ? '<button class="small" data-action="report-status" data-id="' + esc(r.id) + '" data-status="dismissed">驳回</button>' : '') +
        '</div></td></tr>';
    }).join('');
    $('reports-list').innerHTML = '<div class="table-wrap"><table><thead><tr><th>举报</th><th>状态</th><th>原因 / 详情</th><th>关联</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  async function loadAnalytics() {
    var days = $('analytics-days').value;
    var data = await api('/v1/analytics/overview?days=' + encodeURIComponent(days) + '&limit=10');
    var dailyRows = (data.daily || []).map(function (d) {
      return '<tr><td>' + esc(d.day) + '</td><td>' + esc(d.views) + '</td><td>' + esc(d.visitors) + '</td><td>' + esc(d.downloads || 0) + '</td></tr>';
    }).join('');
    var paths = (data.topPaths || []).map(function (p) { return '<tr><td><code>' + esc(p.path) + '</code></td><td>' + esc(p.views) + '</td></tr>'; }).join('');
    var refs = (data.topReferrers || []).map(function (r) { return '<tr><td>' + esc(r.referrer) + '</td><td>' + esc(r.views) + '</td></tr>'; }).join('');
    $('analytics-content').innerHTML =
      '<div class="grid" style="margin-bottom:12px">' +
      '<div class="stat"><div class="label">总浏览量</div><div class="value">' + esc(data.totals.views) + '</div></div>' +
      '<div class="stat"><div class="label">独立访客（估算）</div><div class="value">' + esc(data.totals.uniqueVisitors) + '</div></div>' +
      '<div class="stat"><div class="label">交付包下载</div><div class="value">' + esc(data.totals.downloads || 0) + '</div></div>' +
      '<div class="stat"><div class="label">统计区间</div><div class="value" style="font-size:16px">' + esc(data.range.from) + ' ~ ' + esc(data.range.to) + '</div></div>' +
      '</div>' +
      '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px">' +
      '<div><h3>每日访问</h3><div class="table-wrap"><table><thead><tr><th>日期</th><th>浏览</th><th>访客</th><th>下载</th></tr></thead><tbody>' + (dailyRows || '<tr><td colspan="4" class="muted">暂无数据</td></tr>') + '</tbody></table></div></div>' +
      '<div><h3>热门路径</h3><div class="table-wrap"><table><thead><tr><th>路径</th><th>浏览</th></tr></thead><tbody>' + (paths || '<tr><td colspan="2" class="muted">暂无数据</td></tr>') + '</tbody></table></div></div>' +
      '<div><h3>来源域名</h3><div class="table-wrap"><table><thead><tr><th>来源</th><th>浏览</th></tr></thead><tbody>' + (refs || '<tr><td colspan="2" class="muted">暂无数据</td></tr>') + '</tbody></table></div></div>' +
      '</div>';
  }

  function webhookEventsText(events) { return (events || []).join(', '); }
  async function loadWebhooks() {
    var data = await api('/v1/webhooks');
    state.webhooks = data.webhooks || [];
    if (!state.webhooks.length) { $('webhooks-list').innerHTML = '<div class="muted">尚未配置 Webhook。</div>'; return; }
    var rows = state.webhooks.map(function (w) {
      return '<tr>' +
        '<td><div style="word-break:break-all">' + esc(w.url) + '</div><div class="small muted">' + esc(w.description || '-') + '</div><div class="small muted"><code>' + esc(w.id) + '</code> · secret 尾号 ' + esc(w.secretHint || '-') + '</div></td>' +
        '<td>' + (w.events || []).map(function (e) { return '<span class="tag">' + esc(e) + '</span>'; }).join('') + '<div class="small muted">' + ((w.siteIds || []).length ? '站点过滤：' + esc(w.siteIds.join(', ')) : '全部站点') + '</div></td>' +
        '<td><span class="status ' + (w.enabled ? 'ok' : 'failed') + '">' + (w.enabled ? '启用' : '停用') + '</span></td>' +
        '<td class="small muted">' + esc(fmtTime(w.createdAt)) + '</td>' +
        '<td><div class="row">' +
        '<button class="small" data-action="webhook-test" data-id="' + esc(w.id) + '">测试</button>' +
        '<button class="small" data-action="webhook-toggle" data-id="' + esc(w.id) + '" data-enabled="' + (w.enabled ? '1' : '0') + '">' + (w.enabled ? '停用' : '启用') + '</button>' +
        '<button class="small" data-action="webhook-rotate" data-id="' + esc(w.id) + '">轮换密钥</button>' +
        '<button class="small" data-action="webhook-sites" data-id="' + esc(w.id) + '" data-site-ids="' + esc((w.siteIds || []).join(',')) + '">站点过滤</button>' +
        '<button class="small" data-action="webhook-deliveries" data-id="' + esc(w.id) + '">投递记录</button>' +
        '<button class="small danger" data-action="webhook-delete" data-id="' + esc(w.id) + '" data-url="' + esc(w.url) + '">删除</button>' +
        '</div></td></tr>';
    }).join('');
    $('webhooks-list').innerHTML = '<div class="table-wrap"><table><thead><tr><th>地址</th><th>事件</th><th>状态</th><th>创建时间</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  }
  async function loadDeliveries(webhookId) {
    state.selectedWebhookId = webhookId;
    var data = await api('/v1/webhooks/' + encodeURIComponent(webhookId) + '/deliveries?limit=50');
    $('deliveries-title').textContent = '· ' + (data.webhook ? data.webhook.url : webhookId);
    var rows = (data.deliveries || []).map(function (d) {
      return '<tr>' +
        '<td><code>' + esc(d.id) + '</code><div class="small muted">' + esc(fmtTime(d.createdAt)) + '</div></td>' +
        '<td>' + esc(d.event) + '</td>' +
        '<td><span class="status ' + esc(d.status) + '">' + esc(d.status) + '</span><div class="small muted">尝试 ' + esc(d.attempts) + ' 次' + (d.lastStatusCode !== null ? ' · HTTP ' + esc(d.lastStatusCode) : '') + '</div>' + (d.lastError ? '<div class="small" style="color:var(--danger)">' + esc(d.lastError) + '</div>' : '') + '</td>' +
        '<td class="small muted">' + esc(fmtTime(d.deliveredAt)) + '</td>' +
        '<td><div class="row">' +
        (d.status !== 'success' ? '<button class="small" data-action="webhook-retry" data-webhook-id="' + esc(webhookId) + '" data-id="' + esc(d.id) + '">重试</button>' : '') +
        '<button class="small" data-action="delivery-payload" data-id="' + esc(d.id) + '">载荷</button>' +
        '</div><div id="payload-' + esc(d.id) + '"></div></td></tr>';
    }).join('');
    $('deliveries-panel').innerHTML = '<div class="table-wrap"><table><thead><tr><th>投递 ID</th><th>事件</th><th>状态</th><th>送达时间</th><th>操作</th></tr></thead><tbody>' + (rows || '<tr><td colspan="5" class="muted">暂无投递记录</td></tr>') + '</tbody></table></div>';
    if (window.__fdDeliveriesPayload) {
      for (var key in window.__fdDeliveriesPayload) {
        if (Object.prototype.hasOwnProperty.call(window.__fdDeliveriesPayload, key)) {
          var slot = $('payload-' + key);
          if (slot) slot.innerHTML = '<pre>' + esc(JSON.stringify(window.__fdDeliveriesPayload[key], null, 2)) + '</pre>';
        }
      }
    }
  }

  function auditParams(includePaging) {
    var qs = new URLSearchParams();
    var action = $('audit-action').value.trim();
    var subject = $('audit-subject').value.trim();
    var from = $('audit-from').value.trim();
    var to = $('audit-to').value.trim();
    if (action) qs.set('action', action);
    if (subject) qs.set('subject_id', subject);
    if (from) qs.set('from', from);
    if (to) qs.set('to', to);
    if (includePaging) {
      qs.set('limit', $('audit-limit').value || '100');
      qs.set('offset', $('audit-offset').value || '0');
    }
    return qs;
  }
  async function loadAudit() {
    var qs = auditParams(true);
    var data = await api('/v1/audit?' + qs.toString());
    var rows = (data.events || []).map(function (e) {
      return '<tr><td>' + esc(e.id) + '</td><td class="small">' + esc(fmtTime(e.at)) + '</td><td><code>' + esc(e.action) + '</code></td><td class="small">' + esc(e.subjectType) + '</td><td class="small"><code>' + esc(e.subjectId) + '</code></td><td><pre>' + esc(JSON.stringify(e.detail, null, 2)) + '</pre></td></tr>';
    }).join('');
    var summary = '<div class="small muted" style="margin-bottom:6px">共 ' + esc(data.total) + ' 条 · 本页 ' + esc((data.events || []).length) + ' 条 · limit=' + esc(data.limit) + ' · offset=' + esc(data.offset) +
      (data.from || data.to ? ' · 时间范围 ' + esc(data.from || '不限') + ' ~ ' + esc(data.to || '不限') : '') + '</div>';
    $('audit-content').innerHTML = summary + '<div class="table-wrap"><table><thead><tr><th>ID</th><th>时间</th><th>Action</th><th>对象类型</th><th>对象 ID</th><th>详情</th></tr></thead><tbody>' + (rows || '<tr><td colspan="6" class="muted">暂无审计记录</td></tr>') + '</tbody></table></div>';
  }

  async function loadTokens() {
    var data = await api('/v1/tokens');
    var tokens = data.tokens || [];
    if (!tokens.length) { $('tokens-list').innerHTML = '<div class="muted">尚未创建 API 令牌。</div>'; return; }
    var rows = tokens.map(function (t) {
      var status = t.revokedAt ? { text: '已撤销', cls: 'failed' }
        : (t.expiresAt && new Date(t.expiresAt).getTime() <= Date.now() ? { text: '已过期', cls: 'pending' } : { text: '有效', cls: 'ok' });
      var scopes = (t.scopes || []).map(function (s) { return '<span class="tag">' + esc(s) + '</span>'; }).join('') + (t.owner ? ' <span class="tag">owner:' + esc(t.owner) + '</span>' : '');
      return '<tr>' +
        '<td><div style="font-weight:600">' + esc(t.name) + '</div><div class="small muted"><code>' + esc(t.id) + '</code> · 尾号 ' + esc(t.hint || '-') + '</div></td>' +
        '<td>' + scopes + '</td>' +
        '<td><span class="status ' + status.cls + '">' + status.text + '</span><div class="small muted">过期：' + esc(fmtTime(t.expiresAt)) + '</div><div class="small muted">最近使用：' + esc(fmtTime(t.lastUsedAt)) + '</div></td>' +
        '<td class="small muted">' + esc(fmtTime(t.createdAt)) + '</td>' +
        '<td><div class="row">' +
        (status.text === '有效' ? '<button class="small" data-action="token-rotate" data-id="' + esc(t.id) + '">轮换</button>' : '') +
        (status.text !== '已撤销' ? '<button class="small danger" data-action="token-revoke" data-id="' + esc(t.id) + '" data-name="' + esc(t.name) + '">撤销</button>' : '') +
        '</div></td></tr>';
    }).join('');
    $('tokens-list').innerHTML = '<div class="small muted" style="margin-bottom:6px">共 ' + esc(tokens.length) + ' 个令牌 · 上限 ' + esc((data.limits || {}).maxApiTokens || '-') + ' 个活跃令牌</div>' +
      '<div class="table-wrap"><table><thead><tr><th>令牌</th><th>作用域</th><th>状态</th><th>创建时间</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  async function loadQuotas() {
    var data = await api('/v1/quotas');
    var quotas = data.quotas || [];
    if (!quotas.length) {
      $('quotas-list').innerHTML = '<div class="muted">尚未设置 Owner 配额。全局限制：站点 ' + esc((data.global || {}).maxSites) + ' 个 · 总容量 ' + esc(fmtBytes((data.global || {}).maxTotalBytes)) + '。</div>';
      return;
    }
    var rows = quotas.map(function (q) {
      var u = q.usage || {};
      function limit(v, kind) { return v === null || v === undefined ? '<span class="muted">不限</span>' : esc(kind === 'bytes' ? fmtBytes(v) : v); }
      return '<tr>' +
        '<td><code>' + esc(q.owner) + '</code></td>' +
        '<td>' + limit(q.maxSites) + '<div class="small muted">已用 ' + esc(u.sites || 0) + '</div></td>' +
        '<td>' + limit(q.maxTotalBytes, 'bytes') + '<div class="small muted">已用 ' + esc(fmtBytes(u.bytes || 0)) + '</div></td>' +
        '<td>' + limit(q.maxShares) + '<div class="small muted">有效 ' + esc(u.activeShares || 0) + ' / 总 ' + esc(u.shares || 0) + '</div></td>' +
        '<td class="small muted">' + esc(fmtTime(q.updatedAt)) + '</td>' +
        '<td><div class="row">' +
        '<button class="small" data-action="quota-edit" data-owner="' + esc(q.owner) + '">载入编辑</button>' +
        '<button class="small danger" data-action="quota-delete" data-owner="' + esc(q.owner) + '">清除配额</button>' +
        '</div></td></tr>';
    }).join('');
    $('quotas-list').innerHTML = '<div class="small muted" style="margin-bottom:6px">共 ' + esc(quotas.length) + ' 个 Owner 配额 · 全局：站点 ' + esc((data.global || {}).maxSites) + ' 个 · 总容量 ' + esc(fmtBytes((data.global || {}).maxTotalBytes)) + '</div>' +
      '<div class="table-wrap"><table><thead><tr><th>Owner</th><th>站点上限 / 已用</th><th>存储上限 / 已用</th><th>有效分享上限 / 已用</th><th>更新时间</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  async function refreshTab() {
    clearGlobalError();
    if (!state.token) return;
    if (state.tab === 'overview') await loadOverview();
    else if (state.tab === 'sites') await loadSites();
    else if (state.tab === 'shares') await loadShares();
    else if (state.tab === 'reports') await loadReports();
    else if (state.tab === 'analytics') await loadAnalytics();
    else if (state.tab === 'webhooks') await loadWebhooks();
    else if (state.tab === 'audit') await loadAudit();
    else if (state.tab === 'tokens') await loadTokens();
    else if (state.tab === 'quotas') await loadQuotas();
  }

  function showApp() {
    $('login-view').classList.add('hidden');
    $('app-view').classList.remove('hidden');
    $('who').textContent = '已登录 · ' + (state.meta ? state.meta.version : '');
    setTab(state.tab || 'overview');
  }
  function showLogin() {
    $('app-view').classList.add('hidden');
    $('login-view').classList.remove('hidden');
    $('token-input').value = '';
    $('login-error').textContent = '';
  }
  async function login() {
    var token = $('token-input').value.trim();
    if (!token) { $('login-error').textContent = '请输入 Token'; return; }
    state.token = token;
    try {
      state.meta = await api('/v1/meta');
      await api('/v1/stats');
      sessionStorage.setItem(TOKEN_KEY, token);
      showApp();
    } catch (err) {
      state.token = '';
      sessionStorage.removeItem(TOKEN_KEY);
      $('login-error').textContent = '登录失败：' + (err && err.message ? err.message : String(err));
    }
  }

  $('login-btn').addEventListener('click', login);
  $('token-input').addEventListener('keydown', function (e) { if (e.key === 'Enter') login(); });
  $('logout-btn').addEventListener('click', function () {
    state.token = '';
    sessionStorage.removeItem(TOKEN_KEY);
    showLogin();
  });
  $('refresh-all').addEventListener('click', function () { refreshTab().catch(showGlobalError); });
  $('tabs').addEventListener('click', function (e) {
    var btn = e.target.closest('button[data-tab]');
    if (btn) setTab(btn.getAttribute('data-tab'));
  });
  $('upload-btn').addEventListener('click', async function () {
    notice('upload-result', '');
    var fileInput = $('upload-file');
    if (!fileInput.files || !fileInput.files[0]) { notice('upload-result', '请选择 zip 或 html 文件', 'error'); return; }
    var file = fileInput.files[0];
    var isHtml = /\\.html?$/i.test(file.name);
    var qs = new URLSearchParams();
    qs.set('name', $('upload-name').value.trim() || file.name);
    var tags = $('upload-tags').value.trim();
    if (tags) qs.set('tags', tags);
    if ($('upload-spa').checked) qs.set('spa', '1');
    if ($('upload-allow-index') && $('upload-allow-index').checked) qs.set('allow_index', '1');
    try {
      var buffer = await file.arrayBuffer();
      var contentType = isHtml ? 'text/html' : 'application/zip';
      var data;
      try {
        data = await api('/v1/sites?' + qs.toString(), {
          method: 'POST',
          headers: { 'Content-Type': contentType },
          body: buffer,
        });
      } catch (firstErr) {
        if (!(firstErr && firstErr.status === 403 && !firstErr.code)) throw firstErr;
        var bytes = new Uint8Array(buffer);
        var binary = '';
        for (var off = 0; off < bytes.length; off += 8192) {
          binary += String.fromCharCode.apply(null, bytes.subarray(off, off + 8192));
        }
        data = await api('/v1/sites?' + qs.toString(), {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-FD-Pages-Encoding': 'base64', 'X-FD-Pages-Content-Type': contentType },
          body: btoa(binary),
        });
      }
      notice('upload-result', '上传成功：' + data.site.name + '（' + data.site.id + '），标签：' + ((data.site.tags || []).join(', ') || '-') + '，扫描：' + (data.site.scanStatus || 'clean'), 'ok');
      $('upload-file').value = '';
      await loadSites();
    } catch (err) { notice('upload-result', '上传失败：' + err.message, 'error'); }
  });
  $('sites-search-btn').addEventListener('click', function () { loadSites().catch(showGlobalError); });
  $('sites-q').addEventListener('keydown', function (e) { if (e.key === 'Enter') loadSites().catch(showGlobalError); });
  $('sites-tag').addEventListener('keydown', function (e) { if (e.key === 'Enter') loadSites().catch(showGlobalError); });
  $('sites-export-btn').addEventListener('click', async function () {
    try {
      var qs = new URLSearchParams();
      var q = $('sites-q').value.trim();
      var tag = $('sites-tag').value.trim();
      if (q) qs.set('q', q);
      if (tag) qs.set('tag', tag);
      qs.set('sort', $('sites-sort').value);
      var suspendedFilter = $('sites-suspended').value;
      if (suspendedFilter) qs.set('suspended', suspendedFilter);
      await downloadCsv('/v1/sites/export.csv?' + qs.toString(), 'fd-pages-sites.csv');
    } catch (err) { showGlobalError(err); }
  });
  $('token-create-btn').addEventListener('click', async function () {
    notice('token-result', '');
    var payload = {
      name: $('token-name').value.trim(),
      scopes: $('token-scopes').value.trim(),
    };
    var ttl = $('token-ttl').value.trim();
    if (ttl) payload.ttl_hours = Number(ttl);
    var tokenOwner = $('token-owner') ? $('token-owner').value.trim() : '';
    if (tokenOwner) payload.owner = tokenOwner;
    try {
      var data = await api('/v1/tokens', { method: 'POST', body: payload });
      notice('token-result', '创建成功：' + data.token.id + '\\nToken（仅显示一次，请立即保存）：' + data.token.token, 'ok');
      $('token-name').value = '';
      $('token-ttl').value = '';
      await loadTokens();
    } catch (err) { notice('token-result', '创建失败：' + err.message, 'error'); }
  });
  $('quota-save-btn').addEventListener('click', async function () {
    notice('quota-result', '');
    var owner = $('quota-owner').value.trim();
    var payload = {};
    var sitesVal = $('quota-sites').value.trim();
    var bytesVal = $('quota-bytes').value.trim();
    var sharesVal = $('quota-shares').value.trim();
    payload.max_sites = sitesVal === '' ? null : Number(sitesVal);
    payload.max_total_bytes = bytesVal === '' ? null : Number(bytesVal);
    payload.max_shares = sharesVal === '' ? null : Number(sharesVal);
    try {
      if (!owner) throw new Error('请填写 Owner');
      await api('/v1/quotas/' + encodeURIComponent(owner), { method: 'PUT', body: payload });
      notice('quota-result', '已保存 Owner ' + owner + ' 的配额', 'ok');
      await loadQuotas();
    } catch (err) { notice('quota-result', '保存失败：' + err.message, 'error'); }
  });
  $('shares-search-btn').addEventListener('click', function () { loadShares().catch(showGlobalError); });
  $('shares-export-btn').addEventListener('click', async function () {
    try {
      var qs = new URLSearchParams();
      qs.set('status', $('shares-status').value);
      var q = $('shares-q').value.trim();
      if (q) qs.set('q', q);
      await downloadCsv('/v1/shares/export.csv?' + qs.toString(), 'fd-pages-shares.csv');
    } catch (err) { showGlobalError(err); }
  });
  $('analytics-load-btn').addEventListener('click', function () { loadAnalytics().catch(showGlobalError); });
  $('analytics-export-btn').addEventListener('click', async function () {
    try {
      var days = $('analytics-days').value;
      await downloadCsv('/v1/analytics/export?days=' + encodeURIComponent(days) + '&format=csv&limit=10', 'fd-pages-analytics-' + days + 'd.csv');
    } catch (err) { showGlobalError(err); }
  });
  $('webhook-create-btn').addEventListener('click', async function () {
    notice('webhook-result', '');
    var rawEvents = $('webhook-events').value.trim();
    var events = rawEvents ? rawEvents.split(',').map(function (s) { return s.trim(); }).filter(Boolean) : ['*'];
    var rawSiteIds = $('webhook-site-ids').value.trim();
    var siteIds = rawSiteIds ? rawSiteIds.split(',').map(function (s) { return s.trim(); }).filter(Boolean) : [];
    try {
      var data = await api('/v1/webhooks', {
        method: 'POST',
        body: { url: $('webhook-url').value.trim(), description: $('webhook-desc').value.trim(), events: events, site_ids: siteIds },
      });
      notice('webhook-result', '创建成功：' + data.webhook.id + '\\nSecret（仅显示一次，请立即保存）：' + data.webhook.secret, 'ok');
      $('webhook-url').value = '';
      $('webhook-desc').value = '';
      $('webhook-events').value = '';
      $('webhook-site-ids').value = '';
      await loadWebhooks();
    } catch (err) { notice('webhook-result', '创建失败：' + err.message, 'error'); }
  });
  $('deliveries-refresh-btn').addEventListener('click', function () {
    if (!state.selectedWebhookId) return;
    loadDeliveries(state.selectedWebhookId).catch(showGlobalError);
  });
  $('audit-load-btn').addEventListener('click', function () { loadAudit().catch(showGlobalError); });
  $('audit-export-btn').addEventListener('click', async function () {
    try {
      var qs = auditParams(false);
      qs.set('format', 'csv');
      qs.set('limit', '10000');
      qs.set('offset', $('audit-offset').value || '0');
      await downloadCsv('/v1/audit/export?' + qs.toString(), 'fd-pages-audit.csv');
    } catch (err) { showGlobalError(err); }
  });

  document.addEventListener('click', async function (e) {
    var btn = e.target.closest('[data-action]');
    if (!btn) return;
    var action = btn.getAttribute('data-action');
    clearGlobalError();
    try {
      if (action === 'refresh-tab') { await refreshTab(); }
      else if (action === 'copy-text') {
        var text = btn.getAttribute('data-text') || '';
        if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
        notice('global-notice', '链接已复制', 'ok');
      }
      else if (action === 'site-share') {
        var created = await api('/v1/sites/' + encodeURIComponent(btn.getAttribute('data-id')) + '/shares', { method: 'POST', body: { ttl_hours: 24 } });
        notice('global-notice', '分享已创建（24 小时有效）：' + created.share.url, 'ok');
        await loadSites();
      }
      else if (action === 'site-tags') {
        var nextTags = prompt('输入新标签（逗号分隔，留空清空）', btn.getAttribute('data-tags') || '');
        if (nextTags === null) return;
        await api('/v1/sites/' + encodeURIComponent(btn.getAttribute('data-id')), { method: 'PATCH', body: { tags: nextTags } });
        notice('global-notice', '标签已更新', 'ok');
        await loadSites();
      }
      else if (action === 'site-detail') { await siteDetail(btn.getAttribute('data-id')); }
      else if (action === 'site-detail-close') { $('site-detail').innerHTML = ''; }
      else if (action === 'site-suspend') {
        var suspendName = btn.getAttribute('data-name') || btn.getAttribute('data-id');
        var reason = prompt('暂停站点 ' + suspendName + ' 的原因（可选）', '');
        if (reason === null) return;
        await api('/v1/sites/' + encodeURIComponent(btn.getAttribute('data-id')), { method: 'PATCH', body: { suspended: true, suspend_reason: reason } });
        notice('global-notice', '站点已暂停：' + suspendName, 'ok');
        await loadSites();
      }
      else if (action === 'site-resume') {
        var resumeName = btn.getAttribute('data-name') || btn.getAttribute('data-id');
        if (!confirm('确认恢复站点 ' + resumeName + ' 的对外访问？')) return;
        await api('/v1/sites/' + encodeURIComponent(btn.getAttribute('data-id')), { method: 'PATCH', body: { suspended: false } });
        notice('global-notice', '站点已恢复：' + resumeName, 'ok');
        await loadSites();
      }
      else if (action === 'site-delete') {
        var name = btn.getAttribute('data-name') || btn.getAttribute('data-id');
        if (!confirm('确认删除站点 ' + name + '？该操作会同时删除所有分享与版本，且不可恢复。')) return;
        await api('/v1/sites/' + encodeURIComponent(btn.getAttribute('data-id')), { method: 'DELETE' });
        notice('global-notice', '站点已删除：' + name, 'ok');
        await loadSites();
      }
      else if (action === 'share-revoke') {
        var label = btn.getAttribute('data-label') || btn.getAttribute('data-id');
        if (!confirm('确认撤销分享 ' + label + '？')) return;
        await api('/v1/sites/' + encodeURIComponent(btn.getAttribute('data-site-id')) + '/shares/' + encodeURIComponent(btn.getAttribute('data-id')), { method: 'DELETE' });
        notice('global-notice', '分享已撤销', 'ok');
        await loadShares();
      }
      else if (action === 'share-rotate') {
        var rotated = await api('/v1/sites/' + encodeURIComponent(btn.getAttribute('data-site-id')) + '/shares/' + encodeURIComponent(btn.getAttribute('data-id')) + '/rotate-token', { method: 'POST' });
        notice('global-notice', 'Token 已轮换，新链接：' + rotated.share.url, 'ok');
        await loadShares();
      }
      else if (action === 'share-download') {
        var currentAllow = btn.getAttribute('data-allow') || 'off';
        var nextAllow = prompt('允许公开下载交付包（ZIP）？输入 on 开启，off 关闭', currentAllow);
        if (nextAllow === null) return;
        var allowText = nextAllow.trim().toLowerCase();
        var allowVal;
        if (['on', 'true', '1', 'yes', 'enable'].includes(allowText)) allowVal = true;
        else if (['off', 'false', '0', 'no', '', 'none', 'disable'].includes(allowText)) allowVal = false;
        else throw new Error('下载开关请输入 on 或 off');
        var allowRes = await api('/v1/sites/' + encodeURIComponent(btn.getAttribute('data-site-id')) + '/shares/' + encodeURIComponent(btn.getAttribute('data-id')), { method: 'PATCH', body: { allow_download: allowVal } });
        notice('global-notice', allowRes.share.allowDownload ? ('下载已开启：' + (allowRes.share.downloadUrl || '')) : '下载已关闭', 'ok');
        await loadShares();
      }
      else if (action === 'share-max-downloads') {
        var currentMax = btn.getAttribute('data-max') || '';
        var nextMax = prompt('最大下载次数（正整数；留空或 none 表示不限制）', currentMax);
        if (nextMax === null) return;
        var maxText = nextMax.trim().toLowerCase();
        var maxVal = (maxText === '' || maxText === 'none') ? null : Number(maxText);
        if (maxVal !== null && (!Number.isInteger(maxVal) || maxVal < 1)) throw new Error('最大下载次数必须是正整数，或留空表示不限制');
        var maxRes = await api('/v1/sites/' + encodeURIComponent(btn.getAttribute('data-site-id')) + '/shares/' + encodeURIComponent(btn.getAttribute('data-id')), { method: 'PATCH', body: { max_downloads: maxVal } });
        notice('global-notice', '下载上限已更新：' + (maxRes.share.maxDownloads === null || maxRes.share.maxDownloads === undefined ? '不限制' : '最多 ' + maxRes.share.maxDownloads + ' 次（剩余 ' + maxRes.share.remainingDownloads + ' 次）'), 'ok');
        await loadShares();
      }
      else if (action === 'site-toggle-index') {
        var indexSiteId = btn.getAttribute('data-id');
        var allowIndexVal = btn.getAttribute('data-allow') === '1';
        if (allowIndexVal && !confirm('允许搜索引擎收录该站点？（站点必须可公开访问，且 robots.txt 会切换为 Allow）')) return;
        await api('/v1/sites/' + encodeURIComponent(indexSiteId), { method: 'PATCH', body: { allow_index: allowIndexVal } });
        notice('global-notice', allowIndexVal ? '已允许搜索引擎收录' : '已切换为禁止搜索引擎收录（noindex）', 'ok');
        await loadSites();
        await siteDetail(indexSiteId);
      }
      else if (action === 'site-rescan') {
        var scanSiteId = btn.getAttribute('data-id');
        var scanRes = await api('/v1/sites/' + encodeURIComponent(scanSiteId) + '/scan', { method: 'POST', body: {} });
        notice('global-notice', '重新扫描完成：' + ((scanRes.scan && scanRes.scan.status) || 'unknown'), 'ok');
        await siteDetail(scanSiteId);
      }
      else if (action === 'domain-add') {
        var domainSiteId = btn.getAttribute('data-id');
        var hostnameInput = prompt('输入要绑定的自定义域名（如 shop.example.com，不含协议和路径）', '');
        if (hostnameInput === null) return;
        hostnameInput = hostnameInput.trim();
        if (!hostnameInput) return;
        var domRes = await api('/v1/sites/' + encodeURIComponent(domainSiteId) + '/domains', { method: 'POST', body: { hostname: hostnameInput } });
        var dom = domRes.domain || {};
        notice('global-notice', '域名已添加：' + dom.hostname + '（' + dom.status + '）。验证 TXT：' + ((dom.verification && (dom.verification.txtName + ' = ' + dom.verification.txtValue)) || '-'), 'ok');
        await siteDetail(domainSiteId);
      }
      else if (action === 'domain-verify') {
        var verifySiteId = btn.getAttribute('data-site-id');
        var domainId = btn.getAttribute('data-id');
        var vRes = await api('/v1/sites/' + encodeURIComponent(verifySiteId) + '/domains/' + encodeURIComponent(domainId) + '/verify', { method: 'POST', body: {} });
        notice('global-notice', '域名验证结果：' + ((vRes.domain && vRes.domain.hostname) || '') + ' · ' + ((vRes.domain && vRes.domain.status) || ''), 'ok');
        await siteDetail(verifySiteId);
      }
      else if (action === 'domain-activate') {
        var actSiteId = btn.getAttribute('data-site-id');
        var actDomainId = btn.getAttribute('data-id');
        var aRes = await api('/v1/sites/' + encodeURIComponent(actSiteId) + '/domains/' + encodeURIComponent(actDomainId) + '/activate', { method: 'POST', body: {} });
        var actView = aRes.domain || aRes;
        var actTries = 0;
        while (actView.activationStatus !== 'active' && actView.activationStatus !== 'blocked' && actTries < 120) {
          await new Promise(function (resolve) { setTimeout(resolve, 500); });
          var polled = await api('/v1/sites/' + encodeURIComponent(actSiteId) + '/domains/' + encodeURIComponent(actDomainId));
          actView = polled.domain || polled;
          actTries += 1;
        }
        var actBlockers = (actView.activationBlockers || []).join(', ');
        notice('global-notice', '域名激活结果：' + actView.activationStatus + (actBlockers ? ('，阻塞项：' + actBlockers) : ''), actView.activationStatus === 'active' ? 'ok' : 'error');
        await siteDetail(actSiteId);
      }
      else if (action === 'domain-check') {
        var checkSiteId = btn.getAttribute('data-site-id');
        var checkDomainId = btn.getAttribute('data-id');
        var cRes = await api('/v1/sites/' + encodeURIComponent(checkSiteId) + '/domains/' + encodeURIComponent(checkDomainId) + '/check', { method: 'POST', body: {} });
        var cBlockers = (cRes.blockers || []).join(', ');
        notice('global-notice', '域名激活自检：' + (cRes.ok ? '通过，TLS 已激活（active）' : ('未通过（' + cRes.tlsStatus + '），阻塞项：' + (cBlockers || '-'))), cRes.ok ? 'ok' : 'error');
        await siteDetail(checkSiteId);
      }
      else if (action === 'domain-delete') {
        var delSiteId = btn.getAttribute('data-site-id');
        var delDomainId = btn.getAttribute('data-id');
        if (!confirm('确认删除该自定义域名绑定？')) return;
        await api('/v1/sites/' + encodeURIComponent(delSiteId) + '/domains/' + encodeURIComponent(delDomainId), { method: 'DELETE' });
        notice('global-notice', '自定义域名已删除', 'ok');
        await siteDetail(delSiteId);
      }
      else if (action === 'site-schedule') {
        var siteId = btn.getAttribute('data-id');
        var answer = prompt('定时发布：输入“版本号,生效时间 ISO”（例如 2,2026-12-31T09:00:00+08:00）', '');
        if (answer === null) return;
        var parts = answer.split(',');
        if (parts.length < 2) throw new Error('格式应为：版本号,ISO 时间');
        var verText = parts[0].trim();
        if (!/^\\d+$/.test(verText) || Number(verText) < 1) throw new Error('版本号必须是正整数');
        var whenText = parts.slice(1).join(',').trim();
        var sched = await api('/v1/sites/' + encodeURIComponent(siteId) + '/versions/' + encodeURIComponent(Number(verText)) + '/schedule', { method: 'POST', body: { activate_at: whenText } });
        notice('global-notice', '定时发布已设置：v' + sched.schedule.version + ' @ ' + sched.schedule.activateAt, 'ok');
        await loadSites();
        await siteDetail(siteId);
      }
      else if (action === 'site-unschedule') {
        var cancelSiteId = btn.getAttribute('data-id');
        var cancelRes = await api('/v1/sites/' + encodeURIComponent(cancelSiteId) + '/schedule', { method: 'DELETE' });
        notice('global-notice', cancelRes.cancelled ? '已取消定时发布' : '当前没有定时发布', 'ok');
        await loadSites();
        await siteDetail(cancelSiteId);
      }
      else if (action === 'share-clone') {
        var sourceLabel = btn.getAttribute('data-label') || '';
        var cloneLabel = prompt('复制分享：输入新分享标签（留空自动使用“副本”）', sourceLabel ? (sourceLabel + ' 副本') : '');
        if (cloneLabel === null) return;
        var cloneBody = cloneLabel.trim() === '' ? {} : { label: cloneLabel.trim() };
        var cloned = await api('/v1/sites/' + encodeURIComponent(btn.getAttribute('data-site-id')) + '/shares/' + encodeURIComponent(btn.getAttribute('data-id')) + '/clone', { method: 'POST', body: cloneBody });
        notice('global-notice', '分享已复制：' + (cloned.share.url || cloned.share.id), 'ok');
        await loadShares();
      }
      else if (action === 'share-edit') {
        var nextCidrs = prompt('IP/CIDR 白名单（逗号分隔；留空清除，例如 203.0.113.0/24,198.51.100.7）', btn.getAttribute('data-cidrs') || '');
        if (nextCidrs === null) return;
        var nextPinned = prompt('固定版本号（留空跟随当前版本；输入版本号如 2 固定该版本）', btn.getAttribute('data-pinned') || '');
        if (nextPinned === null) return;
        var nextStarts = prompt('定时生效时间（ISO，如 2026-12-30T09:00:00+08:00；留空或 none 清除/立即生效）', btn.getAttribute('data-starts') || '');
        if (nextStarts === null) return;
        var nextBanner = prompt('评审横幅文本（最多 200 字，固定显示在页面顶部；留空或 none 清除）', btn.getAttribute('data-banner') || '');
        if (nextBanner === null) return;
        var policyPatch = {};
        policyPatch.allowed_cidrs = nextCidrs.trim() === '' ? null : nextCidrs.trim();
        var pinnedText = nextPinned.trim().toLowerCase();
        if (pinnedText === '' || pinnedText === 'none') policyPatch.pinned_version = null;
        else {
          var pinnedNum = Number(pinnedText);
          if (!Number.isInteger(pinnedNum) || pinnedNum < 1) throw new Error('固定版本号必须是正整数，或留空');
          policyPatch.pinned_version = pinnedNum;
        }
        var startsText = nextStarts.trim();
        policyPatch.starts_at = (startsText === '' || startsText.toLowerCase() === 'none') ? null : startsText;
        var bannerText = nextBanner.trim();
        policyPatch.banner_text = (bannerText === '' || bannerText.toLowerCase() === 'none') ? null : bannerText;
        var updatedShare = await api('/v1/sites/' + encodeURIComponent(btn.getAttribute('data-site-id')) + '/shares/' + encodeURIComponent(btn.getAttribute('data-id')), { method: 'PATCH', body: policyPatch });
        var policyMsg = '分享策略已更新';
        if (updatedShare.share.pinnedVersion) policyMsg += ' · 固定 v' + updatedShare.share.pinnedVersion;
        policyMsg += ' · IP 白名单 ' + (updatedShare.share.allowedCidrs || []).length + ' 条';
        if (updatedShare.share.startsAt) policyMsg += (updatedShare.share.status === 'scheduled' ? ' · 待生效 ' : ' · 定时 ') + updatedShare.share.startsAt;
        if (updatedShare.share.bannerText) policyMsg += ' · 横幅已设置';
        notice('global-notice', policyMsg, 'ok');
        await loadShares();
      }
      else if (action === 'site-version-limit') {
        var siteId = btn.getAttribute('data-id');
        var currentMax = btn.getAttribute('data-max') || '';
        var nextMax = prompt('站点版本保留数量（1-100 的整数；留空或 none 表示跟随全局默认）', currentMax);
        if (nextMax === null) return;
        var maxText = nextMax.trim().toLowerCase();
        var maxVal = (maxText === '' || maxText === 'none') ? null : Number(maxText);
        if (maxVal !== null && (!Number.isInteger(maxVal) || maxVal < 1 || maxVal > 100)) throw new Error('版本保留数量必须是 1-100 的整数，或留空跟随全局');
        await api('/v1/sites/' + encodeURIComponent(siteId), { method: 'PATCH', body: { max_versions: maxVal } });
        notice('global-notice', '版本保留已更新：' + (maxVal === null ? '跟随全局' : maxVal + ' 个'), 'ok');
        await siteDetail(siteId);
      }
      else if (action === 'report-takedown') {
        var scope = btn.getAttribute('data-scope');
        if (!confirm('确认执行处置（范围：' + scope + (scope === 'suspend' ? '，站点将被暂停，可后续恢复' : '') + '）？')) return;
        await api('/v1/reports/' + encodeURIComponent(btn.getAttribute('data-id')) + '/takedown', { method: 'POST', body: { scope: scope } });
        notice('global-notice', '举报已处置', 'ok');
        await loadReports();
      }
      else if (action === 'report-status') {
        await api('/v1/reports/' + encodeURIComponent(btn.getAttribute('data-id')), { method: 'PATCH', body: { status: btn.getAttribute('data-status') } });
        await loadReports();
      }
      else if (action === 'webhook-test') {
        var id = btn.getAttribute('data-id');
        await api('/v1/webhooks/' + encodeURIComponent(id) + '/test', { method: 'POST' });
        notice('webhook-result', '测试事件已入队，稍后查看投递记录', 'ok');
        setTimeout(function () { if (state.selectedWebhookId === id) loadDeliveries(id).catch(function () {}); }, 1200);
      }
      else if (action === 'webhook-toggle') {
        var enabled = btn.getAttribute('data-enabled') === '1';
        await api('/v1/webhooks/' + encodeURIComponent(btn.getAttribute('data-id')), { method: 'PATCH', body: { enabled: !enabled } });
        await loadWebhooks();
      }
      else if (action === 'webhook-sites') {
        var wid = btn.getAttribute('data-id');
        var currentIds = btn.getAttribute('data-site-ids') || '';
        var nextIds = prompt('站点过滤（逗号分隔 site id，最多 20 个；留空或 none 表示全部站点）', currentIds);
        if (nextIds === null) return;
        var idsText = nextIds.trim();
        var idsList = (idsText === '' || idsText.toLowerCase() === 'none') ? [] : idsText.split(',').map(function (x) { return x.trim(); }).filter(Boolean);
        await api('/v1/webhooks/' + encodeURIComponent(wid), { method: 'PATCH', body: { site_ids: idsList } });
        notice('webhook-result', '站点过滤已更新：' + (idsList.length ? idsList.length + ' 个站点' : '全部站点'), 'ok');
        await loadWebhooks();
      }
      else if (action === 'webhook-rotate') {
        var rot = await api('/v1/webhooks/' + encodeURIComponent(btn.getAttribute('data-id')) + '/rotate-secret', { method: 'POST' });
        notice('webhook-result', '密钥已轮换，新 Secret（仅显示一次，请立即保存）：' + rot.webhook.secret, 'ok');
        await loadWebhooks();
      }
      else if (action === 'webhook-deliveries') {
        await loadDeliveries(btn.getAttribute('data-id'));
      }
      else if (action === 'webhook-delete') {
        var url = btn.getAttribute('data-url') || btn.getAttribute('data-id');
        if (!confirm('确认删除 Webhook ' + url + '？其投递记录也会一并删除。')) return;
        await api('/v1/webhooks/' + encodeURIComponent(btn.getAttribute('data-id')), { method: 'DELETE' });
        if (state.selectedWebhookId === btn.getAttribute('data-id')) {
          state.selectedWebhookId = null;
          $('deliveries-panel').innerHTML = '<div class="muted">点击某个 Webhook 的“投递记录”查看。</div>';
        }
        await loadWebhooks();
      }
      else if (action === 'webhook-retry') {
        await api('/v1/webhooks/' + encodeURIComponent(btn.getAttribute('data-webhook-id')) + '/deliveries/' + encodeURIComponent(btn.getAttribute('data-id')) + '/retry', { method: 'POST' });
        setTimeout(function () { loadDeliveries(btn.getAttribute('data-webhook-id')).catch(function () {}); }, 800);
      }
      else if (action === 'delivery-payload') {
        var wid = state.selectedWebhookId;
        if (!wid) return;
        var d = await api('/v1/webhooks/' + encodeURIComponent(wid) + '/deliveries?limit=50');
        var found = (d.deliveries || []).filter(function (x) { return x.id === btn.getAttribute('data-id'); })[0];
        if (!found) return;
        window.__fdDeliveriesPayload = window.__fdDeliveriesPayload || {};
        window.__fdDeliveriesPayload[found.id] = found.payload;
        var slot = $('payload-' + found.id);
        if (slot) slot.innerHTML = '<pre>' + esc(JSON.stringify(found.payload, null, 2)) + '</pre>';
      }
      else if (action === 'token-rotate') {
        var tokRot = await api('/v1/tokens/' + encodeURIComponent(btn.getAttribute('data-id')) + '/rotate', { method: 'POST' });
        notice('token-result', '令牌已轮换，新 Token（仅显示一次，请立即保存）：' + tokRot.token.token, 'ok');
        await loadTokens();
      }
      else if (action === 'token-revoke') {
        var tokName = btn.getAttribute('data-name') || btn.getAttribute('data-id');
        if (!confirm('确认撤销 API 令牌 ' + tokName + '？撤销后不可恢复，需重新创建。')) return;
        await api('/v1/tokens/' + encodeURIComponent(btn.getAttribute('data-id')), { method: 'DELETE' });
        notice('token-result', '令牌已撤销：' + tokName, 'ok');
        await loadTokens();
      }
      else if (action === 'quota-edit') {
        var owner = btn.getAttribute('data-owner');
        var got = await api('/v1/quotas/' + encodeURIComponent(owner));
        var quota = got.quota || {};
        $('quota-owner').value = owner;
        $('quota-sites').value = quota.maxSites === null || quota.maxSites === undefined ? '' : quota.maxSites;
        $('quota-bytes').value = quota.maxTotalBytes === null || quota.maxTotalBytes === undefined ? '' : quota.maxTotalBytes;
        $('quota-shares').value = quota.maxShares === null || quota.maxShares === undefined ? '' : quota.maxShares;
        notice('quota-result', '已载入 Owner ' + owner + ' 的配额，可修改后保存', 'ok');
      }
      else if (action === 'quota-delete') {
        var delOwner = btn.getAttribute('data-owner');
        if (!confirm('确认清除 Owner ' + delOwner + ' 的配额？清除后该 owner 仅受全局配额限制。')) return;
        await api('/v1/quotas/' + encodeURIComponent(delOwner), { method: 'DELETE' });
        notice('quota-result', '已清除 Owner ' + delOwner + ' 的配额', 'ok');
        await loadQuotas();
      }
    } catch (err) { showGlobalError(err); }
  });

  (async function boot() {
    var saved = '';
    try { saved = sessionStorage.getItem(TOKEN_KEY) || ''; } catch (e) { /* ignore */ }
    if (!saved) { showLogin(); return; }
    state.token = saved;
    try {
      state.meta = await api('/v1/meta');
      showApp();
    } catch (e) {
      state.token = '';
      try { sessionStorage.removeItem(TOKEN_KEY); } catch (err) { /* ignore */ }
      showLogin();
    }
  })();
})();
</script>
</body>
</html>`;
}

function escapeText(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}