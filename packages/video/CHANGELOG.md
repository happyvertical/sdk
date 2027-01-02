# @happyvertical/video

## 0.129.0

### Patch Changes

- @happyvertical/images@0.129.0
- @happyvertical/logger@0.129.0
- @happyvertical/utils@0.129.0

## 0.128.0

### Patch Changes

- @happyvertical/images@0.128.0
- @happyvertical/logger@0.128.0
- @happyvertical/utils@0.128.0

## 0.127.1

### Patch Changes

- @happyvertical/images@0.127.1
- @happyvertical/logger@0.127.1
- @happyvertical/utils@0.127.1

## 0.127.0

### Patch Changes

- @happyvertical/images@0.127.0
- @happyvertical/logger@0.127.0
- @happyvertical/utils@0.127.0

## 0.126.8

### Patch Changes

- SDK 0.126.7 was published to the registry but its repository release never completed. Supersede that reserved version with a fresh fixed-family release, retaining all pending changes. Preserve the SQLite open-transaction scaling and custody signature validation repairs. Recovery evidence: https://github.com/happyvertical/sdk/actions/runs/52768584535.
- Updated dependencies
  - @happyvertical/images@0.126.8
  - @happyvertical/logger@0.126.8
  - @happyvertical/utils@0.126.8

## 0.126.7

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.126.7
  - @happyvertical/logger@0.126.7
  - @happyvertical/images@0.126.7

## 0.126.6

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.126.6
  - @happyvertical/logger@0.126.6
  - @happyvertical/images@0.126.6

## 0.126.5

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.126.5
  - @happyvertical/logger@0.126.5
  - @happyvertical/images@0.126.5

## 0.126.4

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.126.4
  - @happyvertical/logger@0.126.4
  - @happyvertical/images@0.126.4

## 0.126.3

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.126.3
  - @happyvertical/logger@0.126.3
  - @happyvertical/images@0.126.3

## 0.126.2

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.126.2
  - @happyvertical/logger@0.126.2
  - @happyvertical/images@0.126.2

## 0.126.1

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.126.1
  - @happyvertical/logger@0.126.1
  - @happyvertical/images@0.126.1

## 0.126.0

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.126.0
  - @happyvertical/logger@0.126.0
  - @happyvertical/images@0.126.0

## 0.125.0

### Patch Changes

- @happyvertical/images@0.125.0
- @happyvertical/logger@0.125.0
- @happyvertical/utils@0.125.0

## 0.124.6

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.124.6
  - @happyvertical/logger@0.124.6
  - @happyvertical/images@0.124.6

## 0.124.5

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.124.5
  - @happyvertical/logger@0.124.5
  - @happyvertical/images@0.124.5

## 0.124.4

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.124.4
  - @happyvertical/logger@0.124.4
  - @happyvertical/images@0.124.4

## 0.124.3

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.124.3
  - @happyvertical/logger@0.124.3
  - @happyvertical/images@0.124.3

## 0.124.2

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.124.2
  - @happyvertical/logger@0.124.2
  - @happyvertical/images@0.124.2

## 0.124.1

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.124.1
  - @happyvertical/logger@0.124.1
  - @happyvertical/images@0.124.1

## 0.124.0

### Patch Changes

- @happyvertical/images@0.124.0
- @happyvertical/logger@0.124.0
- @happyvertical/utils@0.124.0

## 0.123.0

### Patch Changes

- @happyvertical/images@0.123.0
- @happyvertical/logger@0.123.0
- @happyvertical/utils@0.123.0

## 0.122.1

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.122.1
  - @happyvertical/logger@0.122.1
  - @happyvertical/images@0.122.1

## 0.122.0

### Minor Changes

- 5fe403b: Fix colour tagging of RGB frames on the animated WebP path: when `colorspace` or `colorRange` is requested, frames are now converted with the matching swscale matrix and range before tagging, instead of only being relabelled (on ffmpeg 5.1 a `pc` range tag was written on limited-range pixels). Add `muxAudioFile`, `convertAnimatedWebpWindowsToMp4File`, `WebpConvertOptions.audio` / `outputFps`, `VideoCodecOptions.threads` and `AudioCodecOptions` codec `'copy'`. Existing defaults and argument lists are unchanged.

### Patch Changes

- @happyvertical/images@0.122.0
- @happyvertical/logger@0.122.0
- @happyvertical/utils@0.122.0

## 0.121.0

### Patch Changes

- @happyvertical/images@0.121.0
- @happyvertical/logger@0.121.0
- @happyvertical/utils@0.121.0

## 0.120.1

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.120.1
  - @happyvertical/logger@0.120.1
  - @happyvertical/images@0.120.1

## 0.120.0

### Minor Changes

- 0b8b2a5: Add MP4 `+faststart` output, extended H.264/color/rate-control options, and file-path FFmpeg I/O.

  **Behaviour change:** mp4, m4v and mov outputs from `transcode`, `mixAudio`, `addOverlay`, `addLowerThird`, `concatenate`, `compose` and `convertWebpToMp4` now include `-movflags +faststart` (moov atom before mdat) by default. Pass `faststart: false` to keep the previous layout.

  - `VideoCodecOptions`: `profile`, `level`, `gopSize`, `keyintMin`, `scThreshold`, `maxrate`, `bufsize`, `scaleFlags`, `colorPrimaries`, `colorTrc`, `colorspace`, `colorRange`.
  - `AudioMixOptions`: `sampleRate`, `channels`.
  - New file-path methods `transcodeFile`, `mixAudioFile`, `addOverlayFile`, `concatenateFiles` and `convertAnimatedWebpToMp4File` that read and write paths directly; Buffer methods keep their signatures and wrap them.
  - `WebpConvertOptions.startFrame` drops leading frames before encoding.

### Patch Changes

- @happyvertical/images@0.120.0
- @happyvertical/logger@0.120.0
- @happyvertical/utils@0.120.0

## 0.119.0

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.119.0
  - @happyvertical/logger@0.119.0
  - @happyvertical/images@0.119.0

## 0.118.0

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.118.0
  - @happyvertical/logger@0.118.0
  - @happyvertical/images@0.118.0

## 0.117.0

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.117.0
  - @happyvertical/logger@0.117.0
  - @happyvertical/images@0.117.0

## 0.116.8

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.116.8
  - @happyvertical/logger@0.116.8
  - @happyvertical/images@0.116.8

## 0.116.7

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.116.7
  - @happyvertical/logger@0.116.7
  - @happyvertical/images@0.116.7

## 0.116.6

### Patch Changes

- @happyvertical/images@0.116.6
- @happyvertical/logger@0.116.6
- @happyvertical/utils@0.116.6

## 0.116.5

### Patch Changes

- @happyvertical/images@0.116.5
- @happyvertical/logger@0.116.5
- @happyvertical/utils@0.116.5

## 0.116.4

### Patch Changes

- @happyvertical/images@0.116.4
- @happyvertical/logger@0.116.4
- @happyvertical/utils@0.116.4

## 0.116.3

### Patch Changes

- @happyvertical/images@0.116.3
- @happyvertical/logger@0.116.3
- @happyvertical/utils@0.116.3

## 0.116.2

### Patch Changes

- @happyvertical/images@0.116.2
- @happyvertical/logger@0.116.2
- @happyvertical/utils@0.116.2

## 0.116.1

### Patch Changes

- @happyvertical/images@0.116.1
- @happyvertical/logger@0.116.1
- @happyvertical/utils@0.116.1

## 0.116.0

### Patch Changes

- @happyvertical/images@0.116.0
- @happyvertical/logger@0.116.0
- @happyvertical/utils@0.116.0

## 0.115.1

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.115.1
  - @happyvertical/logger@0.115.1
  - @happyvertical/images@0.115.1

## 0.115.0

### Patch Changes

- @happyvertical/images@0.115.0
- @happyvertical/logger@0.115.0
- @happyvertical/utils@0.115.0

## 0.114.1

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.114.1
  - @happyvertical/logger@0.114.1
  - @happyvertical/images@0.114.1

## 0.114.0

### Patch Changes

- @happyvertical/images@0.114.0
- @happyvertical/logger@0.114.0
- @happyvertical/utils@0.114.0

## 0.113.1

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.113.1
  - @happyvertical/logger@0.113.1
  - @happyvertical/images@0.113.1

## 0.113.0

### Patch Changes

- @happyvertical/images@0.113.0
- @happyvertical/logger@0.113.0
- @happyvertical/utils@0.113.0

## 0.112.3

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.112.3
  - @happyvertical/logger@0.112.3
  - @happyvertical/images@0.112.3

## 0.112.2

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.112.2
  - @happyvertical/logger@0.112.2
  - @happyvertical/images@0.112.2

## 0.112.1

### Patch Changes

- SDK 0.112.0 was published to the registry but its repository release never completed. Supersede that reserved version with a fresh fixed-family release, retaining all pending changes. Preserve atomic conditional file create and the vault output-storage isolation fix. Recovery evidence: https://github.com/happyvertical/sdk/actions/runs/43118715535.
- Updated dependencies
  - @happyvertical/images@0.112.1
  - @happyvertical/logger@0.112.1
  - @happyvertical/utils@0.112.1

## 0.112.0

### Patch Changes

- @happyvertical/images@0.112.0
- @happyvertical/logger@0.112.0
- @happyvertical/utils@0.112.0

## 0.111.11

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.111.11
  - @happyvertical/logger@0.111.11
  - @happyvertical/images@0.111.11

## 0.111.10

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.111.10
  - @happyvertical/logger@0.111.10
  - @happyvertical/images@0.111.10

## 0.111.9

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.111.9
  - @happyvertical/logger@0.111.9
  - @happyvertical/images@0.111.9

## 0.111.8

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.111.8
  - @happyvertical/logger@0.111.8
  - @happyvertical/images@0.111.8

## 0.111.7

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.111.7
  - @happyvertical/logger@0.111.7
  - @happyvertical/images@0.111.7

## 0.111.6

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.111.6
  - @happyvertical/logger@0.111.6
  - @happyvertical/images@0.111.6

## 0.111.5

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.111.5
  - @happyvertical/logger@0.111.5
  - @happyvertical/images@0.111.5

## 0.111.4

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.111.4
  - @happyvertical/logger@0.111.4
  - @happyvertical/images@0.111.4

## 0.111.3

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.111.3
  - @happyvertical/logger@0.111.3
  - @happyvertical/images@0.111.3

## 0.111.2

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.111.2
  - @happyvertical/logger@0.111.2
  - @happyvertical/images@0.111.2

## 0.111.1

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.111.1
  - @happyvertical/logger@0.111.1
  - @happyvertical/images@0.111.1

## 0.111.0

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.111.0
  - @happyvertical/logger@0.111.0
  - @happyvertical/images@0.111.0

## 0.110.1

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.110.1
  - @happyvertical/logger@0.110.1
  - @happyvertical/images@0.110.1

## 0.110.0

### Patch Changes

- @happyvertical/images@0.110.0
- @happyvertical/logger@0.110.0
- @happyvertical/utils@0.110.0

## 0.109.0

### Patch Changes

- @happyvertical/images@0.109.0
- @happyvertical/logger@0.109.0
- @happyvertical/utils@0.109.0

## 0.108.0

### Patch Changes

- @happyvertical/images@0.108.0
- @happyvertical/logger@0.108.0
- @happyvertical/utils@0.108.0

## 0.107.0

### Patch Changes

- @happyvertical/images@0.107.0
- @happyvertical/logger@0.107.0
- @happyvertical/utils@0.107.0

## 0.106.1

### Patch Changes

- @happyvertical/images@0.106.1
- @happyvertical/logger@0.106.1
- @happyvertical/utils@0.106.1

## 0.106.0

### Patch Changes

- @happyvertical/images@0.106.0
- @happyvertical/logger@0.106.0
- @happyvertical/utils@0.106.0

## 0.105.12

### Patch Changes

- @happyvertical/images@0.105.12
- @happyvertical/logger@0.105.12
- @happyvertical/utils@0.105.12

## 0.105.11

### Patch Changes

- @happyvertical/images@0.105.11
- @happyvertical/logger@0.105.11
- @happyvertical/utils@0.105.11

## 0.105.10

### Patch Changes

- @happyvertical/images@0.105.10
- @happyvertical/logger@0.105.10
- @happyvertical/utils@0.105.10

## 0.105.9

### Patch Changes

- @happyvertical/images@0.105.9
- @happyvertical/logger@0.105.9
- @happyvertical/utils@0.105.9

## 0.105.8

### Patch Changes

- @happyvertical/images@0.105.8
- @happyvertical/logger@0.105.8
- @happyvertical/utils@0.105.8

## 0.105.7

### Patch Changes

- @happyvertical/images@0.105.7
- @happyvertical/logger@0.105.7
- @happyvertical/utils@0.105.7

## 0.105.6

### Patch Changes

- @happyvertical/images@0.105.6
- @happyvertical/logger@0.105.6
- @happyvertical/utils@0.105.6

## 0.105.5

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.105.5
  - @happyvertical/logger@0.105.5
  - @happyvertical/images@0.105.5

## 0.105.4

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.105.4
  - @happyvertical/logger@0.105.4
  - @happyvertical/images@0.105.4

## 0.105.3

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.105.3
  - @happyvertical/logger@0.105.3
  - @happyvertical/images@0.105.3

## 0.105.2

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.105.2
  - @happyvertical/logger@0.105.2
  - @happyvertical/images@0.105.2

## 0.105.1

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.105.1
  - @happyvertical/logger@0.105.1
  - @happyvertical/images@0.105.1

## 0.105.0

### Patch Changes

- @happyvertical/images@0.105.0
- @happyvertical/logger@0.105.0
- @happyvertical/utils@0.105.0

## 0.104.1

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.104.1
  - @happyvertical/logger@0.104.1
  - @happyvertical/images@0.104.1

## 0.104.0

### Patch Changes

- @happyvertical/images@0.104.0
- @happyvertical/logger@0.104.0
- @happyvertical/utils@0.104.0

## 0.103.7

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.103.7
  - @happyvertical/logger@0.103.7
  - @happyvertical/images@0.103.7

## 0.103.6

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.103.6
  - @happyvertical/logger@0.103.6
  - @happyvertical/images@0.103.6

## 0.103.5

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.103.5
  - @happyvertical/logger@0.103.5
  - @happyvertical/images@0.103.5

## 0.103.4

### Patch Changes

- SDK 0.103.3 was published to the registry but its repository release never completed. Supersede that reserved version with a fresh fixed-family release, retaining all pending changes. Preserve the ChatGPT plan provider and empty Matomo daily-row repair. Recovery evidence: https://github.com/happyvertical/sdk/actions/runs/38118252085.
- Updated dependencies
  - @happyvertical/images@0.103.4
  - @happyvertical/logger@0.103.4
  - @happyvertical/utils@0.103.4

## 0.103.3

### Patch Changes

- @happyvertical/images@0.103.3
- @happyvertical/logger@0.103.3
- @happyvertical/utils@0.103.3

## 0.103.2

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.103.2
  - @happyvertical/logger@0.103.2
  - @happyvertical/images@0.103.2

## 0.103.1

### Patch Changes

- SDK 0.103.0 was published to the registry but its repository release never completed. Supersede that reserved version with a fresh fixed-family release, retaining all pending changes. Preserve the DuckDB upsert conflict-key repair for referenced parent rows. Recovery evidence: https://github.com/happyvertical/sdk/actions/runs/37977913268.
- Updated dependencies
  - @happyvertical/images@0.103.1
  - @happyvertical/logger@0.103.1
  - @happyvertical/utils@0.103.1

## 0.103.0

### Patch Changes

- @happyvertical/images@0.103.0
- @happyvertical/logger@0.103.0
- @happyvertical/utils@0.103.0

## 0.102.7

### Patch Changes

- @happyvertical/images@0.102.7
- @happyvertical/logger@0.102.7
- @happyvertical/utils@0.102.7

## 0.102.6

### Patch Changes

- @happyvertical/images@0.102.6
- @happyvertical/logger@0.102.6
- @happyvertical/utils@0.102.6

## 0.102.5

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.102.5
  - @happyvertical/logger@0.102.5
  - @happyvertical/images@0.102.5

## 0.102.4

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.102.4
  - @happyvertical/logger@0.102.4
  - @happyvertical/images@0.102.4

## 0.102.3

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.102.3
  - @happyvertical/logger@0.102.3
  - @happyvertical/images@0.102.3

## 0.102.2

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.102.2
  - @happyvertical/logger@0.102.2
  - @happyvertical/images@0.102.2

## 0.102.1

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.102.1
  - @happyvertical/logger@0.102.1
  - @happyvertical/images@0.102.1

## 0.102.0

### Patch Changes

- @happyvertical/images@0.102.0
- @happyvertical/logger@0.102.0
- @happyvertical/utils@0.102.0

## 0.101.3

### Patch Changes

- SDK 0.101.2 was published to the registry but its repository release never completed. Supersede that reserved version with a fresh fixed-family release, retaining all pending changes. Recovery evidence: https://github.com/happyvertical/sdk/actions/runs/37264164839.
- Updated dependencies
  - @happyvertical/images@0.101.3
  - @happyvertical/logger@0.101.3
  - @happyvertical/utils@0.101.3

## 0.101.2

### Patch Changes

- @happyvertical/images@0.101.2
- @happyvertical/logger@0.101.2
- @happyvertical/utils@0.101.2

## 0.101.1

### Patch Changes

- SDK 0.101.0 was partially published and never completed. Supersede that reserved version with a fresh fixed-family release, retaining all pending changes. Recovery evidence: https://github.com/happyvertical/sdk/actions/runs/37237977423.
- Updated dependencies
  - @happyvertical/images@0.101.1
  - @happyvertical/logger@0.101.1
  - @happyvertical/utils@0.101.1

## 0.101.0

### Patch Changes

- @happyvertical/images@0.101.0
- @happyvertical/logger@0.101.0
- @happyvertical/utils@0.101.0

## 0.100.3

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.100.3
  - @happyvertical/logger@0.100.3
  - @happyvertical/images@0.100.3

## 0.100.2

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.100.2
  - @happyvertical/logger@0.100.2
  - @happyvertical/images@0.100.2

## 0.100.1

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.100.1
  - @happyvertical/logger@0.100.1
  - @happyvertical/images@0.100.1

## 0.100.0

### Patch Changes

- @happyvertical/images@0.100.0
- @happyvertical/logger@0.100.0
- @happyvertical/utils@0.100.0

## 0.99.1

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.99.1
  - @happyvertical/logger@0.99.1
  - @happyvertical/images@0.99.1

## 0.99.0

### Patch Changes

- @happyvertical/images@0.99.0
- @happyvertical/logger@0.99.0
- @happyvertical/utils@0.99.0

## 0.98.0

### Patch Changes

- @happyvertical/images@0.98.0
- @happyvertical/logger@0.98.0
- @happyvertical/utils@0.98.0

## 0.96.1

### Patch Changes

- @happyvertical/images@0.96.1
- @happyvertical/logger@0.96.1
- @happyvertical/utils@0.96.1

## 0.96.0

### Patch Changes

- @happyvertical/images@0.96.0
- @happyvertical/logger@0.96.0
- @happyvertical/utils@0.96.0

## 0.95.0

### Patch Changes

- @happyvertical/images@0.95.0
- @happyvertical/logger@0.95.0
- @happyvertical/utils@0.95.0

## 0.94.1

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.94.1
  - @happyvertical/logger@0.94.1
  - @happyvertical/images@0.94.1

## 0.94.0

### Patch Changes

- @happyvertical/images@0.94.0
- @happyvertical/logger@0.94.0
- @happyvertical/utils@0.94.0

## 0.93.0

### Patch Changes

- @happyvertical/images@0.93.0
- @happyvertical/logger@0.93.0
- @happyvertical/utils@0.93.0

## 0.92.0

### Patch Changes

- @happyvertical/images@0.92.0
- @happyvertical/logger@0.92.0
- @happyvertical/utils@0.92.0

## 0.91.0

### Patch Changes

- @happyvertical/images@0.91.0
- @happyvertical/logger@0.91.0
- @happyvertical/utils@0.91.0

## 0.90.0

### Patch Changes

- @happyvertical/images@0.90.0
- @happyvertical/logger@0.90.0
- @happyvertical/utils@0.90.0

## 0.89.12

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.89.12
  - @happyvertical/logger@0.89.12
  - @happyvertical/images@0.89.12

## 0.89.11

### Patch Changes

- @happyvertical/images@0.89.11
- @happyvertical/logger@0.89.11
- @happyvertical/utils@0.89.11

## 0.89.10

### Patch Changes

- Updated dependencies [7bb953e]
  - @happyvertical/utils@0.89.10
  - @happyvertical/logger@0.89.10
  - @happyvertical/images@0.89.10

## 0.89.9

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.89.9
  - @happyvertical/logger@0.89.9
  - @happyvertical/images@0.89.9

## 0.89.8

### Patch Changes

- @happyvertical/images@0.89.8
- @happyvertical/logger@0.89.8
- @happyvertical/utils@0.89.8

## 0.89.7

### Patch Changes

- @happyvertical/images@0.89.7
- @happyvertical/logger@0.89.7
- @happyvertical/utils@0.89.7

## 0.89.6

### Patch Changes

- @happyvertical/images@0.89.6
- @happyvertical/logger@0.89.6
- @happyvertical/utils@0.89.6

## 0.89.5

### Patch Changes

- @happyvertical/images@0.89.5
- @happyvertical/logger@0.89.5
- @happyvertical/utils@0.89.5

## 0.89.4

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.89.4
  - @happyvertical/logger@0.89.4
  - @happyvertical/images@0.89.4

## 0.89.3

### Patch Changes

- @happyvertical/images@0.89.3
- @happyvertical/logger@0.89.3
- @happyvertical/utils@0.89.3

## 0.89.2

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.89.2
  - @happyvertical/logger@0.89.2
  - @happyvertical/images@0.89.2

## 0.89.1

### Patch Changes

- @happyvertical/images@0.89.1
- @happyvertical/logger@0.89.1
- @happyvertical/utils@0.89.1

## 0.89.0

### Patch Changes

- @happyvertical/images@0.89.0
- @happyvertical/logger@0.89.0
- @happyvertical/utils@0.89.0

## 0.88.2

### Patch Changes

- Updated dependencies [596e262]
  - @happyvertical/utils@0.88.2
  - @happyvertical/logger@0.88.2
  - @happyvertical/images@0.88.2

## 0.88.1

### Patch Changes

- @happyvertical/images@0.88.1
- @happyvertical/logger@0.88.1
- @happyvertical/utils@0.88.1

## 0.88.0

### Patch Changes

- @happyvertical/images@0.88.0
- @happyvertical/logger@0.88.0
- @happyvertical/utils@0.88.0

## 0.87.0

### Patch Changes

- @happyvertical/images@0.87.0
- @happyvertical/logger@0.87.0
- @happyvertical/utils@0.87.0

## 0.86.4

### Patch Changes

- Updated dependencies [7515331]
  - @happyvertical/logger@0.86.4
  - @happyvertical/utils@0.86.4
  - @happyvertical/images@0.86.4

## 0.86.3

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.86.3
  - @happyvertical/logger@0.86.3
  - @happyvertical/images@0.86.3

## 0.86.2

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.86.2
  - @happyvertical/logger@0.86.2
  - @happyvertical/images@0.86.2

## 0.86.1

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.86.1
  - @happyvertical/logger@0.86.1
  - @happyvertical/images@0.86.1

## 0.86.0

### Patch Changes

- @happyvertical/images@0.86.0
- @happyvertical/logger@0.86.0
- @happyvertical/utils@0.86.0

## 0.85.5

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.85.5
  - @happyvertical/logger@0.85.5
  - @happyvertical/images@0.85.5

## 0.85.4

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.85.4
  - @happyvertical/logger@0.85.4
  - @happyvertical/images@0.85.4

## 0.85.3

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.85.3
  - @happyvertical/logger@0.85.3
  - @happyvertical/images@0.85.3

## 0.85.2

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.85.2
  - @happyvertical/logger@0.85.2
  - @happyvertical/images@0.85.2

## 0.85.1

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.85.1
  - @happyvertical/logger@0.85.1
  - @happyvertical/images@0.85.1

## 0.85.0

### Patch Changes

- @happyvertical/images@0.85.0
- @happyvertical/logger@0.85.0
- @happyvertical/utils@0.85.0

## 0.84.0

### Patch Changes

- @happyvertical/images@0.84.0
- @happyvertical/logger@0.84.0
- @happyvertical/utils@0.84.0

## 0.83.0

### Patch Changes

- @happyvertical/images@0.83.0
- @happyvertical/logger@0.83.0
- @happyvertical/utils@0.83.0

## 0.82.0

### Patch Changes

- @happyvertical/images@0.82.0
- @happyvertical/logger@0.82.0
- @happyvertical/utils@0.82.0

## 0.81.0

### Patch Changes

- @happyvertical/images@0.81.0
- @happyvertical/logger@0.81.0
- @happyvertical/utils@0.81.0

## 0.80.6

### Patch Changes

- @happyvertical/images@0.80.6
- @happyvertical/logger@0.80.6
- @happyvertical/utils@0.80.6

## 0.80.5

### Patch Changes

- @happyvertical/images@0.80.5
- @happyvertical/logger@0.80.5
- @happyvertical/utils@0.80.5

## 0.80.4

### Patch Changes

- @happyvertical/images@0.80.4
- @happyvertical/logger@0.80.4
- @happyvertical/utils@0.80.4

## 0.80.3

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.80.3
  - @happyvertical/logger@0.80.3
  - @happyvertical/images@0.80.3

## 0.80.2

### Patch Changes

- @happyvertical/images@0.80.2
- @happyvertical/logger@0.80.2
- @happyvertical/utils@0.80.2

## 0.80.1

### Patch Changes

- 85cca70: Upgrade Video and Images validation to Sharp 0.35.3 and Jobs validation to BullMQ 5.80.4.
- Updated dependencies [85cca70]
  - @happyvertical/images@0.80.1
  - @happyvertical/logger@0.80.1
  - @happyvertical/utils@0.80.1

## 0.80.0

### Patch Changes

- @happyvertical/images@0.80.0
- @happyvertical/logger@0.80.0
- @happyvertical/utils@0.80.0

## 0.79.0

### Patch Changes

- @happyvertical/images@0.79.0
- @happyvertical/logger@0.79.0
- @happyvertical/utils@0.79.0

## 0.78.3

### Patch Changes

- @happyvertical/images@0.78.3
- @happyvertical/logger@0.78.3
- @happyvertical/utils@0.78.3

## 0.78.2

### Patch Changes

- @happyvertical/images@0.78.2
- @happyvertical/logger@0.78.2
- @happyvertical/utils@0.78.2

## 0.78.1

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.78.1
  - @happyvertical/logger@0.78.1
  - @happyvertical/images@0.78.1

## 0.78.0

### Patch Changes

- @happyvertical/images@0.78.0
- @happyvertical/logger@0.78.0
- @happyvertical/utils@0.78.0

## 0.77.0

### Patch Changes

- @happyvertical/images@0.77.0
- @happyvertical/logger@0.77.0
- @happyvertical/utils@0.77.0

## 0.76.2

### Patch Changes

- @happyvertical/images@0.76.2
- @happyvertical/logger@0.76.2
- @happyvertical/utils@0.76.2

## 0.76.1

### Patch Changes

- @happyvertical/images@0.76.1
- @happyvertical/logger@0.76.1
- @happyvertical/utils@0.76.1

## 0.76.0

### Patch Changes

- @happyvertical/images@0.76.0
- @happyvertical/logger@0.76.0
- @happyvertical/utils@0.76.0

## 0.75.0

### Patch Changes

- @happyvertical/images@0.75.0
- @happyvertical/logger@0.75.0
- @happyvertical/utils@0.75.0

## 0.74.11

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.74.11
  - @happyvertical/logger@0.74.11
  - @happyvertical/images@0.74.11

## 0.74.10

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.74.10
  - @happyvertical/logger@0.74.10
  - @happyvertical/images@0.74.10

## 0.74.9

### Patch Changes

- @happyvertical/images@0.74.9
- @happyvertical/logger@0.74.9
- @happyvertical/utils@0.74.9

## 0.74.8

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.74.8
  - @happyvertical/logger@0.74.8
  - @happyvertical/images@0.74.8

## 0.74.7

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.74.7
  - @happyvertical/logger@0.74.7
  - @happyvertical/images@0.74.7

## 0.74.6

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.74.6
  - @happyvertical/logger@0.74.6
  - @happyvertical/images@0.74.6

## 0.74.5

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.74.5
  - @happyvertical/logger@0.74.5
  - @happyvertical/images@0.74.5

## 0.74.4

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.74.4
  - @happyvertical/logger@0.74.4
  - @happyvertical/images@0.74.4

## 0.74.3

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.74.3
  - @happyvertical/logger@0.74.3
  - @happyvertical/images@0.74.3

## 0.74.2

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.74.2
  - @happyvertical/logger@0.74.2
  - @happyvertical/images@0.74.2

## 0.74.1

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.74.1
  - @happyvertical/logger@0.74.1
  - @happyvertical/images@0.74.1

## 0.74.0

### Patch Changes

- @happyvertical/images@0.74.0
- @happyvertical/logger@0.74.0
- @happyvertical/utils@0.74.0

## 0.73.4

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.73.4
  - @happyvertical/logger@0.73.4
  - @happyvertical/images@0.73.4

## 0.73.3

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.73.3
  - @happyvertical/logger@0.73.3
  - @happyvertical/images@0.73.3

## 0.73.2

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.73.2
  - @happyvertical/logger@0.73.2
  - @happyvertical/images@0.73.2

## 0.73.1

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.73.1
  - @happyvertical/logger@0.73.1
  - @happyvertical/images@0.73.1

## 0.73.0

### Patch Changes

- @happyvertical/logger@0.73.0
- @happyvertical/utils@0.73.0

## 0.72.3

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.72.3
  - @happyvertical/logger@0.72.3

## 0.72.2

### Patch Changes

- @happyvertical/logger@0.72.2
- @happyvertical/utils@0.72.2

## 0.72.1

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.72.1
  - @happyvertical/logger@0.72.1

## 0.72.0

### Patch Changes

- @happyvertical/logger@0.72.0
- @happyvertical/utils@0.72.0

## 0.71.34

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.34
  - @happyvertical/logger@0.71.34

## 0.71.33

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.33
  - @happyvertical/logger@0.71.33

## 0.71.32

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.32
  - @happyvertical/logger@0.71.32

## 0.71.31

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.31
  - @happyvertical/logger@0.71.31

## 0.71.30

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.30
  - @happyvertical/logger@0.71.30

## 0.71.29

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.29
  - @happyvertical/logger@0.71.29

## 0.71.28

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.28
  - @happyvertical/logger@0.71.28

## 0.71.27

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.27
  - @happyvertical/logger@0.71.27

## 0.71.26

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.26
  - @happyvertical/logger@0.71.26

## 0.71.25

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.25
  - @happyvertical/logger@0.71.25

## 0.71.24

### Patch Changes

- @happyvertical/logger@0.71.24
- @happyvertical/utils@0.71.24

## 0.71.23

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.23
  - @happyvertical/logger@0.71.23

## 0.71.22

### Patch Changes

- @happyvertical/logger@0.71.22
- @happyvertical/utils@0.71.22

## 0.71.20

### Patch Changes

- @happyvertical/logger@0.71.20
- @happyvertical/utils@0.71.20

## 0.71.19

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.19
  - @happyvertical/logger@0.71.19

## 0.71.18

### Patch Changes

- @happyvertical/logger@0.71.18
- @happyvertical/utils@0.71.18

## 0.71.17

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.17
  - @happyvertical/logger@0.71.17

## 0.71.16

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.16
  - @happyvertical/logger@0.71.16

## 0.71.15

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.15
  - @happyvertical/logger@0.71.15

## 0.71.14

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.14
  - @happyvertical/logger@0.71.14

## 0.71.13

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.13
  - @happyvertical/logger@0.71.13

## 0.71.12

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.12
  - @happyvertical/logger@0.71.12

## 0.71.11

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.11
  - @happyvertical/logger@0.71.11

## 0.71.10

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.10
  - @happyvertical/logger@0.71.10

## 0.71.9

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.9
  - @happyvertical/logger@0.71.9

## 0.71.8

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.8
  - @happyvertical/logger@0.71.8

## 0.71.7

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.7
  - @happyvertical/logger@0.71.7

## 0.71.6

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.6
  - @happyvertical/logger@0.71.6

## 0.71.5

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.5
  - @happyvertical/logger@0.71.5

## 0.71.4

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.4
  - @happyvertical/logger@0.71.4

## 0.71.3

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.3
  - @happyvertical/logger@0.71.3

## 0.71.2

### Patch Changes

- 8202b19: Add CLAUDE.md agentic instructions and fix stale scope references in package documentation
- Updated dependencies [8202b19]
  - @happyvertical/logger@0.71.2
  - @happyvertical/utils@0.71.2

## 0.71.1

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.71.1
  - @happyvertical/logger@0.71.1

## 0.71.0

### Patch Changes

- @happyvertical/logger@0.71.0
- @happyvertical/utils@0.71.0

## 0.70.7

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.70.7
  - @happyvertical/logger@0.70.7

## 0.70.6

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.70.6
  - @happyvertical/logger@0.70.6

## 0.70.5

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.70.5
  - @happyvertical/logger@0.70.5

## 0.70.4

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.70.4
  - @happyvertical/logger@0.70.4

## 0.70.3

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.70.3
  - @happyvertical/logger@0.70.3

## 0.70.2

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.70.2
  - @happyvertical/logger@0.70.2

## 0.70.1

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.70.1
  - @happyvertical/logger@0.70.1

## 0.70.0

### Patch Changes

- @happyvertical/logger@0.70.0
- @happyvertical/utils@0.70.0

## 0.69.9

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.69.9
  - @happyvertical/logger@0.69.9

## 0.69.8

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.69.8
  - @happyvertical/logger@0.69.8

## 0.69.7

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.69.7
  - @happyvertical/logger@0.69.7

## 0.69.6

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.69.6
  - @happyvertical/logger@0.69.6

## 0.69.5

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.69.5
  - @happyvertical/logger@0.69.5

## 0.69.4

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.69.4
  - @happyvertical/logger@0.69.4

## 0.69.3

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.69.3
  - @happyvertical/logger@0.69.3

## 0.69.2

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.69.2
  - @happyvertical/logger@0.69.2

## 0.69.1

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.69.1
  - @happyvertical/logger@0.69.1

## 0.69.0

### Patch Changes

- @happyvertical/logger@0.69.0
- @happyvertical/utils@0.69.0

## 0.68.13

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.68.13
  - @happyvertical/logger@0.68.13

## 0.68.12

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.68.12
  - @happyvertical/logger@0.68.12

## 0.68.11

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.68.11
  - @happyvertical/logger@0.68.11

## 0.68.10

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.68.10
  - @happyvertical/logger@0.68.10

## 0.68.9

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.68.9
  - @happyvertical/logger@0.68.9

## 0.68.8

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.68.8
  - @happyvertical/logger@0.68.8

## 0.68.7

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.68.7
  - @happyvertical/logger@0.68.7

## 0.68.6

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.68.6
  - @happyvertical/logger@0.68.6

## 0.68.5

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.68.5
  - @happyvertical/logger@0.68.5

## 0.68.4

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.68.4
  - @happyvertical/logger@0.68.4

## 0.68.3

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.68.3
  - @happyvertical/logger@0.68.3

## 0.68.2

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.68.2
  - @happyvertical/logger@0.68.2

## 0.68.1

### Patch Changes

- @happyvertical/logger@0.68.1
- @happyvertical/utils@0.68.1

## 0.68.0

### Patch Changes

- @happyvertical/logger@0.68.0
- @happyvertical/utils@0.68.0

## 0.67.9

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.67.9
  - @happyvertical/logger@0.67.9

## 0.67.8

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.67.8
  - @happyvertical/logger@0.67.8

## 0.67.7

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.67.7
  - @happyvertical/logger@0.67.7

## 0.67.6

### Patch Changes

- Updated dependencies
  - @happyvertical/utils@0.67.6
  - @happyvertical/logger@0.67.6
