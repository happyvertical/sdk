import { describe, expect, it, vi } from 'vitest';
import { SSEFrameError, sseFrames } from './shared/providers/sse';

function body(chunks: Uint8Array[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}
async function collect(
  source: ReadableStream<Uint8Array>,
  options?: Parameters<typeof sseFrames>[1],
) {
  const result = [];
  for await (const frame of sseFrames(source, options)) result.push(frame);
  return result;
}
describe('shared SSE framing', () => {
  it('decodes fragmented UTF8/CRLF and multiline data, retaining event names', async () => {
    const bytes = new TextEncoder().encode(
      ': heartbeat\r\nevent: response.completed\r\ndata: {"message":\r\ndata: "☃"}\r\n\r\n',
    );
    const frames = await collect(
      body([...bytes].map((value) => new Uint8Array([value]))),
    );
    expect(frames).toEqual([
      { event: 'response.completed', data: '{"message":\n"☃"}' },
    ]);
  });
  it('supports bare CR separators and framing metadata without treating them as output', async () => {
    expect(
      await collect(
        body([
          new TextEncoder().encode(
            'id: 3\rretry: 10\rdata: one\r\rdata: two\r\r',
          ),
        ]),
      ),
    ).toEqual([{ data: 'one' }, { data: 'two' }]);
  });
  it('preserves plan support for a final unterminated frame while Responses rejects it', async () => {
    const bytes = new TextEncoder().encode(
      'data: {"type":"response.completed"}',
    );
    await expect(collect(body([bytes]))).rejects.toBeInstanceOf(SSEFrameError);
    expect(
      await collect(body([bytes]), { allowUnterminatedFrame: true }),
    ).toHaveLength(1);
  });
  it('rejects oversized individual frames and malformed UTF8 without payload in the error', async () => {
    await expect(
      collect(body([new TextEncoder().encode('data: oversized fixture\n\n')]), {
        maxFrameCharacters: 8,
      }),
    ).rejects.toMatchObject({
      message: 'Invalid or oversized server-sent event',
    });
    await expect(collect(body([new Uint8Array([0xff])]))).rejects.toMatchObject(
      { message: 'Invalid or oversized server-sent event' },
    );
  });
  it('cancels a reader on consumer return and calls transport cleanup first', async () => {
    const order: string[] = [];
    const cancel = vi.fn(() => {
      order.push('cancel');
    });
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: first\n\n'));
      },
      cancel,
    });
    for await (const _ of sseFrames(source, {
      onClose: () => order.push('close'),
    }))
      break;
    expect(order).toEqual(['close', 'cancel']);
    expect(source.locked).toBe(false);
  });
});
