import { mergeConfig } from 'vite';
import { createPackageConfig } from '../../vite.config.base.js';

export default mergeConfig(
  createPackageConfig('files', {
    archive: 'src/archive.ts',
    download: 'src/download.ts',
  }),
  {
    build: {
      rollupOptions: { external: ['@googleapis/drive'] },
    },
  },
);
