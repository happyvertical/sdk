/**
 * FFmpeg Video Processor Adapter
 *
 * Implements video processing using FFmpeg command-line tools.
 */

import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { createLogger, type Logger } from '@happyvertical/logger';
import { ValidationError } from '@happyvertical/utils';

import sharp from 'sharp';

import type {
  AudioCodecOptions,
  AudioMixOptions,
  ComposeOptions,
  ExtractFrameOptions,
  LowerThirdConfig,
  MuxAudioOptions,
  OutputOptions,
  OverlayConfig,
  TranscodeOptions,
  VideoCodecOptions,
  VideoMetadata,
  VideoProcessor,
  VideoProcessorOptions,
  WebpConvertOptions,
  WebpWindow,
} from '../types.js';

const execFileAsync = promisify(execFile);

/** Containers whose `moov` atom is relocated by `-movflags +faststart` */
const FASTSTART_CONTAINERS = new Set(['mp4', 'm4v', 'mov']);

/** FFmpeg muxer names where they differ from the container extension */
/** Pixel formats that are RGB-family, where no YUV matrix applies */
const RGB_PIXEL_FORMAT = /^(a?rgb|a?bgr|rgba|bgra|gbr|gbra)/;

/**
 * Colour-space tag to swscale `out_color_matrix` name, for converting RGB
 * frames. Tags without an entry cannot be produced from RGB by swscale.
 */
const SWSCALE_MATRICES: Record<string, string> = {
  bt709: 'bt709',
  bt470bg: 'bt601',
  smpte170m: 'smpte170m',
  smpte240m: 'smpte240m',
  fcc: 'fcc',
  bt2020nc: 'bt2020',
  bt2020_ncl: 'bt2020',
};

const FORMAT_MUXERS: Record<string, string> = { mkv: 'matroska' };

/**
 * Special characters of an unquoted FFmpeg filter option. FFmpeg unescapes the
 * filter graph and then the option value, so characters special to both levels
 * need three backslashes, and a colon, special only to the option, needs two.
 */
const FILTER_ESCAPES: Record<string, string> = {
  '\\': '\\\\\\\\',
  "'": "\\\\\\'",
  ':': '\\\\:',
  '[': '\\[',
  ']': '\\]',
  ',': '\\,',
  ';': '\\;',
};

/** Escape a filter option value so that FFmpeg reads it back unchanged. */
function escapeFilterValue(value: string): string {
  return String(value).replace(/[\\':[\],;]/g, (c) => FILTER_ESCAPES[c]);
}

/**
 * Remove line breaks at either end of overlay text. FFmpeg draws nothing at all,
 * and reports no error, for text that starts or ends with an empty line.
 */
function trimOuterLineBreaks(text: string): string {
  const isBreak = (index: number) => '\r\n\f\v'.includes(text[index]);
  let start = 0;
  let end = text.length;
  while (start < end && isBreak(start)) start++;
  while (end > start && isBreak(end - 1)) end--;
  return text.slice(start, end);
}

/**
 * Check a numeric option before it is placed in an FFmpeg filter string.
 */
function filterNumber(value: number, name: string): number {
  const number = Number(value);
  if (Number.isNaN(number)) {
    throw new ValidationError(`${name} must be a number`);
  }
  return number;
}

/**
 * FFmpeg-based video processor
 *
 * @example
 * ```typescript
 * import { FFmpegProcessor } from '@happyvertical/video';
 *
 * const processor = new FFmpegProcessor();
 *
 * // Get video metadata
 * const metadata = await processor.getMetadata('input.mp4');
 * console.log(`Duration: ${metadata.duration}s`);
 *
 * // Extract thumbnail
 * const thumbnail = await processor.extractFrame('input.mp4', 2.0, {
 *   format: 'jpg',
 *   width: 1280,
 * });
 *
 * // Add lower-third overlay
 * const output = await processor.addLowerThird('input.mp4', {
 *   title: 'John Smith',
 *   subtitle: 'News Anchor',
 *   style: 'news',
 *   duration: 5,
 * });
 * ```
 */
export class FFmpegProcessor implements VideoProcessor {
  private options: Required<VideoProcessorOptions>;
  private logger: Logger;

  constructor(options: VideoProcessorOptions = {}) {
    this.options = {
      ffmpegPath: options.ffmpegPath ?? 'ffmpeg',
      ffprobePath: options.ffprobePath ?? 'ffprobe',
      tempDir: options.tempDir ?? tmpdir(),
      timeout: options.timeout ?? 300000,
    };

    this.logger = createLogger({ level: 'info' });
  }

  /**
   * Create a temporary directory for processing
   */
  private createTempDir(): string {
    return mkdtempSync(join(this.options.tempDir, 'video-'));
  }

  /**
   * Save buffer to a temporary file
   */
  private async saveToTemp(
    buffer: Buffer,
    ext: string,
    tempDir: string,
  ): Promise<string> {
    const filename = `${crypto.randomUUID()}.${ext}`;
    const filepath = join(tempDir, filename);
    await writeFile(filepath, buffer);
    return filepath;
  }

  /**
   * Get input path (save buffer to temp if needed)
   */
  private async getInputPath(
    input: Buffer | string,
    ext: string,
    tempDir: string,
  ): Promise<string> {
    if (Buffer.isBuffer(input)) {
      return this.saveToTemp(input, ext, tempDir);
    }
    return input;
  }

  /**
   * Run FFmpeg command
   * Uses execFile with array arguments to prevent command injection
   */
  private async runFFmpeg(args: string[], timeout?: number): Promise<void> {
    this.logger.debug('Running FFmpeg', {
      path: this.options.ffmpegPath,
      args,
    });

    await execFileAsync(this.options.ffmpegPath, args, {
      timeout: timeout ?? this.options.timeout,
      maxBuffer: 100 * 1024 * 1024, // 100MB buffer
    });
  }

  /**
   * Run FFprobe command and parse JSON output
   * Uses execFile with array arguments to prevent command injection
   */
  private async runFFprobe(input: string): Promise<any> {
    const args = [
      '-v',
      'quiet',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      input,
    ];
    const { stdout } = await execFileAsync(this.options.ffprobePath, args, {
      timeout: 30000,
    });
    return JSON.parse(stdout);
  }

  /**
   * Get video metadata
   */
  async getMetadata(video: Buffer | string): Promise<VideoMetadata> {
    let tempDir: string | null = null;
    let inputPath: string;

    try {
      if (Buffer.isBuffer(video)) {
        tempDir = this.createTempDir();
        inputPath = await this.saveToTemp(video, 'mp4', tempDir);
      } else {
        inputPath = video;
      }

      const probe = await this.runFFprobe(inputPath);

      const videoStream = probe.streams?.find(
        (s: { codec_type?: string }) => s.codec_type === 'video',
      );
      const audioStream = probe.streams?.find(
        (s: { codec_type?: string }) => s.codec_type === 'audio',
      );
      const format = probe.format;

      if (!videoStream) {
        throw new ValidationError('No video stream found in file');
      }

      // Calculate aspect ratio
      const gcd = (a: number, b: number): number =>
        b === 0 ? a : gcd(b, a % b);
      const aspectGcd = gcd(videoStream.width, videoStream.height);
      const aspectRatio = `${videoStream.width / aspectGcd}:${videoStream.height / aspectGcd}`;

      // Parse frame rate
      let fps = 30;
      if (videoStream.r_frame_rate) {
        const [num, den] = videoStream.r_frame_rate.split('/').map(Number);
        fps = den ? num / den : num;
      }

      return {
        duration: parseFloat(format.duration) || 0,
        width: videoStream.width,
        height: videoStream.height,
        fps,
        codec: videoStream.codec_name,
        bitrate: parseInt(format.bit_rate, 10),
        aspectRatio,
        hasAudio: !!audioStream,
        audioCodec: audioStream?.codec_name,
        audioSampleRate: audioStream?.sample_rate
          ? parseInt(audioStream.sample_rate, 10)
          : undefined,
        fileSize: parseInt(format.size, 10),
        format: format.format_name.split(',')[0],
      };
    } finally {
      if (tempDir) {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }
  }

  /**
   * Extract a single frame from video
   */
  async extractFrame(
    video: Buffer | string,
    timestamp: number,
    options: ExtractFrameOptions = {},
  ): Promise<Buffer> {
    const tempDir = this.createTempDir();

    try {
      const inputPath = await this.getInputPath(video, 'mp4', tempDir);
      const format = options.format ?? 'png';
      const outputPath = join(tempDir, `frame.${format}`);

      const args = [
        '-y',
        '-ss',
        timestamp.toFixed(3),
        '-i',
        inputPath,
        '-vframes',
        '1',
      ];

      // Scale if dimensions specified
      if (options.width || options.height) {
        const w = options.width ?? -1;
        const h = options.height ?? -1;
        args.push('-vf', `scale=${w}:${h}`);
      }

      // Quality for JPEG/WebP
      if (format === 'jpg' || format === 'webp') {
        const quality = options.quality ?? 90;
        args.push('-q:v', Math.round(((100 - quality) / 100) * 31).toString());
      }

      args.push(outputPath);

      await this.runFFmpeg(args);
      return await readFile(outputPath);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  /**
   * Whether `-movflags +faststart` applies to an output.
   *
   * On by default for mp4/m4v/mov containers (by explicit format or output
   * extension); `faststart: false` opts out.
   */
  private shouldFaststart(
    outputPath: string,
    faststart: boolean | undefined,
    format?: string,
  ): boolean {
    if (faststart === false) return false;
    const container = (format ?? extname(outputPath).slice(1)).toLowerCase();
    return FASTSTART_CONTAINERS.has(container);
  }

  private faststartArgs(
    outputPath: string,
    faststart: boolean | undefined,
    format?: string,
  ): string[] {
    return this.shouldFaststart(outputPath, faststart, format)
      ? ['-movflags', '+faststart']
      : [];
  }

  /**
   * Refuse to write an output over one of its inputs, including through
   * symlinks, hard links or case-insensitive path aliases.
   */
  private async assertDistinctPaths(
    inputs: string[],
    outputPath: string,
  ): Promise<void> {
    const out = resolve(outputPath);
    const outStat = await stat(out).catch(() => null);
    for (const input of inputs) {
      let same = resolve(input) === out;
      if (!same && outStat) {
        const inStat = await stat(input).catch(() => null);
        same =
          !!inStat && inStat.dev === outStat.dev && inStat.ino === outStat.ino;
      }
      if (same) {
        throw new ValidationError('outputPath must differ from the input path');
      }
    }
  }

  /**
   * Run FFmpeg writing to `outputPath`.
   *
   * FFmpeg writes a sibling temp file that replaces `outputPath` only on
   * success, so a failed run never leaves a partial file or destroys an
   * existing one.
   */
  private async runFFmpegToFile(
    args: string[],
    outputPath: string,
  ): Promise<string> {
    const partialPath = join(
      dirname(outputPath),
      `.${basename(outputPath)}.${crypto.randomUUID()}.partial${extname(outputPath)}`,
    );
    try {
      await this.runFFmpeg([...args, partialPath]);
      await rename(partialPath, outputPath);
    } catch (error) {
      await rm(partialPath, { force: true });
      throw error;
    }
    return outputPath;
  }

  /**
   * Run a file-path operation into a temp file and return it as a Buffer.
   */
  private async toBuffer(
    ext: string,
    run: (outputPath: string, tempDir: string) => Promise<unknown>,
  ): Promise<Buffer> {
    const tempDir = this.createTempDir();
    try {
      const outputPath = join(tempDir, `output.${ext}`);
      await run(outputPath, tempDir);
      return await readFile(outputPath);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  /**
   * Transcode video to different format/codec
   */
  async transcode(
    video: Buffer | string,
    options: TranscodeOptions,
  ): Promise<Buffer> {
    return this.toBuffer(options.format, async (outputPath, tempDir) => {
      const inputPath = await this.getInputPath(video, 'mp4', tempDir);
      await this.transcodeFile(inputPath, outputPath, options);
    });
  }

  /**
   * Transcode a video file to `outputPath` without loading it into memory.
   *
   * @returns `outputPath`
   */
  async transcodeFile(
    inputPath: string,
    outputPath: string,
    options: TranscodeOptions,
  ): Promise<string> {
    await this.assertDistinctPaths([inputPath], outputPath);
    const args = ['-y', '-i', inputPath];

    // Time trimming
    if (options.startTime !== undefined) {
      args.push('-ss', options.startTime.toFixed(3));
    }
    if (options.endTime !== undefined) {
      args.push('-to', options.endTime.toFixed(3));
    }

    // Video codec
    if (options.video) {
      args.push(...this.getVideoCodecArgs(options.video));
    }

    // Audio codec
    if (options.audio) {
      args.push(...this.getAudioCodecArgs(options.audio));
    }

    // Scaling and color tagging
    args.push(
      ...this.getVideoFilterArgs(options.video, options.width, options.height),
    );

    // FPS
    if (options.fps) {
      args.push('-r', options.fps.toString());
    }

    args.push(
      '-f',
      FORMAT_MUXERS[options.format] ?? options.format,
      ...this.faststartArgs(outputPath, options.faststart, options.format),
    );

    return this.runFFmpegToFile(args, outputPath);
  }

  /**
   * Build `-vf` args for scaling and color tagging.
   *
   * Color tags are also applied as frame properties with `setparams`: encoders
   * such as libx264/libx265 take VUI color signaling from the frames, so the
   * `-color_*` codec flags alone are not reliably written to the stream.
   *
   * With `rgbSource` (frames known to be RGB), a requested matrix or range is
   * also used for the RGB to YUV conversion, so the tags describe the pixels
   * instead of relabelling frames swscale already converted (on ffmpeg 5.1
   * a full-range tag ended up on limited-range pixels).
   */
  private getVideoFilterArgs(
    video: VideoCodecOptions | undefined,
    width?: number,
    height?: number,
    rgbSource = false,
  ): string[] {
    const filters: string[] = [];

    if (width || height) {
      const flags = video?.scaleFlags ? `:flags=${video.scaleFlags}` : '';
      filters.push(`scale=${width ?? -1}:${height ?? -1}${flags}`);
    }

    if (rgbSource && (video?.colorspace || video?.colorRange)) {
      const pixelFormat = video.pixelFormat ?? 'yuv420p';
      const matrix = video.colorspace
        ? SWSCALE_MATRICES[video.colorspace]
        : undefined;
      if (video.colorspace && !matrix) {
        // Keep the previous tag-only behaviour for tags swscale cannot
        // produce from RGB, rather than failing existing callers.
        this.logger.warn(
          `colorspace '${video.colorspace}' has no swscale matrix; RGB frames are converted with the default matrix and only tagged`,
        );
      } else if (!RGB_PIXEL_FORMAT.test(pixelFormat)) {
        const opts: string[] = [];
        if (matrix) opts.push(`out_color_matrix=${matrix}`);
        if (video.colorRange) opts.push(`out_range=${video.colorRange}`);
        opts.push(
          `flags=${video.scaleFlags ?? 'accurate_rnd+full_chroma_int'}`,
        );
        filters.push(`scale=${opts.join(':')}`, `format=${pixelFormat}`);
      }
    }

    const tags: string[] = [];
    if (video?.colorPrimaries)
      tags.push(`color_primaries=${video.colorPrimaries}`);
    if (video?.colorTrc) tags.push(`color_trc=${video.colorTrc}`);
    if (video?.colorspace) tags.push(`colorspace=${video.colorspace}`);
    if (video?.colorRange) tags.push(`range=${video.colorRange}`);
    if (tags.length > 0) filters.push(`setparams=${tags.join(':')}`);

    return filters.length > 0 ? ['-vf', filters.join(',')] : [];
  }

  /**
   * Get FFmpeg args for audio codec options
   */
  private getAudioCodecArgs(audio: AudioCodecOptions): string[] {
    const args = ['-c:a', audio.codec];
    if (audio.bitrate) args.push('-b:a', audio.bitrate);
    if (audio.sampleRate) args.push('-ar', audio.sampleRate.toString());
    if (audio.channels) args.push('-ac', audio.channels.toString());
    return args;
  }

  /**
   * Get FFmpeg args for video codec options
   */
  private getVideoCodecArgs(options: VideoCodecOptions): string[] {
    const args: string[] = [];

    const codecMap: Record<string, string> = {
      h264: 'libx264',
      h265: 'libx265',
      vp9: 'libvpx-vp9',
      av1: 'libaom-av1',
    };

    args.push('-c:v', codecMap[options.codec] ?? options.codec);

    if (options.preset) {
      args.push('-preset', options.preset);
    }

    if (options.profile) {
      args.push('-profile:v', options.profile);
    }

    if (options.level) {
      args.push('-level:v', options.level);
    }

    if (options.crf !== undefined) {
      args.push('-crf', options.crf.toString());
    }

    if (options.bitrate) {
      args.push('-b:v', options.bitrate);
    }

    if (options.maxrate) {
      args.push('-maxrate', options.maxrate);
    }

    if (options.bufsize) {
      args.push('-bufsize', options.bufsize);
    }

    if (options.gopSize !== undefined) {
      args.push('-g', options.gopSize.toString());
    }

    if (options.keyintMin !== undefined) {
      args.push('-keyint_min', options.keyintMin.toString());
    }

    if (options.scThreshold !== undefined) {
      args.push('-sc_threshold', options.scThreshold.toString());
    }

    if (options.pixelFormat) {
      args.push('-pix_fmt', options.pixelFormat);
    } else {
      args.push('-pix_fmt', 'yuv420p'); // Default for compatibility
    }

    if (options.colorPrimaries) {
      args.push('-color_primaries', options.colorPrimaries);
    }

    if (options.colorTrc) {
      args.push('-color_trc', options.colorTrc);
    }

    if (options.colorspace) {
      args.push('-colorspace', options.colorspace);
    }

    if (options.colorRange) {
      args.push('-color_range', options.colorRange);
    }

    if (options.threads !== undefined) {
      args.push('-threads', options.threads.toString());
    }

    return args;
  }

  /**
   * Add an overlay to video
   */
  async addOverlay(
    video: Buffer | string,
    overlay: OverlayConfig,
    options: OutputOptions = {},
  ): Promise<Buffer> {
    return this.toBuffer('mp4', async (outputPath, tempDir) => {
      const inputPath = await this.getInputPath(video, 'mp4', tempDir);
      await this.addOverlayFile(inputPath, overlay, outputPath, options);
    });
  }

  /**
   * Add an overlay to a video file, writing to `outputPath` without loading
   * the video into memory.
   *
   * @returns `outputPath`
   */
  async addOverlayFile(
    inputPath: string,
    overlay: OverlayConfig,
    outputPath: string,
    options: OutputOptions = {},
  ): Promise<string> {
    const tempDir = this.createTempDir();

    try {
      await this.assertDistinctPaths([inputPath], outputPath);
      let filterComplex = '';
      const inputs = ['-i', inputPath];

      if (overlay.type === 'image') {
        const imagePath = await this.getInputPath(
          overlay.content,
          'png',
          tempDir,
        );
        await this.assertDistinctPaths([imagePath], outputPath);
        inputs.push('-i', imagePath);

        const pos = this.getOverlayPosition(overlay.position);
        const width = overlay.width
          ? `scale=${filterNumber(overlay.width, 'width')}:-1,`
          : '';
        const opacity = filterNumber(overlay.opacity ?? 1, 'opacity');
        filterComplex = `[1:v]${width}format=rgba,colorchannelmixer=aa=${opacity}[ovr];[0:v][ovr]overlay=${pos.x}:${pos.y}`;

        if (overlay.startTime !== undefined || overlay.endTime !== undefined) {
          const enable = this.getEnableExpression(
            overlay.startTime,
            overlay.endTime,
          );
          filterComplex += `:enable='${enable}'`;
        }
      } else if (overlay.type === 'text') {
        const textOpts = overlay.textOptions ?? {};
        const pos = this.getOverlayPosition(overlay.position);

        filterComplex = `drawtext=${await this.getTextSource(overlay.content, tempDir)}`;
        filterComplex += `:x=${pos.x}:y=${pos.y}`;
        filterComplex += `:fontsize=${filterNumber(textOpts.fontSize ?? 24, 'fontSize')}`;
        filterComplex += `:fontcolor=${escapeFilterValue(textOpts.fontColor ?? 'white')}`;

        if (textOpts.fontFamily) {
          filterComplex += `:fontfile=${escapeFilterValue(textOpts.fontFamily)}`;
        }

        if (textOpts.backgroundColor) {
          filterComplex += `:box=1:boxcolor=${escapeFilterValue(textOpts.backgroundColor)}:boxborderw=${filterNumber(textOpts.padding ?? 10, 'padding')}`;
        }

        if (overlay.startTime !== undefined || overlay.endTime !== undefined) {
          const enable = this.getEnableExpression(
            overlay.startTime,
            overlay.endTime,
          );
          filterComplex += `:enable='${enable}'`;
        }
      }

      const args = [
        '-y',
        ...inputs,
        '-filter_complex',
        filterComplex,
        '-c:a',
        'copy',
        ...this.faststartArgs(outputPath, options.faststart),
      ];

      return await this.runFFmpegToFile(args, outputPath);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  /**
   * Add a lower-third overlay
   */
  async addLowerThird(
    video: Buffer | string,
    config: LowerThirdConfig,
    options: OutputOptions = {},
  ): Promise<Buffer> {
    // Generate lower-third as image, then overlay
    const tempDir = this.createTempDir();

    try {
      const inputPath = await this.getInputPath(video, 'mp4', tempDir);
      const outputPath = join(tempDir, 'output.mp4');

      // Get video dimensions
      const metadata = await this.getMetadata(inputPath);

      // Create lower-third filter
      const startTime = filterNumber(config.startTime ?? 0, 'startTime');
      const duration = filterNumber(config.duration ?? 5, 'duration');
      const endTime = startTime + duration;

      const boxColor = escapeFilterValue(
        `${config.primaryColor ?? '0x1a1a1a'}@0.8`,
      );

      // Build drawtext filter for lower-third
      const titleY = metadata.height - 100;
      const subtitleY = metadata.height - 60;

      let filter = `drawtext=${await this.getTextSource(config.title, tempDir)}:x=50:y=${titleY}:fontsize=32:fontcolor=white:box=1:boxcolor=${boxColor}:boxborderw=10:enable='between(t,${startTime},${endTime})'`;

      if (config.subtitle) {
        filter += `,drawtext=${await this.getTextSource(config.subtitle, tempDir)}:x=50:y=${subtitleY}:fontsize=20:fontcolor=white@0.9:enable='between(t,${startTime},${endTime})'`;
      }

      const args = [
        '-y',
        '-i',
        inputPath,
        '-vf',
        filter,
        '-c:a',
        'copy',
        ...this.faststartArgs(outputPath, options.faststart),
        outputPath,
      ];

      await this.runFFmpeg(args);
      return await readFile(outputPath);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  /**
   * Compose video with overlays and audio
   */
  async compose(options: ComposeOptions): Promise<Buffer> {
    const format = options.outputFormat ?? 'mp4';
    return this.toBuffer(format, async (outputPath, tempDir) => {
      let currentVideo = await this.getInputPath(
        options.baseVideo,
        'mp4',
        tempDir,
      );

      // Intermediates skip faststart; only the final output needs it
      const noFaststart = { faststart: false };

      // Apply overlays sequentially
      if (options.overlays) {
        for (const overlay of options.overlays) {
          const tempOutput = join(
            tempDir,
            `overlay_${crypto.randomUUID()}.mp4`,
          );
          await this.addOverlayFile(
            currentVideo,
            overlay,
            tempOutput,
            noFaststart,
          );
          currentVideo = tempOutput;
        }
      }

      // Mix audio if provided
      if (options.audio) {
        const audioPath = await this.getInputPath(
          options.audio,
          'mp3',
          tempDir,
        );
        const tempOutput = join(tempDir, `audio_${crypto.randomUUID()}.mp4`);
        await this.mixAudioFile(
          currentVideo,
          audioPath,
          tempOutput,
          noFaststart,
        );
        currentVideo = tempOutput;
      }

      // Final transcode to target format/quality
      const args = ['-y', '-i', currentVideo];

      // Scale if dimensions specified
      if (options.width || options.height) {
        const w = options.width ?? -1;
        const h = options.height ?? -1;
        args.push('-vf', `scale=${w}:${h}`);
      }

      // FPS
      if (options.fps) {
        args.push('-r', options.fps.toString());
      }

      // Quality
      const quality = options.quality ?? 23;
      args.push('-crf', quality.toString());
      args.push('-preset', 'medium');
      args.push('-c:a', 'aac', '-b:a', '128k');
      args.push(...this.faststartArgs(outputPath, options.faststart, format));

      await this.runFFmpegToFile(args, outputPath);
    });
  }

  /**
   * Concatenate multiple videos
   */
  async concatenate(
    videos: Array<Buffer | string>,
    options: OutputOptions = {},
  ): Promise<Buffer> {
    return this.toBuffer('mp4', async (outputPath, tempDir) => {
      const videoPaths: string[] = [];
      for (const video of videos) {
        videoPaths.push(await this.getInputPath(video, 'mp4', tempDir));
      }
      await this.concatenateFiles(videoPaths, outputPath, options);
    });
  }

  /**
   * Concatenate video files (stream copy) into `outputPath` without loading
   * them into memory.
   *
   * @returns `outputPath`
   */
  async concatenateFiles(
    inputPaths: string[],
    outputPath: string,
    options: OutputOptions = {},
  ): Promise<string> {
    if (inputPaths.length === 0) {
      throw new ValidationError('concatenateFiles requires at least one input');
    }
    await this.assertDistinctPaths(inputPaths, outputPath);

    const tempDir = this.createTempDir();
    try {
      const listPath = join(tempDir, 'concat.txt');
      const listContent = inputPaths
        .map((p) => `file '${resolve(p).replace(/'/g, "'\\''")}'`)
        .join('\n');
      writeFileSync(listPath, listContent);

      const args = [
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        listPath,
        '-c',
        'copy',
        ...this.faststartArgs(outputPath, options.faststart),
      ];

      return await this.runFFmpegToFile(args, outputPath);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  /**
   * Mix audio into video
   */
  async mixAudio(
    video: Buffer | string,
    audio: Buffer | string,
    options: AudioMixOptions = {},
  ): Promise<Buffer> {
    return this.toBuffer('mp4', async (outputPath, tempDir) => {
      const videoPath = await this.getInputPath(video, 'mp4', tempDir);
      const audioPath = await this.getInputPath(audio, 'mp3', tempDir);
      await this.mixAudioFile(videoPath, audioPath, outputPath, options);
    });
  }

  /**
   * Mix audio into a video file, writing to `outputPath` without loading the
   * video into memory.
   *
   * @returns `outputPath`
   */
  async mixAudioFile(
    videoPath: string,
    audioPath: string,
    outputPath: string,
    options: AudioMixOptions = {},
  ): Promise<string> {
    await this.assertDistinctPaths([videoPath, audioPath], outputPath);

    const mode = options.mode ?? 'replace';
    const args = ['-y', '-i', videoPath, '-i', audioPath];

    if (mode === 'replace') {
      // Replace audio entirely
      args.push('-map', '0:v', '-map', '1:a');

      // Apply volume
      if (options.newVolume !== undefined && options.newVolume !== 1) {
        args.push('-af', `volume=${options.newVolume}`);
      }

      // Apply fades
      if (options.fadeIn || options.fadeOut) {
        const fadeFilters: string[] = [];
        if (options.fadeIn) {
          fadeFilters.push(`afade=t=in:d=${options.fadeIn}`);
        }
        if (options.fadeOut) {
          fadeFilters.push(`afade=t=out:d=${options.fadeOut}`);
        }
        args.push('-af', fadeFilters.join(','));
      }
    } else {
      // Mix audio streams
      const origVol = options.originalVolume ?? 0.5;
      const newVol = options.newVolume ?? 1;
      args.push(
        '-filter_complex',
        `[0:a]volume=${origVol}[a0];[1:a]volume=${newVol}[a1];[a0][a1]amix=inputs=2:duration=first[a]`,
        '-map',
        '0:v',
        '-map',
        '[a]',
      );
    }

    if (options.sampleRate) args.push('-ar', options.sampleRate.toString());
    if (options.channels) args.push('-ac', options.channels.toString());

    args.push(
      '-c:v',
      'copy',
      '-shortest',
      ...this.faststartArgs(outputPath, options.faststart),
    );

    return this.runFFmpegToFile(args, outputPath);
  }

  /**
   * Mux a video file with a separately supplied audio file, writing to
   * `outputPath`.
   *
   * Unlike `mixAudioFile`, stream mapping, codecs and duration rules are
   * explicit: the video is copied unless `options.video` gives codec options,
   * the audio uses `options.audio`, and the output ends at the longest stream
   * unless `shortest` or `maxDuration` is set.
   *
   * @returns `outputPath`
   */
  async muxAudioFile(
    videoPath: string,
    audioPath: string,
    outputPath: string,
    options: MuxAudioOptions = {},
  ): Promise<string> {
    await this.assertDistinctPaths([videoPath, audioPath], outputPath);
    const streamSelector = /^\d+:[va]:\d+$/;
    const videoStream = options.videoStream ?? '0:v:0';
    const audioStream = options.audioStream ?? '1:a:0';
    for (const selector of [videoStream, audioStream]) {
      if (!streamSelector.test(selector)) {
        throw new ValidationError(
          `invalid stream selector '${selector}'; expected e.g. '0:v:0'`,
        );
      }
    }
    this.assertMaxDuration(options.maxDuration);

    const args = [
      '-y',
      '-i',
      videoPath,
      '-i',
      audioPath,
      '-map',
      videoStream,
      '-map',
      audioStream,
    ];
    if (options.video && options.video !== 'copy') {
      args.push(
        ...this.getVideoCodecArgs(options.video),
        ...this.getVideoFilterArgs(options.video),
      );
    } else {
      args.push('-c:v', 'copy');
    }
    if (options.audio) args.push(...this.getAudioCodecArgs(options.audio));
    if (options.shortest) args.push('-shortest');
    if (options.maxDuration !== undefined) {
      args.push('-t', options.maxDuration.toString());
    }
    args.push(...this.faststartArgs(outputPath, options.faststart));

    return this.runFFmpegToFile(args, outputPath);
  }

  private assertMaxDuration(maxDuration: number | undefined): void {
    if (
      maxDuration !== undefined &&
      !(Number.isFinite(maxDuration) && maxDuration > 0)
    ) {
      throw new ValidationError('maxDuration must be a positive number');
    }
  }

  /**
   * Convert animated WEBP to MP4
   *
   * Uses sharp to extract frames from animated WEBP (which ffmpeg can't decode
   * natively), then assembles them into an MP4 using ffmpeg.
   */
  async convertWebpToMp4(
    webp: Buffer,
    options: WebpConvertOptions = {},
  ): Promise<Buffer> {
    return this.toBuffer('mp4', async (outputPath) => {
      await this.convertAnimatedWebpToMp4File(webp, outputPath, options);
    });
  }

  /**
   * Convert an animated WEBP (buffer or file path) to an MP4 file at
   * `outputPath` without reading the encoded video back into memory.
   *
   * Set `options.startFrame` to drop leading frames before encoding.
   *
   * @returns `outputPath`
   */
  async convertAnimatedWebpToMp4File(
    webp: Buffer | string,
    outputPath: string,
    options: WebpConvertOptions = {},
  ): Promise<string> {
    return this.convertAnimatedWebpWindowsToMp4File(
      [{ webp, startFrame: options.startFrame }],
      outputPath,
      options,
    );
  }

  /**
   * Convert several animated WEBP windows into one continuous MP4 file at
   * `outputPath`. Each window may drop its own leading frames (for example
   * frames a generator re-renders from the previous window), so the overlap
   * removal is frame-exact. `options.startFrame` is ignored; use
   * `WebpWindow.startFrame`.
   *
   * @returns `outputPath`
   */
  async convertAnimatedWebpWindowsToMp4File(
    windows: WebpWindow[],
    outputPath: string,
    options: WebpConvertOptions = {},
  ): Promise<string> {
    if (windows.length === 0) {
      throw new ValidationError('at least one WEBP window is required');
    }
    const fps = options.fps ?? 16;
    for (const window of windows) {
      const startFrame = window.startFrame ?? 0;
      if (!Number.isInteger(startFrame) || startFrame < 0) {
        throw new ValidationError('startFrame must be a non-negative integer');
      }
    }
    const inputs = windows.flatMap((w) =>
      typeof w.webp === 'string' ? [w.webp] : [],
    );
    if (options.audio) inputs.push(options.audio.path);
    await this.assertDistinctPaths(inputs, outputPath);
    this.assertMaxDuration(options.audio?.maxDuration);
    const tempDir = this.createTempDir();

    try {
      const frameCounts: number[] = [];
      for (const window of windows) {
        const metadata = await sharp(window.webp, {
          animated: true,
          pages: -1,
        }).metadata();
        const frameCount = metadata.pages ?? 1;
        const startFrame = window.startFrame ?? 0;
        if (startFrame >= frameCount) {
          throw new ValidationError(
            `startFrame ${startFrame} is out of range for ${frameCount} frame(s)`,
          );
        }
        frameCounts.push(frameCount);
      }
      const total = windows.reduce(
        (sum, w, i) => sum + frameCounts[i] - (w.startFrame ?? 0),
        0,
      );
      const pad = Math.max(4, String(total).length);

      this.logger.debug('Extracting WEBP frames', {
        windows: windows.length,
        total,
      });

      // Extract each frame as PNG using sharp's page option
      let number = 1;
      for (const [w, window] of windows.entries()) {
        for (let i = window.startFrame ?? 0; i < frameCounts[w]; i++) {
          const frame = await sharp(window.webp, { page: i, pages: 1 })
            .png()
            .toBuffer();
          await writeFile(
            join(tempDir, `frame_${String(number).padStart(pad, '0')}.png`),
            frame,
          );
          number += 1;
        }
      }

      // Assemble frames into MP4 with ffmpeg
      const args = [
        '-y',
        '-framerate',
        fps.toString(),
        '-start_number',
        '1',
        '-i',
        join(tempDir, `frame_%0${pad}d.png`),
      ];
      if (options.audio) args.push('-i', options.audio.path);
      if (options.audio) {
        args.push('-map', '0:v:0', '-map', '1:a:0');
      }

      // Video codec
      if (options.video) {
        args.push(
          ...this.getVideoFilterArgs(options.video, undefined, undefined, true),
          ...this.getVideoCodecArgs(options.video),
        );
      } else {
        args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p');
      }

      if (options.outputFps !== undefined) {
        args.push('-r', options.outputFps.toString());
      }
      if (options.audio) {
        if (options.audio.codec) {
          args.push(...this.getAudioCodecArgs(options.audio.codec));
        }
        if (options.audio.shortest) args.push('-shortest');
        if (options.audio.maxDuration !== undefined) {
          args.push('-t', options.audio.maxDuration.toString());
        }
      }

      args.push(
        '-f',
        'mp4',
        ...this.faststartArgs(outputPath, options.faststart, 'mp4'),
      );

      return await this.runFFmpegToFile(args, outputPath);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  /**
   * Get overlay position as FFmpeg expression
   */
  private getOverlayPosition(position: OverlayConfig['position']): {
    x: string;
    y: string;
  } {
    const padding = filterNumber(position.padding ?? 20, 'position.padding');

    let x: string;
    let y: string;

    if (typeof position.x === 'number') {
      x = position.x.toString();
    } else {
      switch (position.x) {
        case 'left':
          x = padding.toString();
          break;
        case 'center':
          x = '(W-w)/2';
          break;
        case 'right':
          x = `W-w-${padding}`;
          break;
      }
    }

    if (typeof position.y === 'number') {
      y = position.y.toString();
    } else {
      switch (position.y) {
        case 'top':
          y = padding.toString();
          break;
        case 'center':
          y = '(H-h)/2';
          break;
        case 'bottom':
          y = `H-h-${padding}`;
          break;
      }
    }

    return { x, y };
  }

  /**
   * Get FFmpeg enable expression for time-based visibility
   */
  private getEnableExpression(startTime?: number, endTime?: number): string {
    if (startTime !== undefined && endTime !== undefined) {
      return `between(t,${filterNumber(startTime, 'startTime')},${filterNumber(endTime, 'endTime')})`;
    }
    if (startTime !== undefined) {
      return `gte(t,${filterNumber(startTime, 'startTime')})`;
    }
    if (endTime !== undefined) {
      return `lte(t,${filterNumber(endTime, 'endTime')})`;
    }
    return '1';
  }

  /**
   * Write overlay text to a file and return the drawtext options that render
   * it verbatim, apart from line breaks at either end. The text itself never becomes part of the filter string.
   */
  private async getTextSource(
    text: Buffer | string,
    tempDir: string,
  ): Promise<string> {
    const content = trimOuterLineBreaks(text.toString());
    // Older FFmpeg releases reject an empty text file
    if (content === '') return "text=''";
    const textPath = await this.saveToTemp(
      Buffer.from(content, 'utf8'),
      'txt',
      tempDir,
    );
    return `textfile=${escapeFilterValue(textPath)}:expansion=none`;
  }
}
