# Dead Drop — review of M1–M8

A fresh-eyes audit of the whole repository at `c139b29` (M8), December 2026: server security, browser and
crypto security, performance, robustness, operability and maintainability. Three reviewers worked
independently, then every finding below was re-checked against the code before it was kept. Each finding
says how it was verified:

- **Confirmed**: the code path was read end to end, and where noted reproduced (a probe, a test server,
  an nginx container).
- **Plausible**: the code path is real, but the trigger depends on browser or network behaviour that wasn't
  reproduced here.

Nothing here breaks the core promise: the server never sees plaintext, names or passwords, the crypto
construction holds up (see [What was checked and found sound](#what-was-checked-and-found-sound)), and no
finding is critical. The most important problems are about **robustness under real networks** (H1, M3–M5)
and **resource limits that count bytes but not files** (M2).

File references are `path:line` at `c139b29`.

## Summary

| ID  | Severity | Area                | Finding                                                                                    | Status                       |
| --- | -------- | ------------------- | ------------------------------------------------------------------------------------------ | ---------------------------- |
| H1  | High     | Robustness          | A network drop of ~4 s kills a transfer, and the failed upload keeps its quota for an hour | Fixed                        |
| M1  | Medium   | Burn integrity      | A burn file can be claimed although the browser saved nothing                              | Fixed                        |
| M2  | Medium   | DoS                 | Zero-byte files escape every quota; file count is unbounded; restart can't recover         | Fixed                        |
| M3  | Medium   | Robustness          | `complete` is neither retried nor idempotent                                               | Fixed                        |
| M4  | Medium   | Robustness          | The 300 s request limit fails uploads below ~335 kbit/s, not 256 kbit/s                    | Fixed                        |
| M5  | Medium   | Robustness, privacy | Cancel and Lock can't stop a streamed download the browser isn't reading                   | Fixed                        |
| M6  | Medium   | Brute force         | Online guessing scales with IPv6 prefixes; limiter eviction resets exhausted buckets       | Fixed                        |
| M7  | Medium   | Operability         | Client disconnects log at error level; real failures look identical                        | Fixed                        |
| M8  | Medium   | Operability         | Refused uploads (disk low, server full, expired key) are never logged                      | Fixed                        |
| M9  | Medium   | Operability         | The trusted-proxy default is too broad and too narrow, and misconfiguration is silent      | Fixed                        |
| M10 | Medium   | Performance         | Blob fallback (all iOS browsers) peaks at twice the file size                              | Fixed                        |
| L1  | Low      | Rate limits         | A backslash in the path skips nginx's rate limits (reproduced)                             | Fixed                        |
| L2  | Low      | DoS                 | Other sites can drain a visitor's rate-limit buckets                                       | Fixed                        |
| L3  | Low      | DoS                 | Slow clients hold connections and file handles indefinitely                                | Fixed                        |
| L4  | Low      | Authorization       | A revoke silently fails open when the server can't read `keys.json`                        | Fixed                        |
| L5  | Low      | State               | Taking over a stale `keys.json.lock` is racy and can lose a revoke                         | Fixed                        |
| L6  | Low      | Secret leak         | The upload-key field sends anything pasted into it, including a drop password              | Fixed                        |
| L7  | Low      | UI spoofing         | Invisible characters can hide a file's real extension                                      | Fixed                        |
| L8  | Low      | Local residue       | An open drop may survive the back/forward cache on a shared device                         | Fixed                        |
| L9  | Low      | Design              | Custom passwords have no strength floor, and `drops/` alone allows offline guessing        | Fixed                        |
| L10 | Low      | Design              | Burn-after-download relies on the downloader's client to claim                             | Documented (by decision)     |
| L11 | Low      | Privacy             | A fatal startup error can print a drop folder name to the log                              | Fixed                        |
| L12 | Low      | Operability         | nginx keeps upstream connections longer than Node does (sporadic 502s)                     | Fixed                        |
| L13 | Low      | Operability         | nginx's 20 r/s limit vs. a client that never waits out a 429                               | Fixed                        |
| L14 | Low      | Deployment          | The shipped nginx config blocks webroot certificate renewals                               | Fixed                        |
| L15 | Low      | Robustness          | A shared ticket renewal is aborted by the first caller's cancel                            | Fixed                        |
| L16 | Low      | Performance         | Purged keys are rescanned against every file, every minute, forever                        | Fixed                        |
| L17 | Low      | Robustness          | Chunk writes ignore short writes                                                           | Fixed                        |
| I1  | Info     | Metadata            | Encrypted metadata reveals the name length and carries an unused modification time         | Fixed                        |
| I2  | Info     | Malicious server    | The file-name cache is keyed by file ID only                                               | Fixed                        |
| I3  | Info     | Various             | Smaller items: purge vs complete, unsynced deletes, version disclosure, health check cost  | Fixed (4 of 5); version kept |
| D   | —        | Docs                | Documentation drift                                                                        | Fixed                        |
| T   | —        | Tests               | Test gaps and one timing-sensitive test                                                    | Fixed                        |
| X   | —        | Maintainability     | Duplicated quota logic, dead code, inconsistent error logging                              | Fixed                        |

## High

### H1. A network drop of ~4 s kills a transfer, and the failed upload keeps its quota for an hour

**Status:** Fixed. Fix 2: `DropSession.release` retries the release `DELETE` with backoff and keeps one that
still fails; the page sends it again on `online`, and on `pagehide` it releases every upload it began and
didn't publish, with `keepalive` (`web/src/core/session.ts`, `web/src/ui/drop-view.ts`). Fix 4: `/keys/check`
subtracts the key's reservations (`UploadService.keyRoom`), and `keyLimits` in `server/domain/keys.ts` is now
the one place that resolves a key's limits (X, first point). Fix 1: when the retries run out on a failure a
retry may fix, `uploadFile` calls `onStall` and pauses instead of failing; chunks failing together share one
pause, and the upload carries on with the same `uploadId` (or starts the file over if the server forgot it
meanwhile). The page shows "Connection lost. Paused…" with Try again and Cancel, and resumes on `online`, on
Try again, or at a 30 s check while `navigator.onLine` (no `online` event follows a Wi-Fi to mobile handover).
Fix 3: `DD_PARTIAL_IDLE` defaults to 10 minutes. Fix 5: a counted Screen Wake Lock is held while uploads or
downloads run, and taken again when the page comes back into view. Tests:
`test/integration/upload-client.test.ts` (one shared pause and the same upload resumed; pausing again; a
declined pause or an abort releases; non-retryable errors don't pause; an upload forgotten during the pause
starts over, and without a pause a NOT_FOUND stays final), `test/integration/keys.test.ts` (reservations in
`/keys/check`), and in all four browsers `e2e/drop-view.spec.ts` (closing the tab mid-upload releases it) and
`e2e/upload.spec.ts` (offline before the start resumes on `online` within 15 s; failing chunks resume on Try
again without a second start; the wake lock is held during an upload and a download, with a stubbed API). Each
was checked by mutation. Downloads still give up after their retries.

**Confirmed** (code).

- **Where:**
  - `web/src/core/retry.ts:5`, `:15`: 3 retries at 0.5, 1 and 2 s, about 3.5 s in total.
  - `web/src/core/upload.ts:106-110`: on failure the client sends the release `DELETE` once and ignores
    its errors.
  - `server/config.ts:64`: `DD_PARTIAL_IDLE` defaults to 1 h.
  - `server/domain/uploads.ts:343-375`: uploads in progress count against the per-IP active limit and
    every byte quota.
  - `server/http/api.ts:144-156`: `POST /keys/check` reports remaining quota without them.
- **What happens:** a phone loses the network for more than ~4 s (a tunnel, a Wi-Fi to LTE handover,
  iOS suspending a background tab).
  - The upload gives up, and its release `DELETE` fails too because the phone is still offline. Its
    reservation stays for at least an hour, plus up to a minute until the next sweep.
  - With the defaults, two failed 1 GiB uploads leave a third with "This drop is full" (2 GiB per drop).
    Four failures make everyone behind that address (CGNAT) "Too many attempts"; five use up the key's
    5 GiB daily quota.
  - The upload area meanwhile shows the full remaining quota.
  - Every failure throws away everything sent so far. Downloads have the same 3.5 s budget, and nothing
    in `web/src` listens for `online` or holds a wake lock.
- **Fix:**
  1. Don't cancel when the retry budget runs out: pause, wait for `online` (or a manual Retry), and
     resume the same `uploadId`. The server already accepts re-sent chunks and tracks which arrived.
  2. Retry the release `DELETE` with backoff, and send it with `keepalive: true` on `pagehide`.
  3. Lower `DD_PARTIAL_IDLE` to about 10 min. Nothing can resume an idle upload today, and slow chunks
     are already protected by the `writing > 0` check (`uploads.ts:201`).
  4. Count reservations in `/keys/check` (see X: the quota logic is duplicated).
  5. Optionally hold a Screen Wake Lock while transfers run.

## Medium

### M1. A burn file can be claimed although the browser saved nothing

**Status:** Fixed. Fixes 1–3: the worker builds its response first and posts `started` only after
`respondWith`, or `failed` (the page then saves through a Blob). `displayName` replaces lone surrogates with
U+FFFD, so every name is well-formed. `PortSink.close()` waits for the pull that follows the last chunk, so a
streamed file counts as saved only once the browser has taken all of it. A download the browser stops reading
for 2 minutes fails unclaimed ("Your browser stopped saving the file…"). Tests: unit tests for lone
surrogates, and an e2e download of a name with a lone surrogate, uploaded from Node as a modified client
would. Fix 4, by decision "Save again": the Blob path still claims right after `link.click()`, but a burned
file saved through a Blob stays in the list (state `kept`, only its size, "Deleted from the drop. A copy stays
on this page until you dismiss it…") with "Save again", which saves the page's copy without asking the server,
and Dismiss, which drops it. Kept rows are skipped by "Download all" and "Delete all" and survive refreshes.
E2E on WebKit and on Chromium and Firefox with service workers blocked; checked by mutation.

**Confirmed** for the trigger below (code, plus Node checks of `JSON.parse` and `encodeURIComponent`);
other triggers **plausible**.

- **Where:** `web/src/sw.ts:134-152`, `web/src/sw.ts:68-86`, `web/src/core/filename.ts:65-73`,
  `web/src/core/crypto.ts:340-370`, `web/src/core/download.ts:141-174`,
  `web/src/ui/stream-download.ts:110-131`, `web/src/ui/saver.ts:28-38`.
- **What happens:**
  - The worker posts `started` (`sw.ts:138`) before it builds the `Response`. Its stream has
    `highWaterMark: 1`, so it pulls once at construction, before anything reads it. The page therefore
    holds one write credit before the browser has consumed a byte.
  - A name containing an unpaired surrogate (the meta JSON may carry `"\ud800"`; `parseMeta` accepts it,
    and `displayName`/`safeFileName` keep it) makes `encodeURIComponent` in `contentDisposition` throw.
    That happens inside the fetch handler, before `respondWith`, so the request falls through to the
    server's 404.
  - For a file of one chunk (≤ 4 MiB) the page has already written it, posted `end` and claimed it, and
    shows "Downloaded … It was deleted from the drop". Nothing was saved. For larger files the page
    waits for credits forever (no stall timeout), and "Download all" stops there.
  - Plausible variants: a cancelled "Save as" dialog, Chrome's multiple-downloads prompt, Safe Browsing,
    or, on the Blob path, Safari's "Allow downloads?" prompt or a dismissed iOS share sheet. The Blob
    path claims right after `link.click()`.
  - The plan says a cancelled or failed download leaves a burn file unclaimed; the e2e tests don't reach
    these paths.
- **Fix:**
  1. In the worker, build the `Response` inside `try`, call `respondWith`, and only then post `started`;
     post a failure otherwise.
  2. Make names well-formed in `displayName` (`String.prototype.toWellFormed()`).
  3. Have the page wait for one more `pull` after the last chunk before treating the sink as closed, and
     add a stall timeout to `PortSink.write`.
  4. On the Blob path, keep the Blob with a "Save again" action until the user dismisses it, or claim only
     after an explicit confirmation.

### M2. Zero-byte files escape every quota; file count is unbounded; restart can't recover

**Status:** Fixed. A global `DD_MAX_TOTAL_FILES` (default 100,000) counts stored files plus uploads in
progress and answers `QUOTA_GLOBAL`, so empty files are bounded even though no byte quota sees them. Fix 2,
per key: `DD_KEY_LIVE_FILES` (default 10,000) counts a key's stored files plus its uploads in progress and
answers `QUOTA_KEY_LIVE`; `keys add --files N` overrides it per key, `keys list` shows "stored / limit", and
`/keys/check` returns `remainingLiveFiles`. New uploads also need `DD_MIN_FREE_PERCENT` of the filesystem's
inodes free (skipped where statfs reports no inode counts, as on btrfs). The server now reads `keys.json`
before it scans `drops/`, and the rebuild deletes the files of keys revoked with `--purge` instead of indexing
them, so `keys revoke --purge` plus a restart recovers a server that a key holder filled. Fix 4: the index
keeps records without `meta`, and listings read it from disk; the rebuild scans 16 drop folders at a time.
Measured with 20,000 files carrying maximal meta: 307 B of heap per file instead of 4,209 B, and 83 µs per
file at startup instead of 128 µs (warm cache). Fix 1, done later: every byte quota (drop, key daily and live,
global) and the disk floor count a file as at least 8 KiB (`MIN_FILE_CHARGE`, `chargedBytes` in
`server/domain/records.ts`), about what a small file takes on disk: a 4 KiB block for its contents and one for
its record. A flat minimum rather than 4 KiB + meta length, since the index keeps no meta, and since review I1
pads meta to four sizes anyway. A file above 8 KiB counts as its size, so large files are unaffected. The
page's usage line and the byte counts in logs stay plaintext; `keys list` shows stored bytes as the quota
counts them, and `keys revoke --purge` the plaintext bytes it will delete. The server refuses to start with
`DD_MAX_DROP_BYTES` or a per-key byte default below 8 KiB. Tests: in `test/integration/quotas.test.ts`, an
empty file stored and one in progress fill a 16 KiB drop, key daily and key live quota, six fill a 48 KiB
server, and an empty upload needs 8 KiB above the disk floor, also while another is in progress; the boundary
tests now use files above 8 KiB, so they keep testing each quota's own edge. Checked by mutation: each of the
twelve places that charges (each quota's new file and its uploads in progress, the key's daily usage, the
store's counters, the disk need and pending writes, `keys list`) fails a test when it counts plaintext
instead.

**Confirmed** (accounting path); the scale figures are estimates.

- **Where:** `server/domain/uploads.ts:334-376`, `server/domain/key-usage.ts:136-137`,
  `server/domain/services.ts:68-69`, `:80` vs `:109`, `shared/contract.ts:31`,
  `server/domain/store.ts:340-449`.
- **What happens:**
  - Every quota counts plaintext bytes. A 0-byte file costs nothing against the drop, key and global
    quotas (`KeyUsage.add` returns early for 0), and 16 B against the disk floor. The only count limit is
    50 files per drop, and new drops are free (any random lookup ID opens one).
  - Each file really costs a record of up to ~4.4 KB (`meta` may be 4096 characters the server can't
    check), a 16 B `.bin`, two inodes, and the whole record in the in-memory index.
  - A key holder looping "new drop → 50 × (0-byte file, 4 KB meta, 7-day TTL)" is limited only by
    200 uploads/h per IPv4 address or IPv6 /64: 33,600 live files per /64, about 51k files/h from a /56.
  - Results: heap exhaustion (about 4 GB of meta per million files), or inode exhaustion, which the disk
    floor doesn't see (it checks `bavail`, not `ffree`). Then every file create fails with ENOSPC.
  - The server can't recover on its own: `createServices` loads every record (`Store.open`, line 80)
    before it reads `keys.json` (line 109), so `keys revoke --purge` can't take effect before the rebuild
    runs out of memory again. It crash-loops until someone deletes data by hand.
  - Startup itself is about 85 µs per file with a warm cache (1.7 s per 20k files), much slower cold,
    before the server listens.
- **Fix:**
  1. Charge each file a minimum accounted size (for example 4 KiB + meta length) in every byte quota.
  2. Add a per-key live-file quota and a global `DD_MAX_TOTAL_FILES`, checked in the same synchronous
     reservation block.
  3. Include free inodes (`ffree`) in the disk floor.
  4. Keep `meta` out of the in-memory index (read it from the record on list), and rebuild with bounded
     parallelism.

### M3. `complete` is neither retried nor idempotent

**Status:** Fixed. The server keeps each completion's result for 10 minutes (`COMPLETED_KEEP_MS`) and answers
a repeated `complete` from the same drop and key with the same file; a repeat that arrives while the first
still runs waits for it. The start carries an optional client-chosen `requestId`: a repeat with the same
`requestId`, drop and request gets the upload already open (a different request under that ID is
`BAD_REQUEST`). The client sends a random `requestId` and retries both calls with `withRetries`, so a lost
reply or a proxy's 502 no longer throws a finished upload away or leaves a stray reservation. Tests:
`test/integration/upload.test.ts` (a repeated completion, other drop and key refused, forgotten after 10
minutes; a repeated start, another drop, a conflicting or malformed `requestId`) and
`test/integration/upload-client.test.ts` (a lost start reply, then a 502 and a lost reply on `complete`: one
file, no release); each change was reverted to check that a test fails.

**Confirmed** (code).

- **Where:** `web/src/core/upload.ts:101-110`, `server/domain/uploads.ts:322-332`.
- **What happens:**
  - A 502 or network error on `POST …/complete` after a 1 GiB upload sends the client into its error
    path, which `DELETE`s the upload: the server throws away a complete `.part`.
  - If the server did publish but the reply was lost, the `DELETE` gets NOT_FOUND, the UI reports a
    failure for a file that exists, and the user uploads it again (a duplicate, counted twice).
  - A lost reply to `POST /uploads` (create) leaves a reservation behind for an hour (H1).
  - L12 makes such 502s more likely behind the shipped nginx config.
- **Fix:** have the server remember completed `uploadId → FileInfo` for a few minutes and answer a
  repeated `complete` with the same result; then wrap `complete` (and create, with a client-chosen
  idempotency key) in `withRetries`.

### M4. The 300 s request limit fails uploads below ~335 kbit/s, not 256 kbit/s

**Status:** Fixed (your choice: an inactivity limit). `server/http/server.ts` sets `requestTimeout` to 0, so
no request has a total time limit, and `server.timeout` to `IDLE_TIMEOUT_MS` (2 minutes): a connection is cut
only after that long without a byte moving either way. Without nginx, a stalled client now gets its connection
closed (a network error the client retries) instead of a 408. The wrong 256 kbit/s figure is gone from the
plan, both nginx configs and `docs/INSTALL.md` (§6.6 now asks proxies to limit inactivity rather than total
time). Tests: `test/integration/slow-requests.test.ts` (with a 300 ms limit: a chunk sent in 15 parts over 1.4
s arrives; one that stops is cut; the settings are pinned), checked by mutation.

**Confirmed** (code; the cut-off was reproduced with a short `requestTimeout`; the bandwidth is
arithmetic).

- **Where:** `server/http/server.ts:38-41`, `web/src/core/upload.ts:20`, `web/src/core/api.ts:42-45`.
  The 256 kbit/s claim is repeated in `implementation_plan.md:63` and `deploy/nginx/dead-drop.conf:76`.
- **What happens:**
  - The page sends 3 chunks in parallel: about 100.7 Mbit together. At 256 kbit/s each takes about 393 s,
    so `requestTimeout` (300 s, which does cut a body still arriving) kills all three.
  - Below about 335 kbit/s every chunk is cut and retried 3 times; the upload fails after about
    22 minutes of wasted transfer.
  - Without nginx in front the client sees 408, which maps to UNEXPECTED below 500 and isn't retried.
- **Fix:** replace the total-time limit with an inactivity limit (nginx's `client_body_timeout` and
  `proxy_send_timeout` already act per read/write), or let the client fall back to one chunk at a time
  after a timeout or when measured throughput is low. Fix the documented figure either way.

### M5. Cancel and Lock can't stop a streamed download the browser isn't reading

**Status:** Fixed. `downloadFile` no longer waits for a sink that waits for the browser: its writes and the
final `close()` race the transfer's signal (`untilAborted` in `web/src/core/retry.ts`), so Cancel and Lock
reach `sink.abort()` at once, which stops the keep-alive. `PortSink.abort()` now also wakes the waiting
writer, which throws, so nothing keeps the chunk or the sink. (Before this, the stall timeout from M1 already
ended such a download after 2 minutes.) Tests: `test/integration/download.test.ts` (a sink whose `write()` or
`close()` never returns) and `e2e/download.spec.ts` (Cancel and Lock while the page drops the worker's pulls:
the row is free at once, and neither the wait's stall timer nor the keep-alive is left running); each half of
the fix was reverted to check that they fail.

**Confirmed** (code); the browser states that trigger it are **plausible**.

- **Where:** `web/src/ui/stream-download.ts:110-131`, `web/src/core/download.ts:150`.
- **What happens:** `PortSink.write()` waits for a `pull` credit and wakes only on a `pull` or a
  user-cancel message; `abort()` doesn't wake it. If the browser stops reading (download paused, Chrome's
  multiple-downloads prompt open during "Download all", the worker killed), Cancel and Lock abort only
  the fetches. The download promise never settles, the 10 s keep-alive ping runs forever, and the session
  (derived keys) plus ~12 MiB of plaintext stay reachable after Lock.
- **Fix:** let `abort()` (and the transfer's signal) wake the waiting writer and make it throw.

### M6. Online guessing scales with IPv6 prefixes; limiter eviction resets exhausted buckets

**Status:** Fixed. Fix 2: a limiter never drops a bucket that isn't full, so an exhausted bucket can't be
reset by cycling through prefixes. When a new key finds the table (100,000 keys) full, full buckets are swept,
at most once a minute; if there's still no room, new keys share one overflow bucket of the same capacity, and
its refusals are logged as `<limit>.overflow`. A new key against a full table now costs 0.32 µs instead of
1.24 ms. Fix 1 (your choice): every limit is layered (`LayeredLimiter`, `rateLimitKeys` in
`server/lib/ip.ts`): an IPv6 client draws on its /64, its /56 (4× the budget) and its /48 (16×) at once, and a
request any of them refuses takes from none. A /48 now gets 480 drop opens an hour by default instead of about
2M. Tests: `test/unit/server/rate-limit.test.ts`, `test/unit/server/ip.test.ts`, and an end-to-end check in
`test/integration/session.test.ts`; each checked by mutation. Fix 3, done later: `DD_EMPTY_OPENS_PER_HOUR`
(default 300) is a budget, from all addresses together, for sessions that open an empty drop; a guess that
misses opens one, and so does a new drop. `PowSurge` (`server/domain/pow.ts`) counts them per minute over the
last 10 minutes; past the budget, each new challenge asks one more bit (twice the work) per doubling of the
rate, at most 4 (16×: up to about 16 s on a mid-range phone, where the floor takes about 1 s). The difficulty
travels in the signed challenge, which the client already solved as given, so nothing changed in the format or
the page; a challenge stays good at its own difficulty if the surge passes before it is answered. Opening a
drop with files doesn't count, so people fetching their files never raise it, though they pay the raised price
while it lasts. Each change of level is logged as `pow.surge` (warn rising, info falling) with the bits and
the rate. It slows a guesser with CPUs, and every guesser's rate past the budget costs quadratically, but a
GPU solves even 23 bits in milliseconds: the per-prefix limits and L9's strength floor stay the main defence.
Tests: `test/unit/server/pow.test.ts` (the levels, the window, the cap, the logs, a surged token that the
floor's work doesn't answer and that stays good after the surge) and `test/integration/session.test.ts` (a
real server at 6 an hour: three opens of a drop with files leave the difficulty at the floor, then three empty
ones raise it to +0, +1, +2, each solved by the browser's solver; the config still names the floor; logs carry
no IDs). The e2e servers set a high budget, since every spec opens new drops. Checked by mutation: counting
every open, none, issuing the floor, signing the floor, rounding down, no cap, a longer window and logging a
rise as info each fail a test.

**Confirmed** (code); rates are estimates. Design challenge.

- **Where:** `server/lib/ip.ts:56-68`, `server/domain/rate-limit.ts:26`, `:34-48`, `:59-67`,
  `server/http/api.ts:121-142`.
- **What happens:**
  - The real throttle on password guessing is 30 sessions/h per IPv4 address or IPv6 /64. Free tunnel
    brokers hand out /48s (65,536 /64s): about 2M attempts/h from one /48. A 19-bit PoW is trivial on a
    GPU.
  - Each guess tests every drop at once (per-deployment salt, global lookup), and a hit is visible
    because `files` comes back non-empty. Generated 100-bit codes are safe; human-chosen custom passwords
    are not (see L9).
  - Once more than 100k keys are tracked, `evict()` first drops full buckets, then the least recently
    used ones, which are the attacker's own exhausted buckets. Cycling through prefixes removes the
    limit.
  - At capacity, every new key also scans all 100k buckets (measured 1.24 ms per `take()`), so a spray
    of new /64s at ~800 r/s saturates the event loop.
- **Fix:**
  1. Layered buckets per /64, /56 and /48 with larger capacities for wider prefixes.
  2. Never evict a non-full bucket; when the map is full, send unknown keys to a shared overflow bucket.
     Evict full buckets on a timer, not per request.
  3. A global budget for sessions that open an empty drop, raising the PoW difficulty when it's
     exceeded.

### M7. Client disconnects log at error level; real failures look identical

**Status:** Fixed. (1) `writeChunk` tells a body that failed (the client stopped sending) from a write that
failed: the first is logged at debug as `upload.chunk_cut` and answered `BAD_CHUNK`; and any failure after a
cancel answers `NOT_FOUND` (ENOENT on the removed part file included). (2) `http.unhandled` logs the route
template (`PUT /api/v1/uploads/:uploadId/chunks/:index`, or `static`, `health`) and `errorCode(err)`;
`key_usage.flush_failed` uses `errorCode` too. (3) was done by L1: `//[` gets a 400. (4) Refusals are counted
per bucket (`LogTally`, `server/lib/log-tally.ts`) and logged once a minute as `rate.limited` with a `count`,
and once more at shutdown. (5) `test/integration/failure-logs.test.ts` covers a mid-body disconnect (one debug
line, the chunk can come again), a cancel overtaking a chunk (held at its disk check), a real failure (the
part file removed under an open upload: route and `ENOENT`, no ID), and the refusal counts; each fix was
reverted to check that its test fails.

**Confirmed** (code, and reproduced by destroying a PUT mid-body).

- **Where:** `server/domain/uploads.ts:204-225`, `server/http/app.ts:21`, `:49-56`,
  `server/lib/logger.ts:39`, `server/domain/key-usage.ts:187-188`.
- **What happens:**
  - A client that drops mid-chunk makes the body iterator throw; the error reaches `http.unhandled`,
    which logs `level:error … {"error":"Error"}`. That happens on every cancelled upload (up to 3 lines),
    every flaky mobile connection and every chunk cut at shutdown.
  - ENOSPC, EIO or EROFS produce exactly the same line, because only `err.name` is logged.
  - A cancel racing a chunk makes `open(part)` fail with ENOENT: a 500, a client retry and another error
    line.
  - An unauthenticated request for `//[` passes Node's parser, but `new URL` throws (`app.ts:21`): a 500
    and an error line. Together with `rate.limited` logged on every refusal (`api.ts:58`), anyone can
    flood the 3 × 10 MB Docker log quickly and push real errors out.
- **Fix:**
  1. In `writeChunk`, treat a premature end of the body as a client abort (info or debug), and map ENOENT
     on open to NOT_FOUND.
  2. Log `errorCode(err)` (the errno) plus the route template, never IDs, in `http.unhandled`.
  3. Return 400 for unparsable request targets.
  4. Rate-limit the `rate.limited` event itself (for example one line per bucket per minute with a count).
  5. Add a test that a mid-body disconnect logs no `http.unhandled`.

### M8. Refused uploads (disk low, server full, expired key) are never logged

**Status:** Fixed. Every refused API request except a rate-limit refusal (already `rate.limited`) is counted
by error code and logged once a minute as `request.refused` with a `count`, never with an ID: at warn for
`DISK_LOW` and `QUOTA_GLOBAL`, at info for the rest (`KEY_EXPIRED`, `QUOTA_KEY_LIVE` …). A failed read while
streaming a chunk is `chunk.read_failed` at error with its errno; a download the client cuts is
`chunk.download_cut` at debug, so `DD_LOG_LEVEL=debug` now shows client cuts in both directions. The status
endpoint came later: `GET <base>/status` (`server/http/status.ts`) answers only a request from 127.0.0.1 or
::1 that carries no `X-Real-IP`, `X-Forwarded-For` or `Forwarded` header. nginx connects from loopback too,
but always sets `X-Real-IP`, so nothing through it gets in, and any other request finds what an unknown path
finds (404, or 405 for a POST), so the route isn't seen from outside. Under Docker, requests from the host
come from the bridge, not loopback: the operator runs `docker exec … wget -qO- http://127.0.0.1:8080/status`
(busybox `wget`, as the health check). It reports `ok` and `refusing`, what every new upload gets now however
small (`DISK_LOW`, `QUOTA_GLOBAL`, each once), with the figures behind it: free bytes less what uploads in
progress have yet to write against the floor, free inodes against theirs, stored files and bytes (uploads in
progress included, as the quotas count them) against `DD_MAX_TOTAL_FILES` and `DD_MAX_TOTAL_BYTES`, whether
uploads are enabled, uploads in progress, and the PoW difficulty asked now beside its floor. The figures and
the refusals come from the same code the uploads are checked with (`ServerRoom`, `roomRefusals` in
`server/domain/uploads.ts`), so the report can't drift from what uploads get. It looks at the disk each time,
so a stuck disk shows as a status that doesn't answer; `/healthz` still answers from memory, as a liveness
check should. Tests: `test/unit/server/status.test.ts` (loopback peers, IPv4-mapped too, against other hosts,
a Docker bridge and forwarded requests), `test/integration/status.test.ts` (the figures with an upload in
progress, the disk floor and the inode floor each at their edge, the file cap, both at once, a surge,
forwarded requests answered as an unknown path, POST and HEAD, under a base path), and `e2e/nginx.spec.ts`
(404 through the site and path configs; the documented `docker exec` command answers inside the container).
Checked by mutation: any peer, no header check, only `X-Real-IP`, a 404 that differs from an unknown path,
refusals named twice, an inode short and uploads in progress left out of the inodes each fail a test.

**Confirmed** (code).

- **Where:** `server/http/app.ts:38`, `server/http/api.ts:253-258`, `server/domain/key-store.ts:174-176`,
  `Dockerfile:40-41`.
- **What happens:**
  - An `ApiError` goes to the client and nowhere else. When the disk floor or the global cap starts
    refusing uploads, or a popular key expires, the operator sees nothing; only `rate.limited` is logged.
  - An EIO while reading a `.bin` is swallowed.
  - The server has no `logger.debug` call, so `DD_LOG_LEVEL=debug` adds nothing.
  - If the disk stalls, `/healthz` stays green while every request that touches the disk hangs.
- **Fix:** log refusals by code without IDs (warn for DISK_LOW and QUOTA_GLOBAL, info for the rest), log
  chunk read failures by `errorCode`, and consider a loopback-only status that reports whether the disk
  floor or the cap is reached.

### M9. The trusted-proxy default is too broad and too narrow, and misconfiguration is silent

**Status:** Fixed. The app warns once each, without naming an address: `proxy.untrusted` when `X-Real-IP`
comes from a peer outside `DD_TRUSTED_PROXIES` (a proxy missing from the list, or the port reachable from
outside), and `proxy.no_header` when a trusted peer sends none (every client then shares the proxy's limits).
The Compose example now gives the app a network with a fixed subnet (`172.30.99.0/24`) and trusts only its
gateway (`DD_TRUSTED_PROXIES: 172.30.99.1/32`), with a warning beside the `127.0.0.1:` port binding. Checked
live with Docker: requests through the published port arrive from that gateway, so `X-Real-IP` counts, and a
request without it logs `proxy.no_header`. Tests: `test/integration/proxy-warnings.test.ts`, checked by
mutation; `docs/INSTALL.md` §6.5 and the README describe both.

**Confirmed** (code); Docker's IPv6 relaying is from its documentation, not reproduced.

- **Where:** `server/config.ts:59`, `server/lib/ip.ts:41-54`, `server/http/app.ts:34`, `Dockerfile:21`.
- **What happens:**
  - Too broad: trusting all of `172.16.0.0/12` trusts every container on those networks and anything
    relayed by docker-proxy. If the port is published as `-p 8080:8080` instead of the documented
    `127.0.0.1:` form, IPv6 clients arrive from the bridge gateway and can set `X-Real-IP` freely: a new
    bucket per request, so unlimited guessing.
  - Too narrow: when the gateway is outside the list (Docker's `192.168.x` pools after the 172 ranges
    run out, custom address pools, rootless Docker, Podman), every visitor shares one bucket: 30 drop
    opens per hour and 4 active uploads for the whole site.
  - Neither case is logged. (`docs/INSTALL.md` §6.5 now documents both.)
- **Fix:** log once when an untrusted peer sends `X-Real-IP`, and once when traffic from a trusted peer
  arrives without it. In the Compose file, pin the network's subnet and trust only its gateway (/32).

### M10. Blob fallback (all iOS browsers) peaks at twice the file size

**Status:** Fixed. `BlobSink` folds the chunks it holds into a growing Blob every 64 MiB (`BLOB_FOLD_BYTES`),
so the page holds the Blob plus less than one fold, not the whole file twice. Collecting 512 MiB in 4 MiB
chunks in Node peaked at 644 MiB of RSS instead of 1,088 MiB; what each browser engine does with the Blob
itself was not measured. A saved Blob stays in memory while its URL lives: the next save now revokes every URL
at least 10 s old (revoking at once could break a download the browser has not read yet), and a minute is
still the limit, so "Download all" holds about one saved file rather than a minute's worth. A burned file kept
for "Save again" (M1) keeps its Blob until dismissed, as before. Tests: `test/unit/web/download.test.ts` (the
contents at any fold size, and that folded chunks are released, seen through `gc()` and `WeakRef`), and two
e2e tests with service workers blocked, in all four projects: a file larger than one fold comes out whole, and
the URL lifetimes under a fake clock. Each checked by mutation.

**Confirmed** that both copies coexist; what each engine does underneath is **plausible**.

- **Where:** `web/src/core/download.ts:38-56`, `web/src/ui/saver.ts:16-37`.
- **What happens:** `close()` builds `new Blob(this.parts)` while `parts` still holds every chunk, so a
  1 GiB file needs about 2 GiB at that moment, which is a likely tab kill on iOS. Each saved Blob stays
  reachable for 60 s through its object URL, so "Download all" on a fast link holds several files at
  once.
- **Fix:** fold parts into a growing Blob every ~64 MiB (`acc = new Blob([acc, ...parts])`), which bounds
  the plaintext the page holds and lets Chromium page Blobs to disk; revoke the previous object URL when
  the next save starts.

## Low

### L1. A backslash in the path skips nginx's rate limits

**Status:** fixed. `server/http/request-target.ts` accepts a request target only in canonical origin form,
exactly as the URL parser reads it; anything else (a `\`, dot segments, `%2e%2e`, a leading `//`, a fragment,
characters the parser would escape, `*`, the absolute form) gets 400 `BAD_REQUEST` before routing, so it can't
reach the API or its rate limits. This also answers `//[` with 400 instead of a 500 (M7, fix 3). nginx is
unchanged: it passes such paths on, and the app refuses them. Tests: unit tests of the rule, integration tests
for 400s and for rate limits left untouched, checked by mutation.

**Confirmed** (Node probe, and an `nginx:alpine` container with the same `location` layout).

- **Where:** `server/http/app.ts:21`, `deploy/nginx/dead-drop.conf:52-80`.
- **What happens:** `new URL()` turns `\` into `/`, and Node's parser accepts a raw `\`, so
  `/api\v1/session` reaches the API. nginx treats `\` as an ordinary character: `$uri` is
  `/api\v1/session`, which falls into `location /` with no `limit_req`, and `proxy_pass` forwards it
  unchanged. Both nginx zones are skipped. The app still limits session, PoW, key checks and upload
  creation, but chunk GET/PUT, list, claim, complete and delete had only nginx's 20 r/s.
- **Fix:** in the app, return 400 when the raw request target contains `\` or doesn't equal its
  normalised pathname (this also covers `//` and dot segments). Optionally reject `\` in nginx too.

### L2. Other sites can drain a visitor's rate-limit buckets

**Status:** Fixed. `server/http/app.ts` refuses every API request that a browser marks as coming from another
site, before any handler runs: `Sec-Fetch-Site` other than `same-origin` or `none`, or, from browsers without
it, an `Origin` whose hostname isn't the `Host`'s (`server/http/request-origin.ts`; the port is ignored
because nginx passes `$host`). Before charging a limit, `/pow` and `/session` require the `application/json`
type, `/keys/check` the key header, and `/uploads` the ticket, the key header and the JSON type: none of these
can be sent without a CORS preflight. The client now posts `{}` to `/pow`. Tests:
`test/integration/cross-site.test.ts` spends every budget's worth of refused requests and then opens a drop,
checks the key and starts an upload within budgets of one; each guard was checked by mutation.

**Confirmed** (code).

- **Where:** `server/http/api.ts:116-123`, `:144-145`, `:158-161`, `server/http/body.ts:9-13`.
- **What happens:** `enforce()` runs before the `application/json` check, and `/pow` needs no body at all.
  Any page can send `fetch(url, { method: 'POST', mode: 'no-cors' })` or `sendBeacon` to `/pow`,
  `/session`, `/uploads` or `/keys/check` without a preflight. 30 such requests empty the visitor's
  session bucket (one token back every 2 minutes) for them and everyone behind the same NAT.
- **Fix:** before charging any limiter, reject `/api` requests with `Sec-Fetch-Site: cross-site` or
  `same-site` or a foreign `Origin`, and check Content-Type and `Authorization` presence (headers only).
  Require `application/json` on `/pow` too.

### L3. Slow clients hold connections and file handles indefinitely

**Status:** Fixed. (1) Both nginx variants cap API requests in progress per address (`limit_conn`, 32,
answered with the app's 429 envelope); `nginx -t` passes on both. (2) The app cuts a connection after 2
minutes in which no data moved (`server.timeout`, from M4). (3) A ticket may have at most 16 chunk requests in
progress (`CHUNK_REQUESTS_PER_TICKET` in `shared/contract.ts`; more get `RATE_LIMITED` with `Retry-After: 1`),
and the page queues its own chunk requests so that all its uploads and downloads together run at most 8
(`CHUNK_REQUESTS_AT_ONCE`, `web/src/core/slots.ts`): the client doesn't retry `RATE_LIMITED`, so it must never
meet the cap. Tests: `test/integration/chunk-limits.test.ts` (16 stalled PUTs: a 17th request of that ticket,
PUT or GET, is refused, another ticket's isn't, and a slot frees once one ends; three uploads and four
downloads at once peak at exactly 8), `test/unit/web/slots.test.ts`, and `test/unit/deploy/nginx.test.ts`;
each checked by mutation.

**Confirmed** (configuration); impact **plausible**, not load-tested.

- **Where:** `server/http/server.ts:40-41`, `deploy/nginx/dead-drop.conf:61-80`, `server/http/api.ts:244-259`.
- **What happens:** Node sets `headersTimeout` and `requestTimeout` but no response idle timeout; nginx
  streams unbuffered with no `limit_conn`; chunk GETs have no app limit. Anyone with a drop password can
  open many chunk GETs and read a few bytes every ~50 s: each holds two nginx connections, a Node socket
  and an open file handle, and nginx's `worker_connections` (768–1024 by default) runs out first. A key
  holder can do the same with slow PUTs.
- **Fix:** `limit_conn` on `/api/` in nginx, `server.timeout` (for example 120 s) in Node, and a cap on
  concurrent chunk requests per ticket.

### L4. A revoke silently fails open when the server can't read `keys.json`

**Status:** Fixed. `keys add` and `keys revoke` refuse to run as anyone but the data directory's owner (exit
1, nothing written); run as root, the CLI writes `keys.json` and chowns it to that owner before the rename. A
`keys.json` the server can't read (any error but ENOENT) now drops every key until it reads again, so a revoke
can't fail open, and `keys.unreadable` is logged once per spell instead of every poll. Once readable, the file
is loaded even if its content is unchanged.

**Confirmed** (code).

- **Where:** `server/domain/key-store.ts:168-177`, `server/keys-cli.ts:232`.
- **What happens:** any read error other than ENOENT logs `keys.unreadable` and keeps the previous key set.
  When the CLI runs as another user (root via `sudo node …`, `docker exec -u 0`, a restore with the wrong
  owner), it writes `keys.json` as mode 0600 owned by that user, prints "A running server rejects it
  within 2 s", and the server keeps accepting the revoked key until it restarts (where it fails closed).
  The only sign is an error line every 2 s. The "keep the last good set" rule was meant for malformed
  hand edits.
- **Fix:** the CLI refuses to write (or chowns the temp file before the rename) when its UID differs from
  the data directory's owner; the server treats a `keys.json` that stays unreadable as "no keys". Log
  `keys.unreadable` once per change of state, not every poll. (`docs/INSTALL.md` §5.5 now warns about
  running the CLI as root.)

### L5. Taking over a stale `keys.json.lock` is racy and can lose a revoke

**Status:** Fixed. A stale lock is no longer removed and re-created: a takeover first takes a second lock
(`keys.json.lock.takeover`), checks the lock again under it, and renames a freshly written lock over the stale
one, so the lock path is never empty and two takeovers can't both win (tested with concurrent takeovers, and
with one that judged the lock stale just before another took it over). A lock younger than 10 s counts as held
whatever its PID says, which covers PID namespaces (`docker run` next to `docker exec`); one older than 10
minutes is stale even if its PID was reused. Each lock carries a token of its run, and a run removes only its
own lock.

**Confirmed** (code; needs a prior crash plus two truly concurrent CLI runs).

- **Where:** `server/lib/lock-file.ts:24-41`.
- **What happens:** two runs both see a stale lock (dead PID) and both `rm` it. A recreates it, B's `rm`
  then deletes A's new lock, and B creates its own. Both read, modify and write `keys.json`; the later
  rename wins and silently drops the other change. Both print success. The PID check also can't see
  across PID namespaces (`docker run --rm … keys` vs `docker exec`).
- **Fix:** take the lock with `flock` on a file descriptor, or take over a stale lock by atomically
  renaming a freshly written lock file over it and re-checking.

### L6. The upload-key field sends anything pasted into it, including a drop password

**Status:** fixed. `UPLOAD_KEY_PATTERN` moved to `shared/contract.ts`. The API client refuses to send any
`X-Upload-Key` that doesn't match it (`KEY_INVALID`, no request), and `uploadKeyFormat`
(`web/src/core/upload-key.ts`) tells the UI what the value is. The key field, the file picker and the delete
dialog say "That's a drop password, not an upload key. It wasn't sent." for a generated code in any accepted
form, and that a value isn't a key otherwise. The upload area offers its key for deletes only when it is
well-formed. Tests: unit tests for the format and for keys never sent, and e2e tests that a pasted password
triggers no request carrying it (checked by mutation of each layer).

**Confirmed** (code).

- **Where:** `web/src/ui/upload-area.ts:84-109`, `:320-327`, `web/src/ui/file-list.ts:224-250`; the format
  is checked only on the server (`server/domain/keys.ts:14`).
- **What happens:** a user clicks "Copy password", then pastes into the masked "Upload key" field by
  mistake. On blur the page sends `X-Upload-Key: 7KQ2-M9XA-…` to `/keys/check`. The server, which
  end-to-end encryption is meant to exclude, now holds a generated code, and with it the drop.
- **Fix:** move `UPLOAD_KEY_PATTERN` to `shared/contract.ts`; never send a value that doesn't match it, and
  say so when the value looks like a drop code (`checkPassword(...).kind === 'code'`).

### L7. Invisible characters can hide a file's real extension

**Status:** Fixed. `displayName` (`web/src/core/filename.ts`) now also drops characters that show
as nothing or as a blank without being spaces: the soft hyphen, U+034F, U+115F/U+1160, U+17B4/U+17B5, U+180E,
U+200B, U+2060–206F, U+2800, U+3164, U+FEFF and U+FFA0. Each run of white space is cut to its first character.
ZWJ, ZWNJ and variation selectors stay, because emoji and some scripts need them and, having no width, they
hide nothing. Names are shown in two spans, built by `showFileName()` (`web/src/ui/components.ts`) in the file
list and the upload rows. The part before a short extension (`splitExtension`, at most 16 characters with the
dot) is the only one that shrinks and takes the ellipsis, and the extension stays in view. The element's
`title` holds the whole shown name. Saved names start from the same cleaned name, so `Invoice.pdf` + 40 ×
U+3164 + `.exe` shows, and saves, as `Invoice.pdf.exe`. Tests: `test/unit/web/filename.test.ts` (each filler,
whitespace runs, joiners kept, `splitExtension`'s edges), and an e2e test in `e2e/download.spec.ts`, run in
all four projects. That test uploads the padded names and a long one and checks that each extension lies
inside its row's box. It checks the title and that only the base is cut, then saves the padded file.
Screenshots were reviewed on desktop and phone layouts. Checked by mutation: with no stripping, the unit and
e2e tests fail; with one span, the e2e test fails.

**Confirmed** (code and a Node check); rendering not screenshotted.

- **Where:** `web/src/core/filename.ts:7-27`, `web/styles.css:794-802`, `web/src/ui/file-list.ts:121`.
- **What happens:** bidi controls are stripped, but default-ignorable and filler characters (U+200B–200D,
  U+2060–2064, U+FEFF, U+115F, U+1160, U+3164, U+FFA0, U+2800) are kept, and the name is cut at the end
  with an ellipsis and no tooltip. `Invoice.pdf` + 40 × U+3164 + `.exe` shows as `Invoice.pdf …` and is
  saved as `….exe`. On narrow phones any long name hides its extension. An attacker needs the password and
  any upload key.
- **Fix:** strip default-ignorable and filler characters and collapse whitespace runs in `displayName`;
  show the extension in its own non-shrinking span (truncate in the middle); add a `title` with the full
  name.

### L8. An open drop may survive the back/forward cache on a shared device

**Status:** Fixed. A page that leaves for the back/forward cache now locks on its way out: the drop view's
`pagehide` handler (`web/src/ui/drop-view.ts`), after sending the exit releases, takes the same path as Lock
when `event.persisted` is set. So Back brings the unlock view and the "Drop locked" toast, with no keys or
names on the page. Every lock now also dismisses the drop's open dialogs, as Cancel would, and removes its
toasts (`closeDialogs`, `clearToasts` in `web/src/ui/components.ts`). Without that, a Delete question naming a
file would have come back from the cache over the unlock view, and answering it would still have deleted the
file. The page keeps `Cache-Control: no-cache`. `no-store` does keep Chromium from caching it (checked:
`MainResourceHasCacheControlNoStore`), but every browser fires `pagehide` before it caches a page, so the lock
alone covers them all. Tests, in `e2e/drop-view.spec.ts`: in all four projects, a dispatched `pagehide` with
`persisted` locks the drop and leaves no dialog, toast or file name in the DOM; a paused clock keeps a toast
that names a file on screen until then. After that, the dismissed question has deleted nothing. In a full
Chromium with its back/forward cache on, opening a drop, leaving for another page and going Back restores the
same document, locked. Playwright's Firefox and WebKit keep no page in the cache. Without the lock, that test
restores the drop open: the bug, reproduced. Checked by mutation: without the lock, both tests fail; without
the dialog close or the toast clear, the first fails. The optional idle lock came after, with 15 minutes
chosen: a drop locks by itself, visible or hidden, once nobody has used the page for `IDLE_LOCK_MS`
(`web/src/ui/drop-view.ts`): no key, pointer, wheel or drag input, and no upload or download in progress (a
paused upload counts as one, as it does for Lock's question). It is a fixed value, not a setting. The page
compares the wall clock every 5 s, on each input and when it comes back into view, because timers stand still
while a device sleeps: the first key, click or return to the tab after that locks the drop. The input that
finds it idle is stopped in the capture phase, since the browser has already picked its path and the drop's
own handlers would still get it. Its message, "Drop locked after 15 minutes without use…", waits until the
page is visible. Tests, in the same spec, with a fake clock: input puts the lock off; the clock runs on in a
hidden tab, and the message shows only when the tab does; a held upload keeps the drop open for 20 minutes,
and the 15 minutes start when it ends; after a jump of 20 minutes with no timer run, Enter on a focused Delete
button locks the drop, opens no dialog, reaches no listener on that button and deletes nothing; a tab shown
again after such a jump locks before anything else. Checked by mutation: without the check before input, the
reset on input, transfers counting as use, the deferred message, the stop or the check on return, a test
fails.

**Plausible** (not verifiable here: Playwright's Chromium disables the back/forward cache).

- **Where:** `server/http/static.ts:57` (`no-cache`, not `no-store`), no `pagehide`/`pageshow` handling in
  `web/src`, `web/src/ui/drop-view.ts:108-114`.
- **What happens:** a user opens a drop, then navigates the tab elsewhere without locking. The next person
  presses Back; Chrome restores the page from the back/forward cache with the keys live and the names on
  screen. Downloads work, and an expired ticket renews silently from the in-memory keys.
- **Fix:** on `pagehide` with `persisted` (or `pageshow` with `persisted`), destroy the drop view and show
  the unlock view. Optionally add an idle auto-lock. Check with DevTools → Application → Back/forward cache.

### L9. Custom passwords have no strength floor, and `drops/` alone allows offline guessing

**Status:** Fixed: the strength floor, §2, and the per-drop server secret, which went into format v1 in place
by decision, since only a test deployment held drops, none worth keeping (drops made before can't be opened).
Custom passwords pass a strength floor at entry (`web/src/core/weak-passwords.ts`): fewer than 5 different
characters, a repeated unit (`passwordpassword`), a run along the alphabet, digits or a keyboard row or column
(Latin and Cyrillic layouts, either direction), or a word from a short common list (about 150 entries, several
languages), also padded with digits or symbols (`Summer2024!!`) or with letter swaps (`P@ssw0rd`), get
`TOO_WEAK` and the message "That password is too easy to guess…". Generated codes never reach it. By decision
it applies to opening as well as creating, since nothing tells them apart: a drop made earlier with such a
password can't be opened any more. `MIN_KDF_ITERATIONS` is unchanged. Every session now brings the drop's
secret, `HMAC(subkey "dead-drop/v1/drop-secret", lookupId)` (`ServerSecrets.dropSecretFor`,
`SessionResponse.dropSecret`). The browser derives `dropMaster = HKDF(master, salt = dropSecret,
"dead-drop/v1/drop")` and takes the meta and file keys from it (`derivePasswordKeys`, then `deriveDropKeys`);
the lookup ID is unchanged. A copy of `drops/` without `instance.json` no longer tests a guess; both together
still do, so §2, `docs/INSTALL.md` §10 and the README say to keep their backups apart. A session reply without
a usable drop secret (an older server) opens nothing (`BAD_PARAMS`). Tests: new golden vectors (computed with
node:crypto alone; the lookup ID's is unchanged), a wrong drop secret fails the meta and the chunks, a secret
of the wrong length is refused, the server's secret matches one computed from the instance secret alone and is
the same for every session of a drop, the canaries derive every key independently (the drop secret from
`instance.json`), find the drop secret nowhere on disk or in logs, and check that the password alone opens no
stored record. Checked by mutation: ignoring the drop secret, the meta key taken from the password's master,
no length check, and the server using another subkey or label each fail a test.

**Confirmed** (code). Design challenge.

- **Where:** `web/src/core/password.ts:64-73`, `shared/contract.ts:25`, `server/http/api.ts:95-99`;
  `implementation_plan.md` §2.
- **What happens:**
  - Any 12 code points are accepted: `aaaaaaaaaaaa`, `123456789012`, `passwordpassword`.
  - The plan says weak custom passwords are exposed only "if both the data dir and instance.json are
    stolen". But the KDF salt and iterations are public (`/api/v1/config`), and every record's `meta` is
    AES-GCM under a key derived from the password. So a copy of `drops/` alone (a backup, a snapshot, a
    curious operator) is a complete offline test: PBKDF2 + HKDF + one GCM decryption per drop, about
    10⁴ guesses/s per high-end GPU at 600k iterations, against every drop at once.
  - A misconfigured instance may use 100k iterations, which the client accepts.
- **Fix:**
  - Now: correct §2, and tell operators that `drops/` backups are sensitive (`docs/INSTALL.md` §10 now
    does). Add a strength floor for custom passwords (repeats, sequences, a short common-password list),
    or a UI warning that the operator can guess custom passwords. Consider raising `MIN_KDF_ITERATIONS`.
  - With a future format version: mix a server-held per-drop secret (for example
    `HMAC(serverSecret, lookupId)`, returned with the session) into the meta and file keys, so stolen
    `drops/` without `instance.json` is useless.

### L10. Burn-after-download relies on the downloader's client to claim

**Status:** Documented, by decision. Claiming on the server after the last chunk would burn a file whose
download fails at its very end, so the claim stays with the client. `implementation_plan.md` (§2's list of
what isn't protected, and the burn rules) and `docs/INSTALL.md` §8.4 now say that burn depends on the
downloader's client, and that expiry is the limit to count on.

**Confirmed** (code). Design challenge.

- **Where:** `server/domain/files.ts:69-77`.
- **What happens:** a file is burned only when the client sends `POST /claim`. A modified client can fetch
  every chunk and never claim; the file stays available until it expires, and the real recipient's later
  claim makes it look like a single download.
- **Fix (trade-off):** also claim on the server once the final chunk has been served in full; the grace
  period still lets the download in progress finish. This costs the current guarantee that a download
  failing on the last chunk doesn't burn the file, so it may be better documented than changed.

### L11. A fatal startup error can print a drop folder name to the log

**Status:** Fixed, and reproduced first: a drop folder the server cannot read stopped startup with `Fatal:
Error: EACCES: permission denied, scandir '…/drops/<drop key>'`. What the process prints when it dies now goes
through `fatalText()` (`server/lib/logger.ts`): the stack, which starts with the message, with every path
under `drops/` cut to `drops/…`, so the errno, the syscall and the code path stay. The same goes for an error
nothing catches once the server runs (an uncaught exception or an unhandled rejection): Node's own report
would print the error's `path` in full, so `server/cli.ts` prints it through `fatalText()` and exits with 1.
An unreadable drop folder still stops startup. Tests: `test/unit/server/logger.test.ts` (real fs errors, and
paths in any position), and `test/integration/fatal.test.ts`, which runs the real process: the unreadable
folder, then an error thrown and a promise rejected in a running server. Each checked by mutation.

**Plausible** (needs a filesystem error at startup).

- **Where:** `server/cli.ts:79`, `server/domain/store.ts:367` (an unguarded `readdir` per drop folder).
- **What happens:** an unexpected startup error prints `err.stack`; Node's fs errors include the path,
  which for a drop folder is `drops/<dropKey>`. AGENTS.md forbids logging drop keys.
- **Fix:** print `errorCode(err)` and the error class only, or replace `drops/<…>` in messages before
  printing.

### L12. nginx keeps upstream connections longer than Node does

**Status:** Fixed. The app's keep-alive timeout is pinned at 5 s (`KEEP_ALIVE_TIMEOUT_MS` in
`server/http/server.ts`), and both shipped upstream blocks (`dead-drop.conf`, `dead-drop-path.http.conf`) set
`keepalive_timeout 4s;`. `test/unit/deploy/nginx.test.ts` fails if a shipped upstream keeps connections alive
without a timeout under the app's, and `test/integration/http-basics.test.ts` checks the `Keep-Alive` header
the app sends; both were checked by mutation. `docs/INSTALL.md` §6.6 asks the same of other proxies, and its
troubleshooting section names the symptom (a stray 502 the app never logged). Both configs pass `nginx -t`
(nginx:alpine). The race itself wasn't reproduced.

**Plausible** (a known pattern; not reproduced).

- **Where:** `server/http/server.ts` (Node's default `keepAliveTimeout` of 5 s),
  `deploy/nginx/dead-drop.conf:15-18` (upstream keepalive, idle 60 s by default).
- **What happens:** nginx occasionally reuses a connection Node has just closed and returns 502. It can't
  retry a POST, and with `proxy_request_buffering off` not a PUT either. On `complete` that combines with
  M3 to lose an upload.
- **Fix:** `keepalive_timeout 4s;` in the upstream block, or `server.keepAliveTimeout = 65_000` in Node.

### L13. nginx's 20 r/s limit vs. a client that never waits out a 429

**Status:** Fixed, and reproduced first: behind the shipped site config, 50 small files uploaded from the page
starting with an empty general zone failed with `RATE_LIMITED`. (A large file's chunks past 20 a second
weren't tried: they spent the same zone.) Three changes. (1) nginx: chunk transfers have a zone of their own (100/s, bursts of 200), in a location
nested in the API's, so they no longer spend the general zone (20/s, bursts of 60); a level with `limit_req`
lines of its own inherits none, and everything else, the connection cap and the quiet logs included, carries
over. (2) nginx: a refusal asks for `Retry-After: 1` except when opening a drop (still 60), from a map on the
URI. (3) The page: `withRetries` waits out a `RATE_LIMITED` refusal whose `Retry-After` is at most 10 s
(`RATE_LIMIT_WAIT_MAX_SECONDS`), with up to a quarter more, and sends the request again, up to 10 times apart
from its retries, for every request of an upload or a download, the claim, a release, and the list refresh
(with no other retries). Opening a drop is untouched: it never retries. The app's own cap on transfers at once
already asked for 1 s and is now waited out too; its hourly budgets ask for longer, and stand. Tests:
`test/unit/web/retry.test.ts`; the upload and download clients through the instrumented fetch
(`test/integration/upload-client.test.ts`, `download.test.ts`); `test/unit/deploy/nginx.test.ts`, which now
parses nested blocks and checks the chunk location against the routes in `shared/contract.ts` and the
`Retry-After` map against the page's limit; and `e2e/nginx.spec.ts` against the shipped config: chunk requests
reach the app with the general zone empty, its refusals ask for 1 s, 50 small files upload from the page, and
a chunk route's 413 leaves no address in the log. Each checked by mutation, the e2e tests against the old
client and configs. The `edge` e2e server now has an upload key.

**Plausible** (the bundled nginx config isn't exercised by any test).

- **Where:** `deploy/nginx/dead-drop.conf:12`, `:62`, `:82-88`, `web/src/core/api.ts:42-45`.
- **What happens:** each small file costs 3–4 requests. On a low-latency link, a batch of 50 small files
  exceeds 20 r/s after the burst of 60, and the rest fail with "Too many attempts" (`Retry-After: 60`).
  Chunk traffic is capped at about 20 × 4 MiB/s.
- **Fix:** exempt chunk routes from the general zone (or raise its burst), and have the client wait out a
  short `Retry-After` on chunk, complete and claim requests.

### L14. The shipped nginx config blocks webroot certificate renewals

**Status:** Fixed. The port-80 block of `deploy/nginx/dead-drop.conf` serves `/.well-known/acme-challenge/`
from `/var/www/letsencrypt` (the webroot of `docs/INSTALL.md` §6.2) and redirects everything else; §6.3 no
longer asks operators to edit it. Run in nginx:alpine: a challenge file is served (200, an unknown token 404),
and `/`, `/api/v1/config`, `/x?y=1` and `/.well-known/other` redirect to HTTPS with path and query.
`test/unit/deploy/nginx.test.ts` pins the block to the guide's webroot and fails on a server-level `return`,
which would redirect the checks too (checked by mutation).

**Confirmed** (configuration).

- **Where:** `deploy/nginx/dead-drop.conf:20-26`.
- **What happens:** the port-80 block redirects everything, including `/.well-known/acme-challenge/`. Let's
  Encrypt follows the redirect to HTTPS, which proxies to the app, which returns 404. Webroot renewals fail
  and the certificate expires after 90 days. (certbot's nginx plugin works, because it injects its own
  config.)
- **Fix:** serve `location /.well-known/acme-challenge/ { root /var/www/letsencrypt; }` in the port-80
  block and redirect the rest. (`docs/INSTALL.md` §6.3 already tells operators to do this.)

### L15. A shared ticket renewal is aborted by the first caller's cancel

**Status:** Fixed. The renewal runs with a controller of its own. Each caller waits with its own signal
(`untilAborted`), so a cancelled caller stops waiting at once and the others carry on; when the last waiter
leaves, the renewal is stopped (`DropSession.renew` in `web/src/core/session.ts`). Tests in
`test/integration/upload-client.test.ts`: one caller cancelled while the renewal's challenge is held (the
other still gets its ticket, one renewal in all), and every caller cancelled (the renewal stops before opening
a session; the next caller starts a fresh one). Each was checked by mutation.

**Confirmed** (code).

- **Where:** `web/src/core/session.ts:101-108`.
- **What happens:** concurrent callers share one renewal, which runs with the first caller's signal. If
  that download is cancelled during the (6-hourly) renewal, every operation waiting on it fails with an
  AbortError; an upload then shows "Something went wrong".
- **Fix:** run the renewal without a caller's signal, or abort it only when every waiter has aborted.

### L16. Purged keys are rescanned against every file, every minute, forever

**Status:** Fixed. `Store.purgeKey` returns at once when the index holds no file of the key (`keyQuotaUsage`,
kept up to date with every add and delete), so a purged key with nothing left costs no scan, while a file
published after the purge (the race in I3) still raises the count and is purged by the next sweep. Uploads in
progress are still aborted per key, which walks only the uploads in progress. Measured with 20,000 indexed
files and 100 purged keys: 0.15 ms per sweep instead of 28 ms, and the scan was synchronous, so that time
stalled every request. The fix is in the store, so it covers both callers: the sweeper and every `keys.json`
load. Test: `test/unit/server/store.test.ts` counts the scans; checked by mutation.

**Confirmed** (code).

- **Where:** `server/domain/sweeper.ts:85-90`, `server/domain/store.ts:286-295`.
- **What happens:** purge flags never clear, so each sweep (and each `keys.json` change) runs
  `purgeKey` for every purged key ever, each a scan over all files.
- **Fix:** skip a key when `store.keyQuotaUsage(id).files === 0` and it has no uploads in progress.

### L17. Chunk writes ignore short writes

**Status:** Fixed. Chunk writes go through `writeFully()` (`server/lib/atomic-fs.ts`), which writes again from
where a short write stopped until every byte of the piece is written, and fails with `EIO` on a write that
makes no progress rather than spinning; the chunk then fails like any other write error, and the client
retries it. It was the only positional write in the server. Tests: `test/unit/server/atomic-fs.test.ts`
(offsets and positions after short writes, the no-progress case, a real `FileHandle`), and
`test/integration/upload.test.ts`, which caps every `FileHandle.write` at 1000 bytes while a real server
stores a two-chunk file, then compares the `.bin` with what was sent. Each checked by mutation.

**Plausible** (rare).

- **Where:** `server/domain/uploads.ts:211`.
- **What happens:** `handle.write` may write fewer bytes than asked (for example close to ENOSPC). The rest
  of the piece is never written, the chunk is marked received, and the file publishes with a hole of
  zeros that fails only at decryption.
- **Fix:** loop until `bytesWritten` covers the piece.

## Info

### I1. Encrypted metadata reveals the name length and carries an unused modification time

**Status:** Fixed, within format v1. `encryptMeta` (`web/src/core/crypto.ts`) pads the meta JSON with trailing
spaces to the smallest of 512, 1024, 2048 or 3044 bytes that holds it (`META_PADDED_SIZES`; 3044 is the most
that fits in `META_MAX_ENCODED_LENGTH` once encrypted, and the worst case, every character escaped as
`\uXXXX`, needs about 2.4 KB). Any name of printable ASCII other than `"` and `\` (names are capped at 255
characters) with any type fits the 512-byte class, as do names of up to about 140 CJK characters or 100 emoji,
and their blobs are all 720 characters long. `fileMetaFrom` writes `lastModified: 0` and no longer takes a
date; the field stays because format v1 readers require it. `JSON.parse` skips the spaces, so older clients
read new metas, and this one reads old ones. Nothing is migrated: files uploaded before keep their exact
lengths and dates until they expire. Tests: `test/unit/web/crypto.test.ts` (size classes at their edges, the
escaped worst case at exactly 4096 characters, padding seen through node:crypto, the dropped date) and
`test/integration/upload.test.ts` (a File with a date uploads with 0). Checked by mutation: without the
padding, or with the date kept, tests fail.

**Confirmed** (code). `web/src/core/crypto.ts:304`, `:320-326`. The meta JSON isn't padded, so its length
tells the server the length of name plus type within about a byte, and `lastModified` goes to every
password holder but is never shown. Both can change without a format change: pad the JSON with trailing
spaces to fixed sizes (512 B, 1 KiB; `JSON.parse` ignores them) and send `lastModified: 0`.

### I2. The file-name cache is keyed by file ID only

**Status:** Fixed. The name cache in `web/src/ui/file-list.ts` is keyed by ID, salt and meta. When a list
refresh brings a known ID with another salt or meta, the row's old entry is dropped and the row is named again
from the new ones, so it shows what a download, which always decrypts the current meta, would save. A decrypt
that finishes after the row changed again doesn't name it; no test drives that race, which needs a decrypt
held from inside the page. Test: `e2e/download.spec.ts`, in all four projects, routes the list and chunk
requests as a server that turns would: after one list, the first file's ID carries the second's salt, meta and
size, and serves its chunks. After a refresh, the row reads `replacement.txt`, and downloading it saves
`replacement.txt` with the replacement's bytes. On the old code the test fails: the row keeps `original.txt`
beside the replacement's size.

**Confirmed** (code). `web/src/ui/file-list.ts:77-87`. A malicious server can swap the salt and meta behind
an existing ID for another file in the same drop: the row keeps the old name while the download delivers
the other file. Key the cache by `id + fileSalt + meta`.

### I3. Smaller items

**Status:** Fixed, but for the version, kept by decision. **Purge vs complete:** `publish`
(`server/domain/uploads.ts`) checks whether its key was purged at the hand-over to the store. Nothing is
awaited between that check and `addRecord`, so a purge either stops the publish there or finds the file in the
store. A stopped publish removes its `.bin` and record and answers `KEY_INVALID`, as a key check does. The
purge's abort could also delete the `.part` while it was being fsynced; the `stat` that followed then made it
answer `INTERNAL`. That ENOENT now answers `KEY_INVALID` too. Test: `test/integration/keys.test.ts` holds the
publish at its first fsync (the `.part`) and at its second (the record), purges the key, then lets it finish:
`KEY_INVALID`, no file listed, nothing of it on disk. On the old code the first window answered `INTERNAL` and
the second published the file. **Deletes:** `deleteFile` (`server/domain/store.ts`) syncs the drop folder
after removing the record and `.bin`; a folder the sweeper removed first is fine. Tests in
`test/unit/server/store.test.ts` see one folder fsync, with the folder already empty, and a delete into a
removed folder; checked by mutation. **Version:** kept in `/healthz`: `/api/v1/config` gives the same version
to anyone, so dropping it from `/healthz` would hide nothing, and the README offers `/healthz` to check what's
deployed. **Base image:** both stages build from `NODE_IMAGE`, `node:24-alpine` pinned by its index digest
(amd64 and arm64 alike); docs/INSTALL.md §10.3 says how to build on today's tag instead. **Health check:**
busybox's `wget` replaces a Node process. In a container it took under 1 ms a check against about 115 ms (130
ms of CPU) for Node. The image was healthy at the root, under `/drop` and under `/drop/`, and `wget` exits 1
on a 404 and on a refused connection.

- **Purge vs complete:** a `complete` that passed its key check before a `--purge` can publish after the
  purge took its file list (`server/domain/uploads.ts:257-296`); the sweeper deletes it within a minute.
- **Deletes aren't fsynced:** `server/domain/store.ts:233-242` doesn't fsync the folder after unlinking, so
  a manually deleted file can reappear after a power cut. Burns are safe (the fsynced `claimedAt`).
- **Version disclosure:** `/healthz` and `/api/v1/config` return the exact app version. Harmless today;
  drop it from `/healthz` if that matters.
- **Base image:** `node:24-alpine` isn't pinned by digest, so builds aren't reproducible.
- **Health check cost:** the Docker HEALTHCHECK starts a whole Node process every 30 s
  (`Dockerfile:40-41`); busybox `wget -q -O /dev/null` is far cheaper.

## Documentation drift (D)

**Status:** Fixed. The chunk-timing claim went with M4 (an inactivity limit; the plan and
`server/http/server.ts` now give the ~335 kbit/s figure for three parallel chunks). §2 of the plan was
corrected with L9. The systemd unit's comment now points to the CLI wrapper of `docs/INSTALL.md` §5.5, which
reads `/etc/dead-drop/env`, and to §8 for settings. `DD_LOG_LEVEL=debug` now shows `upload.chunk_cut` and
`chunk.download_cut` (M8).

**Confirmed.**

- The "5 minutes = one 4 MiB chunk at 256 kbit/s" claim ignores the 3 parallel chunks
  (`implementation_plan.md:63`, `server/http/server.ts:38-39`, `deploy/nginx/dead-drop.conf:76`; see M4).
- `implementation_plan.md` §2 overstates what protects weak custom passwords (L9).
- The comment in `deploy/systemd/dead-drop.service:9` shows a CLI command that ignores `/etc/dead-drop/env`,
  so `keys add`/`list` show the default quotas rather than the configured ones. The README now points to
  the wrapper in `docs/INSTALL.md` §5.5; the unit comment should too.
- `DD_LOG_LEVEL=debug` is documented, but nothing logs at debug level (M8).

## Tests (T)

**Status:** Fixed. Each gap has a test now. A client that stops mid-chunk
(`test/integration/failure-logs.test.ts`, M7), a release that fails and a lost `complete` reply
(`upload-client.test.ts`, H1 and M3) and a lone surrogate in a name (`filename.test.ts`,
`e2e/download.spec.ts`, M1) came with their fixes. `slow-requests.test.ts` now also sends three chunks side by
side, slower in all than a total limit would allow, and has Node check deadlines every 100 ms, so a total-time
limit would cut them (checked by mutation; Node applies `requestTimeout` to the body only when it is at least
`headersTimeout`). The key-store test gets a settle window of 1 s, so an event-loop stall can't outlast it,
and still fails when reloads aren't debounced. The e2e test of the 20 s refresh, which failed when an upload
in the other page took long (the watcher's fake clock ran in real time), pauses that clock first. `npm run
test:e2e:nginx` runs the e2e suite against the image behind nginx with the shipped configs over HTTPS (the
path configs for the `sub` server), and `e2e/nginx.spec.ts` checks the site config unchanged: HSTS and no
version, port 80 for renewals (L14), a backslash path refused by the app (L1), the burst of 10 with the page's
message, and no address in nginx's logs; each was checked by mutation. That last test found two gaps, now
fixed: the port-80 block and the path snippet logged nginx's own refusals (a missing challenge file, a 413, a
429) with the visitor's address. Both keep the error log at `crit` now, pinned by
`test/unit/deploy/nginx.test.ts`. L13 stays open; the suite can test a fix for it.

**Confirmed.**

- Untested paths: a client disconnecting mid-body and the log line it produces (M7); a failed release
  `DELETE` leaving a reservation (H1); a lost reply to `complete` (M3); `requestTimeout` with parallel
  chunks (M4); a lone surrogate in a file name (M1); anything through the bundled nginx config
  (`test:e2e:docker` runs without nginx; L1, L13, L14 would be caught by a small nginx-in-Docker suite).
- `test/unit/server/key-store.test.ts:208-222` pauses 20 ms inside a 100 ms settle window; an event-loop
  stall of more than 80 ms under parallel `node --test` makes it fail.

## Maintainability (X)

**Status:** Fixed. `keyLimits` resolves a key's limits everywhere (with H1 fix 4). `leadingZeroBits` now lives
once in `shared/pow.ts` (one test, in `test/unit/shared/pow.test.ts`), and `HOUR_MS` once in
`server/lib/clock.ts`. Removed: `silentLogger`, `KeyUsage.stats` (its tests read the flushed file, as `keys
list` does), `Totals.cipherBytes`, `encryptBlob` (now a helper inside the crypto test) and the PoW
`onProgress` option. Every log line that carries an error already uses `errorCode()` (since M7), so the error
logging needed no change.

**Confirmed.**

- **Fixed** (with H1 fix 4): `keyLimits` in `server/domain/keys.ts` resolves a key's limits everywhere, and
  `/keys/check` counts uploads in progress. The per-key limit resolution (`key.quota.x ?? limits.y`) is
  copied four times and has already drifted:
  `/keys/check` ignores uploads in progress (`server/domain/uploads.ts:361`, `:365`,
  `server/http/api.ts:147-148`, `server/keys-cli.ts:192-193`, `:274-275`). One function in `server/domain`
  should own it.
- `leadingZeroBits` and `HOUR_MS` are defined twice.
- Dead or test-only code: `silentLogger` (unused), `KeyUsage.stats`, `Totals.cipherBytes`, `encryptBlob`
  (tests only), the PoW `onProgress` option.
- Errors are logged inconsistently: `errorCode()` in some places, `err.name` in others.

## What was checked and found sound

- **Crypto:** per-file HKDF keys from random 128-bit salts; the chunk counter as nonce, each index encrypted
  once and retries resending the same ciphertext; the final-chunk flag in the AAD and fixed chunk lengths,
  which catch truncation, extension, reordering and swaps; `meta.size` checked against the listed size
  before any fetch. Metadata has a random IV with AAD binding it to the file salt. Lookup, meta and file
  keys use distinct HKDF info strings; keys are non-extractable; the lookup ID is the only derived value
  sent. All randomness comes from `getRandomValues`, and the code alphabet is unbiased.
- **Browser:** text only ever goes through text nodes; no `innerHTML` or `eval`; server messages are never
  shown; bidi and control characters are stripped and names isolated. Strict CSP with no inline code and
  no third-party origins; `object-src`, `base-uri`, `form-action` and `frame-ancestors` are `'none'`. The
  service worker's scope is `/_download/` only; download IDs are 144-bit and single use; responses are
  `octet-stream` attachments with `nosniff` and a sandbox CSP. Secrets travel only in headers and bodies.
- **Server:** signed tokens with per-purpose subkeys and constant-time comparison before parsing;
  single-use PoW; uploads and files looked up by (drop key, ID), so another drop's IDs read as NOT_FOUND;
  strict ID patterns and a static allowlist with traversal checks; rate limits before body reads; exact
  `Content-Length` on chunk PUTs; Node rejects requests with both `Content-Length` and
  `Transfer-Encoding`. Upload keys are stored as SHA-256 only; unknown and revoked keys look the same.
- **State:** quota checks and reservation in one synchronous block; release exactly once across complete,
  cancel, idle and abort; claim and delete serialised per file; temp file → fsync → rename → folder fsync
  for every write; the startup rebuild doubles as crash recovery; orphan protection for `instance.json`.
- **Operations:** graceful shutdown (stop accepting, close idle connections, cut the rest after 8 s, flush);
  key hot reload (watcher plus poll, settle delay, overlapping flushes prevented); bounded in-memory maps;
  config validated at startup with unknown `DD_*` names rejected; logs carry no IPs, IDs, keys or names.
- **Deployment:** data files 0600 and folders 0700; the Docker image runs as non-root on a read-only
  filesystem without package managers; `.dockerignore` is an allowlist; the systemd unit is sandboxed;
  nginx overwrites `X-Real-IP` and keeps no access log.

## Suggested order

1. **Small, contained fixes with real impact:** M1 (worker ordering, well-formed names, stall timeout), L1
   (reject non-canonical paths), L6 (client-side key pattern), M5 (wake the writer on abort), L12
   (keepalive timeout), L14 (ACME location), M7 (log codes, treat aborts as normal).
2. **Transfer robustness, as one milestone:** H1 (pause and resume instead of cancel, reliable release,
   shorter idle timeout), M3 (idempotent complete), M4 (inactivity timeout), L15.
3. **Limits:** M2 (minimum accounted size, file quotas, inodes), M6 (layered buckets, no eviction of
   non-full buckets), L2, L3, M9.
4. **Operator visibility:** M8, L4, L5.
5. **Design decisions to record in `implementation_plan.md`:** L9, L10, and the documentation drift (D).
