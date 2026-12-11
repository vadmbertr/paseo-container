const MIN_COOLDOWN_MS = 5_000;
const MAX_COOLDOWN_MS = 2 * 60 * 60_000;

export const DEFAULT_COOLDOWNS = {
  quota_exhausted: 15 * 60_000,
  rate_limit: 60_000,
  auth_billing: 30 * 60_000,
  model_invalid: 10 * 60_000,
  provider_unavailable: 60_000,
  transient: 60_000,
};

export function transientRetryCount(routes) {
  const count = routes?.router?.recovery?.transientRetries;
  return Number.isSafeInteger(count) && count >= 0 ? count : 5;
}

export function summarizeRetryError(error) {
  const reason = [error.code, error.message, error.diagnostic].filter((value) => typeof value === 'string').join(' ');
  const status = /\b(?:HTTP(?: status)?\s+|status(?: code)?[\s:=]+)([45]\d\d)\b/i.exec(reason)?.[1];
  if (status) return `HTTP ${status}`;
  const known = /\b(?:ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|connection reset|stream disconnected|service unavailable|bad gateway|gateway timeout|overloaded|internal server error|rate limit|temporarily unavailable|unexpected EOF)\b/i.exec(reason);
  return known?.[0] ?? 'provider reported a transient error';
}

export function parseRetryAfterMs(text, now = Date.now()) {
  if (typeof text !== 'string' || !text) return undefined;
  const rel = /(?:retry[- ]after|try again in|reset(?:s)? in|wait)\s*:?\s*(?:about\s*)?(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?)\b/i.exec(text);
  if (rel) {
    const amount = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    let ms = amount * 1000;
    if (unit.startsWith('ms') || unit.startsWith('milli')) ms = amount;
    else if (unit.startsWith('m')) ms = amount * 60_000;
    else if (unit.startsWith('h')) ms = amount * 3_600_000;
    if (Number.isFinite(ms) && ms > 0) {
      return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, Math.round(ms)));
    }
  }
  const header = /\bretry-after:\s*(\d+\b|[A-Za-z]{3},[^|;\r\n]*?\bGMT\b)/i.exec(text)?.[1];
  if (header) {
    const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now;
    if (Number.isFinite(ms) && ms > 0) {
      return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, Math.round(ms)));
    }
  }
  const iso = /\b(20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d))\b/.exec(text);
  if (iso) {
    const target = Date.parse(iso[1]);
    if (Number.isFinite(target) && target > now) {
      return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, target - now));
    }
  }
  return undefined;
}

export function classifyFailure({ message = '', code = '', diagnostic = '', canceled = false, now = Date.now() } = {}) {
  const combined = [code, message, diagnostic].filter((v) => typeof v === 'string' && v.trim()).join(' | ');
  const lower = combined.toLowerCase();

  if (canceled || /\b(turn_canceled|cancelled by user|canceled by user|user_cancel|aborted by user)\b/i.test(lower)) {
    return { kind: 'user_cancel', retryable: false, scope: 'none', cooldownMs: 0, requiresCompaction: false, reason: combined || 'Canceled by user' };
  }

  if (/(context_length_exceeded|context window|maximum context length|prompt is too long|input is too long|too many tokens|exceeds.*token limit)/i.test(lower)) {
    return { kind: 'context_overflow', retryable: true, scope: 'none', cooldownMs: 0, requiresCompaction: true, reason: combined || 'Context length exceeded' };
  }

  const parsedRetry = parseRetryAfterMs(combined, now);

  if (/(quota|insufficient_quota|usage limit|exhausted|credit balance|credits exhausted|daily limit|weekly limit|monthly limit|resource_exhausted|out of capacity for your plan|plan limit)/i.test(lower)) {
    return {
      kind: 'quota_exhausted',
      retryable: true,
      scope: 'pool',
      cooldownMs: parsedRetry ?? DEFAULT_COOLDOWNS.quota_exhausted,
      requiresCompaction: false,
      reason: combined || 'Quota exhausted',
    };
  }

  if (/(429|rate[_ -]?limit|too many requests|throttl)/i.test(lower)) {
    return {
      kind: 'rate_limit',
      retryable: true,
      scope: 'model',
      retryAfterMs: parsedRetry,
      cooldownMs: parsedRetry ?? DEFAULT_COOLDOWNS.rate_limit,
      requiresCompaction: false,
      reason: combined || 'Rate limited',
    };
  }

  if (/(401|403|unauthorized|forbidden|invalid[_ -]?api[_ -]?key|authentication|not logged in|login required|sign[- ]in|expired token|invalid token|billing|payment required|402|account suspended|permission denied.*api)/i.test(lower)) {
    return {
      kind: 'auth_billing',
      retryable: true,
      scope: 'provider',
      cooldownMs: DEFAULT_COOLDOWNS.auth_billing,
      requiresCompaction: false,
      reason: combined || 'Authentication or billing failure',
    };
  }

  if (/(model[_ -]?not[_ -]?found|unknown model|unsupported model|invalid model|model.*does not exist|model.*not available|model.*deprecated|unsupported thinking|invalid thinking)/i.test(lower)) {
    return {
      kind: 'model_invalid',
      retryable: true,
      scope: 'model',
      cooldownMs: DEFAULT_COOLDOWNS.model_invalid,
      requiresCompaction: false,
      reason: combined || 'Model unavailable or invalid',
    };
  }

  if (/(provider .* is disabled|provider .* is not available|unknown provider|not found on path|enoent|binary not found|did not start|acp.*failed to initialize)/i.test(lower)) {
    return {
      kind: 'provider_unavailable',
      retryable: true,
      scope: 'provider',
      cooldownMs: DEFAULT_COOLDOWNS.provider_unavailable,
      requiresCompaction: false,
      reason: combined || 'Provider unavailable',
    };
  }

  return {
    kind: 'transient',
    retryable: true,
    scope: 'model',
    retryAfterMs: parsedRetry,
    cooldownMs: parsedRetry ?? DEFAULT_COOLDOWNS.transient,
    requiresCompaction: false,
    reason: combined || 'Unexpected model/runtime failure',
  };
}
