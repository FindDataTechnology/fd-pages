import fsp from 'node:fs/promises';
import path from 'node:path';

// Static content safety scanner for uploaded sites. It deliberately relies on
// high-confidence, deterministic rules (no external service, no random false
// positives on ordinary marketing / SPA bundles).
const BLOCKED_EXTENSIONS = new Map([
  ['.exe', 'executable_file'],
  ['.msi', 'executable_file'],
  ['.bat', 'executable_file'],
  ['.cmd', 'executable_file'],
  ['.com', 'executable_file'],
  ['.scr', 'executable_file'],
  ['.pif', 'executable_file'],
  ['.dll', 'executable_file'],
  ['.ps1', 'executable_file'],
  ['.vbs', 'executable_file'],
  ['.vbe', 'executable_file'],
  ['.hta', 'executable_file'],
  ['.jar', 'executable_file'],
  ['.php', 'server_script_file'],
  ['.phtml', 'server_script_file'],
  ['.jsp', 'server_script_file'],
  ['.asp', 'server_script_file'],
  ['.aspx', 'server_script_file'],
  ['.cgi', 'server_script_file'],
  ['.sh', 'server_script_file'],
]);

const TEXT_EXTENSIONS = new Set(['.html', '.htm', '.xhtml', '.svg', '.xml', '.js', '.mjs', '.cjs', '.json', '.txt', '.css']);

function normalizeRel(dir, filePath) {
  return path.relative(dir, filePath).split(path.sep).join('/');
}

async function walk(dir) {
  const files = [];
  async function visit(current) {
    const entries = await fsp.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await visit(full);
      else if (entry.isFile()) files.push(full);
    }
  }
  await visit(dir);
  files.sort();
  return files;
}

function contentRules(relPath, text) {
  const findings = [];
  const lower = relPath.toLowerCase();
  const isHtml = /\.(html?|xhtml|svg|xml)$/.test(lower);
  const isScript = /\.(m?js|cjs|json|html?|xhtml|svg|xml)$/.test(lower);

  if (isHtml) {
    const passwordInput = /<input\b[^>]*\btype\s*=\s*(?:"password"|'password'|password\b)/i;
    const formAction = /<form\b[^>]*\baction\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
    if (passwordInput.test(text)) {
      let match;
      while ((match = formAction.exec(text)) !== null) {
        const action = (match[1] || match[2] || match[3] || '').trim();
        if (/^(?:https?:)?\/\//i.test(action)) {
          findings.push({
            severity: 'block',
            rule: 'credential_form_external',
            file: relPath,
            message: 'password form posts credentials to an external origin',
          });
          break;
        }
      }
    }
    if (/data\s*:\s*text\/html\s*;\s*base64\s*,/i.test(text)) {
      findings.push({
        severity: 'block',
        rule: 'embedded_html_data_uri',
        file: relPath,
        message: 'embedded base64 HTML document detected',
      });
    }
    if (/<iframe\b[^>]*\bsrc\s*=\s*(?:"https?:\/\/|'https?:\/\/|https?:\/\/)/i.test(text) && /(?:display\s*:\s*none|width\s*=\s*["']?[01]\b|height\s*=\s*["']?[01]\b)/i.test(text)) {
      findings.push({
        severity: 'warn',
        rule: 'hidden_external_iframe',
        file: relPath,
        message: 'hidden external iframe detected',
      });
    }
  }

  if (isScript) {
    if (/\beval\s*\(\s*(?:atob|unescape)\s*\(/i.test(text)
      || /\bdocument\.write\s*\(\s*unescape\s*\(/i.test(text)
      || /\bFunction\s*\(\s*(?:atob|unescape)\s*\(/i.test(text)) {
      findings.push({
        severity: 'block',
        rule: 'obfuscated_script',
        file: relPath,
        message: 'obfuscated eval/document.write payload detected',
      });
    }
    if (/(?:window\.ethereum|ethereum\.request|solana\.request)/i.test(text)
      && /(?:seed\s*phrase|mnemonic|private\s*key|助记词|私钥|恢复短语)/i.test(text)) {
      findings.push({
        severity: 'block',
        rule: 'wallet_drainer_pattern',
        file: relPath,
        message: 'wallet credential harvesting pattern detected',
      });
    }
  }
  return findings;
}

export async function scanSiteDir(dir, config = {}) {
  const maxFiles = Number(config.scanMaxFiles) > 0 ? Number(config.scanMaxFiles) : 500;
  const maxFileBytes = Number(config.scanMaxFileBytes) > 0 ? Number(config.scanMaxFileBytes) : 1024 * 1024;
  const findings = [];
  let scannedFiles = 0;
  let scannedBytes = 0;
  let truncated = false;

  const files = await walk(dir);
  for (const full of files) {
    const rel = normalizeRel(dir, full);
    const ext = path.extname(rel).toLowerCase();
    if (BLOCKED_EXTENSIONS.has(ext)) {
      findings.push({
        severity: 'block',
        rule: BLOCKED_EXTENSIONS.get(ext),
        file: rel,
        message: `file type ${ext} is not allowed in hosted static sites`,
      });
      continue;
    }
    if (!TEXT_EXTENSIONS.has(ext)) continue;
    if (scannedFiles >= maxFiles) {
      truncated = true;
      continue;
    }
    let stat;
    try {
      stat = await fsp.stat(full);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (stat.size > maxFileBytes) {
      truncated = true;
      continue;
    }
    const buf = await fsp.readFile(full);
    scannedFiles += 1;
    scannedBytes += buf.length;
    findings.push(...contentRules(rel, buf.toString('utf8')));
  }

  return {
    status: findings.some((f) => f.severity === 'block') ? 'flagged' : 'clean',
    findings: findings.slice(0, 100),
    scannedFiles,
    scannedBytes,
    truncated,
  };
}

export async function scanTextForTests(text, relPath = 'index.html') {
  return contentRules(relPath, String(text || ''));
}

export function summarizeScanFindings(findings, max = 3) {
  const list = Array.isArray(findings) ? findings : [];
  return list.slice(0, max).map((f) => `${f.rule}:${f.file}`).join(', ');
}
