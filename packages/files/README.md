# @happyvertical/files

Unified filesystem interface for the HAVE SDK. Provides a consistent API across local filesystem (Node.js `fs/promises`) and Google Drive, with rate-limited fetch utilities and legacy compatibility helpers.

## Installation

```bash
pnpm add @happyvertical/files
```

> Released to npm.happyvertical.com and mirrored to public npm, which can lag (see the root README's installation notes). Depends on `@happyvertical/utils`.

## Usage

### Factory Function

```typescript
import { getFilesystem } from '@happyvertical/files';

// Local filesystem (default)
const fs = await getFilesystem({ type: 'local', basePath: '/app/data' });

await fs.write('output/result.txt', 'Hello, world!');
const content = await fs.read('config.json');
const exists = await fs.exists('config.json');

// List files with filtering
const files = await fs.list('.', { filter: /\.json$/, detailed: true });
for (const file of files) {
  console.log(`${file.name}: ${file.size} bytes, ${file.mimeType}`);
}
```

### Google Drive

```typescript
import { getFilesystem } from '@happyvertical/files';

const fs = await getFilesystem({
  type: 'gdrive',
  clientId: 'xxx',
  clientSecret: 'yyy',
  refreshToken: 'zzz',
});

await fs.write('documents/readme.txt', 'Hello from Drive');
const content = await fs.read('documents/readme.txt');
```

Supports OAuth2, service account keys, and short-lived access tokens. Google Docs native formats are automatically exported (Docs → text, Sheets → CSV, etc.) for the legacy path API.

### Drive catalog discovery and pinned acquisition

`GoogleDriveProvider` also exposes ID-based Drive operations for catalog
adapters. `listMetadataPage()` performs metadata-only, one-folder pagination;
persist the returned `nextPageToken` and enqueue folder IDs yourself for a
resumable traversal. It never requests media or exports content.

```typescript
import { GoogleDriveProvider } from '@happyvertical/files';

const drive = new GoogleDriveProvider({
  type: 'gdrive',
  accessToken: process.env.DRIVE_READ_TOKEN,
  folderId: 'configured-source-root',
  // Optional additional source roots and shared-drive support:
  allowedFolderIds: ['configured-source-root'],
  sharedDriveId: 'shared-drive-id',
});

const page = await drive.listMetadataPage({ pageToken: checkpoint });
// page.entries include stable id, revisionId, parents, driveId, and shortcut metadata.

const snapshot = await drive.acquireById(page.entries[0].id, {
  expectedRevision: page.entries[0].revisionId,
  maxBytes: 25 * 1024 * 1024,
  // Native Docs/Sheets/Slides require an intentional export format.
  exportMimeType: 'application/pdf',
});
```

`acquireById()` validates ancestor scope against `allowedFolderIds`, validates
shortcut targets independently, streams with a hard byte bound, checks the
Drive revision before and after acquisition, and returns a SHA-256 content hash.
Use `application/pdf` for native files that need layout-preserving printing.
It never stores credentials in returned metadata.

### File Operations

```typescript
await fs.copy('source.txt', 'backup/source-copy.txt');
await fs.move('temp.txt', 'archive/temp.txt');
await fs.createDirectory('secure-data', { mode: 0o700 });
await fs.delete('temporary-file.txt');

const stats = await fs.getStats('document.pdf');
console.log(`${stats.size} bytes, modified ${stats.mtime}`);
```

### Fetch Utilities

Rate-limited HTTP fetch helpers for downloading remote content:

```typescript
import { fetchText, fetchJSON, fetchBuffer, fetchToFile, addRateLimit } from '@happyvertical/files';

// Set per-domain rate limits
addRateLimit('api.github.com', 30, 60000);

const html = await fetchText('https://example.com');
const data = await fetchJSON('https://api.example.com/data');
const buf = await fetchBuffer('https://example.com/image.png');
await fetchToFile('https://example.com/file.zip', './downloads/file.zip');
```

### Verified, resumable artifact downloads

Use the stable Node-only `@happyvertical/files/download` entry to acquire an
artifact pinned by trusted metadata. This entry uses only the download transport and Node built-ins.

```typescript
import {
  downloadVerifiedFile,
  VerifiedDownloadError,
} from '@happyvertical/files/download';

try {
  const result = await downloadVerifiedFile({
    url: artifact.url,
    storageRoot: '/app/private-artifacts',
    destination: 'models/weights.bin',
    expectedBytes: artifact.size,
    digest: { algorithm: 'sha256', encoding: 'hex', value: artifact.sha256 },
    headers: { Authorization: `Bearer ${token}` },
    signal: abortController.signal,
    timeoutMs: 120_000,
    onProgress: ({ bytesWritten, expectedBytes, resumedBytes }) => {
      reportProgress(bytesWritten, expectedBytes, resumedBytes);
    },
  });
  console.log(result.path);
} catch (error) {
  if (error instanceof VerifiedDownloadError && error.code === 'busy') {
    retryLater();
  } else {
    throw error;
  }
}
```

The caller supplies a trusted byte length and digest. The digest can be
SHA-256 or SHA-512, with explicit hex or standard padded base64 encoding.
The transport streams with a hard byte bound, verifies the complete file
with bounded memory, and atomically replaces the destination only after
successful verification. It returns the resolved path and the total and
reused byte counts. HTTP responses must use identity content encoding.

The storage root must be an existing private directory on a local filesystem.
Concurrent callers must share a host and process namespace. Keep writes to
the download paths and internal state within this API. The destination is a
slash-separated relative path. Parent directories are created as needed,
and symbolic links in the destination path or state files are rejected.
Names beginning with `.hv-download-` are reserved for transfer state. A
competing call for the same destination receives the retryable `busy` error.
A later process can recover a ticket left by a dead downloader, even if the
operating system has reassigned that PID. When the start time of another
live PID is unavailable, its ticket stays busy until that PID exits.

An interrupted download resumes only when its pinned source matches, the
effective URL has the same origin and pathname, and the server supplies the
same strong HTTP ETag. Redirected transfers can resume across rotating query
parameters. By default the initial URL includes its query when
identifying the source. For a directly supplied URL whose signed query
changes, set the same `sourceId` on retries for that artifact. Its initial
origin and pathname must still match. The
downloader sends `Range` and `If-Range` and validates the returned range
before appending. A full response, changed representation or HTTP 416
causes a fresh transfer. An endpoint without a strong ETag starts over on
retry. Partial state stores source fingerprints and the origin's ETag, which
must be a representation validator. Request URLs and caller headers are
never stored verbatim. Caller headers are forwarded only on same-origin
redirects. Set `redirect: 'error'` to refuse redirects at the initial server and
resume only from downloads started under that policy.

Progress counts bytes written to the partial file, including a reused
prefix. Counts can reset if the server requires a fresh transfer, and reaching
the expected length precedes verification. The timeout and caller signal
cover the response body and verification as well as the request.
`VerifiedDownloadError.code` distinguishes validation, path, contention,
cancellation, timeout, HTTP, network, range, size, digest, reporting and
filesystem failures.

### Secure ZIP Manifest Inspection

Inspect untrusted ZIP metadata before deciding whether to accept an upload.
`@happyvertical/files/archive` is a standalone browser-safe entry using only Web
APIs, with no Node imports. The same API remains exported from the Node root:

```typescript
import {
  inspectZipManifest,
  ZipManifestError,
  ZipManifestLimitError,
} from '@happyvertical/files/archive';

try {
  const manifest = inspectZipManifest(zipBytes, {
    maxEntries: 2_000,
    maxEntryUncompressedBytes: 50 * 1024 * 1024,
    maxTotalUncompressedBytes: 500 * 1024 * 1024,
  });

  const files = manifest.entries
    .filter((entry) => entry.type === 'file')
    .map(({ path, size }) => ({ path, size }));
} catch (error) {
  if (error instanceof ZipManifestLimitError) {
    console.error(error.limit, error.actual, error.maximum);
  } else if (error instanceof ZipManifestError) {
    console.error(error.code, error.message);
  }
}
```

`inspectZipManifest()` reads and cross-checks central-directory and local-header
metadata only. It does not decompress or materialize file bodies. Paths are
returned with `/` separators and `.`/empty segments removed; names containing
ordinary spaces remain valid. The whole archive is rejected for parent
traversal, absolute/drive-qualified paths, NTFS alternate data stream paths
containing colons, NUL bytes, Unix symlinks and special files, Windows reparse
points and reserved device names, path segments ending in dots or spaces,
case-insensitive or Unicode-normalization path collisions, file/descendant path
conflicts, overlapping local entry ranges, or unreferenced data before the
central directory.

Default limits are 10,000 entries, 200 MiB per entry, 2 GiB aggregate declared
uncompressed size, and 1,024 encoded path bytes. Entry count includes directory
entries, and aggregate size includes every entry. All limits are configurable
with non-negative safe integers. The entry limit also bounds cumulative
central-directory work while disambiguating end records in hostile comments.

Policy is deliberately strict: ZIP64, encrypted, multi-disk, malformed,
truncated, ambiguous-end-record, and non-UTF-8-name archives are rejected with
typed errors. Stored entries must also declare identical compressed and
uncompressed sizes, and each local header and compressed payload must occupy a
distinct range. Those referenced ranges must collectively cover every byte
before the central directory, so archive preambles, padding gaps, and local
entries omitted from the central directory are rejected. Signed and unsigned
classic data descriptors are accepted for stored and compressed entries only at
`payloadStart + centralCompressedSize`. Their CRC and sizes must match the
central directory, and local fields must be zero or matching. Descriptor bytes
participate in the same overlap and complete-coverage checks; signatures inside
payloads are never scanned. These are metadata checks: consumers must still
bound actual inflation and verify output size and CRC independently. Entry
names use strict UTF-8 decoding whether or not the UTF-8 flag is set. Leading
UTF-8 BOMs are rejected because filename decoders disagree on whether the BOM
is part of the extracted path; common macOS ZIPs with valid UTF-8 names remain
compatible.
PKWARE alternate-encoding, Info-ZIP, and Xceed path extra fields are rejected
so an extractor cannot select a different path or character encoding from the
one inspected. PKWARE and ASi Unix extra fields are likewise rejected because
they can supply link targets;
libarchive's `xl` field is rejected because it can override the inspected file
type. Unix file-type bits are honored only for Unix- or Darwin-origin central
headers; file-type bits claimed by DOS, NTFS, or other creator systems are
rejected. These alternate-metadata cases, along with contradictory Unix file
and directory attributes, use
`UnsupportedZipFeatureError` with the `ambiguous-metadata` feature. This API is
a metadata preflight, not an extraction API; consumers that later extract an
accepted archive must still use an extraction destination and library with
equivalent path and symlink protections.

### Error Handling

```typescript
import { FileNotFoundError, PermissionError, DirectoryNotEmptyError } from '@happyvertical/files';

try {
  await fs.read('missing.txt');
} catch (error) {
  if (error instanceof FileNotFoundError) {
    console.error('Not found:', error.path);
  } else if (error instanceof PermissionError) {
    console.error('Permission denied:', error.path);
  }
}
```

### Bounded reads and create-without-overwrite

All providers accept a byte ceiling for reads and reject content above it with
`FileSizeLimitExceededError`. The S3 provider enforces the ceiling while it
consumes the response stream, including responses without a content length.

```typescript
const object = await fs.read('objects/sha256.bin', {
  raw: true,
  maxBytes: 10 * 1024 * 1024,
});

await fs.write('objects/sha256.bin', object, { overwrite: false });
```

`overwrite: false` is an atomic create operation for the local provider. S3
fails with `ConditionalWriteUnsupportedError` before sending a request unless
its options explicitly declare `conditionalWriteStrategy: 'if-none-match'`.
Set that option only when the resolved endpoint's documented contract
guarantees that PUT honors `If-None-Match: *`; accepting the header without
enforcing it is insufficient. The setting is explicit even for native AWS S3
because AWS SDK environment configuration can redirect endpoints. An existing
destination raises `FileExistsError` and is never overwritten. A concurrent S3
operation raises the retryable `ConditionalWriteConflictError` (`EAGAIN`).

### Legacy Functions

Standalone functions from the original API, still exported for backward compatibility:

```typescript
import { isFile, isDirectory, ensureDirectoryExists, download, listFiles } from '@happyvertical/files';

const fileStats = isFile('/path/to/file.txt'); // synchronous
const isDir = isDirectory('/path/to/dir');     // synchronous
await ensureDirectoryExists('/path/to/new/dir');
await download('https://example.com/file.pdf', './file.pdf');
const files = await listFiles('/path/to/dir', { match: /\.json$/ });
```

## Providers

| Provider | Status | Options |
|----------|--------|---------|
| Local | Implemented | `basePath?` |
| Google Drive | Implemented | `clientId`, `clientSecret`, `refreshToken` (or `serviceAccountKey` / `accessToken`) |
| S3 | Implemented | `region`, `bucket`, `accessKeyId?`, `secretAccessKey?`, `endpoint?`, `conditionalWriteStrategy?` |
| WebDAV | Types only | `baseUrl`, `username`, `password` |

## API Overview

**Factory**: `getFilesystem(options)`, `registerProvider(type, factory)`, `getAvailableProviders()`, `isProviderAvailable(type)`, `getProviderInfo(type)`

**Provider classes**: `LocalFilesystemProvider`, `GoogleDriveProvider`, `S3FilesystemProvider`

**Interface methods**: `exists`, `read`, `write`, `delete`, `copy`, `move`, `createDirectory`, `list`, `getStats`, `getMimeType`, `upload`, `download`, `downloadWithCache`, `cache.get/set/clear`, `getCapabilities`

**Fetch**: `fetchText`, `fetchJSON`, `fetchBuffer`, `fetchToFile`, `addRateLimit`, `getRateLimit`

**Verified HTTP downloads**: `downloadVerifiedFile`, `VerifiedDownloadError` (Node-only subpath)

**Archive inspection**: `inspectZipManifest`, `DEFAULT_ZIP_MANIFEST_LIMITS`, `ZipManifestError`, `InvalidZipArchiveError`, `UnsafeZipEntryError`, `ZipManifestLimitError`, `UnsupportedZipFeatureError`

**Errors**: `FilesystemError`, `FileNotFoundError`, `PermissionError`, `DirectoryNotEmptyError`, `InvalidPathError`

**Legacy**: `isFile`, `isDirectory`, `ensureDirectoryExists`, `download`, `upload`, `downloadFileWithCache`, `listFiles`, `getCached`, `setCached`, `getMimeType`

## Dependencies

- `@happyvertical/utils` — temp directory management
- `@googleapis/drive` / `google-auth-library` — the Google Drive provider loads the Drive-specific API client on first use. SSR bundlers can include the provider without pulling in the full Google APIs catalog.
