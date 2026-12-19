/**
 * Secret redaction (PRD E-4, after Caprock's internal/redact).
 *
 * Replaces credentials and payment data with a placeholder naming what was there, e.g. "[redacted: api key]".
 * Applied to agent memory writes, message bodies and the event log, because those spread to other agents.
 *
 * Precision matters as much as recall: a memory full of "[redacted]" where a commit hash, UUID or version was
 * is useless. So only distinctive shapes are trusted (known key prefixes, PEM blocks), a digit run counts as a
 * card number only when it passes Luhn with a card-network prefix, and generic secrets are caught only when a
 * label such as `password=` announces them.
 */

interface Rule {
  label: string;
  pattern: RegExp;
}

/** Distinctive credential shapes. Order matters: PEM blocks first so their bodies are not partially matched. */
const RULES: Rule[] = [
  { label: "private key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { label: "api key", pattern: /\bsk-(?:ant-|proj-|or-)?[A-Za-z0-9_-]{20,}/g },
  { label: "github token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/g },
  { label: "aws access key", pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  { label: "google api key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { label: "slack token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
  { label: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
];

/** `password: x`, `token=x`, `api_key="x"` and similar labelled pairs: the value is replaced, the label kept. */
const LABELLED = /\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret)(\s*[:=]\s*)(["']?)([^\s"',;]{4,})\3/gi;

/** Candidate card numbers: 13-19 digits, optionally separated by single spaces or dashes. */
const CARD_CANDIDATE = /\b\d(?:[ -]?\d){12,18}\b/g;

/**
 * Luhn checksum over a digit string.
 * @param digits Digits only.
 */
function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Major card network prefixes (Visa, Mastercard, Amex, Discover, JCB, Diners). */
function hasCardPrefix(digits: string): boolean {
  return /^(4|5[1-5]|2[2-7]|3[47]|6(?:011|5)|35|3[0689])/.test(digits);
}

/**
 * Returns `text` with recognised secrets replaced by named placeholders.
 * @param text Arbitrary text from an agent, a hook payload or a message.
 * @returns The redacted text (unchanged if nothing matched).
 */
export function redact(text: string): string {
  let out = text;
  for (const rule of RULES) {
    out = out.replace(rule.pattern, `[redacted: ${rule.label}]`);
  }
  out = out.replace(LABELLED, (_m, label: string, sep: string, quote: string) => `${label}${sep}${quote}[redacted: ${label.toLowerCase()}]${quote}`);
  out = out.replace(CARD_CANDIDATE, (match) => {
    const digits = match.replace(/[ -]/g, "");
    return hasCardPrefix(digits) && luhnValid(digits) ? "[redacted: card number]" : match;
  });
  return out;
}

/**
 * Deep-redacts every string inside a JSON-like value (objects, arrays, primitives).
 * @param value Any JSON-serialisable value.
 * @returns A redacted copy; the input is not mutated.
 */
export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as T;
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v);
    return out as T;
  }
  return value;
}
