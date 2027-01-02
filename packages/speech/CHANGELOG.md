# @happyvertical/speech

## 0.129.0

## 0.128.0

## 0.127.1

## 0.127.0

## 0.126.8

### Patch Changes

- SDK 0.126.7 was published to the registry but its repository release never completed. Supersede that reserved version with a fresh fixed-family release, retaining all pending changes. Preserve the SQLite open-transaction scaling and custody signature validation repairs. Recovery evidence: https://github.com/happyvertical/sdk/actions/runs/52768584535.

## 0.126.7

## 0.126.6

## 0.126.5

## 0.126.4

## 0.126.3

## 0.126.2

## 0.126.1

## 0.126.0

## 0.125.0

## 0.124.6

## 0.124.5

## 0.124.4

## 0.124.3

## 0.124.2

## 0.124.1

## 0.124.0

## 0.123.0

## 0.122.1

## 0.122.0

## 0.121.0

### Minor Changes

- 572d660: Add the pure `@happyvertical/speech/captions` subpath: `tokenizeScript`, `alignScriptToWords`, `buildCaptionCues`, `formatSrt` and `formatWebVtt`.

## 0.120.1

## 0.120.0

## 0.119.0

## 0.118.0

## 0.117.0

## 0.116.8

## 0.116.7

## 0.116.6

## 0.116.5

## 0.116.4

## 0.116.3

## 0.116.2

## 0.116.1

## 0.116.0

## 0.115.1

## 0.115.0

## 0.114.1

## 0.114.0

## 0.113.1

## 0.113.0

## 0.112.3

## 0.112.2

## 0.112.1

### Patch Changes

- SDK 0.112.0 was published to the registry but its repository release never completed. Supersede that reserved version with a fresh fixed-family release, retaining all pending changes. Preserve atomic conditional file create and the vault output-storage isolation fix. Recovery evidence: https://github.com/happyvertical/sdk/actions/runs/43118715535.

## 0.112.0

## 0.111.11

## 0.111.10

## 0.111.9

## 0.111.8

## 0.111.7

## 0.111.6

## 0.111.5

## 0.111.4

## 0.111.3

## 0.111.2

## 0.111.1

## 0.111.0

## 0.110.1

## 0.110.0

## 0.109.0

## 0.108.0

## 0.107.0

## 0.106.1

## 0.106.0

## 0.105.12

### Patch Changes

- 222d075: Allow host-owned realtime response scheduling while preserving defaults. Reply suppression is exposed only on the concrete OpenAIWebRTCVoiceSession capability; the generic VoiceSession contract retains its baseline one-argument sendText method.

## 0.105.11

### Patch Changes

- 42b737b: Suppress only correlated already-finished cancellation errors once.

## 0.105.10

### Patch Changes

- 15db25f: Expose safe allowlisted realtime response completion status and reason.

## 0.105.9

### Patch Changes

- 229c75b: Preserve provider response identity across transcripts and playback events.

## 0.105.8

### Patch Changes

- c4d6a85: Own granted microphone streams before cancellation can race acquisition continuation.

## 0.105.7

### Patch Changes

- 6248da0: Allow appending bounded assistant context without requesting a voice reply. The concrete OpenAI WebRTC factory exposes this capability through an extended return type while preserving existing VoiceSession implementations.

## 0.105.6

### Patch Changes

- da312bf: Preserve optional input speech item identity in callback metadata.

## 0.105.5

## 0.105.4

## 0.105.3

## 0.105.2

## 0.105.1

## 0.105.0

## 0.104.1

## 0.104.0

## 0.103.7

## 0.103.6

## 0.103.5

## 0.103.4

### Patch Changes

- SDK 0.103.3 was published to the registry but its repository release never completed. Supersede that reserved version with a fresh fixed-family release, retaining all pending changes. Preserve the ChatGPT plan provider and empty Matomo daily-row repair. Recovery evidence: https://github.com/happyvertical/sdk/actions/runs/38118252085.

## 0.103.3

## 0.103.2

## 0.103.1

### Patch Changes

- SDK 0.103.0 was published to the registry but its repository release never completed. Supersede that reserved version with a fresh fixed-family release, retaining all pending changes. Preserve the DuckDB upsert conflict-key repair for referenced parent rows. Recovery evidence: https://github.com/happyvertical/sdk/actions/runs/37977913268.

## 0.103.0

## 0.102.7

## 0.102.6

## 0.102.5

## 0.102.4

## 0.102.3

## 0.102.2

## 0.102.1

## 0.102.0

### Minor Changes

- b12bde0: Add `transcriberInputFormat(type)` to the main entry, a pure `@happyvertical/speech/pcm` entry (`encodeWavPcm16`, strict `parseWavPcm16`, `resampleMono`, `float32ToPcm16`, `pcm16ToFloat32`, `WavFormatError`), and a `@happyvertical/speech/browser` entry with `createPcmCapture` for recording microphone audio as the raw PCM the realtime transcribers require.

## 0.101.3

### Patch Changes

- SDK 0.101.2 was published to the registry but its repository release never completed. Supersede that reserved version with a fresh fixed-family release, retaining all pending changes. Recovery evidence: https://github.com/happyvertical/sdk/actions/runs/37264164839.

## 0.101.2

## 0.101.1

### Patch Changes

- SDK 0.101.0 was partially published and never completed. Supersede that reserved version with a fresh fixed-family release, retaining all pending changes. Recovery evidence: https://github.com/happyvertical/sdk/actions/runs/37237977423.

## 0.101.0

## 0.100.3

## 0.100.2

## 0.100.1

## 0.100.0

## 0.99.1

## 0.99.0

### Minor Changes

- a9ed658: Add optional browser WebRTC conversational voice sessions and server call lifecycle helpers for OpenAI Realtime, preserving existing STT/TTS APIs.

## 0.98.0

### Minor Changes

- 546ac91: Add an on-device `local` transcriber behind the new `@happyvertical/speech/local` subpath. It uses transformers.js (`@huggingface/transformers`, a new optional peer dependency) to run Whisper or Moonshine ONNX models: WebGPU with WASM fallback in browsers, onnxruntime-node in Node. The adapter decodes and resamples audio to 16 kHz mono (WAV and raw PCM everywhere, `AudioContext` in browsers, or a `decodeAudio` hook), maps timestamps onto segments and words, reports usage, and honours `signal`. Model id, `dtype`, device, cache dir, custom model host, and a progress callback are configurable through options or `HAVE_SPEECH_TRANSCRIBER_*`. A Web Worker server and client keep inference off the main thread. The core entry never imports the runtime, and a build check enforces this.
- f53ceda: Add an `openai-compatible` transcriber (`POST <base>/audio/transcriptions`) behind `getTranscriber()`, with `HAVE_SPEECH_TRANSCRIBER_*` environment configuration, usage reporting (`TranscriptResult.usage` and `onUsage`), gateway `headers`, Blob/Buffer/Uint8Array/ReadableStream input with MIME-derived filenames, a 25 MB default `maxBytes`, `Retry-After`-aware retries on 429/5xx, and plain-JSON fallback for models without `verbose_json` or timestamp support.
- 3734b47: Add realtime streaming transcription: `getStreamingTranscriber()` returns a `StreamingTranscriber` whose sessions take raw audio through `write()` (promise-based backpressure), emit `partial`/`final`/`speech_*`/`error`/`close` events, and resolve `end()` with the joined transcript and usage. Ships the `openai-realtime` adapter (OpenAI Realtime GA transcription sessions over WebSocket) with explicit audio format negotiation, server/semantic VAD or manual commits, header auth in Node and short-lived client-secret subprotocol auth in browsers, `HAVE_SPEECH_STREAMING_*` environment configuration, and a fail-fast no-reconnect policy. `getTranscriber({ type: 'openai-realtime' })` and `wrapStreamingTranscriber()` expose it to record-then-send callers. `SpeechAdapterAvailability` gains `streamingTranscribers`.
- 586bf42: Add per-turn audio limits with automatic turn rollover to realtime sessions. A new `maxTurnSeconds` option (env `HAVE_SPEECH_STREAMING_MAX_TURN_SECONDS`) caps the audio of one turn. The cap is measured from bytes and the negotiated format. `voxtral-realtime` defaults it to 270 s, so a session no longer overflows vLLM's per-turn `max_model_len` (about 5.5 minutes at 4096), which failed the session and could take the engine down. When a turn nears the cap, the session commits it at the first quiet stretch (RMS energy, tunable through `rollover: { windowSeconds, silenceThreshold, minSilenceMs }`), or at the cap itself, emits the turn's `final`, and continues in a new turn without losing audio. `end()` joins all turns. With `rollover: false`, a write past the cap rejects with the non-fatal code `SPEECH_TURN_TOO_LONG`. The record-then-send wrapper splits oversize clips into rollover turns, or rejects them before connecting when rollover is off. `openai-realtime` applies a configured limit to `manual` sessions only, and pads a turn shorter than OpenAI's 100 ms commit minimum (such as a rollover tail) with silence so it is not dropped. New: `StreamingTranscriber.turnLimit()`, `RealtimeProtocol.maxTurnSeconds` and `minCommitSeconds`, `parseMaxTurnSeconds()`, and the `StreamingRolloverOptions`/`StreamingTurnLimit` types.
- 2f26a8b: Add the `voxtral-realtime` streaming transcriber for Mistral Voxtral Realtime served by vLLM (`/v1/realtime`, PCM16 16 kHz, manual turns, `transcription.delta`/`done`), available through `getStreamingTranscriber()`, `getTranscriber()`, and `HAVE_SPEECH_STREAMING_*`. Add `createStreamingClientSecret()` to mint short-lived, per-tenant OpenAI Realtime client secrets server-side (`POST /v1/realtime/client_secrets`, default 60 s TTL, tenant/session attribution echoed for usage ledgers); it refuses `voxtral-realtime`, which has no ephemeral tokens. Browser sessions now reject `sk-…` keys passed as `clientSecret`. The streaming `end()` timeout now measures provider inactivity, so long clips that are still being transcribed are not cut off. Values of supplied `headers` (e.g. gateway keys) are now redacted from surfaced provider errors.

### Patch Changes

- c05a36b: Fix the `openai-compatible` synthesizer's default endpoint. A base URL ending in a version segment (for example `http://gateway/tts/v1`) now posts to `/audio/speech` instead of `/v1/v1/audio/speech`, and a base already ending in `/audio/speech` is used as-is. Explicit `speechPath` overrides are unchanged.

## 0.96.1

## 0.96.0

## 0.95.0

## 0.94.1

## 0.94.0

## 0.93.0

## 0.92.0

## 0.91.0

## 0.90.0

## 0.89.12

## 0.89.11

## 0.89.10

## 0.89.9

## 0.89.8

## 0.89.7

## 0.89.6

## 0.89.5

## 0.89.4

## 0.89.3

## 0.89.2

## 0.89.1

## 0.89.0

## 0.88.2

## 0.88.1

## 0.88.0

## 0.87.0

## 0.86.4

## 0.86.3

## 0.86.2

## 0.86.1

## 0.86.0

## 0.85.5

## 0.85.4

## 0.85.3

## 0.85.2

## 0.85.1

## 0.85.0

## 0.84.0

## 0.83.0

## 0.82.0

## 0.81.0

## 0.80.6

## 0.80.5

## 0.80.4

## 0.80.3

## 0.80.2

## 0.80.1

## 0.80.0

## 0.79.0

## 0.78.3

## 0.78.2

## 0.78.1

## 0.78.0

### Minor Changes

- efd5d73: Add the speech provider abstraction package with Studio Server STT/TTS and Qwen3/OpenAI-compatible TTS adapters.

## 0.77.0

- Initial speech provider abstraction package.
