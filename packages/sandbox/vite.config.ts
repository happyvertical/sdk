import { mergeConfig } from 'vite';
import { createPackageConfig } from '../../vite.config.base.js';

export default mergeConfig(createPackageConfig('sandbox'), {
  build: { rollupOptions: { external: ['ws'] } },
});
