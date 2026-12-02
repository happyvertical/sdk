/**
 * `@happyvertical/speech/captions`: pure caption helpers. Aligns a known
 * script to heard word timings, groups words into caption cues, and formats
 * SRT and WebVTT. No Node APIs, no DOM; safe in browsers, workers and Node.
 */

import type { WordTiming } from './shared/types.js';

export type { WordTiming } from './shared/types.js';

/** One on-screen caption: timing, the unwrapped text and its wrapped lines. */
export interface CaptionCue {
  startSeconds: number;
  endSeconds: number;
  /** The cue's words joined by single spaces (not wrapped). */
  text: string;
  /** `text` wrapped to the configured line width; never empty. */
  lines: string[];
}

export interface CaptionCueOptions {
  /** Maximum characters per line. A single longer word keeps its own line. */
  maxCharsPerLine: number;
  maxLines: 1 | 2;
  /** Cues are split so none lasts longer than this (a single word may exceed it only if clamped). */
  maxCueSeconds: number;
  /** Short cues are extended up to this, never into the next cue. */
  minCueSeconds: number;
  /** End a cue after a word ending in `.`, `!`, `?` or `…`. */
  breakOnPunctuation: boolean;
  /** Start a new cue when the silence between two words exceeds this. */
  maxGapSeconds: number;
}

/**
 * Splits a script into tokens.
 *
 * Tokenisation is: split on any run of whitespace, drop empty strings.
 * Punctuation is never split off, so `"Hello, world!"` yields
 * `['Hello,', 'world!']` and `"well-known"` stays one token.
 */
export function tokenizeScript(script: string): string[] {
  return script.split(/\s+/u).filter((token) => token.length > 0);
}

/** Comparison key only: lowercase, diacritics and punctuation removed. */
function normalizeToken(token: string): string {
  return token
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

/** Index pairs `[scriptIndex, wordIndex]` of normalised-equal tokens, in order. */
function matchTokens(
  keys: readonly string[],
  heard: readonly string[],
): Array<[number, number]> {
  const n = keys.length;
  const m = heard.length;
  const width = m + 1;
  // Edit distance: match 0, substitute/insert/delete 1.
  const cost = new Uint32Array((n + 1) * width);
  for (let i = 0; i <= n; i++) cost[i * width] = i;
  for (let j = 0; j <= m; j++) cost[j] = j;
  const same = (i: number, j: number) => keys[i] !== '' && keys[i] === heard[j];
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const diagonal =
        cost[(i - 1) * width + (j - 1)] + (same(i - 1, j - 1) ? 0 : 1);
      const up = cost[(i - 1) * width + j] + 1;
      const left = cost[i * width + (j - 1)] + 1;
      cost[i * width + j] = Math.min(diagonal, up, left);
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    const here = cost[i * width + j];
    if (same(i - 1, j - 1) && here === cost[(i - 1) * width + (j - 1)]) {
      pairs.push([i - 1, j - 1]);
      i--;
      j--;
    } else if (here === cost[(i - 1) * width + (j - 1)] + 1) {
      i--;
      j--;
    } else if (here === cost[(i - 1) * width + j] + 1) {
      i--;
    } else {
      j--;
    }
  }
  return pairs.reverse();
}

/**
 * Aligns script tokens to heard words and returns the script's spelling at
 * the heard times, in script order.
 *
 * Tokens are compared after normalisation (lowercase, diacritics and
 * punctuation stripped; comparison only, the output keeps the script's
 * spelling). A monotonic edit-distance alignment picks which tokens match.
 * Script tokens that match no heard word (substituted or inserted) share the
 * time span of the heard words that fall in the same gap, or the silence
 * between their matched neighbours when no heard word does, split evenly.
 * With no matches at all the tokens are spread evenly over the full span of
 * the heard words. Heard words absent from the script are dropped. Output
 * times never decrease. Empty script or no words gives `[]`.
 */
export function alignScriptToWords(
  script: string,
  words: readonly WordTiming[],
): WordTiming[] {
  const tokens = tokenizeScript(script);
  if (tokens.length === 0 || words.length === 0) return [];

  const pairs = matchTokens(
    tokens.map(normalizeToken),
    words.map((w) => normalizeToken(w.word)),
  );

  const out: WordTiming[] = new Array(tokens.length);
  let prevScript = -1;
  let prevWord = -1;
  const fillGap = (scriptEnd: number, wordEnd: number): void => {
    const count = scriptEnd - (prevScript + 1);
    if (count <= 0) return;
    const firstHeard = prevWord + 1;
    let start: number;
    let end: number;
    if (wordEnd > firstHeard) {
      start = words[firstHeard].startSeconds;
      end = words[wordEnd - 1].endSeconds;
    } else {
      const before = prevWord >= 0 ? words[prevWord].endSeconds : undefined;
      const after =
        wordEnd < words.length ? words[wordEnd].startSeconds : undefined;
      start = before ?? after ?? 0;
      end = after ?? before ?? start;
    }
    if (end < start) end = start;
    for (let k = 0; k < count; k++) {
      out[prevScript + 1 + k] = {
        word: tokens[prevScript + 1 + k],
        startSeconds: start + ((end - start) * k) / count,
        endSeconds: start + ((end - start) * (k + 1)) / count,
      };
    }
  };

  for (const [s, w] of pairs) {
    fillGap(s, w);
    const heard = words[w];
    out[s] = {
      ...heard,
      word: tokens[s],
    };
    prevScript = s;
    prevWord = w;
  }
  fillGap(tokens.length, words.length);

  let last = Number.NEGATIVE_INFINITY;
  for (const entry of out) {
    entry.startSeconds = Math.max(entry.startSeconds, last);
    entry.endSeconds = Math.max(entry.endSeconds, entry.startSeconds);
    last = entry.startSeconds;
  }
  return out;
}

const SENTENCE_END = /[.!?…]["')\]”’]*$/u;
const MIN_CUE_MS = 1;

interface RawCue {
  startMs: number;
  endMs: number;
  words: string[];
}

function wrapWords(words: readonly string[], maxChars: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    if (line === '') line = word;
    else if (line.length + 1 + word.length <= maxChars) line += ` ${word}`;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line !== '') lines.push(line);
  return lines;
}

/**
 * Groups timed words into caption cues.
 *
 * A cue ends before a word that would exceed `maxLines` lines of
 * `maxCharsPerLine`, would stretch the cue past `maxCueSeconds`, or follows
 * a silence longer than `maxGapSeconds`; with `breakOnPunctuation` it also
 * ends after a word ending in `.`, `!`, `?` or `…`. Cue times are
 * millisecond-rounded, never overlap, always satisfy end > start, last at
 * most `maxCueSeconds`, and are extended toward `minCueSeconds` without
 * running into the next cue.
 */
export function buildCaptionCues(
  words: readonly WordTiming[],
  options: CaptionCueOptions,
): CaptionCue[] {
  const maxChars = Math.max(1, Math.floor(options.maxCharsPerLine));
  const maxLines = options.maxLines;
  const maxCueMs = Math.max(
    MIN_CUE_MS,
    Math.round(options.maxCueSeconds * 1000),
  );
  const minCueMs = Math.min(
    maxCueMs,
    Math.max(0, Math.round(options.minCueSeconds * 1000)),
  );
  const maxGapMs = options.maxGapSeconds * 1000;

  const raw: RawCue[] = [];
  let current: RawCue | undefined;
  let lastEndMs = 0;
  for (const entry of words) {
    const text = entry.word.trim();
    if (text === '') continue;
    const startMs = Math.max(0, Math.round(entry.startSeconds * 1000));
    const endMs = Math.max(startMs, Math.round(entry.endSeconds * 1000));
    if (
      current &&
      (startMs - lastEndMs > maxGapMs ||
        endMs - current.startMs > maxCueMs ||
        wrapWords([...current.words, text], maxChars).length > maxLines)
    ) {
      raw.push(current);
      current = undefined;
    }
    if (current) {
      current.words.push(text);
      current.endMs = Math.max(current.endMs, endMs);
    } else {
      current = { startMs, endMs, words: [text] };
    }
    lastEndMs = Math.max(lastEndMs, endMs);
    if (options.breakOnPunctuation && SENTENCE_END.test(text)) {
      raw.push(current);
      current = undefined;
    }
  }
  if (current) raw.push(current);

  const cues: CaptionCue[] = [];
  let previousEnd = 0;
  for (let i = 0; i < raw.length; i++) {
    const cue = raw[i];
    const startMs = Math.max(cue.startMs, previousEnd);
    let endMs = Math.min(cue.endMs, startMs + maxCueMs);
    const nextStart = i + 1 < raw.length ? raw[i + 1].startMs : Infinity;
    const target = startMs + minCueMs;
    if (endMs < target) endMs = Math.max(endMs, Math.min(target, nextStart));
    if (endMs <= startMs) endMs = startMs + MIN_CUE_MS;
    previousEnd = endMs;
    const lines = wrapWords(cue.words, maxChars);
    cues.push({
      startSeconds: startMs / 1000,
      endSeconds: endMs / 1000,
      text: cue.words.join(' '),
      lines,
    });
  }
  return cues;
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

function timestamp(seconds: number, separator: ',' | '.'): string {
  const total = Math.max(0, Math.round(seconds * 1000));
  const ms = total % 1000;
  const s = Math.floor(total / 1000) % 60;
  const m = Math.floor(total / 60000) % 60;
  const h = Math.floor(total / 3600000);
  return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)}${separator}${pad(ms, 3)}`;
}

function escapeLine(line: string, markup: boolean): string {
  const safe = markup
    ? line.replace(/&/g, '&amp;').replace(/</g, '&lt;')
    : line;
  return safe.replace(/-->/g, '--&gt;');
}

/** Escapes `-->` (and, for WebVTT, `&` and `<`) and drops blank lines, which would end the cue early. */
function cueBody(cue: CaptionCue, markup: boolean): string {
  const source = cue.lines.length > 0 ? cue.lines : cue.text.split(/\r?\n/u);
  return source
    .flatMap((line) => line.split(/\r?\n/u))
    .map((line) => escapeLine(line, markup).trim())
    .filter((line) => line !== '')
    .join('\n');
}

function formatCues(
  cues: readonly CaptionCue[],
  separator: ',' | '.',
  numbered: boolean,
  markup: boolean,
): string {
  return cues
    .map((cue, index) => {
      const range = `${timestamp(cue.startSeconds, separator)} --> ${timestamp(cue.endSeconds, separator)}`;
      return `${numbered ? `${index + 1}\n` : ''}${range}\n${cueBody(cue, markup)}\n`;
    })
    .join('\n');
}

/**
 * SRT: 1-based indices, `HH:MM:SS,mmm` times, blocks separated by a blank
 * line. `-->` in text becomes `--&gt;`; blank lines inside a cue are dropped.
 */
export function formatSrt(cues: readonly CaptionCue[]): string {
  return formatCues(cues, ',', true, false);
}

/**
 * WebVTT: `WEBVTT` header, `HH:MM:SS.mmm` times. Text is escaped as in
 * {@link formatSrt}, and `&` and `<` become `&amp;` and `&lt;` per the
 * WebVTT cue-text rules (SRT text is left as is).
 */
export function formatWebVtt(cues: readonly CaptionCue[]): string {
  return `WEBVTT\n\n${formatCues(cues, '.', false, true)}`;
}
