import { createPackageConfig } from '../../vite.config.base.js';

export default createPackageConfig('files', {
  archive: 'src/archive.ts',
  download: 'src/download.ts',
});
