/**
 * The marker that makes a condition key SQL text rather than an identifier.
 *
 * Condition keys are often built from data, so nothing that can be written in
 * data may grant raw access. A raw key is a string carrying a tag, an
 * HMAC-SHA-256 of its own expression under a random secret that exists only in
 * this process:
 *
 *     NUL "@happyvertical/sql:raw" NUL <32 hex digits> NUL <expression>
 *
 * Why this shape (sdk#1461):
 *
 * - **A string, not a symbol.** A symbol cannot be forged either, but object
 *   copies that go through `Object.entries`, JSON or `structuredClone` drop it
 *   without an error. The condition would disappear and the statement would
 *   apply to more rows. A string is either honoured or refused.
 * - **A tag per expression, not one secret prefix.** Keys are echoed in error
 *   contexts and logs. A disclosed tag is good only for the expression it was
 *   made for, and says nothing about the secret.
 * - **Computed, not registered.** No table of minted expressions to grow, and
 *   `raw(x)` always equals `raw(x)`.
 *
 * Keys are valid only in the process (and thread) that made them. This module
 * is on the browser-safe import graph, where the only synchronous primitive is
 * `crypto.getRandomValues`, so the hash is implemented here. It imports nothing.
 */

const NUL = '\0';
const RAW_KEY_PREFIX = `${NUL}@happyvertical/sql:raw${NUL}`;
const TAG_LENGTH = 32;
const RAW_KEY_MARKER = new RegExp(
  `${RAW_KEY_PREFIX}[0-9a-f]{${TAG_LENGTH}}${NUL}`,
  'gi',
);

/** @internal Returns the tag for an expression. */
export type RawKeySigner = (expression: string) => string;

/**
 * @internal Global slot holding the signer shared by every copy of this package
 * in a realm, so a key made by one copy is honoured by another.
 */
export const RAW_KEY_SIGNER_KEY: unique symbol = Symbol.for(
  '@happyvertical/sql/raw-key-signer:v1',
);

// SHA-256 constants (FIPS 180-4): fractional parts of the roots of the first
// 64 primes.
const ROUND_CONSTANTS = new Uint32Array(64);
const INITIAL_STATE = new Uint32Array(8);
for (let candidate = 2, found = 0; found < 64; candidate++) {
  let prime = true;
  for (let divisor = 2; divisor * divisor <= candidate; divisor++) {
    if (candidate % divisor === 0) prime = false;
  }
  if (!prime) continue;
  if (found < 8) INITIAL_STATE[found] = (candidate ** (1 / 2) % 1) * 2 ** 32;
  ROUND_CONSTANTS[found++] = (candidate ** (1 / 3) % 1) * 2 ** 32;
}

const rotate = (word: number, bits: number) =>
  (word >>> bits) | (word << (32 - bits));

function sha256(message: Uint8Array): Uint8Array {
  const blocks = Math.ceil((message.length + 9) / 64);
  const padded = new Uint8Array(blocks * 64);
  padded.set(message);
  padded[message.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(message.length / 2 ** 29));
  view.setUint32(padded.length - 4, message.length << 3);

  const state = Uint32Array.from(INITIAL_STATE);
  const w = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 64; i++) {
      if (i < 16) {
        w[i] = view.getUint32(offset + i * 4);
        continue;
      }
      const a = w[i - 15];
      const b = w[i - 2];
      w[i] =
        w[i - 16] +
        (rotate(a, 7) ^ rotate(a, 18) ^ (a >>> 3)) +
        w[i - 7] +
        (rotate(b, 17) ^ rotate(b, 19) ^ (b >>> 10));
    }
    let [a, b, c, d, e, f, g, h] = state;
    for (let i = 0; i < 64; i++) {
      const t1 =
        h +
        (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) +
        ((e & f) ^ (~e & g)) +
        ROUND_CONSTANTS[i] +
        w[i];
      const t2 =
        (rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) +
        ((a & b) ^ (a & c) ^ (b & c));
      h = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    [a, b, c, d, e, f, g, h].forEach((word, i) => {
      state[i] += word;
    });
  }

  const digest = new Uint8Array(32);
  const out = new DataView(digest.buffer);
  state.forEach((word, i) => {
    out.setUint32(i * 4, word);
  });
  return digest;
}

/** @internal HMAC-SHA-256 under a 32-byte secret, truncated to 128 bits. */
export function createRawKeySigner(secret: Uint8Array): RawKeySigner {
  const inner = new Uint8Array(64).fill(0x36);
  const outer = new Uint8Array(64).fill(0x5c);
  secret.forEach((byte, i) => {
    inner[i] ^= byte;
    outer[i] ^= byte;
  });

  return Object.freeze((expression: string) => {
    // UTF-16 code units, not UTF-8: UTF-8 maps every lone surrogate to the same
    // bytes, so two different expressions would share a tag.
    const message = new Uint8Array(64 + expression.length * 2);
    message.set(inner);
    for (let i = 0; i < expression.length; i++) {
      const unit = expression.charCodeAt(i);
      message[64 + i * 2] = unit >>> 8;
      message[65 + i * 2] = unit;
    }
    const final = new Uint8Array(96);
    final.set(outer);
    final.set(sha256(message), 64);
    let tag = '';
    for (const byte of sha256(final).subarray(0, TAG_LENGTH / 2)) {
      tag += byte.toString(16).padStart(2, '0');
    }
    return tag;
  });
}

/**
 * @internal Returns the signer in `host`'s slot, defining it when the slot is
 * empty. Anything unexpected there is left alone and a private signer returned:
 * keys then work within this copy and are refused by the others.
 */
export function acquireRawKeySigner(host: object): RawKeySigner {
  try {
    const slot = Object.getOwnPropertyDescriptor(host, RAW_KEY_SIGNER_KEY);
    if (typeof slot?.value === 'function' && Object.isFrozen(slot.value)) {
      return slot.value;
    }
  } catch {
    // Handled as an unusable slot below.
  }
  const signer = createRawKeySigner(
    globalThis.crypto.getRandomValues(new Uint8Array(32)),
  );
  try {
    // Throws when the slot is occupied by a locked value or `host` is sealed.
    if (!Object.hasOwn(host, RAW_KEY_SIGNER_KEY)) {
      Object.defineProperty(host, RAW_KEY_SIGNER_KEY, {
        value: signer,
        enumerable: false,
        writable: false,
        configurable: false,
      });
    }
  } catch {
    // The signer stays private.
  }
  return signer;
}

let sharedSigner: RawKeySigner | undefined;

function sign(expression: string): string {
  sharedSigner ??= acquireRawKeySigner(globalThis);
  return sharedSigner(expression);
}

/** @internal Marks a non-empty, NUL-free expression. */
export function markRawKey(expression: string): string {
  return `${RAW_KEY_PREFIX}${sign(expression)}${NUL}${expression}`;
}

/**
 * @internal The expression of a key this process marked, otherwise undefined.
 */
export function readRawKey(key: string): string | undefined {
  if (!key.startsWith(RAW_KEY_PREFIX)) return undefined;
  const tagEnd = RAW_KEY_PREFIX.length + TAG_LENGTH;
  if (key[tagEnd] !== NUL) return undefined;
  const tag = key.slice(RAW_KEY_PREFIX.length, tagEnd);
  const expression = key.slice(tagEnd + 1);
  const expected = sign(expression);
  // No early exit, so timing does not reveal how much of a tag is right.
  let difference = 0;
  for (let i = 0; i < TAG_LENGTH; i++) {
    difference |= tag.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return difference === 0 ? expression : undefined;
}

/** @internal Replaces every marker in text meant for people or logs. */
export function hideRawKeyTags(text: string): string {
  return text.includes(NUL) ? text.replace(RAW_KEY_MARKER, '[raw] ') : text;
}

/** @internal A `where` clause as error context, without tags. */
export function describeWhere(where: unknown): unknown {
  if (Array.isArray(where)) return where.map(describeWhere);
  if (!where || typeof where !== 'object') return where;
  return Object.fromEntries(
    Object.entries(where).map(([key, value]) => [hideRawKeyTags(key), value]),
  );
}
