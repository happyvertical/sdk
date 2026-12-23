/**
 * Unmocked FFmpeg tests for text overlays: any text must be drawn as written.
 * Skipped when ffmpeg, libx264 or the drawtext filter is not installed.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FFmpegProcessor } from './index.js';

function hasTool(args: string[], needle: string): boolean {
  const result = spawnSync('ffmpeg', ['-hide_banner', ...args], {
    encoding: 'utf8',
  });
  return result.status === 0 && result.stdout.includes(needle);
}

const available =
  hasTool(['-encoders'], 'libx264') && hasTool(['-filters'], 'drawtext');
const requireFfmpeg = process.env.VIDEO_REQUIRE_FFMPEG === '1';

const WIDTH = 640;
const HEIGHT = 240;

describe.skipIf(!available && !requireFfmpeg)('text overlays (ffmpeg)', () => {
  let dir: string;
  let source: string;
  let processor: FFmpegProcessor;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'video-text-'));
    source = join(dir, 'source.mp4');
    execFileSync('ffmpeg', [
      ...['-v', 'error', '-y', '-f', 'lavfi'],
      ...['-i', `color=c=blue:s=${WIDTH}x${HEIGHT}:d=0.4:r=5`],
      ...['-pix_fmt', 'yuv420p', source],
    ]);
    processor = new FFmpegProcessor({ tempDir: dir });
  });

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  /** First frame as raw RGB */
  function frame(video: Buffer | string): Buffer {
    return execFileSync(
      'ffmpeg',
      [
        ...['-v', 'error', '-i', typeof video === 'string' ? video : 'pipe:0'],
        ...['-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
      ],
      {
        input: typeof video === 'string' ? undefined : video,
        maxBuffer: 1e8,
      },
    );
  }
  const hash = (data: Buffer) =>
    createHash('sha256').update(data).digest('hex');

  /** Colour of the bottom-right pixel, which no test text reaches */
  const corner = (data: Buffer) => [...data.subarray(data.length - 3)];

  const overlay = async (
    content: string,
    textOptions = {},
    from = processor,
  ): Promise<Buffer> =>
    frame(
      await from.addOverlay(source, {
        type: 'text',
        content,
        position: { x: 10, y: 10 },
        textOptions,
      }),
    );
  const lowerThird = async (title: string, subtitle?: string, extra = {}) =>
    frame(
      await processor.addLowerThird(source, {
        title,
        subtitle,
        style: 'news',
        ...extra,
      }),
    );

  /** Same drawing from a hand-escaped filter, independent of the adapter */
  function reference(escapedText: string): Buffer {
    const output = join(dir, 'reference.mp4');
    execFileSync('ffmpeg', [
      ...['-v', 'error', '-y', '-i', source, '-filter_complex'],
      `drawtext=expansion=none:x=10:y=10:fontsize=24:fontcolor=white:text=${escapedText}`,
      output,
    ]);
    return frame(output);
  }

  it.each([
    ['plain text', 'Hello World', 'Hello World'],
    ['an apostrophe', "it's", "it\\\\\\'s"],
    ['a backslash', 'a\\b', 'a\\\\\\\\b'],
    ['a colon', '10:30', '10\\\\:30'],
    ['a percent sign', '100% done', '100% done'],
    ['an expansion sequence', '%{pts}', '%{pts}'],
    ['separators', 'a,b;c[d]=e', 'a\\,b\\;c\\[d\\]=e'],
    ['a newline', 'one\ntwo', 'one\ntwo'],
  ])('draws %s as written', async (_name, text, escaped) => {
    expect(hash(await overlay(text))).toBe(hash(reference(escaped)));
    // The lower third must render the same text without failing
    const blank = await lowerThird('.', '.');
    expect(hash(await lowerThird(text, text))).not.toBe(hash(blank));
  });

  it.each([
    'abc\n',
    'abc\r\n',
    'abc\n\n',
    '\nabc',
    '\r\nabc\r\n',
    '\f\vabc\v\f',
  ])('draws the text of %j without its outer line breaks', async (text) => {
    expect(hash(await overlay(text))).toBe(hash(await overlay('abc')));
    expect(hash(await lowerThird(text, text))).toBe(
      hash(await lowerThird('abc', 'abc')),
    );
  });

  it.each([
    ' \nabc',
    'abc\n ',
    'abc\r\n \r\n',
    'a\n\nb',
  ])('draws something for %j', async (text) => {
    expect(hash(await overlay(text))).not.toBe(hash(await overlay('')));
  });

  it.each(['', '\n', '\r\n\r\n'])('accepts empty text %j', async (text) => {
    expect(corner(await overlay(text))).toEqual(corner(frame(source)));
  });

  it('never lets text change the rest of the frame', async () => {
    const text = "x',negate,drawtext=text='y";
    const expected = corner(frame(source));
    expect(corner(await overlay(text))).toEqual(expected);
    expect(corner(await lowerThird(text, text))).toEqual(expected);
    const composed = await processor.compose({
      baseVideo: source,
      overlays: [{ type: 'text', content: text, position: { x: 10, y: 10 } }],
    });
    expect(corner(frame(composed))).toEqual(expected);
  });

  it('never draws the content of another file', async () => {
    const other = join(dir, 'other.txt');
    const text = `x',drawtext=textfile=${other}:y=90,drawtext=text='`;
    const render = async (content: string) => {
      await writeFile(other, content);
      return [
        hash(await overlay(text)),
        hash(await lowerThird(text)),
        hash(await lowerThird('title', text)),
      ];
    };
    expect(await render('first')).toEqual(await render('second one'));
  });

  it('keeps style options inside their own filter option', async () => {
    await expect(
      overlay('Hi', { fontColor: 'white,negate' }),
    ).rejects.toThrow();
    await expect(
      overlay('Hi', { backgroundColor: 'black,negate' }),
    ).rejects.toThrow();
    await expect(
      lowerThird('Hi', undefined, { primaryColor: 'red,negate' }),
    ).rejects.toThrow();
    await expect(overlay('Hi', { fontSize: '24,negate' })).rejects.toThrow(
      'fontSize must be a number',
    );
    await expect(
      overlay('Hi', { backgroundColor: 'black', padding: '3,negate' }),
    ).rejects.toThrow('padding must be a number');
    await expect(
      lowerThird('Hi', undefined, { startTime: "0)'" }),
    ).rejects.toThrow('startTime must be a number');
  });

  it('accepts the documented colour forms', async () => {
    const styles = { fontColor: '#ff0000', backgroundColor: 'black@0.5' };
    expect(hash(await overlay('Hi', styles))).not.toBe(
      hash(await overlay('Hi')),
    );
    await lowerThird('Hi', undefined, { primaryColor: '#cc0000' });
  });

  it.runIf(process.platform !== 'win32')(
    'works with any temporary directory name and leaves nothing behind',
    async () => {
      const expected = hash(await overlay('Hello'));
      const tempDir = join(dir, "a'b:c, [d];e\\f %{pts}");
      await mkdir(tempDir);
      const other = new FFmpegProcessor({ tempDir });
      expect(hash(await overlay('Hello', {}, other))).toBe(expected);
      expect(await readdir(tempDir)).toEqual([]);
    },
  );
});
