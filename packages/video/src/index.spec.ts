import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { FFmpegProcessor } from './index.js';

async function createTwoFrameAnimatedWebp(): Promise<Buffer> {
  const width = 8;
  const frameHeight = 8;
  const frameCount = 2;
  const channels = 4;
  const raw = Buffer.alloc(width * frameHeight * frameCount * channels);

  for (let y = 0; y < frameHeight * frameCount; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * channels;
      const isFirstFrame = y < frameHeight;
      raw[offset] = isFirstFrame ? 255 : 0;
      raw[offset + 1] = isFirstFrame ? 0 : 255;
      raw[offset + 2] = 0;
      raw[offset + 3] = 255;
    }
  }

  return sharp(raw, {
    raw: {
      width,
      height: frameHeight * frameCount,
      channels,
      pageHeight: frameHeight,
    },
  })
    .webp({ loop: 0, delay: [100, 100] })
    .toBuffer();
}

describe('video package', () => {
  it('runs against Sharp 0.35.3', () => {
    expect(sharp.versions.sharp).toBe('0.35.3');
  });

  describe('exports', () => {
    it('should export FFmpegProcessor class', () => {
      expect(FFmpegProcessor).toBeDefined();
      expect(typeof FFmpegProcessor).toBe('function');
    });
  });

  describe('FFmpegProcessor', () => {
    it('should create processor with default options', () => {
      const processor = new FFmpegProcessor();
      expect(processor).toBeInstanceOf(FFmpegProcessor);
    });

    it('should create processor with custom paths', () => {
      const processor = new FFmpegProcessor({
        ffmpegPath: '/custom/ffmpeg',
        ffprobePath: '/custom/ffprobe',
      });
      expect(processor).toBeInstanceOf(FFmpegProcessor);
    });

    it('extracts animated WEBP pages as individual frame images', async () => {
      const frameHeight = 8;
      const tempRoot = await mkdtemp(join(tmpdir(), 'video-webp-'));
      const inspectedFrames: Array<{
        height: number | undefined;
        firstPixel: number[];
      }> = [];

      try {
        const processor = new FFmpegProcessor({ tempDir: tempRoot });
        (
          processor as unknown as {
            runFFmpeg: (args: string[]) => Promise<void>;
          }
        ).runFFmpeg = async (args) => {
          const inputFlagIndex = args.lastIndexOf('-i');
          if (inputFlagIndex < 0 || inputFlagIndex === args.length - 1) {
            throw new Error('Expected FFmpeg args to include an input pattern');
          }

          const inputPattern = args[inputFlagIndex + 1];
          const outputPath = args.at(-1);
          if (!inputPattern || !outputPath) {
            throw new Error('Expected FFmpeg input pattern and output path');
          }

          const frameDir = dirname(inputPattern);
          for (let frame = 1; frame <= 2; frame += 1) {
            const framePath = join(
              frameDir,
              `frame_${String(frame).padStart(4, '0')}.png`,
            );
            const metadata = await sharp(framePath).metadata();
            const pixels = await sharp(framePath).raw().toBuffer();
            inspectedFrames.push({
              height: metadata.height,
              firstPixel: Array.from(pixels.slice(0, 3)),
            });
          }

          await writeFile(outputPath, Buffer.from('mp4'));
        };

        const result = await processor.convertWebpToMp4(
          await createTwoFrameAnimatedWebp(),
        );

        expect(result.toString()).toBe('mp4');
        expect(inspectedFrames.map((frame) => frame.height)).toEqual([
          frameHeight,
          frameHeight,
        ]);
        expect(inspectedFrames[0].firstPixel[0]).toBeGreaterThan(
          inspectedFrames[0].firstPixel[1],
        );
        expect(inspectedFrames[1].firstPixel[1]).toBeGreaterThan(
          inspectedFrames[1].firstPixel[0],
        );
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    describe('ffmpeg argument lists', () => {
      async function capture(
        run: (processor: FFmpegProcessor, out: string) => Promise<unknown>,
      ): Promise<string[]> {
        const root = await mkdtemp(join(tmpdir(), 'video-args-'));
        try {
          const processor = new FFmpegProcessor({ tempDir: root });
          let captured: string[] = [];
          (
            processor as unknown as {
              runFFmpeg: (args: string[]) => Promise<void>;
            }
          ).runFFmpeg = async (args) => {
            captured = args;
            await writeFile(args.at(-1) as string, 'x');
          };
          await writeFile(join(root, 'in.mp4'), 'x');
          await writeFile(join(root, 'a.mp3'), 'x');
          await run(processor, join(root, 'out.mp4'));
          // Normalise the temp locations
          return captured.map((a) =>
            a
              .replaceAll(root, '<root>')
              .replace(/video-ffmpeg-[^/]+/, '<tmp>')
              .replace(/\.[0-9a-f-]{36}\.partial/, '.<id>.partial'),
          );
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      }

      it('keeps the default WEBP to MP4 argument list', async () => {
        const webp = await createTwoFrameAnimatedWebp();
        const args = await capture((p, out) =>
          p.convertAnimatedWebpToMp4File(webp, out),
        );
        expect(args.slice(0, 6)).toEqual([
          '-y',
          '-framerate',
          '16',
          '-start_number',
          '1',
          '-i',
        ]);
        expect(args[6]).toMatch(/frame_%04d\.png$/);
        expect(args.slice(7)).toEqual([
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-f',
          'mp4',
          '-movflags',
          '+faststart',
          '<root>/.out.mp4.<id>.partial.mp4',
        ]);
      });

      it('converts RGB frames with the requested matrix and range before tagging', async () => {
        const webp = await createTwoFrameAnimatedWebp();
        const args = await capture((p, out) =>
          p.convertAnimatedWebpToMp4File(webp, out, {
            video: {
              codec: 'h264',
              colorspace: 'bt709',
              colorPrimaries: 'bt709',
              colorTrc: 'bt709',
              colorRange: 'tv',
            },
          }),
        );
        expect(args[args.indexOf('-vf') + 1]).toBe(
          'scale=out_color_matrix=bt709:out_range=tv:flags=accurate_rnd+full_chroma_int,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv',
        );
      });

      it('keeps tag-only behaviour for a colorspace swscale cannot produce from RGB', async () => {
        const webp = await createTwoFrameAnimatedWebp();
        const args = await capture((p, out) =>
          p.convertAnimatedWebpToMp4File(webp, out, {
            video: { codec: 'h264', colorspace: 'ycgco' },
          }),
        );
        expect(args[args.indexOf('-vf') + 1]).toBe(
          'setparams=colorspace=ycgco',
        );
      });

      it('keeps the default transcode argument list and adds threads last in codec args', async () => {
        const base = await capture((p, out) =>
          p.transcodeFile(join(dirname(out), 'in.mp4'), out, {
            format: 'mp4',
            video: { codec: 'h264', crf: 20 },
            audio: { codec: 'aac', bitrate: '128k' },
          }),
        );
        expect(base.slice(0, 2)).toEqual(['-y', '-i']);
        expect(base.slice(3)).toEqual([
          '-c:v',
          'libx264',
          '-crf',
          '20',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-f',
          'mp4',
          '-movflags',
          '+faststart',
          '<root>/.out.mp4.<id>.partial.mp4',
        ]);
        const threaded = await capture((p, out) =>
          p.transcodeFile(join(dirname(out), 'in.mp4'), out, {
            format: 'mp4',
            video: { codec: 'h264', crf: 20, threads: 1 },
          }),
        );
        expect(threaded).toContain('-threads');
        expect(threaded[threaded.indexOf('-threads') + 1]).toBe('1');
      });

      it('never combines a per-stream frame limit with a mapped audio stream', async () => {
        // On ffmpeg before 7, -frames:v with an audio stream closes all
        // outputs when video reaches its limit, truncating the audio.
        const webp = await createTwoFrameAnimatedWebp();
        const lists = [
          await capture((p, out) =>
            p.convertAnimatedWebpToMp4File(webp, out, {
              audio: {
                path: join(dirname(out), 'a.mp3'),
                shortest: true,
                maxDuration: 1,
              },
            }),
          ),
          await capture((p, out) =>
            p.muxAudioFile(
              join(dirname(out), 'in.mp4'),
              join(dirname(out), 'a.mp3'),
              out,
              { shortest: true, maxDuration: 1 },
            ),
          ),
          await capture((p, out) =>
            p.mixAudioFile(
              join(dirname(out), 'in.mp4'),
              join(dirname(out), 'a.mp3'),
              out,
            ),
          ),
        ];
        for (const args of lists) {
          expect(args).not.toContain('-frames:v');
          expect(args).not.toContain('-vframes');
        }
      });

      it('builds an explicit mux command', async () => {
        const args = await capture((p, out) =>
          p.muxAudioFile(
            join(dirname(out), 'in.mp4'),
            join(dirname(out), 'a.mp3'),
            out,
            {
              audio: { codec: 'aac', bitrate: '192k', sampleRate: 48000 },
              maxDuration: 5,
            },
          ),
        );
        expect(args.slice(3, 4)).toEqual(['-i']);
        expect(args.slice(5)).toEqual([
          '-map',
          '0:v:0',
          '-map',
          '1:a:0',
          '-c:v',
          'copy',
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          '-ar',
          '48000',
          '-t',
          '5',
          '-movflags',
          '+faststart',
          '<root>/.out.mp4.<id>.partial.mp4',
        ]);
      });
    });
  });
});
