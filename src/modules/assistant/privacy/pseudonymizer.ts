/**
 * Replaces personal data with stable tokens before anything reaches the model
 * (design B.7, J.8), and puts the real values back for the web.
 *
 * - The owner's name and its bank truncations ("DEREK ALEJAN") → `TITULAR`.
 * - Known people (loan borrowers, `ASSISTANT_PRIVATE_NAMES`) → `PERSONA_n`.
 * - Emails → `EMAIL_n`.
 * - The owner's phones (Nequi…) → `TEL_PROPIO_n`; any other Colombian mobile → `TEL_n`.
 * - Card-like groups and runs of 9+ digits (accounts, IDs, references) → `NUMERO_n`.
 *
 * An unknown third-party name inside a bank description can still pass: there
 * is no reliable way to spot every name. Adding it to the list hides it from
 * then on.
 */

export interface PseudonymizerRules {
  ownerNames: string[];
  ownPhones: string[];
  knownPeople: string[];
}

/** token → real text, as stored in `assistant_conversations.pseudonyms`. */
export type PseudonymMap = Record<string, string>;

const OWNER_TOKEN = 'TITULAR';

/** One char in, one char out: lowercase without accents, so offsets survive. */
function foldChar(char: string): string {
  return (char.normalize('NFD')[0] ?? char).toLowerCase();
}

function fold(text: string): string {
  return Array.from(text, foldChar).join('');
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const digitsOf = (text: string) => text.replace(/\D/g, '');

/** Last 10 digits: `+57 300 000 0000` and `3000000000` are the same phone. */
const phoneKey = (text: string) => digitsOf(text).slice(-10);

/**
 * A name as a pattern over folded text: the full name, and also the first
 * word followed by a truncated second (≥ 3 letters) and third word, which is
 * how banks cut names ("DEREK ALEJAN").
 */
function namePattern(name: string): RegExp | null {
  const words = fold(name).split(/\s+/).filter(Boolean).map(escapeRegex);
  if (words.length === 0) return null;
  const truncated = (word: string) =>
    word.length > 3 ? `${word.slice(0, 3)}\\p{L}*` : word;
  const body =
    words.length === 1
      ? words[0]
      : [
          words[0],
          ...words
            .slice(1)
            .map((word, index) =>
              index === 0
                ? `\\s+${truncated(word)}`
                : `(?:\\s+${truncated(word)})?`,
            ),
        ].join('');
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, 'gu');
}

const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.\p{L}{2,}/gu;
const MOBILE =
  /(?<![\p{L}\p{N}])(?:\+?57[\s-]?)?3\d{2}[\s-]?\d{3}[\s-]?\d{4}(?!\p{N})/gu;
const CARD_GROUPS = /(?<!\p{N})\d{4}(?:[\s-]\d{4}){2,3}(?!\p{N})/gu;
const LONG_DIGITS = /(?<![\p{N}.,])\d(?:\s?\d){8,}(?![\p{N}])/gu;
const TOKEN =
  /\b(?:TITULAR|PERSONA_\d+|EMAIL_\d+|TEL_PROPIO_\d+|TEL_\d+|NUMERO_\d+)\b/g;

/** Keys whose values are ids or ISO dates: never personal data, never touched. */
const SKIP_KEY = /^(?:id|.*Id|.*Date|.*At|date|from|to)$/;

export class Pseudonymizer {
  private readonly tokens: PseudonymMap;
  /** normalized real value → token. */
  private readonly byValue = new Map<string, string>();
  private readonly counters: Record<string, number> = {};
  private readonly ownerPatterns: RegExp[];
  private readonly peoplePatterns: { key: string; pattern: RegExp }[];
  private readonly ownPhoneKeys: Set<string>;

  constructor(rules: PseudonymizerRules, existing: PseudonymMap = {}) {
    this.tokens = { ...existing };
    for (const [token, value] of Object.entries(existing)) {
      this.byValue.set(this.valueKey(token, value), token);
      const [prefix, n] = this.splitToken(token);
      if (n !== null)
        this.counters[prefix] = Math.max(this.counters[prefix] ?? 0, n);
    }
    this.ownerPatterns = rules.ownerNames
      .map(namePattern)
      .filter((pattern): pattern is RegExp => pattern !== null);
    // Longest names first, so "ANA MARIA ROJAS" wins over "ANA MARIA".
    this.peoplePatterns = [...new Set(rules.knownPeople.map((n) => n.trim()))]
      .filter(Boolean)
      .sort((a, b) => b.length - a.length)
      .flatMap((name) => {
        const pattern = namePattern(name);
        return pattern
          ? [{ key: fold(name).replace(/\s+/g, ' '), pattern }]
          : [];
      });
    this.ownPhoneKeys = new Set(rules.ownPhones.map(phoneKey).filter(Boolean));
  }

  /** The token table to store with the conversation. */
  get map(): PseudonymMap {
    return { ...this.tokens };
  }

  /** Tokenized copy of `text`. */
  text(text: string): string {
    let result = text;
    for (const pattern of this.ownerPatterns) {
      result = this.replaceFolded(result, pattern, (original) => {
        this.tokens[OWNER_TOKEN] ??= original;
        return OWNER_TOKEN;
      });
    }
    for (const { key, pattern } of this.peoplePatterns) {
      result = this.replaceFolded(result, pattern, (original) =>
        this.tokenFor('PERSONA', key, original),
      );
    }
    result = result.replace(EMAIL, (match) =>
      this.tokenFor('EMAIL', match.toLowerCase(), match),
    );
    result = result.replace(MOBILE, (match) => {
      const key = phoneKey(match);
      return this.ownPhoneKeys.has(key)
        ? this.tokenFor('TEL_PROPIO', key, match)
        : this.tokenFor('TEL', key, match);
    });
    result = result.replace(CARD_GROUPS, (match) =>
      this.tokenFor('NUMERO', digitsOf(match), match),
    );
    result = result.replace(LONG_DIGITS, (match) =>
      this.tokenFor('NUMERO', digitsOf(match), match),
    );
    return result;
  }

  /**
   * Tokenized deep copy of a tool result: every string value goes through
   * `text`, except ids and dates. Numbers are amounts: they stay.
   */
  value<T>(value: T, key = ''): T {
    if (typeof value === 'string') {
      return (SKIP_KEY.test(key) ? value : this.text(value)) as T;
    }
    if (Array.isArray(value)) {
      return (value as unknown[]).map((item) =>
        this.value(item, key),
      ) as unknown as T;
    }
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([k, v]) => [
          k,
          this.value(v, k),
        ]),
      ) as T;
    }
    return value;
  }

  /** Puts the real values back (for the web, never for the model). */
  reveal(text: string): string {
    return text.replace(TOKEN, (token) => this.tokens[token] ?? token);
  }

  /** `reveal` over every string of a value (for what the model sends back, e.g. a proposal's description). */
  revealDeep<T>(value: T): T {
    if (typeof value === 'string') return this.reveal(value) as T;
    if (Array.isArray(value)) {
      return (value as unknown[]).map((item) =>
        this.revealDeep(item),
      ) as unknown as T;
    }
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([k, v]) => [
          k,
          this.revealDeep(v),
        ]),
      ) as T;
    }
    return value;
  }

  private tokenFor(prefix: string, key: string, original: string): string {
    const existing = this.byValue.get(`${prefix}:${key}`);
    if (existing) return existing;
    const n = (this.counters[prefix] ?? 0) + 1;
    this.counters[prefix] = n;
    const token = `${prefix}_${n}`;
    this.tokens[token] = original;
    this.byValue.set(`${prefix}:${key}`, token);
    return token;
  }

  /** Same normalization as when the token was created. */
  private valueKey(token: string, value: string): string {
    const [prefix] = this.splitToken(token);
    switch (prefix) {
      case 'PERSONA':
        return `${prefix}:${fold(value).replace(/\s+/g, ' ')}`;
      case 'EMAIL':
        return `${prefix}:${value.toLowerCase()}`;
      case 'TEL':
      case 'TEL_PROPIO':
        return `${prefix}:${phoneKey(value)}`;
      case 'NUMERO':
        return `${prefix}:${digitsOf(value)}`;
      default:
        return `${prefix}:${value}`;
    }
  }

  private splitToken(token: string): [string, number | null] {
    const match = /^(.*)_(\d+)$/.exec(token);
    return match ? [match[1] ?? token, Number(match[2])] : [token, null];
  }

  /** Matches `pattern` on the folded text and replaces the same span of the original. */
  private replaceFolded(
    text: string,
    pattern: RegExp,
    replacer: (original: string) => string,
  ): string {
    const chars = Array.from(text);
    const folded = chars.map(foldChar).join('');
    // Folding keeps one code point per code point; map code points to offsets.
    if (folded.length !== text.length) {
      return text.replace(pattern, (match) => replacer(match));
    }
    let result = '';
    let last = 0;
    for (const match of folded.matchAll(pattern)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      result += text.slice(last, start) + replacer(text.slice(start, end));
      last = end;
    }
    return result + text.slice(last);
  }
}
