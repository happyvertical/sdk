export type VerifiedDownloadErrorCode =
  | 'invalid-options'
  | 'unsafe-path'
  | 'busy'
  | 'aborted'
  | 'timeout'
  | 'http'
  | 'network'
  | 'invalid-range'
  | 'size-mismatch'
  | 'digest-mismatch'
  | 'progress'
  | 'filesystem';

/** Failure category and a message with no request URL, header, or response body. */
export class VerifiedDownloadError extends Error {
  override readonly name = 'VerifiedDownloadError';

  readonly code: VerifiedDownloadErrorCode;

  constructor(code: VerifiedDownloadErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}
