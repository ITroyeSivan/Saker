const SECRET_KEY = /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|password|passwd|pwd|secret|client_secret|api[_-]?key|access[_-]?token|refresh[_-]?token|token|session|sessionid)$/i;
const SECRET_KEY_EMBEDDED = /(?:password|passwd|pwd|secret|client_secret|api[_-]?key|access[_-]?token|refresh[_-]?token|token|cookie|authorization)/i;
const SECRET_NAME = '(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|password|passwd|pwd|secret|client_secret|api[_-]?key|access[_-]?token|refresh[_-]?token|token|session|sessionid)';

function redactQuotedAssignments(value) {
  const named = new RegExp('(["\']?)(' + SECRET_NAME + ')\\1\\s*[:=]\\s*(["\'])([\\s\\S]*?)\\3', 'gi');
  return String(value ?? '').replace(named, (_match, quote, name, valueQuote) =>
    quote + name + quote + ': ' + valueQuote + '[已遮蔽]' + valueQuote);
}

function redactEncodedAssignments(value) {
  const assignment = /([A-Za-z0-9_%.-]{1,80})(=|%3D)([^\s&"']+)/gi;
  return String(value ?? '').replace(assignment, (match, rawKey, separator) => {
    let key = rawKey;
    try { key = decodeURIComponent(rawKey); } catch { /* keep raw key */ }
    return new RegExp('^' + SECRET_NAME + '$', 'i').test(key) ? rawKey + separator + '[已遮蔽]' : match;
  });
}

export function redactHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers || {})) {
    out[name] = SECRET_KEY.test(String(name).trim()) ? '[已遮蔽]' : redactText(Array.isArray(value) ? value.join(', ') : value);
  }
  return out;
}

export function redactText(value) {
  let result = redactEncodedAssignments(redactQuotedAssignments(String(value ?? '')))
    .replace(/\b(authorization|proxy-authorization)\s*:\s*(?:bearer|basic|digest|token|apikey|api-key)?\s*[^\r\n]*/gi,
      (_match, name) => name + ': [已遮蔽]')
    .replace(/\b(cookie|set-cookie|x-api-key|api-key|x-auth-token)\s*:\s*[^\r\n]*/gi,
      (_match, name) => name + ': [已遮蔽]')
    .replace(/^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token):[^\r\n]*/gim,
      line => line.split(':')[0] + ': [已遮蔽]')
    .replace(/([?&](?:password|passwd|pwd|token|access_token|refresh_token|api_key|secret|session|signature)=)[^&#\s"'`]*/gi,
      '$1[已遮蔽]')
    .replace(/(["']?(?:password|passwd|pwd|secret|client_secret|api[_-]?key|access[_-]?token|refresh[_-]?token|token|session|cookie|authorization)["']?\s*[:=]\s*)(["']?)([^"'\r\n,}\s]+)\2/gi,
      (_match, head, quote) => head + quote + '[已遮蔽]' + quote)
    .replace(/((?:^|[&\n])(?:password|passwd|pwd|token|access_token|refresh_token|api_key|secret|session|signature)\s*=)[^&\s\r\n]*/gi,
      '$1[已遮蔽]')
    .replace(/((?:password|passwd|pwd|token|access_token|refresh_token|api[_-]?key|secret|session|cookie|authorization)(?:%3[dD]|%3[aA]|=|:))[^\s&"']+/gi,
      '$1[已遮蔽]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [已遮蔽]')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi, '[已遮蔽:私钥]');
  return result;
}

// Public presentation text. The stored record is never rewritten; this only
// removes secrets and contact data from titles, notes, exports and errors.
export function redactSensitiveText(value, { multiline = false } = {}) {
  let result = redactText(String(value == null ? '' : value))
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[已遮蔽:邮箱]')
    .replace(/(?<!\d)(?:\+?86[- ]?)?1[3-9]\d{9}(?!\d)/g, '[已遮蔽:电话]')
    .replace(/(?<!\d)0\d{2,3}[- ]?\d{7,8}(?!\d)/g, '[已遮蔽:电话]');
  if (!multiline) result = result.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  else result = result.replace(/\u0000/g, '').replace(/\r\n?/g, '\n').trim();
  return result;
}

export function redactValue(value, key = '') {
  if (key && SECRET_KEY_EMBEDDED.test(String(key))) return '[已遮蔽]';
  if (typeof value === 'string') return redactSensitiveText(value, { multiline: true });
  if (Array.isArray(value)) return value.map(item => redactValue(item));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, redactValue(item, name)]));
  }
  return value;
}

export function redactError(error) {
  return redactSensitiveText(error?.message || error || '未知错误');
}
