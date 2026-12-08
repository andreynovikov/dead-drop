/**
 * Where downloads go (decision 16): streamed to disk through the service worker where the browser
 * can, otherwise collected in memory as a Blob and saved with a download link. The Blob path asks
 * before collecting a file larger than the server's `blobFallbackWarnBytes`.
 */
import { BlobSink, type DownloadSink, type SinkFactory } from '../core/download.ts';
import { safeFileName } from '../core/filename.ts';
import { confirmDialog } from './components.ts';
import { h } from './dom.ts';
import type { StreamDownloads } from './stream-download.ts';
import { strings } from './strings.ts';

export type DownloadMode = 'stream' | 'blob';

/** Revoking the URL too soon can break a download that is still being written. */
const BLOB_URL_LIFETIME_MS = 60_000;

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
    const url = URL.createObjectURL(this.blob());
    const link = h('a', { href: url, download: this.name, hidden: '' });
    document.body.append(link);
    link.click();
    setTimeout(() => {
      URL.revokeObjectURL(url);
      link.remove();
    }, BLOB_URL_LIFETIME_MS);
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
