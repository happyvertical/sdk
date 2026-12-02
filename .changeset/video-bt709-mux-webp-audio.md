---
'@happyvertical/video': minor
---

Fix BT.709 relabelling of RGB frames on the animated WebP path: when `colorspace` or `colorRange` is requested, frames are now converted with the matching swscale matrix and range before tagging, instead of being converted with the BT.601 default and relabelled. Add `muxAudioFile`, `convertAnimatedWebpWindowsToMp4File`, `WebpConvertOptions.audio` / `outputFps`, `VideoCodecOptions.threads` and `AudioCodecOptions` codec `'copy'`. Existing defaults and argument lists are unchanged.
