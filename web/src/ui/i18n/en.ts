/**
 * English: every user-visible UI string, and the shape (`Messages`) that each other language
 * satisfies, so a missing or misshapen string fails the type check. A new string goes into all
 * five languages in the same commit.
 */
import type { ErrorCode } from '../../../../shared/contract.ts';
import { MAX_PICTURE_BYTES } from '../../../../shared/picture.ts';
import type { CryptoErrorCode } from '../../core/crypto.ts';
import { formatBytes, formatDuration, formatNumber, formatPeriod } from '../../core/format.ts';
import type { Locale } from '../../core/locale.ts';
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from '../../core/password.ts';
import { isolate, type PluralForms, plural } from './text.ts';

const LOCALE: Locale = 'en';
const size = (bytes: number): string => formatBytes(bytes, LOCALE);
const duration = (ms: number): string => formatDuration(ms, LOCALE);
const num = (n: number): string => formatNumber(n, LOCALE);

/** Texts that change with a count. */
export type PluralName = 'files' | 'deleteAllBody' | 'deletedAll';

/** Each language gives every plural form it has (`Intl.PluralRules(…).resolvedOptions()`). */
const PLURALS: Readonly<Record<PluralName, PluralForms>> = {
  files: { one: '# file', other: '# files' },
  deleteAllBody: {
    one: '# file will be deleted for everyone with the password. This can’t be undone.',
    other: '# files will be deleted for everyone with the password. This can’t be undone.',
  },
  deletedAll: { one: 'Deleted # file', other: 'Deleted # files' },
};
const count = (name: PluralName, n: number): string => plural(LOCALE, n, PLURALS[name]);

export const en = {
  plurals: PLURALS,

  appName: 'Dead Drop',
  tagline: 'Anonymous, password-protected file exchange. Files are encrypted in your browser.',

  // ── Footer: the operator's details (M17), when the server gives them ──
  operatorRunBy: (name: string) => `Run by ${isolate(name)}`,
  operatorPrivacy: 'Privacy notice',
  operatorImprint: 'Imprint',
  operatorContact: 'Contact',

  // ── Loading and fatal states ──
  loading: 'Loading…',
  configFailedTitle: 'Can’t reach the server',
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
  passwordHint:
    'To start a new drop, generate a code or a picture. To open one, enter its password or use its picture.',
  passwordPlaceholder: 'e.g. 7KQ2-M9XA-PLWN-R4TD-H3VE',
  generate: 'Generate',
  generated: 'New code generated. Share it only with the people who should get the files.',
  copyPassword: 'Copy password',
  copied: 'Password copied',
  copyFailed: 'Couldn’t copy. Select the password and copy it by hand.',
  showPassword: 'Show password',
  passwordEmpty: 'Enter the drop’s password, or generate a code for a new drop.',
  passwordTooShort: `Custom passwords need at least ${num(MIN_PASSWORD_LENGTH)} characters. Or generate a code.`,
  passwordTooLong: `That password is too long (at most ${num(MAX_PASSWORD_LENGTH)} characters).`,
  passwordTooWeak:
    'That password is too easy to guess: no repeats, sequences like “abcd” or “1234”, or common passwords. Or generate a code.',
  openDrop: 'Open drop',
  opening: 'Opening…',
  cancel: 'Cancel',
  stepKeys: 'Deriving keys from the password',
  stepPow: 'Solving the anti-abuse puzzle',
  stepSession: 'Opening the drop',

  // ── Pictures (M12) ──
  makePicture: 'Picture',
  usePicture: 'Use a picture',
  pictureReading: 'Reading the picture…',
  pictureIsKey:
    'This picture is an upload key: key pictures are tall and grey. Open a drop first, then use it as the upload key.',
  pictureNoDrop:
    'This picture doesn’t open a drop. Drop pictures are square and coloured, and a cropped or edited copy can’t be read.',
  pictureIsDrop:
    'That picture opens a drop: drop pictures are square and coloured. It isn’t an upload key, and nothing was sent.',
  pictureNoKey:
    'This picture isn’t an upload key. Key pictures are tall and grey, and a cropped or edited copy can’t be read.',
  pictureNotImage: 'That file isn’t a picture.',
  pictureTooLarge: `That picture is too large (at most ${size(MAX_PICTURE_BYTES)}).`,
  pictureUnreadable: 'This browser can’t open that picture. Try a PNG or JPEG copy.',
  pictureMakeFailed: 'This browser couldn’t make the picture. Generate a code instead.',
  // Cover mode (M13): what a key picture opens.
  senderTitle: 'Send files',
  senderIntro:
    'Make a drop picture, then upload files to its drop. Send the picture to whoever should get them: choosing it on this page opens the drop.',
  senderMiss:
    'If choosing the picture only compresses it, its drop is empty or expired, or the picture was cropped or edited.',
  newDropPicture: 'New drop picture',
  useDropPicture: 'Use a drop picture',
  pictureSavedTitle: 'Drop picture saved',
  pictureSavedAs: (name: string) =>
    `Saved as “${isolate(name)}”. Send it as a photo or as a file, but don’t crop it.`,
  pictureIsSecret:
    'The picture is the password: anyone who has it and knows this site can open the drop, also when it reaches them through a group chat or a photo backup.',
  pictureCode: 'Its code, if the picture can’t be used',

  // ── Drop view ──
  dropTitle: 'Your drop',
  dropUsage: (files: number, bytes: number, maxFiles: number) =>
    `${count('files', files)} · ${size(bytes)} · up to ${count('files', maxFiles)}`,
  lock: 'Lock',
  lockTitle: 'Lock this drop?',
  lockBusy: 'Uploads and downloads in progress will be cancelled.',
  lockConfirm: 'Lock and cancel transfers',
  locked: 'Drop locked. Its keys were cleared from this page.',
  lockedIdle: (minutes: number) =>
    `Drop locked after ${formatPeriod(minutes * 60, LOCALE)} without use. Its keys were cleared from this page.`,

  // ── File list ──
  filesTitle: 'Files',
  refresh: 'Refresh',
  refreshList: 'Refresh the file list',
  noFiles: 'No files yet. Uploaded files appear here for everyone with the password.',
  unreadableName: '(name can’t be decrypted)',
  fileSize: size,
  expiresIn: (ms: number) => `expires in ${duration(ms)}`,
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
  downloadProgress: (received: number, total: number) => `${size(received)} of ${size(total)}`,
  downloaded: 'Downloaded',
  downloadedBurned: (name: string) =>
    `Downloaded “${isolate(name)}”. It was deleted from the drop.`,
  downloadCancelled: 'Cancelled',
  downloadEndedByBrowser:
    'The browser stopped this download, so the file stays in the drop. If you didn’t cancel it, the browser may be blocking downloads from this site: allow “Automatic downloads” in its settings for this site.',
  downloadStalled: 'Your browser stopped saving the file, so it was kept in the drop. Try again.',
  blobWarnTitle: 'Large download',
  blobWarnBody: (bytes: number) =>
    `This browser has to hold the whole file (${size(bytes)}) in memory before saving it. On phones and older devices, large files may fail.`,
  blobWarnConfirm: 'Download anyway',
  deleteTitle: (name: string) => `Delete “${isolate(name)}”?`,
  deleteBody: 'Everyone with the password loses it. This can’t be undone.',
  deleteConfirm: 'Delete',
  deleteAllTitle: 'Delete every file?',
  deleteAllBody: (files: number) => count('deleteAllBody', files),
  deleteAllConfirm: 'Delete all',
  deleteKeyHint: 'Deleting needs an upload key, like uploading.',
  deleteKeyNeeded: 'Enter an upload key to delete.',
  deleted: (name: string) => `Deleted “${isolate(name)}”`,
  deletedAll: (files: number) => count('deletedAll', files),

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
  keyOk: (remaining: number) => `Key accepted · up to ${size(remaining)} more`,
  keyNeeded: 'Enter your upload key to upload files.',
  forgetKey: 'Forget key',
  keyForgotten: 'Upload key forgotten on this device.',
  ttlLabel: 'Delete after',
  ttlOption: (seconds: number) => formatPeriod(seconds, LOCALE),
  burnLabel: 'Delete after the first download',
  burnHint: 'Expiry still applies if nobody downloads it.',
  dropzone: 'Drop files here',
  dropzoneOr: 'or',
  browse: 'Choose files',
  maxFileSize: (bytes: number) => `Up to ${size(bytes)} per file`,
  uploadQueued: 'Waiting…',
  uploadPreparing: 'Encrypting…',
  uploadProgress: (sent: number, total: number) => `${size(sent)} of ${size(total)}`,
  uploadDone: 'Uploaded',
  uploadCancelled: 'Cancelled',
  uploadPaused: 'Connection lost. Paused: it carries on when you’re back online.',
  uploadResuming: 'Resuming…',
  retryUpload: (name: string) => `Retry upload: ${name}`,
  cancelUpload: (name: string) => `Cancel upload: ${name}`,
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
    `Too many attempts. Please try again in ${duration(seconds * 1000)}.`,
  unknownError: 'Something went wrong. Please try again.',
  dismiss: 'Dismiss',
};

/** Every UI string, as each language gives it. */
export type Messages = typeof en;
