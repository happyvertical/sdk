---
'@happyvertical/video': minor
---

Fix colour tagging of RGB frames on the animated WebP path: when `colorspace` or `colorRange` is requested, frames are now converted with the matching swscale matrix and range before tagging, instead of only being relabelled (on ffmpeg 5.1 a `pc` range tag was written on limited-range pixels). Add `muxAudioFile`, `convertAnimatedWebpWindowsToMp4File`, `WebpConvertOptions.audio` / `outputFps`, `VideoCodecOptions.threads` and `AudioCodecOptions` codec `'copy'`. Existing defaults and argument lists are unchanged.
