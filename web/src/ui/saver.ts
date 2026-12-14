/**
 * Where downloads go (decision 16): streamed to disk through the service worker where the browser
 * can, otherwise collected in memory as a Blob and saved with a download link. The Blob path asks
 * before collecting a file larger than the server's `blobFallbackWarnBytes`.
 */
import { BlobSink, type DownloadSink, type SinkFactory } from '../core/download.ts';
import { safeFileName } from '../core/filename.ts';
import { confirmDialog } from './components.ts';
import { h } from './dom.ts';
import { strings } from './i18n/index.ts';
import type { StreamDownloads } from './stream-download.ts';

export type DownloadMode = 'stream' | 'blob';

/** A saved Blob stays in memory while its URL lives: at most this long. */
const BLOB_URL_LIFETIME_MS = 60_000;
/**
 * The next save revokes the URLs at least this old, so "Download all" holds about one saved file
 * rather than a minute's worth (review M10). Revoking at once can break a download that the browser
 * hasn't started reading yet.
 */
const BLOB_URL_MIN_LIFETIME_MS = 10_000;

interface SavedUrl {
  readonly url: string;
  readonly link: HTMLAnchorElement;
  readonly savedAt: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

const savedUrls = new Set<SavedUrl>();

function revoke(saved: SavedUrl): void {
  clearTimeout(saved.timer);
  URL.revokeObjectURL(saved.url);
  saved.link.remove();
  savedUrls.delete(saved);
}

/** Hands a Blob to the browser as a download (a file, or a drop picture). */
export function saveBlob(blob: Blob, name: string): void {
  const now = Date.now();
  for (const saved of savedUrls) {
    if (now - saved.savedAt >= BLOB_URL_MIN_LIFETIME_MS) revoke(saved);
  }
  const url = URL.createObjectURL(blob);
  const link = h('a', { href: url, download: name, hidden: '' });
  document.body.append(link);
  link.click();
  const saved: SavedUrl = {
    url,
    link,
    savedAt: now,
    timer: setTimeout(() => revoke(saved), BLOB_URL_LIFETIME_MS),
  };
  savedUrls.add(saved);
}

/**
 * Collects the file, then hands it to the browser as a download once every chunk is verified.
 * The page can't tell whether the browser saved it (a dismissed prompt or share sheet looks the
 * same), and the file is claimed right after, so the page keeps the Blob for `save()` again (review M1).
 */
export class SavingBlobSink extends BlobSink {
  private readonly name: string;

  constructor(name: string) {
    // octet-stream: the uploader chose the stored type, and the browser must not render it.
    super('application/octet-stream');
    this.name = name;
  }

  override async close(): Promise<void> {
    await super.close();
    this.save();
  }

  /** Hands the collected file to the browser as a download (again). */
  save(): void {
    saveBlob(this.blob(), this.name);
  }
}

export class Saver {
  private streaming: Promise<StreamDownloads | null>;
  private readonly warnBytes: number;
  private readonly onMode: (mode: DownloadMode) => void;

  constructor(
    streaming: Promise<StreamDownloads | null>,
    warnBytes: number,
    onMode: (mode: DownloadMode) => void,
  ) {
    this.streaming = streaming;
    this.warnBytes = warnBytes;
    this.onMode = onMode;
    void streaming.then((s) => onMode(s ? 'stream' : 'blob'));
  }

  /** The sink factory for core's downloadFile: called once the metadata is decrypted. */
  readonly openSink: SinkFactory = async (meta) => {
    const streams = await this.streaming;
    if (streams) {
      const sink = await streams.open(meta);
      if (sink) return sink;
      // The browser never requested the download URL: stop trying to stream on this page.
      this.streaming = Promise.resolve(null);
      this.onMode('blob');
    }
    if (meta.size > this.warnBytes) {
      const proceed = await confirmDialog({
        title: strings.blobWarnTitle,
        body: strings.blobWarnBody(meta.size),
        confirm: strings.blobWarnConfirm,
      });
      if (!proceed) throw new DOMException('Download cancelled', 'AbortError');
    }
    return new SavingBlobSink(safeFileName(meta.name)) satisfies DownloadSink;
  };
}
