import fsp from 'node:fs/promises';
import path from 'node:path';

const MIME = new Map(Object.entries({
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  wasm: 'application/wasm',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  csv: 'text/csv; charset=utf-8',
  webmanifest: 'application/manifest+json',
}));

export function contentTypeFor(filePath) {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  return MIME.get(ext) || 'application/octet-stream';
}

export function isHtmlType(contentType) {
  return contentType.startsWith('text/html');
}

/** Decode the raw URL remainder after /p/<token>/ into safe path segments. */
export function parseSiteSegments(rawRest) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawRest || '');
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const segments = [];
  for (const seg of decoded.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') return null;
    segments.push(seg);
  }
  return segments;
}

async function statFile(p) {
  try {
    const st = await fsp.stat(p);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

/**
 * Resolve a request path to a static file inside siteDir. Supports directory
 * index.html and clean URLs (/about -> about.html or about/index.html).
 */
export async function resolveSiteFile(siteDir, segments) {
  const target = path.resolve(siteDir, ...segments);
  if (target !== siteDir && !target.startsWith(siteDir + path.sep)) return null;

  const direct = await statFile(target);
  if (direct) return { filePath: target, stat: direct };

  let dirStat = null;
  try { dirStat = await fsp.stat(target); } catch { /* missing */ }
  if (dirStat && dirStat.isDirectory()) {
    const idx = path.join(target, 'index.html');
    const st = await statFile(idx);
    return st ? { filePath: idx, stat: st } : null;
  }

  const last = segments[segments.length - 1] || '';
  if (segments.length > 0 && !last.includes('.')) {
    const asHtml = await statFile(`${target}.html`);
    if (asHtml) return { filePath: `${target}.html`, stat: asHtml };
    const asDirIndex = await statFile(path.join(target, 'index.html'));
    if (asDirIndex) return { filePath: path.join(target, 'index.html'), stat: asDirIndex };
  }
  return null;
}

export function rewriteCssUrls(css, token) {
  const prefix = `/p/${token}/`;
  return css.replace(/url\(\s*(['"]?)\/(?!\/|p\/)/gi, (m, quote) => `url(${quote}${prefix}`);
}

/**
 * Rewrite root-absolute URLs (href="/x", src="/x", CSS url(/x)) so sites built
 * with a "/" base (Vite/CRA/Next static exports) keep working under /p/<token>/.
 */
export function rewriteHtmlUrls(html, token) {
  const prefix = `/p/${token}/`;
  const out = html.replace(
    /(\s(?:href|src|action|poster)\s*=\s*)(["']?)\/(?!\/|p\/)/gi,
    (m, attr, quote) => `${attr}${quote}${prefix}`,
  );
  return rewriteCssUrls(out, token);
}

export function badgeHtml(token, { reportUrl = '/report' } = {}) {
  const href = `${reportUrl}?token=${encodeURIComponent(token)}`;
  return (
    '<div id="fd-pages-badge" style="position:fixed;right:12px;bottom:12px;z-index:2147483647;' +
    "font:12px/1.4 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;" +
    'background:rgba(17,24,39,.82);color:#fff;padding:6px 10px;border-radius:999px;' +
    'box-shadow:0 2px 8px rgba(0,0,0,.2)">' +
    `<a href="${href}" style="color:#fff;text-decoration:none" rel="noopener">AI 辅助创建 · 举报 / Report</a></div>`
  );
}

export function injectBadge(html, token, options = {}) {
  const badge = badgeHtml(token, options);
  const idx = html.toLowerCase().lastIndexOf('</body>');
  if (idx === -1) return html + badge;
  return html.slice(0, idx) + badge + html.slice(idx);
}

/**
 * Fixed top review banner injected into shared HTML. Uses pointer-events:none
 * so it never blocks the page's own navigation/controls and escapes all text.
 */
export function bannerHtml(text) {
  const content = escapeMetaAttr(String(text ?? '').trim());
  if (!content) return '';
  return (
    '<div id="fd-pages-banner" role="note" style="position:fixed;left:0;right:0;top:0;z-index:2147483647;' +
    "font:13px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;" +
    'background:#111827;color:#fde68a;padding:7px 14px;text-align:center;' +
    'box-shadow:0 2px 10px rgba(0,0,0,.25);pointer-events:none;box-sizing:border-box">' +
    content +
    '</div>'
  );
}

export function injectBanner(html, text) {
  const banner = bannerHtml(text);
  if (!banner) return html;
  const match = /<body\b[^>]*>/i.exec(html);
  if (match) {
    const idx = match.index + match[0].length;
    return html.slice(0, idx) + banner + html.slice(idx);
  }
  return banner + html;
}
export function escapeMetaAttr(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Inject optional per-share preview metadata (title/description/canonical URL)
 * into the HTML <head> so chat/social link previews and search snippets use it.
 * No tags are injected when both title and description are empty.
 */
export function injectPreviewMeta(html, { title = '', description = '', url = '' } = {}) {
  if (!title && !description) return html;
  const tags = [];
  if (title) {
    const t = escapeMetaAttr(title);
    tags.push(`<meta name="title" content="${t}">`);
    tags.push(`<meta property="og:title" content="${t}">`);
  }
  if (description) {
    const d = escapeMetaAttr(description);
    tags.push(`<meta name="description" content="${d}">`);
    tags.push(`<meta property="og:description" content="${d}">`);
  }
  if (url) tags.push(`<meta property="og:url" content="${escapeMetaAttr(url)}">`);
  tags.push('<meta property="og:type" content="website">');
  const snippet = tags.join('');
  const idx = html.toLowerCase().indexOf('</head>');
  if (idx === -1) return snippet + html;
  return html.slice(0, idx) + snippet + html.slice(idx);
}
