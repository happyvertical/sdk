import { getAI, type AIClientOptions, type AIInterface, type BifrostOptions, type OpenAIOptions, type OpenAITransportAPI } from '../src/index';
const api: OpenAITransportAPI = 'responses';
export const openai: OpenAIOptions = { type: 'openai', api, apiKey: 'test' };
export const bifrost: BifrostOptions = { type: 'bifrost', api, baseUrl: 'http://127.0.0.1/v1' };
export const common: AIClientOptions = { type: 'bifrost', api };
export const clients: Promise<AIInterface>[] = [getAI(openai), getAI(bifrost), getAI(common), getAI({ type: 'openai', api: 'chat-completions' })];
// @ts-expect-error Unknown wire APIs must not compile.
export const invalid: OpenAIOptions = { api: 'automatic' };
