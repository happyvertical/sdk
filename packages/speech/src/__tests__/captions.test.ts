import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  alignScriptToWords,
  buildCaptionCues,
  type CaptionCue,
  type CaptionCueOptions,
  formatSrt,
  formatWebVtt,
  tokenizeScript,
} from '../captions.js';
import type { WordTiming } from '../shared/types.js';

const w = (word: string, startSeconds: number, endSeconds: number) => ({
  word,
  startSeconds,
  endSeconds,
});

const options: CaptionCueOptions = {
  maxCharsPerLine: 20,
  maxLines: 2,
  maxCueSeconds: 6,
  minCueSeconds: 0,
  breakOnPunctuation: false,
  maxGapSeconds: 10,
};

function expectWellFormed(cues: readonly CaptionCue[]) {
  cues.forEach((cue, i) => {
    expect(cue.endSeconds).toBeGreaterThan(cue.startSeconds);
    if (i > 0) {
      expect(cue.startSeconds).toBeGreaterThanOrEqual(cues[i - 1].endSeconds);
    }
  });
}

describe('tokenizeScript', () => {
  it('splits on whitespace and keeps punctuation attached', () => {
    expect(tokenizeScript('  Hello,\tworld!\n\nIt’s well-known.  ')).toEqual([
      'Hello,',
      'world!',
      'It’s',
      'well-known.',
    ]);
  });
  it('returns [] for empty or blank input', () => {
    expect(tokenizeScript('')).toEqual([]);
    expect(tokenizeScript(' \n\t ')).toEqual([]);
  });
});

describe('alignScriptToWords', () => {
  it('carries script spelling at heard times, ignoring case, punctuation and diacritics', () => {
    const out = alignScriptToWords('Café, au LAIT!', [
      w('cafe', 0, 1),
      w('au', 1, 1.5),
      w('lait', 1.5, 2),
    ]);
    expect(out.map((o) => o.word)).toEqual(['Café,', 'au', 'LAIT!']);
    expect(out.map((o) => [o.startSeconds, o.endSeconds])).toEqual([
      [0, 1],
      [1, 1.5],
      [1.5, 2],
    ]);
  });

  it('uses the script spelling for a substituted word', () => {
    const out = alignScriptToWords('Try Ergot today', [
      w('try', 0, 1),
      w('ergo', 1, 2),
      w('today', 2, 3),
    ]);
    expect(out.map((o) => o.word)).toEqual(['Try', 'Ergot', 'today']);
    expect(out[1].startSeconds).toBe(1);
    expect(out[1].endSeconds).toBe(2);
  });

  it('interpolates an inserted script word between matched neighbours', () => {
    const out = alignScriptToWords('one two three', [
      w('one', 0, 1),
      w('three', 3, 4),
    ]);
    expect(out.map((o) => o.word)).toEqual(['one', 'two', 'three']);
    expect(out[1].startSeconds).toBe(1);
    expect(out[1].endSeconds).toBe(3);
  });

  it('splits several inserted words evenly in the gap', () => {
    const out = alignScriptToWords('a b c d', [w('a', 0, 1), w('d', 3, 4)]);
    expect(out[1]).toMatchObject({ word: 'b', startSeconds: 1, endSeconds: 2 });
    expect(out[2]).toMatchObject({ word: 'c', startSeconds: 2, endSeconds: 3 });
  });

  it('drops a heard word absent from the script', () => {
    const out = alignScriptToWords('one three', [
      w('one', 0, 1),
      w('um', 1, 2),
      w('three', 2, 3),
    ]);
    expect(out).toEqual([w('one', 0, 1), w('three', 2, 3)]);
  });

  it('spreads evenly across the words span when nothing matches', () => {
    const out = alignScriptToWords('red green blue yellow', [
      w('x', 1, 2),
      w('y', 2, 3),
      w('z', 3, 5),
    ]);
    expect(out.map((o) => o.word)).toEqual(['red', 'green', 'blue', 'yellow']);
    expect(out.map((o) => o.startSeconds)).toEqual([1, 2, 3, 4]);
    expect(out[3].endSeconds).toBe(5);
  });

  it('keeps confidence and speaker of matched words', () => {
    const [first] = alignScriptToWords('Hi', [
      { ...w('hi', 0, 1), confidence: 0.9, speakerId: 's1' },
    ]);
    expect(first).toMatchObject({ confidence: 0.9, speakerId: 's1' });
  });

  it('is monotonic and never reorders, even for out-of-order heard words', () => {
    const out = alignScriptToWords('a b c', [
      w('a', 2, 3),
      w('b', 0, 1),
      w('c', 4, 5),
    ]);
    expect(out.map((o) => o.word)).toEqual(['a', 'b', 'c']);
    for (let i = 1; i < out.length; i++) {
      expect(out[i].startSeconds).toBeGreaterThanOrEqual(
        out[i - 1].startSeconds,
      );
      expect(out[i].endSeconds).toBeGreaterThanOrEqual(out[i].startSeconds);
    }
  });

  it('returns [] for empty inputs', () => {
    expect(alignScriptToWords('', [w('a', 0, 1)])).toEqual([]);
    expect(alignScriptToWords('a b', [])).toEqual([]);
    expect(alignScriptToWords('', [])).toEqual([]);
  });
});

describe('buildCaptionCues', () => {
  const timed = (text: string, step = 0.5): WordTiming[] =>
    tokenizeScript(text).map((t, i) => w(t, i * step, i * step + step));

  it('returns [] for no words', () => {
    expect(buildCaptionCues([], options)).toEqual([]);
  });

  it('wraps to lines and splits when maxLines is exceeded', () => {
    const cues = buildCaptionCues(timed('aaaa bbbb cccc dddd eeee ffff'), {
      ...options,
      maxCharsPerLine: 9,
      maxLines: 2,
    });
    expect(cues.map((c) => c.lines)).toEqual([
      ['aaaa bbbb', 'cccc dddd'],
      ['eeee ffff'],
    ]);
    expect(cues[0].text).toBe('aaaa bbbb cccc dddd');
    expectWellFormed(cues);
  });

  it('uses a single line when maxLines is 1', () => {
    const cues = buildCaptionCues(timed('aaaa bbbb cccc'), {
      ...options,
      maxCharsPerLine: 9,
      maxLines: 1,
    });
    expect(cues.map((c) => c.lines)).toEqual([['aaaa bbbb'], ['cccc']]);
  });

  it('breaks after sentence punctuation only when enabled', () => {
    const words = timed('Hello there. How are you');
    expect(buildCaptionCues(words, options)).toHaveLength(1);
    const cues = buildCaptionCues(words, {
      ...options,
      breakOnPunctuation: true,
    });
    expect(cues.map((c) => c.text)).toEqual(['Hello there.', 'How are you']);
  });

  it('breaks on gaps longer than maxGapSeconds', () => {
    const cues = buildCaptionCues(
      [w('one', 0, 1), w('two', 1.2, 2), w('three', 5, 6)],
      { ...options, maxGapSeconds: 1 },
    );
    expect(cues.map((c) => c.text)).toEqual(['one two', 'three']);
  });

  it('splits cues longer than maxCueSeconds', () => {
    const cues = buildCaptionCues(timed('a b c d e f', 1), {
      ...options,
      maxCueSeconds: 3,
    });
    expect(cues.map((c) => c.text)).toEqual(['a b c', 'd e f']);
    for (const cue of cues) {
      expect(cue.endSeconds - cue.startSeconds).toBeLessThanOrEqual(3);
    }
  });

  it('extends short cues to minCueSeconds without overlapping the next', () => {
    const cues = buildCaptionCues(
      [w('hi', 0, 0.2), w('there', 0.5, 0.7), w('friend', 3, 3.1)],
      { ...options, minCueSeconds: 1, maxGapSeconds: 0.2 },
    );
    expect(cues.map((c) => [c.startSeconds, c.endSeconds])).toEqual([
      [0, 0.5],
      [0.5, 1.5],
      [3, 4],
    ]);
    expectWellFormed(cues);
  });

  it('never overlaps and keeps end > start for overlapping or zero-length words', () => {
    const cues = buildCaptionCues(
      [w('a', 0, 2), w('b', 1, 1), w('c', 1, 1), w('d', 1, 1)],
      { ...options, maxCharsPerLine: 1, maxLines: 1, breakOnPunctuation: true },
    );
    expect(cues.length).toBeGreaterThan(1);
    expectWellFormed(cues);
  });

  it('ignores blank words', () => {
    const cues = buildCaptionCues([w(' ', 0, 1), w('hi', 1, 2)], options);
    expect(cues.map((c) => c.text)).toEqual(['hi']);
  });
});

describe('formatSrt and formatWebVtt', () => {
  const cue = (
    startSeconds: number,
    endSeconds: number,
    ...lines: string[]
  ): CaptionCue => ({
    startSeconds,
    endSeconds,
    text: lines.join(' '),
    lines,
  });

  it('formats SRT with 1-based indices and comma timestamps', () => {
    expect(
      formatSrt([cue(0, 1.5, 'Hello'), cue(3661.007, 3662, 'a', 'b')]),
    ).toBe(
      '1\n00:00:00,000 --> 00:00:01,500\nHello\n\n' +
        '2\n01:01:01,007 --> 01:01:02,000\na\nb\n',
    );
  });

  it('formats WebVTT with header and dot timestamps', () => {
    expect(formatWebVtt([cue(0, 1.5, 'Hello'), cue(2, 3, 'Bye')])).toBe(
      'WEBVTT\n\n00:00:00.000 --> 00:00:01.500\nHello\n\n' +
        '00:00:02.000 --> 00:00:03.000\nBye\n',
    );
  });

  it('carries rounding into the next unit', () => {
    const srt = formatSrt([cue(59.9996, 3599.9999, 'x')]);
    expect(srt).toContain('00:01:00,000 --> 01:00:00,000');
    expect(srt).not.toContain('1000');
    expect(formatWebVtt([cue(59.9996, 60.5, 'x')])).toContain(
      '00:01:00.000 --> 00:01:00.500',
    );
  });

  it('escapes --> and collapses blank lines in cue text', () => {
    const tricky = cue(0, 1, 'a --> b', '', '   ', 'c');
    const srt = formatSrt([tricky]);
    const vtt = formatWebVtt([tricky]);
    for (const out of [srt, vtt]) {
      expect(out).toContain('a --&gt; b\nc\n');
      expect(out.match(/-->/g)).toHaveLength(1);
      expect(out).not.toMatch(/\n\n\n/);
    }
    const multiline = formatSrt([
      { startSeconds: 0, endSeconds: 1, text: 'x\n\ny', lines: ['x\n\ny'] },
    ]);
    expect(multiline).toBe('1\n00:00:00,000 --> 00:00:01,000\nx\ny\n');
  });

  it('escapes & and < in WebVTT only, without double-escaping -->', () => {
    const c = cue(0, 1, 'R&D <b>x</b> a --> b');
    expect(formatWebVtt([c])).toContain('R&amp;D &lt;b>x&lt;/b> a --&gt; b\n');
    expect(formatSrt([c])).toContain('R&D <b>x</b> a --&gt; b\n');
  });

  it('handles no cues', () => {
    expect(formatSrt([])).toBe('');
    expect(formatWebVtt([])).toBe('WEBVTT\n\n');
  });
});

describe('purity', () => {
  it('imports no Node built-ins or packages', () => {
    const source = readFileSync(
      new URL('../captions.ts', import.meta.url),
      'utf8',
    );
    const specifiers = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(
      (m) => m[1],
    );
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) {
      expect(specifier).toMatch(/^\.\.?\//);
    }
  });
});
