/**
 * Unmocked FFmpeg/FFprobe tests. Skipped when ffmpeg, ffprobe or libx264 is
 * not installed.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  link,
  mkdtemp,
  open,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FFmpegProcessor } from './index.js';

function hasTool(cmd: string, args: string[], needle?: string): boolean {
  const result = spawnSync(cmd, args, { encoding: 'utf8' });
  if (result.status !== 0) return false;
  return needle ? `${result.stdout}${result.stderr}`.includes(needle) : true;
}

const available =
  hasTool('ffmpeg', ['-version']) &&
  hasTool('ffprobe', ['-version']) &&
  hasTool('ffmpeg', ['-hide_banner', '-encoders'], 'libx264');

/** Top-level MP4 box types in file order */
async function topLevelBoxes(path: string): Promise<string[]> {
  const handle = await open(path, 'r');
  try {
    const { size } = await stat(path);
    const boxes: string[] = [];
    let offset = 0;
    while (offset + 8 <= size) {
      const header = Buffer.alloc(16);
      await handle.read(header, 0, 16, offset);
      let boxSize = header.readUInt32BE(0);
      boxes.push(header.toString('latin1', 4, 8));
      if (boxSize === 1) boxSize = Number(header.readBigUInt64BE(8));
      if (boxSize === 0) break;
      offset += boxSize;
    }
    return boxes;
  } finally {
    await handle.close();
  }
}

function expectFaststart(boxes: string[]): void {
  expect(boxes).toContain('moov');
  expect(boxes).toContain('mdat');
  expect(boxes.indexOf('moov')).toBeLessThan(boxes.indexOf('mdat'));
}

function probe(path: string, extraArgs: string[] = []): any {
  return JSON.parse(
    execFileSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_streams',
        '-show_format',
        ...extraArgs,
        path,
      ],
      { encoding: 'utf8' },
    ),
  );
}

const requireFfmpeg = process.env.VIDEO_REQUIRE_FFMPEG === '1';

/** CI lane (bookworm ffmpeg 5.1): a missing ffmpeg must fail, not skip. */
/** Duration in seconds of the first stream of a type, from the container */
function streamDuration(path: string, type: 'audio' | 'video'): number {
  const stream = probe(path).streams.find((s: any) => s.codec_type === type);
  expect(stream, `${type} stream present in ${path}`).toBeDefined();
  return Number(stream.duration);
}

describe.runIf(requireFfmpeg)('required ffmpeg', () => {
  it('is installed with ffprobe and libx264 at the expected version', () => {
    expect(available).toBe(true);
    const expected = process.env.VIDEO_EXPECT_FFMPEG_VERSION;
    if (expected) {
      const line = execFileSync('ffmpeg', ['-version'], {
        encoding: 'utf8',
      }).split('\n')[0];
      expect(line).toMatch(
        new RegExp(`^ffmpeg version ${expected.replace('.', '\\.')}[.-]`),
      );
    }
  });
});

describe.skipIf(!available)('FFmpegProcessor (unmocked ffmpeg)', () => {
  let dir: string;
  let source: string; // 2s 64x64 h264 + aac, moov at end
  let narration: string;
  let processor: FFmpegProcessor;

  const ffmpeg = (...args: string[]) =>
    execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'video-ffmpeg-spec-'));
    source = join(dir, 'source.mp4');
    narration = join(dir, 'narration.mp3');
    ffmpeg(
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=64x64:rate=25:duration=2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      source,
    );
    ffmpeg(
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=220:duration=2',
      '-c:a',
      'libmp3lame',
      narration,
    );
    processor = new FFmpegProcessor({ tempDir: dir });
    // Sanity: the fixture really has moov at the end
    expect((await topLevelBoxes(source)).indexOf('moov')).toBeGreaterThan(
      (await topLevelBoxes(source)).indexOf('mdat'),
    );
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  describe('faststart', () => {
    it('transcode places moov before mdat by default', async () => {
      const out = join(dir, 'transcode.mp4');
      await writeFile(
        out,
        await processor.transcode(source, { format: 'mp4' }),
      );
      expectFaststart(await topLevelBoxes(out));
    });

    it('transcode honours faststart: false', async () => {
      const out = join(dir, 'transcode-nofast.mp4');
      await writeFile(
        out,
        await processor.transcode(source, { format: 'mp4', faststart: false }),
      );
      const boxes = await topLevelBoxes(out);
      expect(boxes.indexOf('moov')).toBeGreaterThan(boxes.indexOf('mdat'));
    });

    it('transcode skips faststart for non-mov containers', async () => {
      const out = join(dir, 'transcode.mkv');
      await processor.transcodeFile(source, out, { format: 'mkv' });
      expect(probe(out).format.format_name).toContain('matroska');
    });

    it('mixAudio places moov before mdat', async () => {
      const out = join(dir, 'mixed.mp4');
      await writeFile(out, await processor.mixAudio(source, narration));
      expectFaststart(await topLevelBoxes(out));
    });

    it('addOverlay places moov before mdat', async () => {
      const png = await sharp({
        create: {
          width: 16,
          height: 16,
          channels: 4,
          background: { r: 255, g: 0, b: 0, alpha: 1 },
        },
      })
        .png()
        .toBuffer();
      const out = join(dir, 'overlay.mp4');
      await writeFile(
        out,
        await processor.addOverlay(source, {
          type: 'image',
          content: png,
          position: { x: 'right', y: 'top' },
        }),
      );
      expectFaststart(await topLevelBoxes(out));
    });

    it('concatenate places moov before mdat', async () => {
      const out = join(dir, 'concat.mp4');
      await writeFile(out, await processor.concatenate([source, source]));
      expectFaststart(await topLevelBoxes(out));
      expect(Number(probe(out).format.duration)).toBeGreaterThan(3.5);
    });

    it('compose places moov before mdat', async () => {
      const out = join(dir, 'composed.mp4');
      await writeFile(
        out,
        await processor.compose({ baseVideo: source, audio: narration }),
      );
      expectFaststart(await topLevelBoxes(out));

      const optOut = join(dir, 'composed-nofast.mp4');
      await writeFile(
        optOut,
        await processor.compose({ baseVideo: source, faststart: false }),
      );
      const boxes = await topLevelBoxes(optOut);
      expect(boxes.indexOf('moov')).toBeGreaterThan(boxes.indexOf('mdat'));
    });

    it('convertWebpToMp4 places moov before mdat', async () => {
      const raw = Buffer.alloc(8 * 16 * 4, 128);
      const webp = await sharp(raw, {
        raw: { width: 8, height: 16, channels: 4, pageHeight: 8 },
      })
        .webp({ loop: 0, delay: [100, 100] })
        .toBuffer();
      const out = join(dir, 'webp.mp4');
      await writeFile(out, await processor.convertWebpToMp4(webp));
      expectFaststart(await topLevelBoxes(out));
    });
  });

  describe('extended transcode options', () => {
    it('writes profile, level, GOP, color tags, VBV and audio format', async () => {
      const out = join(dir, 'broadcast.mp4');
      await processor.transcodeFile(source, out, {
        format: 'mp4',
        width: 128,
        height: 128,
        video: {
          codec: 'h264',
          preset: 'medium',
          profile: 'high',
          level: '4.0',
          bitrate: '1M',
          maxrate: '1M',
          bufsize: '2M',
          gopSize: 12,
          keyintMin: 12,
          scThreshold: 0,
          scaleFlags: 'lanczos',
          colorPrimaries: 'bt709',
          colorTrc: 'bt709',
          colorspace: 'bt709',
          colorRange: 'tv',
        },
        audio: {
          codec: 'aac',
          bitrate: '128k',
          sampleRate: 48000,
          channels: 2,
        },
      });

      const info = probe(out);
      const v = info.streams.find((s: any) => s.codec_type === 'video');
      const a = info.streams.find((s: any) => s.codec_type === 'audio');
      expect(v.width).toBe(128);
      expect(v.profile).toBe('High');
      expect(v.level).toBe(40);
      expect(v.color_primaries).toBe('bt709');
      expect(v.color_transfer).toBe('bt709');
      expect(v.color_space).toBe('bt709');
      expect(v.color_range).toBe('tv');
      expect(a.sample_rate).toBe('48000');
      expect(a.channels).toBe(2);
      expectFaststart(await topLevelBoxes(out));

      // Fixed GOP: keyframes every 12 frames, none from scene cuts. Order by
      // timestamp: older ffprobe lists frames in decode order, which shifts
      // indices when B-frames are present.
      const { frames } = JSON.parse(
        execFileSync(
          'ffprobe',
          [
            '-v',
            'error',
            '-select_streams',
            'v:0',
            '-show_entries',
            'frame=best_effort_timestamp_time,pict_type',
            '-of',
            'json',
            out,
          ],
          { encoding: 'utf8' },
        ),
      ) as {
        frames: Array<{
          best_effort_timestamp_time: string;
          pict_type: string;
        }>;
      };
      const keyframes = frames
        .sort(
          (x, y) =>
            Number(x.best_effort_timestamp_time) -
            Number(y.best_effort_timestamp_time),
        )
        .map((f, i) => (f.pict_type === 'I' ? i : -1))
        .filter((i) => i >= 0);
      expect(keyframes).toEqual([0, 12, 24, 36, 48]);

      // VBV: x264 records the settings in its SEI user data
      const raw = (await readFile(out)).toString('latin1');
      expect(raw).toMatch(/vbv_maxrate=1000/);
      expect(raw).toMatch(/vbv_bufsize=2000/);
      expect(raw).toMatch(/keyint=12/);
    });

    it('mixAudio applies sampleRate and channels', async () => {
      const out = join(dir, 'mixed-48k.mp4');
      await processor.mixAudioFile(source, narration, out, {
        sampleRate: 48000,
        channels: 1,
      });
      const a = probe(out).streams.find((s: any) => s.codec_type === 'audio');
      expect(a.sample_rate).toBe('48000');
      expect(a.channels).toBe(1);
    });
  });

  describe('file-path API', () => {
    function spyArgs(p: FFmpegProcessor): string[][] {
      const calls: string[][] = [];
      const original = (p as any).runFFmpeg.bind(p);
      (p as any).runFFmpeg = (args: string[], t?: number) => {
        calls.push(args);
        return original(args, t);
      };
      return calls;
    }

    it('transcodeFile reads and writes the given paths directly', async () => {
      const p = new FFmpegProcessor({ tempDir: dir });
      const calls = spyArgs(p);
      const out = join(dir, 'file-out.mp4');

      const result = await p.transcodeFile(source, out, { format: 'mp4' });

      expect(result).toBe(out);
      expect(calls).toHaveLength(1);
      expect(calls[0][calls[0].indexOf('-i') + 1]).toBe(source);
      // Written to a sibling temp file, then renamed onto `out`
      expect(dirname(calls[0].at(-1) as string)).toBe(dirname(out));
      expect(calls[0].at(-1)).not.toBe(source);
      expectFaststart(await topLevelBoxes(out));
    });

    it('mixAudioFile, addOverlayFile and concatenateFiles write path to path', async () => {
      const p = new FFmpegProcessor({ tempDir: dir });
      const calls = spyArgs(p);
      const mixed = join(dir, 'f-mixed.mp4');
      const cat = join(dir, 'f-cat.mp4');
      const overlaid = join(dir, 'f-overlay.mp4');
      const png = join(dir, 'logo.png');
      await sharp({
        create: {
          width: 8,
          height: 8,
          channels: 3,
          background: '#00ff00',
        },
      })
        .png()
        .toFile(png);

      expect(await p.mixAudioFile(source, narration, mixed)).toBe(mixed);
      expect(await p.concatenateFiles([source, mixed], cat)).toBe(cat);
      expect(
        await p.addOverlayFile(
          source,
          {
            type: 'image',
            content: png,
            position: { x: 'left', y: 'bottom' },
          },
          overlaid,
        ),
      ).toBe(overlaid);

      expect(calls.map((c) => dirname(c.at(-1) as string))).toEqual([
        dir,
        dir,
        dir,
      ]);
      for (const out of [mixed, cat, overlaid]) {
        expectFaststart(await topLevelBoxes(out));
      }
    });

    it('rejects an output path equal to the input path', async () => {
      await expect(
        processor.transcodeFile(source, source, { format: 'mp4' }),
      ).rejects.toThrow(/differ/);
    });

    it('removes a partial output when ffmpeg fails', async () => {
      const bad = join(dir, 'not-a-video.mp4');
      await writeFile(bad, 'nope');
      const out = join(dir, 'bad-out.mp4');
      await expect(
        processor.transcodeFile(bad, out, { format: 'mp4' }),
      ).rejects.toThrow();
      await expect(stat(out)).rejects.toThrow();
    });

    it('keeps an existing output intact when ffmpeg fails', async () => {
      const bad = join(dir, 'not-a-video-2.mp4');
      await writeFile(bad, 'nope');
      const out = join(dir, 'existing-out.mp4');
      await writeFile(out, 'sentinel');
      await expect(
        processor.transcodeFile(bad, out, { format: 'mp4' }),
      ).rejects.toThrow();
      expect(await readFile(out, 'utf8')).toBe('sentinel');
    });

    it('rejects an output that aliases the input (hard link)', async () => {
      const alias = join(dir, 'alias.mp4');
      await link(source, alias);
      await expect(
        processor.transcodeFile(source, alias, { format: 'mp4' }),
      ).rejects.toThrow(/differ/);
    });

    it('keeps the Buffer API returning equivalent Buffers', async () => {
      const buffer = await readFile(source);
      const fromBuffer = await processor.transcode(buffer, { format: 'mp4' });
      const fromPath = join(dir, 'equiv.mp4');
      await processor.transcodeFile(source, fromPath, { format: 'mp4' });

      expect(Buffer.isBuffer(fromBuffer)).toBe(true);
      const bufPath = join(dir, 'equiv-buf.mp4');
      await writeFile(bufPath, fromBuffer);
      const a = probe(bufPath).streams[0];
      const b = probe(fromPath).streams[0];
      expect([a.codec_name, a.width, a.height]).toEqual([
        b.codec_name,
        b.width,
        b.height,
      ]);
    });

    it('convertAnimatedWebpToMp4File honours startFrame', async () => {
      const frameH = 8;
      const frames = 5;
      // Distinct frames so the encoder cannot merge them
      const raw = Buffer.alloc(8 * frameH * frames * 4);
      for (let f = 0; f < frames; f += 1) {
        raw.fill(40 * f + 20, f * 8 * frameH * 4, (f + 1) * 8 * frameH * 4);
      }
      const webp = join(dir, 'anim.webp');
      await sharp(raw, {
        raw: {
          width: 8,
          height: frameH * frames,
          channels: 4,
          pageHeight: frameH,
        },
      })
        .webp({ loop: 0, delay: new Array(frames).fill(100) })
        .toFile(webp);

      const all = join(dir, 'webp-all.mp4');
      const trimmed = join(dir, 'webp-trim.mp4');
      expect(await processor.convertAnimatedWebpToMp4File(webp, all)).toBe(all);
      await processor.convertAnimatedWebpToMp4File(webp, trimmed, {
        startFrame: 2,
      });

      const count = (p: string) =>
        Number(
          probe(p, ['-count_frames']).streams.find(
            (s: any) => s.codec_type === 'video',
          ).nb_read_frames,
        );
      expect(count(all)).toBe(5);
      expect(count(trimmed)).toBe(3);
      expectFaststart(await topLevelBoxes(trimmed));

      await expect(
        processor.convertAnimatedWebpToMp4File(webp, trimmed, {
          startFrame: 5,
        }),
      ).rejects.toThrow(/out of range/);
    });
  });

  describe('RGB frame colour conversion', () => {
    /** 4 solid frames of 16x16: red, green, blue, mid grey */
    const colours: Array<[number, number, number]> = [
      [255, 0, 0],
      [0, 255, 0],
      [0, 0, 255],
      [128, 128, 128],
    ];

    async function colourWebp(): Promise<string> {
      const size = 16;
      const raw = Buffer.alloc(size * size * colours.length * 4);
      colours.forEach(([r, g, b], f) => {
        for (let i = 0; i < size * size; i += 1) {
          raw.set([r, g, b, 255], (f * size * size + i) * 4);
        }
      });
      const path = join(dir, 'colours.webp');
      await sharp(raw, {
        raw: {
          width: size,
          height: size * colours.length,
          channels: 4,
          pageHeight: size,
        },
      })
        .webp({ lossless: true, loop: 0, delay: colours.map(() => 100) })
        .toFile(path);
      return path;
    }

    /** Decode frames to RGB honouring the stream's own colour tags */
    function decodeRgb(path: string): number[][] {
      const stream = probe(path).streams.find(
        (s: any) => s.codec_type === 'video',
      );
      const matrix = stream.color_space === 'bt709' ? 'bt709' : 'bt601';
      const range = stream.color_range === 'pc' ? 'full' : 'limited';
      const out = execFileSync(
        'ffmpeg',
        [
          '-v',
          'error',
          '-i',
          path,
          '-vf',
          `scale=in_color_matrix=${matrix}:in_range=${range}:flags=accurate_rnd+full_chroma_int,format=rgb24`,
          '-f',
          'rawvideo',
          '-',
        ],
        { maxBuffer: 1 << 24 },
      );
      return colours.map((_, f) => {
        const o = (f * 16 * 16 + 8 * 16 + 8) * 3;
        return [out[o], out[o + 1], out[o + 2]];
      });
    }

    for (const range of ['tv', 'pc'] as const) {
      it(`round-trips known RGB colours through BT.709 ${range} tags`, async () => {
        const webp = await colourWebp();
        const out = join(dir, `colours-${range}.mp4`);
        await processor.convertAnimatedWebpToMp4File(webp, out, {
          fps: 4,
          video: {
            codec: 'h264',
            crf: 10,
            colorPrimaries: 'bt709',
            colorTrc: 'bt709',
            colorspace: 'bt709',
            colorRange: range,
            threads: 1,
          },
        });
        const stream = probe(out).streams.find(
          (s: any) => s.codec_type === 'video',
        );
        expect(stream.color_space).toBe('bt709');
        expect(stream.color_range).toBe(range);
        const decoded = decodeRgb(out);
        colours.forEach((expected, f) => {
          expected.forEach((value, c) => {
            expect(Math.abs(decoded[f][c] - value)).toBeLessThanOrEqual(6);
          });
        });
      });
    }
  });

  describe('muxAudioFile', () => {
    const streams = (p: string) => probe(p).streams;

    it('copies video, encodes audio, maps explicitly and ends at the longest stream', async () => {
      const out = join(dir, 'mux.mp4');
      expect(
        await processor.muxAudioFile(source, narration, out, {
          audio: { codec: 'aac', bitrate: '192k', sampleRate: 48000 },
        }),
      ).toBe(out);
      const s = streams(out);
      expect(s.map((x: any) => x.codec_type).sort()).toEqual([
        'audio',
        'video',
      ]);
      const a = s.find((x: any) => x.codec_type === 'audio');
      expect(a.codec_name).toBe('aac');
      expect(a.sample_rate).toBe('48000');
      expect(s.find((x: any) => x.codec_type === 'video').codec_name).toBe(
        'h264',
      );
      expectFaststart(await topLevelBoxes(out));
    });

    it('honours shortest and maxDuration with both streams present', async () => {
      const shortAudio = join(dir, 'short-audio.mp3');
      ffmpeg(
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=330:duration=1',
        '-c:a',
        'libmp3lame',
        shortAudio,
      );
      // Longest stream wins by default: 2s video + 1s audio
      const longest = join(dir, 'mux-longest.mp4');
      await processor.muxAudioFile(source, shortAudio, longest, {
        audio: { codec: 'aac' },
      });
      expect(streamDuration(longest, 'video')).toBeGreaterThan(1.8);
      expect(streamDuration(longest, 'audio')).toBeGreaterThan(0.8);
      expect(Number(probe(longest).format.duration)).toBeGreaterThan(1.8);

      // shortest ends both at the 1s audio, audio still present
      const short = join(dir, 'mux-short.mp4');
      await processor.muxAudioFile(source, shortAudio, short, {
        audio: { codec: 'aac' },
        shortest: true,
      });
      expect(streamDuration(short, 'audio')).toBeGreaterThan(0.8);
      expect(streamDuration(short, 'audio')).toBeLessThan(1.3);
      expect(streamDuration(short, 'video')).toBeLessThan(1.3);

      // maxDuration cuts both streams at 1s, audio still present
      const capped = join(dir, 'mux-capped.mp4');
      await processor.muxAudioFile(source, narration, capped, {
        audio: { codec: 'aac' },
        maxDuration: 1,
      });
      expect(streamDuration(capped, 'audio')).toBeGreaterThan(0.8);
      expect(streamDuration(capped, 'audio')).toBeLessThan(1.3);
      expect(streamDuration(capped, 'video')).toBeGreaterThan(0.8);
      expect(streamDuration(capped, 'video')).toBeLessThan(1.3);
    });

    it('re-encodes video with explicit codec options', async () => {
      const out = join(dir, 'mux-reencode.mp4');
      await processor.muxAudioFile(source, narration, out, {
        video: { codec: 'h264', gopSize: 10, threads: 1 },
        faststart: false,
      });
      const boxes = await topLevelBoxes(out);
      expect(boxes.indexOf('moov')).toBeGreaterThan(boxes.indexOf('mdat'));
    });

    it('rejects bad selectors, durations and aliased paths', async () => {
      const out = join(dir, 'mux-bad.mp4');
      await expect(
        processor.muxAudioFile(source, narration, out, {
          audioStream: '1:a:0;rm',
        }),
      ).rejects.toThrow(/stream selector/);
      await expect(
        processor.muxAudioFile(source, narration, out, { maxDuration: 0 }),
      ).rejects.toThrow(/maxDuration/);
      await expect(
        processor.muxAudioFile(source, narration, source),
      ).rejects.toThrow(/outputPath must differ/);
    });
  });

  describe('transcode determinism and audio copy', () => {
    it('threads: 1 gives byte-identical output across runs; audio copy keeps the stream', async () => {
      const options = {
        format: 'mp4' as const,
        video: {
          codec: 'h264' as const,
          preset: 'veryfast' as const,
          threads: 1,
        },
        audio: { codec: 'copy' as const },
      };
      const a = join(dir, 'det-a.mp4');
      const b = join(dir, 'det-b.mp4');
      await processor.transcodeFile(source, a, options);
      await processor.transcodeFile(source, b, options);
      expect((await readFile(a)).equals(await readFile(b))).toBe(true);
      const audio = probe(a).streams.find((s: any) => s.codec_type === 'audio');
      expect(audio.codec_name).toBe('aac');
    });
  });

  describe('WebP to MP4 with audio, output fps and windows', () => {
    async function animWebp(name: string, frames: number, base: number) {
      const raw = Buffer.alloc(8 * 8 * frames * 4);
      for (let f = 0; f < frames; f += 1) {
        raw.fill(base + 20 * f, f * 8 * 8 * 4, (f + 1) * 8 * 8 * 4);
      }
      const path = join(dir, name);
      await sharp(raw, {
        raw: { width: 8, height: 8 * frames, channels: 4, pageHeight: 8 },
      })
        .webp({ loop: 0, delay: new Array(frames).fill(100) })
        .toFile(path);
      return path;
    }
    const frameCount = (p: string) =>
      Number(
        probe(p, ['-count_frames']).streams.find(
          (s: any) => s.codec_type === 'video',
        ).nb_read_frames,
      );

    it('muxes an audio input with codec and duration rules', async () => {
      const webp = await animWebp('aud.webp', 4, 10); // 1s of video at 4 fps
      const longest = join(dir, 'webp-audio-longest.mp4');
      await processor.convertAnimatedWebpToMp4File(webp, longest, {
        fps: 4,
        outputFps: 4,
        audio: {
          path: narration, // 2s
          codec: { codec: 'aac', bitrate: '128k', sampleRate: 48000 },
        },
      });
      expect(streamDuration(longest, 'video')).toBeLessThan(1.3);
      expect(streamDuration(longest, 'audio')).toBeGreaterThan(1.8);
      expect(
        probe(longest).streams.find((x: any) => x.codec_type === 'audio')
          .sample_rate,
      ).toBe('48000');
      expectFaststart(await topLevelBoxes(longest));

      const shortest = join(dir, 'webp-audio-shortest.mp4');
      await processor.convertAnimatedWebpToMp4File(webp, shortest, {
        fps: 4,
        audio: { path: narration, codec: { codec: 'aac' }, shortest: true },
      });
      expect(streamDuration(shortest, 'video')).toBeGreaterThan(0.8);
      expect(streamDuration(shortest, 'audio')).toBeGreaterThan(0.8);
      expect(streamDuration(shortest, 'audio')).toBeLessThan(1.4);

      const capped = join(dir, 'webp-audio-capped.mp4');
      await processor.convertAnimatedWebpToMp4File(webp, capped, {
        fps: 4,
        audio: { path: narration, codec: { codec: 'aac' }, maxDuration: 0.5 },
      });
      expect(streamDuration(capped, 'audio')).toBeGreaterThan(0.3);
      expect(streamDuration(capped, 'audio')).toBeLessThan(0.8);
      expect(streamDuration(capped, 'video')).toBeLessThan(0.8);
    });

    it('concatenates windows, skipping leading frames per window', async () => {
      const w1 = await animWebp('w1.webp', 4, 10);
      const w2 = await animWebp('w2.webp', 5, 100);
      const out = join(dir, 'windows.mp4');
      await processor.convertAnimatedWebpWindowsToMp4File(
        [{ webp: w1 }, { webp: await readFile(w2), startFrame: 2 }],
        out,
        { fps: 4 },
      );
      expect(frameCount(out)).toBe(4 + 3);
      await expect(
        processor.convertAnimatedWebpWindowsToMp4File([], out),
      ).rejects.toThrow(/at least one/);
    });
  });
});
