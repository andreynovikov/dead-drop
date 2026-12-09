/** Every user-visible UI string lives here (English only for the MVP, decision 22). */
import type { ErrorCode } from '../../../shared/contract.ts';
import type { CryptoErrorCode } from '../core/crypto.ts';
import { formatBytes, formatDuration } from '../core/format.ts';

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** "1 hour", "3 days", "90 minutes": for expiry presets. */
function ttlLabel(seconds: number): string {
  const minutes = seconds / 60;
  if (minutes % 1440 === 0) return plural(minutes / 1440, 'day', 'days');
  if (minutes % 60 === 0) return plural(minutes / 60, 'hour', 'hours');
  return plural(minutes, 'minute', 'minutes');
}

export const strings = {
  appName: 'Dead Drop',
  tagline: 'Anonymous, password-protected file exchange. Files are encrypted in your browser.',

  // ── Loading and fatal states ──
  loading: 'Loading…',
  configFailedTitle: "Can't reach the server",
  configFailedBody: 'Check your connection and try again.',
  retry: 'Try again',
  noCryptoTitle: 'This browser can’t encrypt files',
  noCryptoBody:
    'Dead Drop needs the Web Crypto API, which browsers only offer over HTTPS. Open this page via https://.',

  // ── Unlock view ──
  unlockTitle: 'Open a drop',
  unlockIntro:
    'A drop is a private space identified only by its password. Anyone with the password can download what’s in it.',
  passwordLabel: 'Password',
  passwordHint: 'Generate a code to start a new drop, or enter the password you were given.',
  passwordPlaceholder: 'e.g. 7KQ2-M9XA-PLWN-R4TD-H3VE',
  generate: 'Generate',
  generated: 'New code generated. Share it only with the people who should get the files.',
  copyPassword: 'Copy password',
  copied: 'Password copied',
  copyFailed: 'Couldn’t copy. Select the password and copy it by hand.',
  showPassword: 'Show password',
  passwordEmpty: 'Enter the drop’s password, or generate a code for a new drop.',
  passwordTooShort: 'Custom passwords need at least 12 characters. Or generate a code.',
  passwordTooLong: 'That password is too long (at most 256 characters).',
  passwordTooWeak:
    'That password is too easy to guess: no repeats, sequences like “abcd” or “1234”, or common passwords. Or generate a code.',
  openDrop: 'Open drop',
  opening: 'Opening…',
  cancel: 'Cancel',
  stepKeys: 'Deriving keys from the password',
  stepPow: 'Solving the anti-abuse puzzle',
  stepSession: 'Opening the drop',

  // ── Drop view ──
  dropTitle: 'Your drop',
  dropUsage: (files: number, bytes: number, maxFiles: number) =>
    `${plural(files, 'file', 'files')} · ${formatBytes(bytes)} · up to ${maxFiles} files`,
  lock: 'Lock',
  lockTitle: 'Lock this drop?',
  lockBusy: 'Uploads and downloads in progress will be cancelled.',
  lockConfirm: 'Lock and cancel transfers',
  locked: 'Drop locked. Its keys were cleared from this page.',
  lockedIdle: (minutes: number) =>
    `Drop locked after ${plural(minutes, 'minute', 'minutes')} without use. Its keys were cleared from this page.`,

  // ── File list ──
  filesTitle: 'Files',
  refresh: 'Refresh',
  refreshList: 'Refresh the file list',
  noFiles: 'No files yet. Uploaded files appear here for everyone with the password.',
  unreadableName: '(name can’t be decrypted)',
  expiresIn: (ms: number) => `expires in ${formatDuration(ms)}`,
  refreshFailed: 'Couldn’t refresh the list. Retrying…',
  burnBadge: 'Deleted after download',
  keepBadge: 'Kept until it expires',
  download: 'Download',
  downloadFile: (name: string) => `Download ${name}`,
  cancelDownload: (name: string) => `Cancel download: ${name}`,
  deleteFile: (name: string) => `Delete ${name}`,
  saveAgainFile: (name: string) => `Save ${name} again`,
  dismissFile: (name: string) => `Dismiss ${name}`,
  saveAgain: 'Save again',
  keptOnPage:
    'Deleted from the drop. A copy stays on this page until you dismiss it, in case it wasn’t saved.',
  downloadAll: 'Download all',
  stopDownloads: 'Stop downloads',
  deleteAll: 'Delete all',
  downloadStarting: 'Decrypting…',
  downloadProgress: (received: number, total: number) =>
    `${formatBytes(received)} of ${formatBytes(total)}`,
  downloaded: 'Downloaded',
  downloadedBurned: (name: string) => `Downloaded “${name}”. It was deleted from the drop.`,
  downloadCancelled: 'Cancelled',
  downloadEndedByBrowser:
    'The browser stopped this download, so the file stays in the drop. If you didn’t cancel it, the browser may be blocking downloads from this site: allow “Automatic downloads” in its settings for this site.',
  downloadStalled: 'Your browser stopped saving the file, so it was kept in the drop. Try again.',
  blobWarnTitle: 'Large download',
  blobWarnBody: (bytes: number) =>
    `This browser has to hold the whole file (${formatBytes(bytes)}) in memory before saving it. On phones and older devices, large files may fail.`,
  blobWarnConfirm: 'Download anyway',
  deleteTitle: (name: string) => `Delete “${name}”?`,
  deleteBody: 'Everyone with the password loses it. This can’t be undone.',
  deleteConfirm: 'Delete',
  deleteAllTitle: 'Delete every file?',
  deleteAllBody: (files: number) =>
    `${plural(files, 'file', 'files')} will be deleted for everyone with the password. This can’t be undone.`,
  deleteAllConfirm: 'Delete all',
  deleteKeyHint: 'Deleting needs an upload key, like uploading.',
  deleteKeyNeeded: 'Enter an upload key to delete.',
  deleted: (name: string) => `Deleted “${name}”`,
  deletedAll: (files: number) => `Deleted ${plural(files, 'file', 'files')}`,

  // ── Upload area ──
  uploadTitle: 'Upload',
  uploadsClosedTitle: 'Uploads are closed',
  uploadsClosedBody:
    'This server isn’t accepting uploads right now. You can still download files from this drop.',
  keyLabel: 'Upload key',
  keyHint: 'Uploading needs a key from the server’s operator. Downloading doesn’t.',
  keyPlaceholder: 'ddk_…',
  keyChecking: 'Checking key…',
  keyIsDropCode: 'That’s a drop password, not an upload key. It wasn’t sent.',
  keyMalformed: 'That isn’t an upload key: keys start with “ddk_”. It wasn’t sent.',
  keyOk: (remaining: number) => `Key accepted · up to ${formatBytes(remaining)} more`,
  keyNeeded: 'Enter your upload key to upload files.',
  forgetKey: 'Forget key',
  keyForgotten: 'Upload key forgotten on this device.',
  ttlLabel: 'Delete after',
  ttlOption: ttlLabel,
  burnLabel: 'Delete after the first download',
  burnHint: 'Expiry still applies if nobody downloads it.',
  dropzone: 'Drop files here',
  dropzoneOr: 'or',
  browse: 'Choose files',
  maxFileSize: (bytes: number) => `Up to ${formatBytes(bytes)} per file`,
  uploadQueued: 'Waiting…',
  uploadPreparing: 'Encrypting…',
  uploadProgress: (sent: number, total: number) => `${formatBytes(sent)} of ${formatBytes(total)}`,
  uploadDone: 'Uploaded',
  uploadCancelled: 'Cancelled',
  uploadPaused: 'Connection lost. Paused: it carries on when you’re back online.',
  uploadResuming: 'Resuming…',
  retryUpload: 'Retry upload',
  cancelUpload: 'Cancel upload',
  leaveWarning: 'Uploads are still running. Leaving cancels them.',

  // ── Errors (codes from shared/contract.ts and the client) ──
  errors: {
    BAD_REQUEST: 'The server rejected the request.',
    POW_INVALID: 'The anti-abuse check failed. Please try again.',
    TTL_INVALID: 'That expiry time isn’t allowed.',
    BAD_CHUNK: 'Part of the file was rejected. Please try again.',
    TICKET_INVALID: 'Your session expired. Please open the drop again.',
    KEY_REQUIRED: 'An upload key is needed for this.',
    UPLOADS_DISABLED: 'Uploads are closed on this server.',
    KEY_INVALID: 'This upload key isn’t valid.',
    KEY_EXPIRED: 'This upload key has expired.',
    NOT_FOUND: 'This file no longer exists.',
    METHOD_NOT_ALLOWED: 'The server rejected the request.',
    QUOTA_DROP_BYTES: 'This drop is full.',
    QUOTA_DROP_FILES: 'This drop has reached its file limit.',
    QUOTA_KEY_LIVE: 'This upload key has too much stored already. Delete something first.',
    UPLOAD_INCOMPLETE: 'The upload didn’t finish. Please try again.',
    GONE: 'This file has expired or was already downloaded.',
    PAYLOAD_TOO_LARGE: 'The request was too large.',
    QUOTA_FILE_SIZE: 'This file is larger than the server allows.',
    RATE_LIMITED: 'Too many attempts. Please wait a while and try again.',
    QUOTA_KEY_DAILY: 'This upload key’s daily volume is used up.',
    INTERNAL: 'The server had a problem. Please try again.',
    QUOTA_GLOBAL: 'The server is full right now.',
    DISK_LOW: 'The server is running out of space.',
    NETWORK: 'Connection problem. Check your network and try again.',
    UNEXPECTED: 'The server sent an unexpected reply.',
  } satisfies Record<ErrorCode | 'NETWORK' | 'UNEXPECTED', string>,
  cryptoErrors: {
    BAD_PARAMS: 'The file couldn’t be processed.',
    BAD_LENGTH: 'The file is damaged: a part has the wrong size.',
    BAD_META: 'The file’s details are damaged.',
    DECRYPT_FAILED: 'The file is damaged or was tampered with. Nothing was saved.',
  } satisfies Record<CryptoErrorCode, string>,
  rateLimitedFor: (seconds: number) =>
    `Too many attempts. Please try again in ${formatDuration(seconds * 1000)}.`,
  unknownError: 'Something went wrong. Please try again.',
  dismiss: 'Dismiss',
} as const;
