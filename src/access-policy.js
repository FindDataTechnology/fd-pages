// IP / CIDR allowlist helpers for protected share links.
// Pure functions only: parsing accepts IPv4, IPv6 and IPv4-mapped IPv6
// addresses; networks are normalised to their canonical network address.

export const MAX_ALLOWED_CIDRS = 20;

export class AccessPolicyError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function parseIpv4(value) {
  const parts = String(value).split('.');
  if (parts.length !== 4) return null;
  let out = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const n = Number(part);
    if (n > 255) return null;
    out = (out << 8n) | BigInt(n);
  }
  return out;
}

function ipv6ToBigInt(value) {
  let text = String(value).toLowerCase();
  if (text.includes('.')) {
    const lastColon = text.lastIndexOf(':');
    if (lastColon === -1) return null;
    const v4 = parseIpv4(text.slice(lastColon + 1));
    if (v4 === null) return null;
    text = `${text.slice(0, lastColon + 1)}${(v4 >> 16n).toString(16)}:${(v4 & 0xffffn).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const split = (part) => (part === '' ? [] : part.split(':'));
  const head = split(halves[0]);
  const tail = halves.length === 2 ? split(halves[1]) : [];
  for (const seg of [...head, ...tail]) {
    if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
  }
  let groups;
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    groups = [...head, ...Array(missing).fill('0'), ...tail];
  } else {
    if (head.length !== 8) return null;
    groups = head;
  }
  let out = 0n;
  for (const seg of groups) out = (out << 16n) | BigInt(parseInt(seg, 16));
  return out;
}

function formatIpv4(value) {
  return [24n, 16n, 8n, 0n].map((shift) => String((value >> shift) & 0xffn)).join('.');
}

function formatIpv6(value) {
  const groups = [];
  for (let i = 7; i >= 0; i -= 1) groups.push(Number((value >> BigInt(i * 16)) & 0xffffn));
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < groups.length; i += 1) {
    if (groups[i] !== 0) continue;
    let j = i;
    while (j < groups.length && groups[j] === 0) j += 1;
    if (j - i > bestLen && j - i > 1) {
      bestStart = i;
      bestLen = j - i;
    }
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestStart === -1) return hex.join(':');
  const head = hex.slice(0, bestStart).join(':');
  const tail = hex.slice(bestStart + bestLen).join(':');
  return `${head}::${tail}`;
}

function maskFor(bits, prefix) {
  if (prefix === 0) return 0n;
  const full = (1n << BigInt(bits)) - 1n;
  return full ^ ((1n << BigInt(bits - prefix)) - 1n);
}

function parseAddress(raw, { mapV4 = true } = {}) {
  let text = String(raw || '').trim().toLowerCase();
  if (!text) return null;
  if (text.startsWith('[')) {
    const end = text.indexOf(']');
    if (end === -1) return null;
    text = text.slice(1, end);
  } else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(text)) {
    text = text.slice(0, text.lastIndexOf(':'));
  }
  const zone = text.indexOf('%');
  if (zone !== -1) text = text.slice(0, zone);
  if (text.includes(':')) {
    const value = ipv6ToBigInt(text);
    if (value === null) return null;
    if (mapV4 && (value >> 32n) === 0xffffn) {
      return { family: 4, bits: 32, value: value & 0xffffffffn };
    }
    return { family: 6, bits: 128, value };
  }
  const value = parseIpv4(text);
  if (value === null) return null;
  return { family: 4, bits: 32, value };
}

export function parseCidr(raw) {
  if (typeof raw !== 'string') {
    throw new AccessPolicyError('invalid_allowed_cidrs', 'allowed_cidrs must contain IP or CIDR strings');
  }
  const text = raw.trim().toLowerCase();
  if (!text) {
    throw new AccessPolicyError('invalid_allowed_cidrs', 'allowed_cidrs must not contain empty entries');
  }
  const pieces = text.split('/');
  if (pieces.length > 2) {
    throw new AccessPolicyError('invalid_allowed_cidrs', `invalid CIDR: ${raw}`);
  }
  const addr = parseAddress(pieces[0], { mapV4: false });
  if (!addr) {
    throw new AccessPolicyError('invalid_allowed_cidrs', `invalid IP address or CIDR: ${raw}`);
  }
  let prefix = addr.bits;
  if (pieces.length === 2) {
    if (!/^\d{1,3}$/.test(pieces[1])) {
      throw new AccessPolicyError('invalid_allowed_cidrs', `invalid CIDR prefix: ${raw}`);
    }
    prefix = Number(pieces[1]);
    if (prefix > addr.bits) {
      throw new AccessPolicyError('invalid_allowed_cidrs', `invalid CIDR prefix: ${raw}`);
    }
  }
  let { family, bits, value } = addr;
  // `::ffff:192.0.2.0/120` is expressed as IPv4 `192.0.2.0/24` so the same
  // rule works for IPv4 clients seen through dual-stack sockets.
  if (family === 6 && prefix >= 96 && (value >> 32n) === 0xffffn) {
    family = 4;
    bits = 32;
    prefix -= 96;
    value &= 0xffffffffn;
  }
  const mask = maskFor(bits, prefix);
  const network = value & mask;
  const canonical = `${family === 4 ? formatIpv4(network) : formatIpv6(network)}/${prefix}`;
  return { family, bits, prefix, mask, network, canonical };
}

export function parseAllowedCidrs(value, { max = MAX_ALLOWED_CIDRS } = {}) {
  if (value === null || value === undefined) return [];
  let items;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return [];
    items = text.split(',').map((s) => s.trim()).filter(Boolean);
  } else if (Array.isArray(value)) {
    items = value;
  } else {
    throw new AccessPolicyError('invalid_allowed_cidrs', 'allowed_cidrs must be an array of IP/CIDR strings or a comma-separated string');
  }
  const out = [];
  for (const item of items) {
    const parsed = parseCidr(item);
    if (!out.includes(parsed.canonical)) out.push(parsed.canonical);
  }
  if (out.length > max) {
    throw new AccessPolicyError('too_many_allowed_cidrs', `allowed_cidrs may contain at most ${max} entries`);
  }
  return out;
}

export function normalizeClientIp(ip) {
  const addr = parseAddress(ip);
  if (!addr) return null;
  return `${addr.family === 4 ? formatIpv4(addr.value) : formatIpv6(addr.value)}`;
}

export function clientIpAllowed(allowedCidrs, clientIp) {
  if (!Array.isArray(allowedCidrs) || allowedCidrs.length === 0) return true;
  const client = parseAddress(clientIp);
  if (!client) return false;
  for (const entry of allowedCidrs) {
    let cidr;
    try {
      cidr = parseCidr(entry);
    } catch {
      continue;
    }
    if (cidr.family !== client.family || cidr.bits !== client.bits) continue;
    if ((client.value & cidr.mask) === cidr.network) return true;
  }
  return false;
}