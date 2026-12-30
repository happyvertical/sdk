// Compile-only checks for public options, independent of a running provider.
import type {
  AIInterface,
  GenerationSubmitError,
  ImageGenerationOptions,
  SdServerSettings,
  VideoGenerationOptions,
  VideoGenerationReferenceMedia,
} from '../src/index';

export function mediaOptions(
  ai: AIInterface,
  providerOptions: SdServerSettings,
) {
  const picture: ImageGenerationOptions<SdServerSettings> = {
    providerOptions,
    steps: 10,
    seed: 0,
    editStrength: 0.4,
    referenceImages: [{ image: Buffer.from('image') }],
    onProgress(event) {
      void event.stage;
    },
  };
  const video: VideoGenerationOptions<SdServerSettings> = {
    providerOptions,
    width: 640,
    height: 480,
    referenceMedia: [
      { type: 'image', url: 'https://example.org/image.png' },
      { type: 'audio', filePath: 'voice.wav' },
      { type: 'video', data: new Uint8Array([1]) },
      // @ts-expect-error A single reference must not mix sources.
      { type: 'audio', filePath: 'voice.wav', data: Buffer.alloc(1) },
    ],
  };
  return [
    ai.generateImage('example', picture),
    ai.submitVideoGenerationJob(video),
  ];
}

export function classify(
  error: GenerationSubmitError,
): 'GENERATION_REFUSED' | 'GENERATION_UNCERTAIN' {
  return error.code;
}

interface DeploymentSettings {
  workflow: string;
}
interface LegacyAsset extends VideoGenerationReferenceMedia {
  label: string;
}

export function namedSettings(
  ai: AIInterface,
  asset: LegacyAsset,
  providerOptions: DeploymentSettings,
) {
  const url: string = asset.url;
  const image: ImageGenerationOptions<DeploymentSettings> = { providerOptions };
  const video: VideoGenerationOptions<DeploymentSettings> = {
    providerOptions,
    referenceMedia: [asset],
  };
  return [
    url,
    ai.generateImage('example', image),
    ai.submitVideoGenerationJob(video),
  ];
}
