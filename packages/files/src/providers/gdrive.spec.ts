import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConditionalWriteUnsupportedError,
  DriveAcquisitionLimitError,
  DriveRevisionChangedError,
  DriveScopeError,
  FileNotFoundError,
  FilesystemError,
  PermissionError,
} from '../shared/types';

// ---------------------------------------------------------------------------
// Mock the Drive client and its authentication library.
// ---------------------------------------------------------------------------

const mockFilesList = vi.fn();
const mockFilesGet = vi.fn();
const mockRootGet = vi.fn();
const mockFilesCreate = vi.fn();
const mockFilesUpdate = vi.fn();
const mockFilesCopy = vi.fn();
const mockFilesExport = vi.fn();

vi.mock('@googleapis/drive', () => ({
  drive: vi.fn().mockReturnValue({
    files: {
      list: (...args: any[]) => mockFilesList(...args),
      get: (...args: any[]) =>
        ['root', 'drive-root'].includes(args[0].fileId) && !args[0].alt
          ? mockRootGet(...args)
          : mockFilesGet(...args),
      create: (...args: any[]) => mockFilesCreate(...args),
      update: (...args: any[]) => mockFilesUpdate(...args),
      copy: (...args: any[]) => mockFilesCopy(...args),
      export: (...args: any[]) => mockFilesExport(...args),
    },
  }),
}));

vi.mock('google-auth-library', () => {
  function googleAuth() {
    return {};
  }

  function oAuth2Client() {
    return { setCredentials: vi.fn() };
  }

  return { GoogleAuth: googleAuth, OAuth2Client: oAuth2Client };
});

import { GoogleDriveProvider } from './gdrive';

describe('GoogleDriveProvider', () => {
  let provider: GoogleDriveProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    for (const mock of [
      mockFilesList,
      mockFilesGet,
      mockRootGet,
      mockFilesCreate,
      mockFilesUpdate,
      mockFilesCopy,
      mockFilesExport,
    ])
      mock.mockReset();
    mockRootGet.mockResolvedValue({
      data: {
        id: 'drive-root',
        name: 'My Drive',
        mimeType: 'application/vnd.google-apps.folder',
        parents: [],
        trashed: false,
      },
    });

    provider = new GoogleDriveProvider({
      type: 'gdrive',
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      refreshToken: 'test-refresh-token',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // -------------------------------------------------------------------------
  // Construction and auth
  // -------------------------------------------------------------------------

  describe('construction', () => {
    it('should construct with OAuth2 credentials', () => {
      expect(provider).toBeInstanceOf(GoogleDriveProvider);
    });

    it('should construct with service account key', () => {
      const p = new GoogleDriveProvider({
        type: 'gdrive',
        serviceAccountKey: JSON.stringify({
          client_email: 'test@test.iam.gserviceaccount.com',
          private_key: 'fake-key',
        }),
      });
      expect(p).toBeInstanceOf(GoogleDriveProvider);
    });

    it('should construct with access token only', () => {
      const p = new GoogleDriveProvider({
        type: 'gdrive',
        accessToken: 'ya29.test',
      });
      expect(p).toBeInstanceOf(GoogleDriveProvider);
    });
  });

  // -------------------------------------------------------------------------
  // exists()
  // -------------------------------------------------------------------------

  describe('exists', () => {
    it('should return true when file exists', async () => {
      mockFilesList.mockResolvedValueOnce({
        data: { files: [{ id: 'file-1', name: 'readme.txt' }] },
      });

      const result = await provider.exists('readme.txt');
      expect(result).toBe(true);
    });

    it('should return false when file does not exist', async () => {
      mockFilesList.mockResolvedValueOnce({ data: { files: [] } });

      const result = await provider.exists('missing.txt');
      expect(result).toBe(false);
    });

    it('should return true for root path', async () => {
      const result = await provider.exists('.');
      expect(result).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // read()
  // -------------------------------------------------------------------------

  describe('read', () => {
    it('should read a regular file as string', async () => {
      // Resolve path
      mockFilesList.mockResolvedValueOnce({
        data: { files: [{ id: 'file-1', name: 'test.txt' }] },
      });
      // Get metadata
      mockFilesGet
        .mockResolvedValueOnce({ data: { mimeType: 'text/plain' } })
        // Download content
        .mockResolvedValueOnce({
          data: Buffer.from('hello world'),
        });

      const result = await provider.read('test.txt');
      expect(result).toBe('hello world');
    });

    it('should return Buffer when raw option is true', async () => {
      mockFilesList.mockResolvedValueOnce({
        data: { files: [{ id: 'file-1', name: 'image.png' }] },
      });
      mockFilesGet
        .mockResolvedValueOnce({ data: { mimeType: 'image/png' } })
        .mockResolvedValueOnce({ data: Buffer.from([0x89, 0x50]) });

      const result = await provider.read('image.png', { raw: true });
      expect(Buffer.isBuffer(result)).toBe(true);
    });

    it('should export Google Docs files', async () => {
      mockFilesList.mockResolvedValueOnce({
        data: { files: [{ id: 'doc-1', name: 'doc' }] },
      });
      mockFilesGet.mockResolvedValueOnce({
        data: { mimeType: 'application/vnd.google-apps.document' },
      });
      mockFilesExport.mockResolvedValueOnce({
        data: Buffer.from('exported text'),
      });

      const result = await provider.read('doc');
      expect(result).toBe('exported text');
    });

    it('should throw FileNotFoundError for missing file', async () => {
      mockFilesList.mockResolvedValueOnce({ data: { files: [] } });

      await expect(provider.read('nope.txt')).rejects.toThrow(
        FileNotFoundError,
      );
    });
  });

  // -------------------------------------------------------------------------
  // write()
  // -------------------------------------------------------------------------

  describe('write', () => {
    it('fails closed before API calls when conditional create is requested', async () => {
      await expect(
        provider.write('immutable.txt', 'first', { overwrite: false }),
      ).rejects.toBeInstanceOf(ConditionalWriteUnsupportedError);
      expect(mockFilesList).not.toHaveBeenCalled();
      expect(mockFilesCreate).not.toHaveBeenCalled();
      expect(mockFilesUpdate).not.toHaveBeenCalled();
    });

    it('should create a new file', async () => {
      // resolvePathToId returns null (file doesn't exist)
      mockFilesList.mockResolvedValueOnce({ data: { files: [] } });
      // create
      mockFilesCreate.mockResolvedValueOnce({ data: { id: 'new-1' } });

      await provider.write('hello.txt', 'hello');
      expect(mockFilesCreate).toHaveBeenCalledTimes(1);
    });

    it('should update an existing file', async () => {
      mockFilesList.mockResolvedValueOnce({
        data: { files: [{ id: 'existing-1', name: 'hello.txt' }] },
      });
      mockFilesUpdate.mockResolvedValueOnce({ data: { id: 'existing-1' } });

      await provider.write('hello.txt', 'updated');
      expect(mockFilesUpdate).toHaveBeenCalledTimes(1);
    });

    it('should create parent folders when createParents is true', async () => {
      // resolvePathToId for "a/b/file.txt" -> null
      mockFilesList
        .mockResolvedValueOnce({ data: { files: [] } }) // file doesn't exist
        .mockResolvedValueOnce({ data: { files: [] } }) // "a" doesn't exist
        .mockResolvedValueOnce({ data: { files: [] } }); // "a/b" doesn't exist

      // Create folder "a"
      mockFilesCreate
        .mockResolvedValueOnce({ data: { id: 'folder-a' } })
        // Create folder "b"
        .mockResolvedValueOnce({ data: { id: 'folder-b' } })
        // Create file
        .mockResolvedValueOnce({ data: { id: 'new-file' } });

      await provider.write('a/b/file.txt', 'content', {
        createParents: true,
      });

      // 2 folders + 1 file = 3 creates
      expect(mockFilesCreate).toHaveBeenCalledTimes(3);
    });
  });

  // -------------------------------------------------------------------------
  // delete()
  // -------------------------------------------------------------------------

  describe('delete', () => {
    it('should trash the file', async () => {
      mockFilesList.mockResolvedValueOnce({
        data: { files: [{ id: 'file-1', name: 'old.txt' }] },
      });
      mockFilesUpdate.mockResolvedValueOnce({ data: {} });

      await provider.delete('old.txt');

      expect(mockFilesUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          fileId: 'file-1',
          requestBody: { trashed: true },
        }),
      );
    });

    it('should throw FileNotFoundError for missing file', async () => {
      mockFilesList.mockResolvedValueOnce({ data: { files: [] } });

      await expect(provider.delete('nope.txt')).rejects.toThrow(
        FileNotFoundError,
      );
    });
  });

  // -------------------------------------------------------------------------
  // copy()
  // -------------------------------------------------------------------------

  describe('copy', () => {
    it('should copy a file', async () => {
      // Resolve source
      mockFilesList.mockResolvedValueOnce({
        data: { files: [{ id: 'src-1', name: 'a.txt' }] },
      });
      mockFilesCopy.mockResolvedValueOnce({ data: { id: 'copy-1' } });

      await provider.copy('a.txt', 'b.txt');
      expect(mockFilesCopy).toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // move()
  // -------------------------------------------------------------------------

  describe('move', () => {
    it('should move a file', async () => {
      // Resolve source
      mockFilesList.mockResolvedValueOnce({
        data: { files: [{ id: 'src-1', name: 'old.txt' }] },
      });
      // Get current parents
      mockFilesGet.mockResolvedValueOnce({
        data: { parents: ['parent-1'] },
      });

      mockFilesUpdate.mockResolvedValueOnce({ data: { id: 'src-1' } });

      await provider.move('old.txt', 'new.txt');
      expect(mockFilesUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          fileId: 'src-1',
          addParents: 'root',
          removeParents: 'parent-1',
          requestBody: { name: 'new.txt' },
        }),
      );
    });
  });

  // -------------------------------------------------------------------------
  // createDirectory()
  // -------------------------------------------------------------------------

  describe('createDirectory', () => {
    it('should create a folder', async () => {
      mockFilesList.mockResolvedValueOnce({ data: { files: [] } });
      mockFilesCreate.mockResolvedValueOnce({ data: { id: 'dir-1' } });

      await provider.createDirectory('new-folder');
      expect(mockFilesCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          requestBody: expect.objectContaining({
            name: 'new-folder',
            mimeType: 'application/vnd.google-apps.folder',
          }),
        }),
      );
    });

    it('should create nested folders recursively', async () => {
      mockFilesList
        .mockResolvedValueOnce({ data: { files: [] } }) // "a" doesn't exist
        .mockResolvedValueOnce({ data: { files: [] } }); // "a/b" doesn't exist

      mockFilesCreate
        .mockResolvedValueOnce({ data: { id: 'dir-a' } })
        .mockResolvedValueOnce({ data: { id: 'dir-b' } });

      await provider.createDirectory('a/b');
      expect(mockFilesCreate).toHaveBeenCalledTimes(2);
    });
  });

  // -------------------------------------------------------------------------
  // list()
  // -------------------------------------------------------------------------

  describe('list', () => {
    it('should list files in root folder', async () => {
      mockFilesList.mockResolvedValueOnce({
        data: {
          files: [
            {
              id: 'f1',
              name: 'file1.txt',
              mimeType: 'text/plain',
              size: '100',
              modifiedTime: '2024-01-01T00:00:00Z',
            },
            {
              id: 'f2',
              name: 'folder1',
              mimeType: 'application/vnd.google-apps.folder',
              size: '0',
              modifiedTime: '2024-01-02T00:00:00Z',
            },
          ],
        },
      });

      const results = await provider.list('.');
      expect(results).toHaveLength(2);
      expect(results[0].name).toBe('file1.txt');
      expect(results[0].isDirectory).toBe(false);
      expect(results[1].name).toBe('folder1');
      expect(results[1].isDirectory).toBe(true);
    });

    it('should handle pagination', async () => {
      mockFilesList
        .mockResolvedValueOnce({
          data: {
            files: [
              {
                id: 'f1',
                name: 'page1.txt',
                mimeType: 'text/plain',
                size: '10',
                modifiedTime: '2024-01-01T00:00:00Z',
              },
            ],
            nextPageToken: 'token-2',
          },
        })
        .mockResolvedValueOnce({
          data: {
            files: [
              {
                id: 'f2',
                name: 'page2.txt',
                mimeType: 'text/plain',
                size: '20',
                modifiedTime: '2024-01-02T00:00:00Z',
              },
            ],
          },
        });

      const results = await provider.list('.');
      expect(results).toHaveLength(2);
      expect(results[0].name).toBe('page1.txt');
      expect(results[1].name).toBe('page2.txt');
    });

    it('should apply filter pattern', async () => {
      mockFilesList.mockResolvedValueOnce({
        data: {
          files: [
            {
              id: 'f1',
              name: 'readme.txt',
              mimeType: 'text/plain',
              size: '10',
              modifiedTime: '2024-01-01T00:00:00Z',
            },
            {
              id: 'f2',
              name: 'image.png',
              mimeType: 'image/png',
              size: '500',
              modifiedTime: '2024-01-01T00:00:00Z',
            },
          ],
        },
      });

      const results = await provider.list('.', { filter: /\.txt$/ });
      expect(results).toHaveLength(1);
      expect(results[0].name).toBe('readme.txt');
    });
  });

  // -------------------------------------------------------------------------
  // getStats()
  // -------------------------------------------------------------------------

  describe('getStats', () => {
    it('should return file stats', async () => {
      mockFilesList.mockResolvedValueOnce({
        data: { files: [{ id: 'file-1', name: 'test.txt' }] },
      });
      mockFilesGet.mockResolvedValueOnce({
        data: {
          id: 'file-1',
          name: 'test.txt',
          mimeType: 'text/plain',
          size: '1024',
          createdTime: '2024-01-01T00:00:00Z',
          modifiedTime: '2024-06-15T12:00:00Z',
        },
      });

      const stats = await provider.getStats('test.txt');
      expect(stats.size).toBe(1024);
      expect(stats.isFile).toBe(true);
      expect(stats.isDirectory).toBe(false);
      expect(stats.mode).toBe(0o644);
    });

    it('should return directory stats with mode 0o755', async () => {
      mockFilesList.mockResolvedValueOnce({
        data: { files: [{ id: 'dir-1', name: 'docs' }] },
      });
      mockFilesGet.mockResolvedValueOnce({
        data: {
          id: 'dir-1',
          name: 'docs',
          mimeType: 'application/vnd.google-apps.folder',
          size: '0',
          createdTime: '2024-01-01T00:00:00Z',
          modifiedTime: '2024-06-15T12:00:00Z',
        },
      });

      const stats = await provider.getStats('docs');
      expect(stats.isDirectory).toBe(true);
      expect(stats.isFile).toBe(false);
      expect(stats.mode).toBe(0o755);
    });
  });

  // -------------------------------------------------------------------------
  // getMimeType()
  // -------------------------------------------------------------------------

  describe('getMimeType', () => {
    it('should detect MIME type by extension', async () => {
      expect(await provider.getMimeType('doc.pdf')).toBe('application/pdf');
      expect(await provider.getMimeType('pic.png')).toBe('image/png');
      expect(await provider.getMimeType('data.json')).toBe('application/json');
    });

    it('should return octet-stream for unknown extensions', async () => {
      expect(await provider.getMimeType('file.xyz')).toBe(
        'application/octet-stream',
      );
    });
  });

  // -------------------------------------------------------------------------
  // getCapabilities()
  // -------------------------------------------------------------------------

  describe('getCapabilities', () => {
    it('should report correct capabilities', async () => {
      const caps = await provider.getCapabilities();
      expect(caps.versioning).toBe(true);
      expect(caps.sharing).toBe(true);
      expect(caps.offlineCapable).toBe(false);
      expect(caps.streaming).toBe(false);
    });
  });

  describe('path queries', () => {
    it.each([
      ['report.txt', 'report.txt'],
      ["it's.txt", "it\\'s.txt"],
      ['dir\\file', 'dir\\\\file'],
      ['ends with \\', 'ends with \\\\'],
      ["\\' or name != '", "\\\\\\' or name != \\'"],
    ])('looks up %j as one quoted name', async (name, quoted) => {
      mockFilesList.mockResolvedValue({ data: { files: [] } });

      await expect(provider.exists(name)).resolves.toBe(false);
      expect(mockFilesList.mock.calls[0][0].q).toMatch(/^'[\w-]+' in parents/);
      expect(mockFilesList.mock.calls[0][0].q).toContain(
        ` and name = '${quoted}' and trashed = false`,
      );
    });
  });

  // -------------------------------------------------------------------------
  // Path cache
  // -------------------------------------------------------------------------

  describe('path cache', () => {
    it('should cache resolved path IDs', async () => {
      mockFilesList.mockResolvedValue({
        data: { files: [{ id: 'cached-id', name: 'cached.txt' }] },
      });

      // First call resolves from API
      await provider.exists('cached.txt');
      // Second call should use cache (no additional API calls)
      await provider.exists('cached.txt');

      // files.list should have been called only once
      expect(mockFilesList).toHaveBeenCalledTimes(1);
    });

    it('should expire cache entries based on TTL', async () => {
      const shortTTLProvider = new GoogleDriveProvider({
        type: 'gdrive',
        clientId: 'id',
        clientSecret: 'secret',
        refreshToken: 'token',
        pathCacheTTL: 1, // 1ms TTL
      });

      mockFilesList.mockResolvedValue({
        data: { files: [{ id: 'id-1', name: 'test.txt' }] },
      });

      await shortTTLProvider.exists('test.txt');

      // Wait for TTL to expire
      await new Promise((r) => setTimeout(r, 10));

      await shortTTLProvider.exists('test.txt');

      // Should have been called twice because cache expired
      expect(mockFilesList).toHaveBeenCalledTimes(2);
    });
  });

  // -------------------------------------------------------------------------
  // Durable catalog discovery and stable-ID acquisition
  // -------------------------------------------------------------------------

  describe('catalog discovery', () => {
    it('returns a metadata-only checkpoint page with stable IDs and revisions', async () => {
      mockFilesList.mockResolvedValueOnce({
        data: {
          nextPageToken: 'page-2',
          files: [
            {
              id: 'lesson-id',
              name: 'Lesson.pdf',
              mimeType: 'application/pdf',
              size: '42',
              headRevisionId: 'rev-1',
              md5Checksum: 'abc',
              parents: ['drive-root'],
            },
          ],
        },
      });

      const page = await provider.listMetadataPage({ pageSize: 25 });

      expect(page).toEqual({
        entries: [
          expect.objectContaining({
            id: 'lesson-id',
            revisionId: 'rev-1',
            md5Checksum: 'abc',
            parents: ['drive-root'],
          }),
        ],
        nextPageToken: 'page-2',
      });
      expect(mockFilesGet).not.toHaveBeenCalled();
      expect(mockFilesExport).not.toHaveBeenCalled();
    });

    it('uses Drive shared-drive flags for metadata pages', async () => {
      const shared = new GoogleDriveProvider({
        type: 'gdrive',
        accessToken: 'token',
        sharedDriveId: 'shared-drive',
      });
      mockFilesList.mockResolvedValueOnce({ data: { files: [] } });

      await shared.listMetadataPage();

      expect(mockFilesList).toHaveBeenCalledWith(
        expect.objectContaining({
          driveId: 'shared-drive',
          corpora: 'drive',
          includeItemsFromAllDrives: true,
          supportsAllDrives: true,
        }),
      );
    });
  });

  describe('canonical Drive root boundaries', () => {
    const folder = {
      id: 'nested-folder',
      name: 'Nested',
      mimeType: 'application/vnd.google-apps.folder',
      parents: ['drive-root'],
    };
    const file = {
      id: 'nested-file',
      name: 'Page.pdf',
      mimeType: 'application/pdf',
      parents: ['nested-folder'],
      size: '3',
      headRevisionId: 'r1',
    };
    function nestedResponses() {
      mockFilesGet.mockImplementation(async ({ fileId, alt }) => ({
        data:
          alt === 'media'
            ? Readable.from([Buffer.from('pdf')])
            : fileId === folder.id
              ? folder
              : file,
      }));
      mockFilesList.mockResolvedValue({ data: { files: [file] } });
    }
    it.each([
      ['default', {}],
      ['folder alias', { folderId: 'root' }],
      ['allowlist alias', { allowedFolderIds: ['root'] }],
    ] as const)('authorizes nested concrete-root discovery and acquisition with %s', async (_label, options) => {
      const drive = new GoogleDriveProvider({
        type: 'gdrive',
        accessToken: 'token',
        ...options,
        ...('allowedFolderIds' in options
          ? { allowedFolderIds: [...options.allowedFolderIds] }
          : {}),
      });
      nestedResponses();
      expect(
        (await drive.listMetadataPage({ folderId: folder.id })).entries[0].id,
      ).toBe(file.id);
      expect(
        (
          await drive.acquireById(file.id, {
            maxBytes: 10,
            expectedRevision: 'r1',
          })
        ).bytes.toString(),
      ).toBe('pdf');
      expect(
        mockRootGet.mock.calls.filter(([input]) => input.fileId === 'root'),
      ).toHaveLength(1);
      expect(mockFilesList).toHaveBeenCalledWith(
        expect.objectContaining({
          q: "'nested-folder' in parents and trashed = false",
        }),
      );
    });
    it('uses explicit shared-drive roots without requiring My Drive access', async () => {
      const shared = new GoogleDriveProvider({
        type: 'gdrive',
        accessToken: 'token',
        sharedDriveId: 'shared-drive',
        allowedFolderIds: ['nested-folder'],
      });
      mockRootGet.mockRejectedValue({
        code: 403,
        message: 'My Drive unavailable',
      });
      nestedResponses();
      expect((await shared.getMetadataById(file.id)).id).toBe(file.id);
      expect(
        (await shared.listMetadataPage({ folderId: folder.id })).entries[0].id,
      ).toBe(file.id);
      expect(
        (
          await shared.acquireById(file.id, {
            maxBytes: 10,
            expectedRevision: 'r1',
          })
        ).bytes.toString(),
      ).toBe('pdf');
      await expect(shared.listMetadataPage()).rejects.toBeInstanceOf(
        DriveScopeError,
      );
      expect(mockRootGet).not.toHaveBeenCalled();
    });

    it('shares pending resolution and retries after a transient failure', async () => {
      let rejectRoot!: (reason: Error) => void;
      mockRootGet.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectRoot = reject;
          }),
      );
      nestedResponses();
      const first = provider.getMetadataById(file.id);
      const second = provider.listMetadataPage({ folderId: folder.id });
      const outcomes = Promise.allSettled([first, second]);
      await vi.waitFor(() => expect(mockRootGet).toHaveBeenCalledTimes(1));
      expect(mockFilesGet).not.toHaveBeenCalled();
      expect(mockFilesList).not.toHaveBeenCalled();
      rejectRoot(new Error('temporary lookup failure'));
      expect((await outcomes).map((result) => result.status)).toEqual([
        'rejected',
        'rejected',
      ]);
      expect((await provider.getMetadataById(file.id)).id).toBe(file.id);
      expect(
        mockRootGet.mock.calls.filter(([input]) => input.fileId === 'root'),
      ).toHaveLength(2);
    });
    it('does not let a concurrent caller authorize before canonical lookup completes', async () => {
      let resolveRoot!: (value: unknown) => void;
      mockRootGet.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRoot = resolve;
          }),
      );
      nestedResponses();
      const first = provider.getMetadataById(file.id);
      const second = provider.getMetadataById(file.id);
      await vi.waitFor(() => expect(mockRootGet).toHaveBeenCalledTimes(1));
      expect(mockFilesGet).not.toHaveBeenCalled();
      resolveRoot({
        data: {
          id: 'drive-root',
          mimeType: 'application/vnd.google-apps.folder',
          parents: [],
        },
      });
      expect(
        (await Promise.all([first, second])).map((metadata) => metadata.id),
      ).toEqual([file.id, file.id]);
    });
    it('rejects trashed ancestors, including an allowed root trashed after resolution', async () => {
      nestedResponses();
      await provider.getMetadataById(file.id);
      mockFilesGet
        .mockResolvedValueOnce({ data: file })
        .mockResolvedValueOnce({ data: { ...folder, trashed: true } });
      await expect(
        provider.acquireById(file.id, { maxBytes: 10 }),
      ).rejects.toThrow(FileNotFoundError);
      mockRootGet.mockResolvedValue({
        data: {
          id: 'drive-root',
          mimeType: 'application/vnd.google-apps.folder',
          trashed: true,
        },
      });
      await expect(
        provider.listMetadataPage({ folderId: folder.id }),
      ).rejects.toThrow(FileNotFoundError);
      await expect(
        provider.listMetadataPage({ folderId: 'drive-root' }),
      ).rejects.toThrow(FileNotFoundError);
    });
  });

  describe('stable-ID acquisition', () => {
    const fileMetadata = {
      id: 'file-id',
      name: 'worksheet.pdf',
      mimeType: 'application/pdf',
      size: '3',
      headRevisionId: 'rev-1',
      parents: ['drive-root'],
    };

    it('streams bounded bytes and rechecks the revision after acquisition', async () => {
      mockFilesGet
        .mockResolvedValueOnce({ data: fileMetadata })
        .mockResolvedValueOnce({ data: Readable.from([Buffer.from('pdf')]) })
        .mockResolvedValueOnce({ data: fileMetadata });

      const acquired = await provider.acquireById('file-id', {
        expectedRevision: 'rev-1',
        maxBytes: 10,
      });

      expect(acquired.bytes.toString()).toBe('pdf');
      expect(acquired.contentHash).toHaveLength(64);
      expect(mockFilesGet).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ fileId: 'file-id', alt: 'media' }),
        { responseType: 'stream' },
      );
    });

    it('rejects resources outside configured roots and shortcut targets separately', async () => {
      mockFilesGet
        .mockResolvedValueOnce({
          data: {
            id: 'shortcut-id',
            name: 'outside shortcut',
            mimeType: 'application/vnd.google-apps.shortcut',
            parents: ['drive-root'],
            shortcutDetails: { targetId: 'outside-id' },
          },
        })
        .mockResolvedValueOnce({
          data: {
            id: 'outside-id',
            name: 'outside',
            mimeType: 'application/pdf',
            parents: ['outside-parent'],
          },
        })
        .mockResolvedValueOnce({
          data: {
            id: 'outside-parent',
            name: 'outside folder',
            mimeType: 'application/vnd.google-apps.folder',
            parents: [],
          },
        });

      await expect(
        provider.acquireById('shortcut-id', { maxBytes: 10 }),
      ).rejects.toBeInstanceOf(DriveScopeError);
      expect(mockFilesExport).not.toHaveBeenCalled();
    });

    it('requires an explicit native export and returns its independently hashed bytes', async () => {
      const native = {
        id: 'sheet-id',
        name: 'Worksheet',
        mimeType: 'application/vnd.google-apps.spreadsheet',
        headRevisionId: 'rev-1',
        parents: ['drive-root'],
      };
      mockFilesGet.mockResolvedValueOnce({ data: native });
      await expect(
        provider.acquireById('sheet-id', { maxBytes: 10 }),
      ).rejects.toThrow(/explicit exportMimeType/);

      mockFilesGet
        .mockResolvedValueOnce({ data: native })
        .mockResolvedValueOnce({ data: native });
      mockFilesExport.mockResolvedValueOnce({
        data: Readable.from([Buffer.from('%PDF')]),
      });
      const acquired = await provider.acquireById('sheet-id', {
        maxBytes: 10,
        exportMimeType: 'application/pdf',
      });

      expect(acquired.exportMimeType).toBe('application/pdf');
      expect(mockFilesExport).toHaveBeenCalledWith(
        expect.objectContaining({ mimeType: 'application/pdf' }),
        { responseType: 'stream' },
      );
    });

    it('stops an oversized transport stream before returning bytes', async () => {
      mockFilesGet
        .mockResolvedValueOnce({ data: fileMetadata })
        .mockResolvedValueOnce({
          data: Readable.from([Buffer.from('1234'), Buffer.from('5678')]),
        });

      await expect(
        provider.acquireById('file-id', { maxBytes: 5 }),
      ).rejects.toBeInstanceOf(DriveAcquisitionLimitError);
    });

    it('rejects a changed revision after streaming bytes', async () => {
      mockFilesGet
        .mockResolvedValueOnce({ data: fileMetadata })
        .mockResolvedValueOnce({ data: Readable.from([Buffer.from('pdf')]) })
        .mockResolvedValueOnce({
          data: { ...fileMetadata, headRevisionId: 'rev-2' },
        });

      await expect(
        provider.acquireById('file-id', { maxBytes: 10 }),
      ).rejects.toBeInstanceOf(DriveRevisionChangedError);
    });

    it('uses native Drive version and rejects native files without one', async () => {
      const native = {
        id: 'doc',
        name: 'Doc',
        mimeType: 'application/vnd.google-apps.document',
        version: '1',
        parents: ['drive-root'],
      };
      mockFilesGet.mockResolvedValueOnce({ data: native });
      mockFilesExport.mockResolvedValueOnce({
        data: Readable.from([Buffer.from('pdf')]),
      });
      mockFilesGet.mockResolvedValueOnce({ data: { ...native, version: '2' } });
      await expect(
        provider.acquireById('doc', {
          maxBytes: 10,
          exportMimeType: 'application/pdf',
        }),
      ).rejects.toBeInstanceOf(DriveRevisionChangedError);
      mockFilesGet.mockResolvedValueOnce({
        data: { ...native, version: undefined },
      });
      await expect(
        provider.acquireById('doc', {
          maxBytes: 10,
          exportMimeType: 'application/pdf',
        }),
      ).rejects.toBeInstanceOf(DriveRevisionChangedError);
    });

    it('rejects a target trashed while its bytes stream', async () => {
      mockFilesGet
        .mockResolvedValueOnce({ data: fileMetadata })
        .mockResolvedValueOnce({ data: Readable.from([Buffer.from('pdf')]) })
        .mockResolvedValueOnce({ data: { ...fileMetadata, trashed: true } });
      await expect(
        provider.acquireById('file-id', { maxBytes: 10 }),
      ).rejects.toThrow(FileNotFoundError);
      expect(mockFilesGet).toHaveBeenCalledWith(
        expect.objectContaining({ alt: 'media' }),
        { responseType: 'stream' },
      );
    });
    it('rejects a trashed shortcut target without downloading it', async () => {
      mockFilesGet
        .mockResolvedValueOnce({
          data: {
            id: 'shortcut',
            mimeType: 'application/vnd.google-apps.shortcut',
            parents: ['drive-root'],
            shortcutDetails: { targetId: fileMetadata.id },
          },
        })
        .mockResolvedValueOnce({ data: { ...fileMetadata, trashed: true } });
      await expect(
        provider.acquireById('shortcut', { maxBytes: 10 }),
      ).rejects.toThrow(FileNotFoundError);
      expect(
        mockFilesGet.mock.calls.some(([input]) => input.alt === 'media'),
      ).toBe(false);
      expect(mockFilesExport).not.toHaveBeenCalled();
    });
    it('pins a stable native version and rejects a version missing after export', async () => {
      const native = {
        id: 'doc',
        mimeType: 'application/vnd.google-apps.document',
        parents: ['drive-root'],
        version: 'v1',
      };
      mockFilesGet
        .mockResolvedValueOnce({ data: native })
        .mockResolvedValueOnce({ data: native });
      mockFilesExport.mockResolvedValueOnce({
        data: Readable.from([Buffer.from('pdf')]),
      });
      expect(
        (
          await provider.acquireById('doc', {
            maxBytes: 10,
            exportMimeType: 'application/pdf',
            expectedRevision: 'v1',
          })
        ).metadata.revisionId,
      ).toBe('v1');
      mockFilesGet
        .mockResolvedValueOnce({ data: native })
        .mockResolvedValueOnce({ data: { ...native, version: undefined } });
      mockFilesExport.mockResolvedValueOnce({
        data: Readable.from([Buffer.from('pdf')]),
      });
      await expect(
        provider.acquireById('doc', {
          maxBytes: 10,
          exportMimeType: 'application/pdf',
        }),
      ).rejects.toBeInstanceOf(DriveRevisionChangedError);
    });

    it('rejects a trashed target before acquisition', async () => {
      mockFilesGet.mockResolvedValueOnce({
        data: { ...fileMetadata, trashed: true },
      });
      await expect(
        provider.acquireById('file-id', { maxBytes: 10 }),
      ).rejects.toThrow(FileNotFoundError);
    });
  });

  // -------------------------------------------------------------------------
  // Error mapping
  // -------------------------------------------------------------------------

  describe('error mapping', () => {
    it('should map 404 to FileNotFoundError', async () => {
      mockFilesList.mockResolvedValueOnce({
        data: { files: [{ id: 'f1', name: 'x.txt' }] },
      });
      mockFilesGet.mockRejectedValueOnce({ code: 404, message: 'Not found' });

      await expect(provider.getStats('x.txt')).rejects.toThrow(
        FileNotFoundError,
      );
    });

    it('should map 403 to PermissionError', async () => {
      // Create fresh provider to avoid cache from previous test
      const p = new GoogleDriveProvider({
        type: 'gdrive',
        clientId: 'id',
        clientSecret: 'secret',
        refreshToken: 'token',
      });

      mockFilesList.mockResolvedValueOnce({
        data: { files: [{ id: 'f1', name: 'x.txt' }] },
      });
      mockFilesGet.mockRejectedValueOnce({ code: 403, message: 'Forbidden' });

      await expect(p.getStats('x.txt')).rejects.toThrow(PermissionError);
    });

    it('should map 401 to auth error', async () => {
      const p = new GoogleDriveProvider({
        type: 'gdrive',
        clientId: 'id',
        clientSecret: 'secret',
        refreshToken: 'token',
      });

      mockFilesList.mockResolvedValueOnce({
        data: { files: [{ id: 'f1', name: 'x.txt' }] },
      });
      mockFilesGet.mockRejectedValueOnce({
        code: 401,
        message: 'Unauthorized',
      });

      await expect(p.getStats('x.txt')).rejects.toThrow(FilesystemError);
    });

    it('should map 429 to rate limit error', async () => {
      const p = new GoogleDriveProvider({
        type: 'gdrive',
        clientId: 'id',
        clientSecret: 'secret',
        refreshToken: 'token',
      });

      mockFilesList.mockResolvedValueOnce({
        data: { files: [{ id: 'f1', name: 'x.txt' }] },
      });
      mockFilesGet.mockRejectedValueOnce({
        code: 429,
        message: 'Too many requests',
      });

      await expect(p.getStats('x.txt')).rejects.toThrow(/Rate limited/);
    });
  });
});
