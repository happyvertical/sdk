import { expect, it } from 'vitest';

import { getAI } from './index';

it.skipIf(process.env.BIFROST_INTEGRATION !== '1')(
  'lists the configured Bifrost chat model and completes a request with it',
  async () => {
    const baseUrl = process.env.BIFROST_BASE_URL?.trim();
    const apiKey = process.env.BIFROST_VIRTUAL_KEY?.trim();
    const model = process.env.BIFROST_MODEL?.trim();
    if (!baseUrl || !apiKey || !model) {
      throw new Error(
        'Bifrost smoke test requires BIFROST_BASE_URL, BIFROST_VIRTUAL_KEY, and BIFROST_MODEL',
      );
    }

    const ai = await getAI({
      type: 'bifrost',
      baseUrl,
      apiKey,
      timeout: 10_000,
      maxRetries: 0,
    });

    const models = await ai.getModels();
    expect(
      models.some(
        (candidate) =>
          candidate.id === model && candidate.capabilities.includes('chat'),
      ),
      'The configured Bifrost chat model was not advertised',
    ).toBe(true);

    const reply = await ai.chat(
      [{ role: 'user', content: 'Reply with a short greeting.' }],
      { model, maxTokens: 128 },
    );
    expect(reply.content.trim()).toBeTruthy();
    expect(reply.model?.trim()).toBeTruthy();
  },
  30_000,
);
