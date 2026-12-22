/**
 * Formatting of values written into message headers
 */

import type { EmailAddress } from './types';

const CONTROL_CHARACTERS = /\p{Cc}+/gu;
const NON_ASCII = /[^\p{ASCII}]/u;
/** Names readable without quotes: atoms, spaces and the customary period. */
const PLAIN_NAME = /^[\w!#$%&'*+\-/=?^`{|}~. ]+$/;
const MEDIA_TYPE = /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+(\s*;.*)?$/;
/** Source bytes per encoded word: 45 bytes are 60 base64 characters. */
const ENCODED_WORD_BYTES = 45;

/** Collapse line breaks and other control characters into single spaces. */
export function toHeaderText(value: string): string {
  return value.replace(CONTROL_CHARACTERS, ' ').trim();
}

function quote(value: string): string {
  return `"${value.replace(/[\\"]/g, '\\$&')}"`;
}

/** Encode text as RFC 2047 words, folded one word per line. */
function encodeWords(value: string): string {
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
    .join('\r\n ');
}

/** Format an unstructured header value such as Subject. */
export function formatHeaderText(value: string): string {
  const text = toHeaderText(value);
  return NON_ASCII.test(text) ? encodeWords(text) : text;
}

/**
 * Format an address so its name is always one phrase.
 *
 * By default the name is a quoted string, for libraries that parse the result
 * and encode it themselves. With `final` the result is ready for a message
 * header: plain names stay unquoted and non-ASCII names are encoded.
 */
export function formatAddress(
  { address, name }: EmailAddress,
  options?: { final?: boolean },
): string {
  const text = toHeaderText(name ?? '');
  if (!text) return address;
  let phrase = quote(text);
  if (options?.final) {
    if (NON_ASCII.test(text)) phrase = encodeWords(text);
    else if (PLAIN_NAME.test(text)) phrase = text;
  }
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
