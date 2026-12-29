export const MAX_SITE_TAGS = 10;
export const MAX_TAG_LENGTH = 32;

const TAG_RE = /^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u;

export class SiteTagError extends Error {
  constructor(message) {
    super(message);
    this.code = 'invalid_tags';
  }
}

// Tags are normalized to lowercase so filtering is predictable across Latin
// and CJK labels. Strings are accepted as comma-separated lists to make query
// strings and CLI flags share one parser.
export function normalizeTags(input) {
  if (input === undefined || input === null || input === '') return [];
  let raw;
  if (typeof input === 'string') raw = input.split(',');
  else if (Array.isArray(input)) raw = input;
  else throw new SiteTagError('tags must be an array of strings or a comma-separated string');

  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new SiteTagError('each tag must be a string');
    const tag = item.trim().toLowerCase();
    if (!tag) continue;
    if (tag.length > MAX_TAG_LENGTH) {
      throw new SiteTagError(`each tag must be at most ${MAX_TAG_LENGTH} characters`);
    }
    if (!TAG_RE.test(tag)) {
      throw new SiteTagError('tags may only contain letters, numbers, underscores and hyphens, and must start with a letter or number');
    }
    if (!out.includes(tag)) out.push(tag);
  }
  if (out.length > MAX_SITE_TAGS) {
    throw new SiteTagError(`at most ${MAX_SITE_TAGS} tags are allowed`);
  }
  return out;
}

export function parseTagsFromParams(params) {
  const raw = [...params.getAll('tags'), ...params.getAll('tag')];
  if (raw.length === 0) return [];
  return normalizeTags(raw.join(','));
}

export function normalizeTagFilter(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new SiteTagError('tag must be a single tag');
  const tags = normalizeTags(value);
  if (tags.length === 0) return null;
  if (tags.length > 1) throw new SiteTagError('tag filter accepts a single tag');
  return tags[0];
}