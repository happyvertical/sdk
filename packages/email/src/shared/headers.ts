/**
 * Formatting of values written into message headers
 */

import type { EmailAddress } from './types';

const CONTROL_CHARACTERS = /\p{Cc}+/gu;
const NON_ASCII = /[^\p{ASCII}]/u;
/** Names readable without quotes: atoms, spaces and the customary period. */
const PLAIN_NAME = /^[\w!#$%&'*+\-/=?^`{|}~. ]+$/;
const MEDIA_TYPE = /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+(\s*;.*)?$/;
/** The start of an RFC 2047 encoded word, which readers decode. */
const ENCODED_WORD_START = '=?';
const ATOM = '[^\\s"(),:;<>@[\\\\\\]\\p{Cc}]+';
const QUOTED_LOCAL = '"(?:[^"<>\\\\\\p{Cc}]|\\\\[^<>\\p{Cc}])+"';
/** A quoted local part that means the same without its quotes. */
const NEEDLESS_QUOTES =
  /^"([\w!#$%&'*+\-/=?^`{|}~]+(?:\.[\w!#$%&'*+\-/=?^`{|}~]+)*)"(?=@)/;
/** Nothing here needs angle brackets to be read as one address. */
const PLAIN_ADDRESS = new RegExp(`^${ATOM}@${ATOM}$`, 'u');
/** One addr-spec: no separators, comments or stray quotes around it. */
const SINGLE_ADDRESS = new RegExp(
  `^(?:${ATOM}|${QUOTED_LOCAL})@(?:${ATOM}|\\[[\\w.:]+\\])$`,
  'u',
);
/** One address in angle brackets, after an optional name of any quoted parts. */
const NAMED_ADDRESS =
  /^((?:[^"<>,:;\\\p{Cc}]|"(?:[^"\\\p{Cc}]|\\[^\p{Cc}])*")*)<([^<>]+)>$/u;
/**
 * An escaped character or a quote mark. NAMED_ADDRESS accepts backslashes only
 * inside quotes, so replacing these leaves the text of every quoted part.
 */
const QUOTING = /\\([\s\S])|"/gu;
/** Source bytes per encoded word: 45 bytes are 60 base64 characters. */
const ENCODED_WORD_BYTES = 45;

/** Collapse line breaks and other control characters into single spaces. */
export function toHeaderText(value: string): string {
  return value.replace(CONTROL_CHARACTERS, ' ').trim();
}

function quote(value: string): string {
  return `"${value.replace(/[\\"]/g, '\\$&')}"`;
}

/** Encode text as RFC 2047 words, by default folded one word per line. */
function encodeWords(value: string, separator = '\r\n '): string {
  const words: string[] = [];
  let chunk = '';
  for (const character of value) {
    if (Buffer.byteLength(chunk + character) > ENCODED_WORD_BYTES) {
      words.push(chunk);
      chunk = '';
    }
    chunk += character;
  }
  words.push(chunk);
  return words
    .map((word) => `=?UTF-8?B?${Buffer.from(word).toString('base64')}?=`)
    .join(separator);
}

function needsEncoding(text: string): boolean {
  return NON_ASCII.test(text) || text.includes(ENCODED_WORD_START);
}

/**
 * Read the single address in `value`, or return undefined if it is not exactly
 * one. Besides a bare address this accepts `<address>` and `Name <address>`;
 * an explicit `name` wins over the one in the address.
 */
export function parseSingleAddress(
  value: EmailAddress,
): EmailAddress | undefined {
  let address = value.address.trim();
  let name = value.name;
  const named = NAMED_ADDRESS.exec(address);
  if (named) {
    address = named[2];
    name ||= named[1]
      .trim()
      .replace(QUOTING, (_, escaped?: string) => escaped ?? '');
  }
  if (!SINGLE_ADDRESS.test(address) || address.includes(ENCODED_WORD_START)) {
    return undefined;
  }
  address = address.replace(NEEDLESS_QUOTES, '$1');
  return name ? { name, address } : { address };
}

/** Format an unstructured header value such as Subject. */
export function formatHeaderText(value: string): string {
  const text = toHeaderText(value);
  return needsEncoding(text) ? encodeWords(text) : text;
}

/**
 * Prepare a subject for Nodemailer, which encodes non-ASCII text itself but
 * passes text that already looks like encoded words through unchanged.
 */
export function toMailerText(value: string): string {
  return value.includes(ENCODED_WORD_START) && !NON_ASCII.test(value)
    ? encodeWords(toHeaderText(value), ' ')
    : value;
}

/** Prepare an address for Nodemailer, which then does not parse it again. */
export function toMailerAddress({ address, name }: EmailAddress): {
  name: string;
  address: string;
} {
  return { name: toMailerText(toHeaderText(name ?? '')), address };
}

/**
 * Format an address for a message header, so its name is always one phrase:
 * plain names stay unquoted and names that need it are encoded.
 */
export function formatAddress({ address, name }: EmailAddress): string {
  const text = toHeaderText(name ?? '');
  if (!text) return PLAIN_ADDRESS.test(address) ? address : `<${address}>`;
  let phrase = quote(text);
  if (needsEncoding(text)) phrase = encodeWords(text);
  else if (PLAIN_NAME.test(text)) phrase = text;
  return `${phrase} <${address}>`;
}

/** Format a Message-ID or Content-ID, with or without its angle brackets. */
export function formatMessageId(id: string): string {
  return `<${id.replace(/[\s<>\p{Cc}]+/gu, '')}>`;
}

/** Format a MIME parameter, using RFC 2231 encoding for non-ASCII values. */
export function formatParameter(name: string, value: string): string {
  const text = toHeaderText(value);
  if (!NON_ASCII.test(text)) return `${name}=${quote(text)}`;
  // The Buffer round trip replaces lone surrogates, which cannot be encoded.
  const encoded = encodeURIComponent(Buffer.from(text).toString()).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${name}*=UTF-8''${encoded}`;
}

/** Return a usable media type, falling back to a generic one. */
export function formatMediaType(value: string | undefined): string {
  const text = toHeaderText(value ?? '');
  return MEDIA_TYPE.test(text) && !NON_ASCII.test(text)
    ? text
    : 'application/octet-stream';
}
