/**
 * HTTP + data-format contract shared by the server and the browser client.
 * Only types, constants and trivial path builders live here: no Node or DOM dependencies.
 * Spec: docs/PLAN.md §3 (crypto format) and §4 (API).
 */

// ─── Versions & paths ────────────────────────────────────────────────────────

export const API_PREFIX = '/api/v1';
export const HEALTH_PATH = '/healthz';
export const STATUS_PATH = '/status';

/** Version of the on-disk/wire crypto format. Bump only with a migration plan. */
export const FORMAT_VERSION = 1;

// ─── Crypto format v1 (changing any value below breaks every existing drop) ──

/** Plaintext bytes per chunk; every chunk but the last is exactly this long. */
export const CHUNK_SIZE = 4 * 1024 * 1024;
/** AES-GCM authentication tag appended to every encrypted chunk and to the meta blob. */
export const TAG_BYTES = 16;
export const KDF_NAME = 'PBKDF2-SHA256';
export const KDF_SALT_BYTES = 16;
export const DEFAULT_KDF_ITERATIONS = 600_000;
/** Clients refuse weaker server-provided parameters (defence against misconfiguration). */
export const MIN_KDF_ITERATIONS = 100_000;
export const MAX_KDF_ITERATIONS = 10_000_000;
export const LOOKUP_ID_BYTES = 32;
/**
 * The server's secret for one drop, HMAC(instance secret, lookupId), returned with every session.
 * The meta and file keys depend on it, so a copy of drops/ without instance.json can't test a
 * password guess (review L9).
 */
export const DROP_SECRET_BYTES = 32;
export const FILE_SALT_BYTES = 16;
export const META_IV_BYTES = 12;
/** Upper bound for the base64url-encoded meta blob (iv ‖ ciphertext ‖ tag). */
export const META_MAX_ENCODED_LENGTH = 4096;
export const HKDF_INFO = {
  lookup: 'dead-drop/v1/lookup',
  drop: 'dead-drop/v1/drop',
  meta: 'dead-drop/v1/meta',
  file: 'dead-drop/v1/file',
} as const;
/** Chunk AAD = "dd1" ‖ u8(isFinal); chunk nonce = 96-bit big-endian chunk index. */
export const CHUNK_AAD_PREFIX = 'dd1';
/** Meta AAD = "dd1-meta" ‖ fileSalt, which binds each meta blob to its own file. */
export const META_AAD_PREFIX = 'dd1-meta';

// ─── Proof of work ───────────────────────────────────────────────────────────
// seed   = SHA-256(UTF-8(token))
// digest = SHA-256(seed ‖ u64be(nonce)),  0 ≤ nonce ≤ Number.MAX_SAFE_INTEGER
// valid  ⇔ digest has ≥ difficulty leading zero bits

export const MAX_POW_DIFFICULTY = 64;

// ─── Transfers ───────────────────────────────────────────────────────────────

/**
 * Chunk requests (uploads and downloads together) one session ticket may have in progress at
 * once; more get RATE_LIMITED. Slow readers or writers can't hold connections without bound.
 */
export const CHUNK_REQUESTS_PER_TICKET = 16;
/** What the page itself runs at most, across all its transfers: well under the server's cap. */
export const CHUNK_REQUESTS_AT_ONCE = 8;

// ─── Identifiers & headers ───────────────────────────────────────────────────

/** uploadId / fileId: 16 random bytes, base64url without padding. */
export const ID_BYTES = 16;
export const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
/** lookupId: 32 bytes, base64url without padding. */
export const LOOKUP_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** Upload key header. Session tickets use `Authorization: Bearer <ticket>`. */
export const UPLOAD_KEY_HEADER = 'x-upload-key';
/**
 * Upload keys: `ddk_` + 32 random bytes in base64url. The server rejects anything else, and the
 * browser never sends anything else (a drop password pasted by mistake must not reach the server).
 */
export const UPLOAD_KEY_PREFIX = 'ddk_';
export const UPLOAD_KEY_PATTERN = /^ddk_[A-Za-z0-9_-]{43}$/;
/** The random bytes of an upload key, after its prefix. */
export const UPLOAD_KEY_BYTES = 32;

// ─── Generated drop codes ────────────────────────────────────────────────────
// A code's canonical form is what key derivation reads (web/src/core/password.ts), and a drop
// picture carries its symbols (shared/picture.ts), so both are frozen.

/** Crockford base32: no I, L, O, U. 32 symbols, so `byte & 31` is unbiased. */
export const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const CODE_GROUPS = 5;
export const CODE_GROUP_LENGTH = 4;
/** 20 symbols × 5 bits = 100 bits of entropy. */
export const CODE_LENGTH = CODE_GROUPS * CODE_GROUP_LENGTH;

/** The API's paths. `index` may be a `:index` placeholder when the server registers a route. */
export interface ApiRoutes {
  readonly pow: string;
  readonly session: string;
  readonly files: string;
  readonly keyCheck: string;
  readonly uploads: string;
  upload(uploadId: string): string;
  uploadChunk(uploadId: string, index: number | string): string;
  uploadComplete(uploadId: string): string;
  file(fileId: string): string;
  fileChunk(fileId: string, index: number | string): string;
  fileClaim(fileId: string): string;
}

export const ROUTES = {
  config: `${API_PREFIX}/config`,
  pow: `${API_PREFIX}/pow`,
  session: `${API_PREFIX}/session`,
  files: `${API_PREFIX}/files`,
  keyCheck: `${API_PREFIX}/keys/check`,
  uploads: `${API_PREFIX}/uploads`,
  upload: (uploadId: string) => `${API_PREFIX}/uploads/${uploadId}`,
  // `index` may be a `:index` placeholder when the server registers the route.
  uploadChunk: (uploadId: string, index: number | string) =>
    `${API_PREFIX}/uploads/${uploadId}/chunks/${index}`,
  uploadComplete: (uploadId: string) => `${API_PREFIX}/uploads/${uploadId}/complete`,
  file: (fileId: string) => `${API_PREFIX}/files/${fileId}`,
  fileChunk: (fileId: string, index: number | string) =>
    `${API_PREFIX}/files/${fileId}/chunks/${index}`,
  fileClaim: (fileId: string) => `${API_PREFIX}/files/${fileId}/claim`,
} as const satisfies ApiRoutes & { readonly config: string };

/**
 * Cover mode's paths (DD_COVER, M14): what an image compressor's API might have, at the site's
 * root. The plain paths are 404s in cover mode, and these without it. No config route: the cover's
 * page carries the config (COVER_SETTINGS_META).
 */
export const COVER_ROUTES = {
  pow: '/queue',
  session: '/jobs',
  keyCheck: '/account',
  files: '/results',
  uploads: '/images',
  upload: (uploadId: string) => `/images/${uploadId}`,
  uploadChunk: (uploadId: string, index: number | string) => `/images/${uploadId}/${index}`,
  uploadComplete: (uploadId: string) => `/images/${uploadId}/compress`,
  file: (fileId: string) => `/results/${fileId}`,
  fileChunk: (fileId: string, index: number | string) => `/results/${fileId}/${index}.png`,
  fileClaim: (fileId: string) => `/results/${fileId}/seen`,
} as const satisfies ApiRoutes;

/** How the API speaks: its paths, its key header and the chunks' form. */
export interface ApiDialect {
  readonly routes: ApiRoutes;
  /** `GET` for the public config; null in cover mode, whose page carries it. */
  readonly config: string | null;
  /** The upload key's header. */
  readonly keyHeader: string;
  /** Chunks travel both ways as PNG files (`image/png`, shared/png-chunk.ts), not raw. */
  readonly pngChunks: boolean;
}

export const PLAIN_API: ApiDialect = {
  routes: ROUTES,
  config: ROUTES.config,
  keyHeader: UPLOAD_KEY_HEADER,
  pngChunks: false,
};

export const COVER_API: ApiDialect = {
  routes: COVER_ROUTES,
  config: null,
  keyHeader: 'x-api-key',
  pngChunks: true,
};

// Cover mode's names for the app's own files (M14), relative to the site's root: the server serves
// app.js, styles.css and sw.js under them, to a browser with the cover cookie, and nothing else of
// the app. A compressor often loads a large codec once the first image arrives.
export const COVER_APP_SCRIPT = 'assets/codec.js';
export const COVER_APP_STYLES = 'assets/editor.css';
export const COVER_DOWNLOAD_WORKER = 'save.js';
/** The download worker's scope in cover mode, in place of `_download/`. */
export const COVER_DOWNLOAD_SCOPE = 'save/';
/**
 * The `<meta name>` of the cover's page that carries the public config (PublicConfig, as JSON,
 * base64url-encoded), so no config route is left to find. The page's file holds the element with an
 * empty `content`, which the server fills.
 */
export const COVER_SETTINGS_META = 'settings';

// ─── Errors ──────────────────────────────────────────────────────────────────

/** Every API error code and the HTTP status it is sent with. */
export const ERROR_STATUS = {
  BAD_REQUEST: 400,
  POW_INVALID: 400,
  TTL_INVALID: 400,
  BAD_CHUNK: 400,
  TICKET_INVALID: 401,
  KEY_REQUIRED: 401,
  UPLOADS_DISABLED: 403,
  KEY_INVALID: 403,
  KEY_EXPIRED: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  QUOTA_DROP_BYTES: 409,
  QUOTA_DROP_FILES: 409,
  QUOTA_KEY_LIVE: 409,
  UPLOAD_INCOMPLETE: 409,
  GONE: 410,
  PAYLOAD_TOO_LARGE: 413,
  QUOTA_FILE_SIZE: 413,
  RATE_LIMITED: 429,
  QUOTA_KEY_DAILY: 429,
  INTERNAL: 500,
  QUOTA_GLOBAL: 507,
  DISK_LOW: 507,
} as const satisfies Record<string, number>;

export type ErrorCode = keyof typeof ERROR_STATUS;
export const ERROR_CODES = Object.keys(ERROR_STATUS) as readonly ErrorCode[];

export interface ErrorBody {
  readonly error: {
    readonly code: ErrorCode;
    readonly message: string;
  };
}

// ─── Payloads (all timestamps are epoch milliseconds) ───────────────────────

export interface HealthResponse {
  readonly ok: true;
  readonly version: string;
}

/**
 * GET /status (below the base path, like HEALTH_PATH): for the operator, answered only to a
 * request from the machine itself that no proxy forwarded (review M8).
 */
export interface StatusResponse {
  /** False while every new upload is refused for want of room: see `refusing`. */
  readonly ok: boolean;
  readonly version: string;
  /** What every new upload gets now, however small; each code once. */
  readonly refusing: readonly ('DISK_LOW' | 'QUOTA_GLOBAL')[];
  readonly uploads: {
    /** Whether any upload key is active. */
    readonly enabled: boolean;
    readonly inProgress: number;
  };
  /** Files stored plus uploads in progress, and their bytes as the quotas count them. */
  readonly stored: {
    readonly files: number;
    readonly maxFiles: number;
    readonly bytes: number;
    readonly maxBytes: number;
  };
  /** Free space less what uploads in progress have yet to write, and the floor uploads stop at. */
  readonly disk: {
    readonly freeBytes: number;
    readonly floorBytes: number;
    /** null where the filesystem reports no inode counts (btrfs). */
    readonly freeInodes: number | null;
    readonly floorInodes: number | null;
  };
  /** What a challenge asks now, and `DD_POW_DIFFICULTY`, which a surge raises it from. */
  readonly pow: { readonly difficulty: number; readonly floor: number };
}

/** GET /api/v1/config */
export interface PublicConfig {
  /** The server's version; left out in cover mode (DD_COVER, M13), which names nothing. */
  readonly version?: string;
  readonly formatVersion: typeof FORMAT_VERSION;
  readonly kdf: {
    readonly name: typeof KDF_NAME;
    readonly iterations: number;
    /** base64url, KDF_SALT_BYTES long; fixed per deployment */
    readonly salt: string;
  };
  readonly limits: {
    readonly maxFileBytes: number;
    readonly maxDropBytes: number;
    readonly maxDropFiles: number;
    readonly ttlChoicesSeconds: readonly number[];
    readonly defaultTtlSeconds: number;
    readonly blobFallbackWarnBytes: number;
  };
  readonly pow: { readonly difficulty: number };
  readonly uploadsEnabled: boolean;
  /**
   * Who runs the instance, and links to their pages (DD_OPERATOR_*, M17): left out when none is
   * set, and always in cover mode, which refuses them. `shared/operator.ts` has the rules.
   */
  readonly operator?: OperatorDetails;
}

/** The operator's details (M17): each one optional, at least one present. */
export interface OperatorDetails {
  readonly name?: string;
  readonly privacyUrl?: string;
  readonly imprintUrl?: string;
  readonly contactUrl?: string;
}

/** POST /api/v1/pow */
export interface PowChallenge {
  readonly token: string;
  readonly difficulty: number;
  readonly expiresAt: number;
}

export interface PowSolution {
  readonly token: string;
  readonly nonce: number;
}

/** POST /api/v1/session (request) */
export interface SessionRequest {
  /** base64url(LOOKUP_ID_BYTES) derived from the password; see §3 */
  readonly lookupId: string;
  readonly pow: PowSolution;
}

export interface DropUsage {
  readonly files: number;
  /** Sum of plaintext sizes of published files */
  readonly bytes: number;
}

export interface FileInfo {
  readonly id: string;
  /** Plaintext size in bytes; the ciphertext layout follows from it (shared/layout.ts). */
  readonly size: number;
  /** base64url(FILE_SALT_BYTES) */
  readonly fileSalt: string;
  /** base64url(iv ‖ AES-GCM(meta JSON)) */
  readonly meta: string;
  readonly burn: boolean;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** A burn-after-download file whose download has been confirmed; it is about to be deleted. */
  readonly claimed: boolean;
}

/** POST /api/v1/session (response) */
export interface SessionResponse {
  /** Opaque bearer token bound to this drop; send as `Authorization: Bearer <ticket>`. */
  readonly ticket: string;
  readonly expiresAt: number;
  /**
   * base64url, DROP_SECRET_BYTES: the server's secret for this drop, which the meta and file keys
   * depend on (format v1). The same for every session of the drop; never stored or logged.
   */
  readonly dropSecret: string;
  readonly files: readonly FileInfo[];
  readonly usage: DropUsage;
}

/** GET /api/v1/files */
export interface FilesResponse {
  readonly files: readonly FileInfo[];
  readonly usage: DropUsage;
}

/** POST /api/v1/keys/check */
export interface KeyCheckResponse {
  readonly ok: true;
  readonly remainingDailyBytes: number;
  readonly remainingLiveBytes: number;
  /** Files the key may still store; 0 refuses every upload with QUOTA_KEY_LIVE. */
  readonly remainingLiveFiles: number;
  readonly expiresAt: number | null;
}

/** POST /api/v1/uploads (request) */
export interface CreateUploadRequest {
  readonly size: number;
  /** Must equal chunkCount(size); sent explicitly so mismatches fail loudly. */
  readonly chunkCount: number;
  readonly fileSalt: string;
  readonly meta: string;
  readonly ttlSeconds: number;
  readonly burn: boolean;
  /**
   * Chosen by the client (ID_BYTES random bytes, base64url) and the same for every retry: a
   * request repeated after a lost reply gets the upload it already started, not a second one.
   */
  readonly requestId?: string;
}

/** POST /api/v1/uploads (response) */
export interface CreateUploadResponse {
  readonly uploadId: string;
  readonly fileId: string;
}

/** POST /api/v1/uploads/{uploadId}/complete */
export interface CompleteUploadResponse {
  readonly file: FileInfo;
}

/** POST /api/v1/files/{fileId}/claim */
export interface ClaimResponse {
  /** True for burn files: they will be deleted at `deleteAt`. */
  readonly deleted: boolean;
  readonly deleteAt: number | null;
}

/** DELETE /api/v1/files */
export interface DeleteAllResponse {
  readonly deleted: number;
}
