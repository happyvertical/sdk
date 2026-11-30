---
'@happyvertical/video': minor
---

Add MP4 `+faststart` output, extended H.264/color/rate-control options, and file-path FFmpeg I/O.

**Behaviour change:** mp4, m4v and mov outputs from `transcode`, `mixAudio`, `addOverlay`, `addLowerThird`, `concatenate`, `compose` and `convertWebpToMp4` now include `-movflags +faststart` (moov atom before mdat) by default. Pass `faststart: false` to keep the previous layout.

- `VideoCodecOptions`: `profile`, `level`, `gopSize`, `keyintMin`, `scThreshold`, `maxrate`, `bufsize`, `scaleFlags`, `colorPrimaries`, `colorTrc`, `colorspace`, `colorRange`.
- `AudioMixOptions`: `sampleRate`, `channels`.
- New file-path methods `transcodeFile`, `mixAudioFile`, `addOverlayFile`, `concatenateFiles` and `convertAnimatedWebpToMp4File` that read and write paths directly; Buffer methods keep their signatures and wrap them.
- `WebpConvertOptions.startFrame` drops leading frames before encoding.
