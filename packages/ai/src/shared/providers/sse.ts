/** Shared framing only: no transport, provider semantics, credentials or logging. */
export interface SSEFrame {
  data: string;
  event?: string;
}
export class SSEFrameError extends Error {
  constructor() {
    super('Invalid or oversized server-sent event');
    this.name = 'SSEFrameError';
  }
}

/** Bounded UTF-8 SSE framing, preserving named events for the owning adapter. */
export async function* sseFrames(
  body: ReadableStream<Uint8Array>,
  options: {
    allowUnterminatedFrame?: boolean;
    maxFrameCharacters?: number;
    onClose?: () => void;
  } = {},
): AsyncGenerator<SSEFrame> {
  const limit = options.maxFrameCharacters ?? 8 * 1024 * 1024;
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  let data: string[] = [];
  let event: string | undefined;
  let size = 0;
  const line = (value: string): SSEFrame | undefined => {
    size += value.length;
    if (size > limit) throw new SSEFrameError();
    if (!value) {
      const frame = data.length
        ? { data: data.join('\n'), ...(event !== undefined ? { event } : {}) }
        : undefined;
      data = [];
      event = undefined;
      size = 0;
      return frame;
    }
    if (value.startsWith('data:')) data.push(value.slice(5).trimStart());
    else if (value === 'data') data.push('');
    else if (value.startsWith('event:')) event = value.slice(6).trimStart();
    // Comments, id and retry are SSE framing metadata, never model output.
    return;
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      try {
        buffer += decoder.decode(value, { stream: !done });
      } catch {
        throw new SSEFrameError();
      }
      while (true) {
        const match = /\r\n|\r|\n/.exec(buffer);
        if (
          !match ||
          (!done && match[0] === '\r' && match.index === buffer.length - 1)
        )
          break;
        const value = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const frame = line(value);
        if (frame) yield frame;
      }
      if (buffer.length + size > limit) throw new SSEFrameError();
      if (!done) continue;
      if (options.allowUnterminatedFrame) {
        if (buffer) line(buffer);
        const frame = line('');
        if (frame) yield frame;
      } else if (buffer.trim() || data.length) throw new SSEFrameError();
      break;
    }
  } finally {
    // Abort the transport before awaiting cancellation, so an abandoned read cannot hang.
    options.onClose?.();
    try {
      await reader.cancel();
    } catch {
      /* Cleanup must not replace the protocol error. */
    }
    reader.releaseLock();
  }
}
