# Dead Drop — Implementation Plan

Anonymous, password-protected file exchange with end-to-end (in-browser) encryption.
There's no sign-up. Uploading needs an upload key the operator hands out; downloading needs only the drop's password.

Status: **approved 2026-12-07**. Work proceeds one milestone per session: tick the box below, then commit.

## Progress

- [x] M0 — Conventions & scaffold (AGENTS.md, tooling, smoke tests)
- [x] M1 — Shared contract & web crypto core
- [x] M2 — Server foundation: config, storage, index, PoW, sessions
- [x] M3 — Upload keys & CLI (hot reload, expiry, quotas, purge, stats)
- [x] M4 — Upload pipeline & quota enforcement
- [x] M5 — Download, claim/burn, delete, sweeper
- [x] M6 — UI: unlock view & upload
- [x] M7 — UI: download (SW streaming + Blob fallback), delete, download all
- [x] M8 — Hardening, Docker, nginx, full E2E on the container
- [x] M9 — Base path: serve under a configurable URL path (`DD_BASE_PATH`) as well as at the root
- [ ] M10 — Single executable: Node, the server and the web page in one Linux binary

---

## 1. Decisions (from the interrogation rounds)

| #   | Topic              | Decision                                                                                                                                                                                                                |
| --- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Backend            | **Node.js 24 + TypeScript**, run directly via Node's built-in type stripping (no server build step). No npm packages at runtime.                                                                                        |
| 2   | Storage            | **Filesystem only.** One folder per drop, a JSON record per file, an in-memory index rebuilt from disk at startup. Single process.                                                                                      |
| 3   | UI                 | **Vanilla TypeScript** bundled by esbuild (build-time only), with **hand-written CSS copying shadcn/ui design tokens** (zinc palette, radius, focus rings, light/dark). No runtime dependencies.                        |
| 4   | Deploy             | **Docker image** (node:24-alpine, non-root, read-only rootfs, `/data` volume) **plus an nginx server-block snippet**. A systemd unit is provided as an alternative.                                                     |
| 5   | Encryption         | **End-to-end in the browser + TLS.** PBKDF2-SHA256 (600k iterations, per-deployment salt) → HKDF split into a lookup ID and encryption keys. AES-256-GCM in 4 MiB chunks. File names and types are encrypted too.       |
| 6   | Passwords          | A **generated code is the default** (`7KQ2-M9XA-PLWN-R4TD-H3VE`, 100 bits). Custom passwords are allowed if **≥ 12 characters**.                                                                                        |
| 7   | Access control     | **Per-IP rate limits + proof-of-work + a managed list of upload keys**, each revocable on its own.                                                                                                                      |
| 8   | Privacy            | **No IPs or drop IDs persisted or logged.** Rate-limit state lives in memory only. Secrets travel in headers and bodies, never in URLs.                                                                                 |
| 9   | Empty key list     | **Uploads disabled** (secure default). Downloads still work.                                                                                                                                                            |
| 10  | Key management     | **CLI subcommand** (`dead-drop keys add/list/revoke`) editing `/data/keys.json`, **hot-reloaded** (a watcher applies changes in ~0.1 s; a poll guarantees ≤ 2 s). Only SHA-256 hashes of keys are stored.               |
| 11  | Key features       | **Revoke with `--purge`**, **optional expiry date**, **per-key quotas** (24 h volume + live bytes), **usage stats** in `keys list`.                                                                                     |
| 12  | Key in UI          | An "Upload key" field, **remembered in localStorage** by default, with a "Forget key" link. Sent only on upload/delete calls.                                                                                           |
| 13  | After download     | **Uploader chooses per batch; "delete after first download" is on by default.** Burn happens after the downloader's browser confirms full decryption (5 min grace). Expiry is the backstop.                             |
| 14  | Expiry             | **1h / 1d / 3d / 7d presets, default 1d**, chosen per batch. The server enforces `MAX_TTL` = 7d.                                                                                                                        |
| 15  | Limits             | **Small server profile** (see §6). All limits are env-configurable; per-key quotas are also set via the CLI.                                                                                                            |
| 16  | Big downloads      | **Service-worker streaming download + in-memory Blob fallback**, with a warning above 256 MiB on the fallback path.                                                                                                     |
| 17  | Layout             | **Unlock, then one view**: a password opens a drop; the view shows its file list and the upload area together.                                                                                                          |
| 18  | Share link         | **None.** Only the password is shared. Nothing secret ever appears in a URL.                                                                                                                                            |
| 19  | Manual delete      | **Needs the password + any valid upload key.** Recipients without a key can only download. (Burn-after-download needs no key.)                                                                                          |
| 20  | Download all       | **Per-file downloads, plus a sequential "Download all".**                                                                                                                                                               |
| 21  | Interrupted upload | **Each chunk retries 3× with backoff; no resume across reloads.** Partial uploads are purged after 1 h idle.                                                                                                            |
| 22  | Language           | **English only**, with all UI strings in one module (`web/src/ui/strings.ts`).                                                                                                                                          |
| 23  | E2E matrix         | Playwright: **Chromium desktop 1366×768, Firefox desktop, Pixel 7 (Chromium), iPhone 14 (WebKit).**                                                                                                                     |
| 24  | Base path          | **`DD_BASE_PATH`** (default `/`): the app serves only below it. **One build serves any path**: the page resolves every URL against the folder `app.js` came from. A (sub)domain of its own stays the recommended setup. |
| 25  | Single binary      | **Optional single executable** (Node's SEA): one Linux x64 file with Node, the bundled server and the web page. Development, tests and the Docker image keep running the TypeScript directly.                           |

### Technical defaults I chose (push back at approval if needed)

- **One proof-of-work per "Open drop".** Opening a drop = solving PoW + `POST /api/v1/session`, which returns a signed, short-lived **session ticket** (6 h) bound to the drop. Every later call carries `Authorization: Bearer <ticket>`. If a ticket expires mid-task, the client quietly opens a new session.
- **Dev dependencies only:** `typescript`, `esbuild`, `@types/node`, `@playwright/test`, `@biomejs/biome` (lint + format). Tests use the built-in `node:test`.
- **Downloads are fetched per chunk** (`GET …/chunks/{i}`), so retries happen per chunk and no Range logic is needed.
- **Generated codes are canonicalized**: case-insensitive, dashes and spaces optional, Crockford look-alikes (`O→0`, `I/L→1`). Custom passwords are only NFC-normalized and trimmed.
- **Startup refuses** to run if `drops/` holds data but `instance.json` (salt/secret) is missing, rather than silently orphaning every drop.
- **Malformed `keys.json`** (for example after a bad hand edit): the server keeps the last good key set and logs an error. Parsing is strict (unknown fields are typos, so they're errors), and a deleted `keys.json` means no keys. An **unreadable** one (EACCES: written by another user) also means no keys until it reads again, since a revoke must not fail open; `keys.unreadable` is logged once per spell. The CLI refuses to write `keys.json` as anyone but the data directory's owner; as root it hands the file to that owner (review L4).
- **Upload keys** look like `ddk_` + 43 base64url characters (256 bits). The CLI prints a key once, on stdout, with everything else on stderr, so `KEY=$(dead-drop keys add alice)` captures just the key. A label is unique among unrevoked keys, ignoring case. `revoke` takes a label or an ID. Running `revoke --purge` on an already-revoked key adds the purge. `--expires` takes `YYYY-MM-DD` (valid through that day, UTC), an ISO timestamp with a time zone, or a duration such as `30d`.
- **Key errors:** with no usable key, every check gets `UPLOADS_DISABLED`. Otherwise a missing key gets `KEY_REQUIRED`, an unknown or revoked key gets `KEY_INVALID` (they are indistinguishable), and an expired key gets `KEY_EXPIRED`.
- **keys.json hot reload:** the server watches the data directory rather than the file, because the CLI renames a temp file over `keys.json` and a watch on the file reports that unreliably. It reloads 100 ms after the last event, so an editor's multi-step save is read once. It also polls every 2 s regardless, because watchers miss changes on Docker Desktop bind mounts and network filesystems (and fail when inotify watches run out), and a revoke must never depend on an event arriving.
- **CLI runs take a lock** (`keys.json.lock`, holding the PID and a token of the run), so two concurrent runs can't lose a revoke. A lock is held while younger than 10 s whatever its PID says (a PID can't be checked across PID namespaces), and stale once its process is dead, or once it is 10 minutes old. A stale lock is taken over under a second lock (`keys.json.lock.takeover`), checked again there, and replaced by renaming a new lock over it, so the lock path is never empty and two takeovers can't both win. A run removes only its own lock (review L5).
- **Quota accounting:** every quota counts the declared **plaintext** size, including `DD_MAX_TOTAL_BYTES`; the ciphertext overhead (16 B per 4 MiB) is left to the disk floor. The daily key quota counts completed uploads plus uploads in progress, so a cancelled upload costs nothing. The disk floor counts the ciphertext that uploads in progress have yet to write.
- **Upload rules:** `ttlSeconds` may be any whole number from 60 to `DD_MAX_TTL` (the presets are the UI's choice), and expiry runs from completion. A chunk PUT must declare a `Content-Length` equal to the chunk's exact ciphertext length. Each chunk PUT and the completion re-check the upload key, so a key revoked or expired mid-upload aborts the upload and frees its space. Completion needs the key that started the upload. An upload accepts at most 4 writes per chunk in total (first try + 3 retries) and is cancelled after that. Upload sessions live in memory only. A request has no total time limit: the app cuts a connection after 2 min in which no data moved (`IDLE_TIMEOUT_MS`), so chunks arrive on slow links too (review M4; a 5-minute total cut every chunk below ~335 kbit/s, because the page sends three at once).
- **Burn and expiry:** a claim needs no key, is idempotent (the first claim time stands) and is a no-op for keep files. Once a burn file is claimed, chunk 0 is `GONE`, so no new download can start; the other chunks are served until the grace period ends, so downloads already under way can finish. Anyone holding the password can download before the claim anyway, so burn limits how long a file stays available, not who can read it. An expired file, or a burn file past its grace, is hidden and `GONE` at once; the sweeper then deletes it (`NOT_FOUND` from then on).
- **Deleting:** "delete all" deletes the drop's published files (uploads in progress are not touched) and returns how many were still available.
- **Download client:** fetches chunks in order with 2 more in flight, and checks that the encrypted metadata's size matches the listed size before fetching anything. It claims a burn file only after the last chunk was verified and the sink closed; a failed claim doesn't fail the download. "Download all" runs one file at a time and carries on past a file that fails.
- **Upload client:** retries network failures and 5xx responses except 507 (a full disk won't empty in seconds), waiting 0.5 s, 1 s, 2 s (±25 % jitter). A failed or cancelled upload is released with a best-effort `DELETE`. On `TICKET_INVALID` it opens a new session once (concurrent requests share the renewal) and retries.
- **Git:** `git init` in M0, one commit per milestone, no remote unless you add one.

---

## 2. Threat model (what E2E buys us, and what it doesn't)

**Protected against:** TLS-intercepting proxies and other men in the middle; nginx and app logs; theft of the disk or backups without the password; a curious operator (contents, names and types are all ciphertext); tampering, reordering or truncation of stored data (detected by AEAD with a final-chunk flag).

**Not protected against:** a compromised server serving altered JavaScript (inherent to web-delivered crypto); a weak custom password if both the data dir and `instance.json` are stolen (offline brute force, slowed by 600k PBKDF2 iterations); file sizes and timing, which the server sees; recipients forwarding files; under a base path, the other apps on the same origin, since browsers isolate origins, not paths (they share browser storage, and a service worker registered for the whole site also handles Dead Drop's page).

---

## 3. Crypto format v1 (`web/src/core/crypto.ts`, constants in `shared/contract.ts`)

```
password  → canonicalize (generated-code form, or NFC+trim) → UTF-8
master    = PBKDF2-SHA256(password, salt = instance.kdfSalt (16 B, from /api/v1/config), 600_000 it, 256 bit)
lookupId  = HKDF-SHA256(master, salt = ∅, info = "dead-drop/v1/lookup", 32 B)   → sent to server (base64url)
metaKey   = HKDF-SHA256(master, salt = ∅, info = "dead-drop/v1/meta")           → AES-256-GCM, never leaves browser
fileKey   = HKDF-SHA256(master, salt = fileSalt (16 B random per file), info = "dead-drop/v1/file") → AES-256-GCM

chunk i   = AES-GCM(fileKey, nonce = 96-bit big-endian i, aad = "dd1" ‖ u8(isFinal), plaintext ≤ 4 MiB)
chunkCount = max(1, ceil(size / 4 MiB))      // a 0-byte file is 1 empty final chunk
cipherSize = size + 16 × chunkCount
meta      = AES-GCM(metaKey, iv = random 12 B, aad = "dd1-meta" ‖ fileSalt,
                    JSON {v:1, name, type, size, lastModified})            // ≤ 4 KiB
```

The server stores `dropKey = HMAC-SHA256(instance.serverSecret, lookupId)` as the folder name, so leaked folder names can't be matched to passwords without the secret.

**Proof of work:** `seed = SHA-256(UTF-8(token))`, `digest = SHA-256(seed ‖ u64be(nonce))` with `0 ≤ nonce ≤ 2^53−1`. The solution is valid when the digest has at least `difficulty` leading zero bits. Since 40 bytes fit in one SHA-256 block, the client's pure-TS solver costs one compression per attempt.

The format is frozen by golden vectors computed independently with node:crypto (`test/unit/web/crypto.test.ts`). The chunk size is part of format v1, not a server setting.

---

## 4. HTTP API v1 (types and error codes live in `shared/contract.ts`)

| Method & path                               | Auth           | Purpose                                                                                                                                                                 |
| ------------------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/config`                        | —              | Version, format version, KDF params + salt, limits, TTL choices, PoW difficulty, `uploadsEnabled`                                                                       |
| `POST /api/v1/pow`                          | —              | Issue a stateless, HMAC-signed challenge (2 min, single use). Body `{}` as `application/json`                                                                           |
| `POST /api/v1/session`                      | PoW in body    | `{lookupId, pow}` → `{ticket, expiresAt, files[], usage}`                                                                                                               |
| `GET /api/v1/files`                         | ticket         | Refresh the listing: encrypted meta, sizes, expiry, burn flag, claimed state                                                                                            |
| `POST /api/v1/keys/check`                   | `X-Upload-Key` | Validate a key before sending bytes → `{ok, remainingDailyBytes, remainingLiveBytes, remainingLiveFiles, expiresAt}`                                                    |
| `POST /api/v1/uploads`                      | ticket + key   | `{size, chunkCount, fileSalt, meta, ttlSeconds, burn, requestId?}` → reserve quota → `{uploadId, fileId}`; a repeat with the same `requestId` gets the same open upload |
| `PUT /api/v1/uploads/{uploadId}/chunks/{i}` | ticket         | Raw ciphertext chunk; `Content-Length` must be its exact length; idempotent re-PUT                                                                                      |
| `POST /api/v1/uploads/{uploadId}/complete`  | ticket + key   | All chunks present, same key as at init → atomically publish the file; a repeat within 10 min gets the same file                                                        |
| `DELETE /api/v1/uploads/{uploadId}`         | ticket         | Cancel and release the reservation                                                                                                                                      |
| `GET /api/v1/files/{fileId}/chunks/{i}`     | ticket         | Ciphertext chunk; `no-store`. 410 once expired; chunk 0 also 410 once a burn file is claimed                                                                            |
| `POST /api/v1/files/{fileId}/claim`         | ticket         | The downloader confirms full decryption → burn files are deleted after a 5 min grace                                                                                    |
| `DELETE /api/v1/files/{fileId}`             | ticket + key   | Manual delete                                                                                                                                                           |
| `DELETE /api/v1/files`                      | ticket + key   | Delete every published file in the drop → `{deleted}`                                                                                                                   |
| `GET /healthz`                              | —              | Liveness                                                                                                                                                                |

Every path is below `DD_BASE_PATH` (§6): with `/drop`, the config is at `/drop/api/v1/config` and liveness at `/drop/healthz`. `/drop` itself redirects to `/drop/`; nothing outside the base path is answered. A request target that isn't canonical, i.e. not exactly what a browser sends (a `\`, dot segments, a leading `//`, a fragment, characters the URL parser would escape), gets 400 `BAD_REQUEST` before any routing: nginx could have read it differently (review L1).

API requests that a browser sends for a page of another site get 400 `BAD_REQUEST` before any handler runs: `Sec-Fetch-Site` other than `same-origin` or `none`, or, from browsers without it, an `Origin` whose host isn't the request's (`server/http/request-origin.ts`). Each rate-limited route also checks, before charging its limit, what such a page can't send without a CORS preflight: the `application/json` type (`/pow`, `/session`, `/uploads`), the ticket (`/uploads`) and the upload key (`/keys/check`, `/uploads`). So no page can spend a visitor's budgets (review L2).

Errors use one envelope, `{ "error": { "code": "QUOTA_DROP_BYTES", "message": "…" } }`, with stable codes: `RATE_LIMITED` (+`Retry-After`), `POW_INVALID`, `TICKET_INVALID`, `UPLOADS_DISABLED`, `KEY_REQUIRED`, `KEY_INVALID`, `KEY_EXPIRED`, `QUOTA_FILE_SIZE`, `QUOTA_DROP_BYTES`, `QUOTA_DROP_FILES`, `QUOTA_KEY_DAILY`, `QUOTA_KEY_LIVE`, `QUOTA_GLOBAL`, `DISK_LOW`, `BAD_CHUNK`, `UPLOAD_INCOMPLETE`, `BAD_REQUEST`, `NOT_FOUND`, `METHOD_NOT_ALLOWED`, `GONE`, `TTL_INVALID`, `PAYLOAD_TOO_LARGE`, `INTERNAL`. `shared/contract.ts` (`ERROR_STATUS`) maps each code to its HTTP status. All timestamps are epoch milliseconds.

The app sets these headers itself: a strict CSP (`default-src 'self'`, no inline script, `frame-ancestors 'none'`), `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Opener-Policy: same-origin`, and `Cache-Control: no-store` on all `/api`. HSTS is set in nginx.

---

## 5. Storage layout (filesystem is the source of truth)

```
/data
├─ instance.json          {formatVersion, kdfSalt, kdfIterations, serverSecret, createdAt}  (0600, created on first start)
├─ keys.json              CLI-owned (0600): {version:1, keys:[{id, label, sha256, createdAt, expiresAt?, quota:{dailyBytes?, liveBytes?, liveFiles?}, revokedAt?, purge?}]}
├─ keys.json.lock         held by a running `keys add|revoke` (PID and token inside; …takeover while taking over a stale one)
├─ key-usage.json         server-owned: {version:1, keys:{<keyId>: {totalBytes, hourly24h:[[hourStartMs, bytes]…], lastUsedDay}}}  (flushed ≤ 60 s)
└─ drops/<dropKey>/
   ├─ <fileId>.json       {v:1, id, size, fileSalt, meta, burn, createdAt, expiresAt, claimedAt|null, keyId}  (published files only)
   ├─ <fileId>.bin        published ciphertext
   └─ <fileId>.part       upload in progress (chunks written at offset i × (4 MiB + 16))
```

- Every JSON write goes to a temp file, then fsync, then rename. Each data file has a single writer: `keys.json` is written by the CLI and `key-usage.json` by the server. Purges requested via the CLI are carried out by the server whenever it loads a changed `keys.json`, and at startup. It deletes each file's record before its `.bin`.
- A record exists only for a **published** file, so it has no state field. Ciphertext size and chunk count follow from `size` (`shared/layout.ts`). Publish order is `.part` → fsync → rename to `.bin` → atomic write of `.json`.
- At startup the server reads `keys.json` first, then scans `drops/` (16 drop folders at a time) and rebuilds the index (files and bytes per drop, per key and globally). The index keeps each record without its `meta` (about 300 B per file instead of up to 4.4 KB); listing a drop reads the meta from its records. The scan doubles as crash recovery. It deletes:
  - `.part` and temp files (upload sessions are memory-only);
  - `.bin` files without a record, and records without a `.bin`;
  - records that fail strict validation (including an `id` that doesn't match the file name);
  - records whose `.bin` has the wrong size;
  - expired files, burn files claimed longer ago than the grace period, and drop folders left empty;
  - files of keys revoked with `--purge`, without indexing them: a purge works even when loading everything is what keeps failing (REVIEW.md M2).

  Entries it doesn't recognise are counted and left alone. `instance.json` stores `kdfIterations`, because changing `DD_KDF_ITERATIONS` later must not change existing drops' keys: the server keeps the stored value and logs a warning.
- **Sweeper**, every 60 s: deletes expired files, burn files claimed more than 5 min ago, partial uploads idle for over 1 h, files of keys revoked with `--purge` (normally purged when `keys.json` is loaded; the sweeper finishes a purge that failed), and empty drop folders of drops with no upload in progress. `key-usage.json` is flushed by its own 60 s timer.

---

## 6. Limits and anti-abuse defaults (env, `DD_` prefix)

| Variable                                              | Default                              | Meaning                                                                                                                                                                                            |
| ----------------------------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DD_MAX_FILE_BYTES`                                   | 1 GiB                                | Per file (plaintext)                                                                                                                                                                               |
| `DD_MAX_DROP_BYTES` / `DD_MAX_DROP_FILES`             | 2 GiB / 50                           | Per password                                                                                                                                                                                       |
| `DD_KEY_DAILY_BYTES` / `DD_KEY_LIVE_BYTES`            | 5 GiB / 5 GiB                        | Per key, rolling 24 h / currently stored (CLI can override per key)                                                                                                                                |
| `DD_KEY_LIVE_FILES`                                   | 10,000                               | Per key, files currently stored plus uploading (CLI can override per key, `--files`). Empty files cost no byte quota (review M2)                                                                   |
| `DD_MAX_TOTAL_BYTES`                                  | 20 GiB                               | Global stored + reserved                                                                                                                                                                           |
| `DD_MAX_TOTAL_FILES`                                  | 100,000                              | Global files stored + uploading. Empty files cost no byte quota; this bounds the index and the inodes used                                                                                         |
| `DD_MIN_FREE_BYTES` / `DD_MIN_FREE_PERCENT`           | 5 GiB / 10                           | Refuse new uploads below max(of both). Re-checked every 64 MiB written; an upload that crosses the floor is aborted. The percentage also applies to free inodes, where the filesystem reports them |
| `DD_TTL_CHOICES` / `DD_DEFAULT_TTL` / `DD_MAX_TTL`    | 1h,1d,3d,7d / 1d / 7d                | Expiry presets                                                                                                                                                                                     |
| `DD_BURN_GRACE` / `DD_PARTIAL_IDLE`                   | 5m / 1h                              |                                                                                                                                                                                                    |
| `DD_SESSIONS_PER_IP_HOUR`                             | 30                                   | Opening drops (the password-guessing surface). PoW challenges and key checks get 4× this. IPv6 shares one per /64, and each /56 and /48 has one 4× and 16× as large (all limits; review M6)        |
| `DD_UPLOADS_PER_IP_HOUR` / `DD_ACTIVE_UPLOADS_PER_IP` | 200 / 4                              | File inits / concurrent uploads                                                                                                                                                                    |
| `DD_POW_DIFFICULTY`                                   | 19 bits                              | About 1 s on a mid-range phone, also in Firefox (measured in M8)                                                                                                                                   |
| `DD_TICKET_TTL`                                       | 6h                                   |                                                                                                                                                                                                    |
| `DD_KDF_ITERATIONS`                                   | 600000                               | Fixed per instance once data exists                                                                                                                                                                |
| `DD_TRUSTED_PROXIES`                                  | 127.0.0.1/32, ::1/128, 172.16.0.0/12 | `X-Real-IP` is honoured only from these. The app warns once if a trusted peer sends none, or an untrusted one does (review M9). The Compose example trusts only its own network's gateway          |
| `DD_HOST` / `DD_PORT` / `DD_DATA_DIR`                 | 127.0.0.1 / 8080 / ./data            | (Docker: 0.0.0.0, published on host 127.0.0.1 only)                                                                                                                                                |
| `DD_WEB_DIR` / `DD_LOG_LEVEL`                         | ./web/dist / info                    | Static UI files / `debug`, `info`, `warn`, `error`                                                                                                                                                 |
| `DD_BASE_PATH`                                        | /                                    | URL path the app is served under, e.g. `/drop` (M9). Everything, `/healthz` included, lives below it                                                                                               |
| `DD_BLOB_FALLBACK_WARN_BYTES`                         | 256 MiB                              | Client warns before an in-memory download                                                                                                                                                          |

Fixed limits that aren't settings (review L3): a session ticket may have at most 16 chunk requests in progress at once (`CHUNK_REQUESTS_PER_TICKET`, more get `RATE_LIMITED`), and the page runs at most 8 at a time across all its uploads and downloads (`CHUNK_REQUESTS_AT_ONCE`, a queue in `DropSession`). A connection with a request in progress is cut after 2 minutes in which no data moved (`IDLE_TIMEOUT_MS`). The shipped nginx configs allow 32 API requests in progress per address (`limit_conn`), answered with the app's 429 envelope.

Sizes take `KB`/`MB`/`GB`/`TB` (decimal) or `KiB`/`MiB`/`GiB`/`TiB`; a bare number means bytes. Durations need a unit: `ms`, `s`, `m`, `h` or `d`. Startup fails on an unknown `DD_*` variable (a likely typo), on any unparsable value, and on contradictions: file > drop > total, file > per-key quota, a duplicate TTL or one above `DD_MAX_TTL`, or a default TTL that isn't among the choices.

Space is **reserved when an upload starts**: the declared size counts against the drop, key and global quotas until the upload completes or is released. Quota checks and the reservation run in one synchronous block on Node's single thread, so two concurrent uploads can't overshoot. An upload is released when it is cancelled, idle for `DD_PARTIAL_IDLE`, stopped by the disk floor or its key, or lost in a restart.

---

## 7. Folder structure

```
dead-drop/
├─ AGENTS.md · README.md · implementation_plan.md
├─ package.json · tsconfig.json (+ web, worker, e2e) · biome.json · playwright.config.ts
├─ shared/                 contract.ts (types, routes, error codes, format constants), encoding.ts, layout.ts
├─ server/
│  ├─ cli.ts               entry: `dead-drop serve | keys add|list|revoke`
│  ├─ keys-cli.ts          the `keys` commands (only writer of keys.json)
│  ├─ config.ts            env parsing + validation
│  ├─ domain/              business logic, no HTTP: store, index, quotas, keys, pow, tickets, uploads, sweeper
│  ├─ http/                router, handlers, middleware (rate limit, headers, errors, static files)
│  └─ lib/                 atomic fs, lock file, statfs, clock (injectable), logger, ip/cidr, units (size/duration parsing)
├─ web/
│  ├─ index.html · styles.css
│  ├─ src/core/            business logic, no DOM: crypto, password, sha256, pow, api client, upload, download, session
│  ├─ src/ui/              DOM rendering/events only; strings.ts holds every UI string
│  ├─ src/workers/         pow.ts (→ pow-worker.js), pow-protocol.ts
│  ├─ src/sw.ts            service worker (→ sw.js): turns a stream from the page into a browser download
│  ├─ src/sw-protocol.ts   the messages between the page and sw.ts
│  └─ dist/                build output (git-ignored)
├─ test/
│  ├─ unit/{shared,server,web}/   node:test
│  ├─ integration/         real server on an ephemeral port + temp data dir, driven by web/src/core in Node
│  └─ helpers/
├─ e2e/                    Playwright specs (4 projects), server.ts, env.ts, fixtures.ts, helpers.ts
├─ scripts/                build-web.ts, dev.ts, smoke-uploads.ts
├─ deploy/                 nginx/dead-drop.conf (own site), nginx/dead-drop-path.{http,locations}.conf (under a path),
│                          systemd/dead-drop.service, docker-compose.example.yml
└─ Dockerfile · .dockerignore
```

**Rules:** `web/src/core` and `server/domain` must not import from `ui/`, `http/` or the DOM. A unit test enforces this by scanning imports. All relative imports use the `.ts` extension. Only erasable TS syntax is allowed (`erasableSyntaxOnly`): no enums, namespaces or parameter properties.

**Scripts:** `dev` (server `--watch` + esbuild watch), `build` (web → `web/dist`), `start`, `typecheck`, `lint`, `test` (unit + integration), `test:e2e`, `check` (typecheck + lint + test), `keys` (`npm run keys -- add alice`).

---

## 8. Milestones

Every milestone ends with: `npm run check` green, plus `npm run test:e2e` where noted, its box ticked in Progress, and a commit.

### M0 — Conventions & scaffold

- Write `AGENTS.md` (conventions, scripts, folder structure, milestone workflow).
- `git init`, `.gitignore`, `package.json` (engines: node ≥ 24), tsconfigs (strict, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions`), Biome, Playwright config with the 4 projects (matched to the cached browsers or installed).
- Skeleton folders; `server/cli.ts serve` answers `/healthz` and serves `web/dist/index.html`; esbuild produces `app.js`.
- The import-boundary test (core/domain must not touch ui/http/DOM).
- **Done when** `npm run check` passes, a smoke e2e (page loads, title visible) passes on all 4 projects, and the first commit is made.

### M1 — Shared contract & web crypto core

- `shared/contract.ts`: request/response types, routes, error codes, crypto constants.
- `web/src/core`: `password.ts` (generate, canonicalize, validate ≥ 12), `crypto.ts` (KDF, HKDF split, file keys, chunk AEAD, meta encryption), `sha256.ts` (pure TS), `pow.ts` (solver + verifier), `format.ts`.
- **Tests:** RFC test vectors for PBKDF2/HKDF; our SHA-256 checked against `node:crypto` on random inputs; round-trips at 0 B, 1 B, 4 MiB, 4 MiB+1 and multi-chunk; detection of a flipped byte, swapped chunks, truncation (missing final), a wrong password, and swapped meta between files; password canonicalization (lowercase, no dashes, O/0, I/1, NFC, trimming).

### M2 — Server foundation

- `config.ts` (units like `1GiB`, `7d`; fails fast on bad values), `instance.json` bootstrap plus the orphan-protection check, atomic fs, the store, and index rebuild with crash recovery.
- PoW issue/verify (HMAC-signed, expiry, single-use set), tickets, per-IP token buckets with trusted-proxy handling, security headers, the error envelope, static file serving.
  - **As built (review M6):** each limiter tracks at most 100,000 clients. Full buckets (the same as none) are swept when a new client finds the table full, at most once a minute; a bucket that isn't full is never dropped, so cycling through addresses can't reset one's own. While the table is full, new clients share one overflow bucket, whose refusals are logged as `<limit>.overflow`. Each limit is layered (`LayeredLimiter`): an IPv6 client draws on its /64, /56 and /48 buckets at once, with 1×, 4× and 16× the budget, and a request that one of them refuses takes from none.
- Endpoints: `config`, `pow`, `session`, `files` (list), `healthz`.
- **Tests:** unit tests for config parsing, PoW (valid, wrong difficulty, expired, replayed), tickets (tampered, expired), the rate limiter and CIDR trust, and index rebuild from fixture dirs (corrupt JSON, orphan `.bin`, leftover `.part`). Integration tests for the full session flow, 429 with `Retry-After`, ticket expiry via an injected clock, and the absence of IDs or IPs in log output.

### M3 — Upload keys & CLI

- `keys.json` schema; `dead-drop keys add <label> [--expires DATE] [--daily SIZE] [--live SIZE] [--files N]` prints the key once; `keys list` shows stats; `keys revoke <label> [--purge]`.
- Hot reload (a data-directory watcher, plus a 2 s poll as the safety net, keeping the last good set on parse errors); expiry; `uploadsEnabled`; `POST /keys/check`; `key-usage.json` persistence (rolling 24 h hourly buckets, last-used day).
- **Tests:** CLI against a temp dir (add/list/revoke, duplicate labels, bad dates and sizes). Integration: with an empty key list uploads are disabled; a new key works within 3 s; a revoked or expired key is rejected; `--purge` removes that key's files and nobody else's; a malformed `keys.json` keeps the old keys.
- **As built:** key IDs are 8 random base64url characters that never start with "-": the CLI takes an ID as an argument (`keys revoke <id>`), where a leading "-" would read as an option. An existing ID that does needs `--` before it.

### M4 — Upload pipeline & quotas

- Server: init with reservation (checking file, drop bytes, drop files, key daily, key live, global, disk floor via injectable statfs, and active uploads per IP); chunk PUT (exact length, offset write, idempotent); complete; cancel; idle purge; abort when the disk floor is crossed mid-upload; a key revoked mid-upload makes complete fail.
- `web/src/core/upload.ts`: file → chunk → encrypt → PUT with 3 concurrent chunks, 3 retries with backoff, progress events, cancellation, transparent session renewal.
- **Tests:** an integration round trip (core client in Node uploads, lists, decrypts meta); each quota code at its exact boundary; two concurrent uploads racing the global cap; the disk floor via a statfs stub; an abandoned upload purged; a server restart mid-upload → clean failure and space released. Also: keys revoked, expired or purged mid-upload; chunk and init validation; and the client under an instrumented `fetch` (lost replies, 5xx, giving up, cancellation, concurrency, shared ticket renewal).
- **As built:** a stopped upload's release (`DELETE`) is retried with backoff. One that still can't get through stays on the session's list, and the page sends it again when the browser is back `online`. On `pagehide` the page releases every upload it began and didn't publish, in `keepalive` requests that outlive it. `POST /keys/check` subtracts what the key's uploads in progress have reserved; one function, `keyLimits` in `server/domain/keys.ts`, resolves a key's limits for the quota checks, the key check and the CLI (review H1, fixes 2 and 4; X). Starting and completing an upload are retried like chunks, because both are safe to repeat: the client sends a random `requestId` with the start, and a repeat (the same `requestId`, drop and request) gets the upload that is already open instead of a second reservation; the server keeps each completion's result for 10 minutes (`COMPLETED_KEEP_MS`) and answers a repeat from the same drop and key with the same file, and a repeat that arrives while the first still runs waits for it (review M3). A repeated start still spends a token of the per-IP upload limit. Callers that need a new ticket at the same time share one renewal; a caller that is cancelled stops only its own wait, and the renewal stops once nobody waits for it (review L15).

### M5 — Download, claim/burn, delete, sweeper

- Server: chunk GET; claim (burn → 410 on new chunk-0 requests, deletion after the grace period; keep mode → no-op); `DELETE` file and all (key required); a sweeper for expiry, burn, partials and purges.
- `web/src/core/download.ts`: chunk fetch → decrypt → sink interface (`StreamSink` | `BlobSink`); the final-chunk check; claim only after full verification; sequential download-all.
- **Tests:** byte-exact round trips (0 B, 1 B, 4 MiB, 4 MiB+1, 9 MiB); burn (second downloader gets `GONE` after the claim, while an in-flight download finishes within the grace period); keep mode survives repeated downloads; deleting without a key → `KEY_REQUIRED`; expiry and sweeping via the injected clock; tampered ciphertext on disk → client error, no claim sent. Also: the chunk endpoint's edges, deletion during a download, expiry during a download, a claim surviving a restart, "download all", and the download client under an instrumented `fetch`.
- **Plaintext canary test (integration):** upload, via the core client, files whose names and contents contain unique marker strings (ASCII and non-ASCII, small and multi-chunk). Then scan every file under the data dir, plus captured server stdout/stderr, and fail if any marker appears as raw UTF-8 bytes. Also assert that the password and the derived encryption keys never appear. This catches a silently broken encryption path, which happened to Gokapi.

### M6 — UI: unlock view & upload

- `index.html`, `styles.css` (shadcn tokens, light/dark from system, mobile-first, 44 px touch targets), components (button, input, card, dropzone, progress, toast, confirm dialog).
- Password field with Generate, Copy and show/hide, plus validation. "Open drop" runs KDF and PoW in parallel (PoW in a worker) with staged progress. The drop view shows the list (auto-refresh every 20 s while visible) and the upload area: key field (remember/forget, checked on blur), TTL select, burn checkbox, drag-drop and browse, per-file progress, a `beforeunload` guard, and error codes mapped to messages in `strings.ts`. A "Lock" button clears keys from memory. Uploads-closed banner.
- **E2E (4 projects):** generate → open → upload 3 files → list shows decrypted names; custom password < 12 blocked; invalid key message; uploads-closed banner; screenshots for desktop and mobile layouts.
- **As built:** the PoW worker is a separate IIFE bundle (`/pow-worker.js`, checked by `tsconfig.worker.json`); if it can't start, the PoW runs on the page. The expiry presets are a segmented radio group, not a `<select>` (WebKit reports a `<select>` as a CSP violation). The upload key is remembered once the server accepts it; "Forget key" sits inside the key field. Only a well-formed key (`ddk_` + 43 characters) is ever sent; anything else, such as a drop password pasted by mistake, stays on the page with a message (review L6). Uploads run one file at a time; a queued file can be cancelled, and a file over the size limit fails before any request. Decrypted names are shown with control and bidi-override characters removed (`web/src/core/filename.ts`). Claimed burn files are hidden from the list. Besides the 20 s timer, the list refreshes after each upload and on a "Refresh" button. E2E also covers cancel while opening, cancelling a queued file, the Lock confirmation and the `beforeunload` prompt during an upload, the remembered key, and the 20 s refresh (with `page.clock`). Two e2e servers: `main` (one key) and `closed` (no keys).

### M7 — UI: download, delete, download all

- **Prior art first:** before writing `sw.ts`, study the service-worker streaming download in Send (github.com/timvisee/send, MPL-2.0): keep-alive handling, Firefox/Safari quirks, and how Content-Disposition and file names are set. Either reimplement the ideas, or reuse whole files with their MPL-2.0 headers and record that in AGENTS.md (MPL is per file, so reused files stay MPL; the rest of the project is unaffected).
- `sw.ts` bridge (page decrypts, then streams to the SW over a MessageChannel, and the SW responds to a synthetic download URL with `Content-Disposition`). Capability detection with fallback to Blob plus a warning above the threshold. Download progress; burn/keep badges; delete per file and all (key + confirm dialog); sequential "Download all".
- **E2E:** context A uploads, context B (fresh storage, same password) downloads, with SHA-256 matching byte for byte; burn removes the file from both lists; keep mode stays; delete flows; Blob fallback exercised on WebKit and forced on one Chromium test; a mobile layout pass; **the plaintext canary repeated through the real UI** (a marker-named file uploaded in the browser, then the data dir and server logs scanned).
- **As built:** the page decrypts and the worker only relays: keys never reach it. The page announces a download (name, size, a MessagePort) to `/sw.js`, whose scope is only `/_download/`. Once the worker replies `ready`, a hidden iframe requests `/_download/<random id>`; the URL carries only that id, never the name. Waiting for `ready` matters: a fetch can overtake the message that announced its id. The worker answers with a pull-driven stream (one chunk buffered, so backpressure reaches the decryptor) and `Content-Disposition` (an ASCII `filename` plus RFC 5987 `filename*`), `Content-Length`, `nosniff`, a sandbox CSP and `no-store`. Saved names go through `safeFileName` (`web/src/core/filename.ts`): reserved characters, trailing dots, Windows device names, and a 240-byte cap that keeps the extension. The page pings the worker every 10 s while downloads run. If the worker isn't ready, the browser doesn't request the URL within 10 s, or the worker can't answer it, the page switches to a Blob for the rest of its life. A streamed file counts as saved only once the browser has taken its last chunk (the pull after it), and a download the browser stops reading for 2 minutes fails unclaimed (review M1). Cancel and Lock don't wait for a browser that stopped reading: they end such a download at once (review M5). Safari, every iOS browser and Firefox on Android use a Blob from the start. The Blob path saves through `a[download]` and asks first above `blobFallbackWarnBytes`; declining fetches nothing. From Send we took the capability rules, `skipWaiting` + `clients.claim`, `filename*` and the pull-driven body. Send's worker fetches and decrypts itself, holding the keys; we don't. No Send code is reused, so there are no MPL files. Rows survive list refreshes and keep their progress bars. A cancelled or failed download leaves a burn file unclaimed. Delete asks for a key only when the upload area has none. Lock and `beforeunload` also cover downloads. The usage line counts only listed files: a claimed burn file still counts on the server until it is purged. E2E also covers cancel and tamper (nothing saved, nothing burned), Download all running one file at a time (from the chunk request times), and service workers blocked on Chromium. The UI canary was checked by mutation: plaintext chunks make it fail.

### M8 — Hardening & deployment

- `Dockerfile` (multi-stage; the runtime image has no `node_modules`; `dead-drop` shim on PATH; `USER node`; healthcheck), `.dockerignore`, `deploy/nginx/dead-drop.conf` (TLS placeholders, `client_max_body_size 5m`, `proxy_request_buffering off`, `X-Real-IP`, `access_log off` for `/api/`, HSTS, `limit_req` as a second layer), a systemd unit, a compose example, and a README operations section (first key, revocation, backups, upgrades).
- Graceful shutdown (finish in-flight writes, flush usage). PoW difficulty and KDF timing measured in Chromium and on the mobile emulations, with defaults adjusted. A CSP audit (no violations in any e2e run).
- **Done when** the full e2e suite passes against the **Docker container**, a smoke run of 20 parallel uploads stays within quotas, and AGENTS.md is updated.
- **As built:**
  - **Shutdown.** On SIGTERM the server stops accepting connections, answers new requests on kept-alive connections with `Connection: close`, and closes idle connections. Requests in flight get 8 s (under Docker's 10 s stop timeout); then their connections are cut. A cut chunk upload is lost anyway, since upload sessions live in memory. The server then waits for every handler and for any sweep or key reload, flushes key usage, and exits. A repeated SIGTERM doesn't cut that short; a second Ctrl-C does.
  - **Logs.** A client that stops sending mid-chunk (a cancel, a lost connection, a chunk cut at shutdown) is logged at debug as `upload.chunk_cut`, and a cancel that overtakes a chunk answers `NOT_FOUND`: neither is an error. `http.unhandled` names the route template and the errno (`EIO`, `ENOSPC` …), never an ID. Refusals by the rate limits are counted per bucket and logged once a minute as `rate.limited` with a `count`, so nobody can flood the log with them (review M7, tested in `test/integration/failure-logs.test.ts`). Every other `ApiError` is counted by code the same way and logged as `request.refused`, at warn for `DISK_LOW` and `QUOTA_GLOBAL`. A download cut by the client is `chunk.download_cut` at debug; any other failure while streaming a chunk is `chunk.read_failed` at error, with the errno (review M8).
  - **Docker.** The image is `node:24-alpine` without its package managers (no `node_modules` at all), `USER node`, a `dead-drop` shim on PATH, and a health check on `/healthz`. `.dockerignore` is an allowlist, so `data/` and `.env` can't enter the build context.
  - **nginx.** It has no access log at all, not only for `/api/`: a log of the static pages would still record every visitor's address. Its 429 replies use the app's error envelope (`RATE_LIMITED`, `Retry-After`), so the UI shows its usual message. Its upstream closes idle connections after 4 s, before the app does (5 s, pinned in `server/http/server.ts`), so nginx never sends a request on a connection the app has just closed; `test/unit/deploy/nginx.test.ts` holds every shipped config to that (review L12). Its port-80 block serves Let's Encrypt's checks from the webroot that `docs/INSTALL.md` §6.2 uses and redirects the rest, so webroot renewals work (review L14; the same test pins it). The config was run in front of the image (official nginx image, self-signed certificate): redirect, HSTS, the app's CSP passing through, 413 above 5 MB, the 429 envelope after the burst, and multi-chunk uploads through it.
  - **Timing (i7-7700K desktop; `E2E_MEASURE=1`, `e2e/measure.spec.ts`).** PBKDF2 at 600k takes 0.19 s in Chromium and WebKit and 0.58 s in Firefox. The PoW worker does 2.0 M hashes/s in Chromium and WebKit, but 0.75 M in Firefox. The mobile projects emulate a screen, not a CPU, and Chromium's CPU throttling slows neither workers nor WebCrypto, so phone figures are scaled by single-core benchmarks: a 2024 mid-range Android is about 1.5× slower than this desktop. At difficulty 20 that is about 0.8 s in Chrome but 2.1 s (p90 4.9 s) in Firefox, so the default dropped to **19**: about 1 s or less in both. PBKDF2 stays at 600k.
  - **CSP audit.** `img-src` lost `data:`, which nothing used. An integration test pins the policy (only `'self'` and `'none'`, with the four directives that need `'none'`). An e2e test shows that a violation is a console error in all four browsers, so `pageWatch` fails any spec that causes one.
  - **Verification.** `npm run test:e2e:docker` runs the whole suite against containers of the image (read-only, no capabilities). `scripts/smoke-uploads.ts` was run against a container with production defaults: 20 clients (by `X-Real-IP`) raced uploads under a 10 MB live quota; 10 published, 10 got `QUOTA_KEY_LIVE`, and the drop held exactly 10 MB. An integration test runs the same script against a test server.

### M9 — Base path

- `DD_BASE_PATH` (default `/`): the server answers only below it (page, API and `/healthz`). `<base>` without its slash redirects to `<base>/`, and anything outside gets 404. The page builds every URL relative to its own location, so one build works at any path. The Docker health check follows the base path, and nginx files cover mounting the app under a path of an existing site.
- **Tests:** config parsing (normalisation, rejected forms); the prefix match (look-alike prefixes, the base without its slash); an integration suite under `/tools/drop` (everything below it answers, nothing outside it does, traversal out of the base included; a fixed redirect target; the core client's requests all stay below the base during a full upload and download); e2e on a third server under `/tools/dead-drop`, on all four projects.
- **As built:**
  - **Setting.** `''` and `/` mean the root; a trailing slash is dropped (`/tools/drop/` → `/tools/drop`). Segments may only hold `[A-Za-z0-9._~-]` and must not start with a dot, so the path never needs percent-encoding and has no `.` or `..` segments.
  - **Server.** `server/http/base-path.ts` matches the pathname after the WHATWG URL parser has resolved dot segments, so nothing climbs out of the base. `/drop` doesn't claim `/dropbox`. The redirect is a 301 to a fixed `<base>/`, with nothing from the request (query, Host) in it. Routes in `shared/contract.ts` stay relative to the base. `server.started` logs the app's URL, path included.
  - **Browser.** `web/src/ui/base.ts` takes the app's root from `import.meta.url` (esbuild keeps it in the ESM bundle) and resolves the API, the PoW worker, the favicon, the download worker, its scope (`<base>/_download/`) and the download URLs against it. `index.html` uses relative URLs, and the worker reads its scope from `self.registration.scope`. At the root every URL is the same as before, so existing installs keep their worker registration. Under a base path, the remembered upload key is stored as `dead-drop:upload-key:<path>` (unchanged at the root), so two instances on one site don't hand each other keys.
  - **nginx.** Two files: `dead-drop-path.http.conf` (rate-limit zones and upstream) and `dead-drop-path.locations.conf` (included in the site's `server` block). The locations use `^~`, so a site's regex locations for its own static files can't take the app's. Run in front of the image (nginx:alpine; a host site with its own app at `/` and a `~* \.(js|css|svg)$` location): `/drop` redirected, every asset served by the app, `/dropbox/` left to the site, the 429 envelope, and three two-chunk uploads by `scripts/smoke-uploads.ts` through nginx. The container reports healthy under `DD_BASE_PATH=/drop`.
  - **Docs.** A path shares the origin with the site's other apps, so INSTALL.md §6.8 recommends a (sub)domain of its own and says what sharing exposes. The threat model (§2) says the same.
  - **Checked by mutation:** a prefix match without the slash boundary, serving outside the base, a Location that echoes the query, and root-absolute URLs for the PoW worker or the download scope each fail a test.
  - **Verification.** `npm run check`, `npm run test:e2e` and `npm run test:e2e:docker` pass; in the Docker run the `sub` server is a container under `DD_BASE_PATH`.

### M10 — Single executable

- `npm run build:binary` (`scripts/build-binary.ts`) builds `dist/dead-drop-linux-x64` (git-ignored) for the machine it runs on. Steps: `npm run build`; esbuild bundles `server/cli.ts` into one CommonJS file (on Node 24 a SEA's main script must be CommonJS); `node --experimental-sea-config` makes the blob, with every file of `web/dist` as an asset; `postject` (a new dev dependency, pinned exact) injects it into a copy of the Node binary running the build. The build fails on any esbuild warning (an emptied `import.meta`, for one), on a `require` of anything but a `node:` built-in, and on a Node without SEA support (distribution builds may lack it). It prints the binary's size and SHA-256.
- The server stops assuming a source tree:
  - `server/lib/version.ts` takes the version from an import of `package.json`, not from a file read at runtime.
  - In the binary, a relative `DD_DATA_DIR` resolves against the executable's folder, as it resolves against the project folder today (`/opt/dead-drop/dead-drop` → `/opt/dead-drop/data`). `loadConfig` receives that folder, so tests can set it.
  - Static files come from a source with two forms: a folder on disk (today's code, still used from source and in Docker) and the binary's embedded assets (`node:sea`), read into memory at startup. Both apply the same path checks and content types. The embedded source answers only the names it holds, and its ETag is a hash of the contents, since embedded files have no modification time. The binary always serves its own page and refuses to start with `DD_WEB_DIR` set.
- `dead-drop keys …` works from the binary unchanged (one entry point).
- **Deploy:** a systemd unit for the binary, a section in `docs/INSTALL.md` (copy the binary, check its SHA-256, run it as the service user, upgrade by replacing the file), README and AGENTS.md (scripts, folder structure, dev tools).
- **Out of scope:** other operating systems and CPU types (an arm64 binary is built on an arm64 machine), cross-builds, code signing, and Alpine/musl (the official Node build needs glibc).
- **Tests:** unit tests for the embedded source (the folder's traversal and hidden-file cases, unknown names, ETag from contents, 304, HEAD), for a relative data dir against an injected folder, for `DD_WEB_DIR` refused in the binary, and for the version matching `package.json`. A smoke script runs the built binary: `help`; `keys add` and `keys list` on a temp data dir; `serve` answers `/healthz` and the page, and exits 0 on SIGTERM. `npm run test:e2e:binary` builds the binary and runs the whole Playwright suite, the canary included, with `e2e/server.ts` starting the binary (`E2E_BINARY`) as it starts the image for Docker.
- **Done when** `npm run check`, `npm run test:e2e` and `npm run test:e2e:binary` pass, and the binary serves and adds keys on a machine without Node (a `debian:stable-slim` container).

---

## 9. Edge cases the tests must cover

0-byte and exact-chunk-boundary files · Unicode, RTL and path-separator file names (sanitized when saved) · duplicate names · hitting the 50-file limit mid-batch (earlier files remain; the rest fail with a clear message) · two tabs racing a quota · a server restart mid-upload · a key revoked mid-upload · two recipients downloading a burn file at once · expiry during a download (`GONE` → "expired" message) · a generated code typed lowercase or without dashes · a password with surrounding spaces · the disk floor crossed mid-upload · a malformed `keys.json` · a missing `instance.json` with existing drops · Firefox private mode (no service worker → Blob) · large files on iOS (fallback warning).

## 10. Prior art (checked 2026-12-07)

Send (timvisee fork of Firefox Send), SkySend, Lufi, Gokapi, PsiTransfer and CastleParcel all do browser-side encrypted file transfer, but all are **link-based**: the recipient needs a unique URL, and any password is an optional extra. None of them offers **password-only retrieval** or a **list of revocable upload keys with per-key quotas**. Send also needs Redis, has no storage cap and no upload control. SkySend ships React and is AGPL. Hence we build, borrowing two things: a plaintext canary test (M5, M7) and a review of Send's service-worker download code (M7).

## 11. Out of scope for the MVP

Resumable uploads across reloads · ZIP download · share links · languages other than English · an admin UI · multiple instances or HA · Argon2 · malware scanning · a metrics endpoint.
