import { fileURLToPath } from 'node:url';
import { build, normalizePath } from 'vite';
import { expect, it } from 'vitest';

it('bundles the Drive provider for SSR without the full Google APIs catalog', async () => {
  const includedModules: string[] = [];

  await build({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    logLevel: 'silent',
    ssr: { noExternal: [/^(?:googleapis|@googleapis\/drive)(?:\/|$)/] },
    build: {
      ssr: 'src/providers/gdrive.ts',
      write: false,
      // Skip the base provider's optional CommonJS require of this ESM package.
      rollupOptions: { external: ['@happyvertical/utils'] },
    },
    plugins: [
      {
        name: 'record-ssr-module-ids',
        generateBundle(_options, output) {
          for (const chunk of Object.values(output)) {
            if (chunk.type === 'chunk') {
              includedModules.push(...chunk.moduleIds.map(normalizePath));
            }
          }
        },
      },
    ],
  });

  expect(
    includedModules.some((id) => id.includes('/node_modules/googleapis/')),
  ).toBe(false);
  expect(
    includedModules.some((id) =>
      id.includes('/node_modules/@googleapis/drive/'),
    ),
  ).toBe(true);
});
