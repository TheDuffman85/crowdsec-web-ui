/**
 * Whether the client accepts a gzip response, by `Accept-Encoding`:
 * listed as `gzip` (or `x-gzip`), or covered by `*`, with a weight above 0.
 */
export function acceptsGzip(header: string | undefined): boolean {
  if (!header) return false;
  const weights = new Map<string, number>();
  for (const entry of header.split(',')) {
    const [name, ...parameters] = entry.trim().toLowerCase().split(';');
    if (!name) continue;
    const q = parameters.map((parameter) => parameter.trim()).find((parameter) => parameter.startsWith('q='));
    const weight = q === undefined ? 1 : Number(q.slice(2));
    weights.set(name.trim(), Number.isFinite(weight) ? weight : 0);
  }
  const weight = weights.get('gzip') ?? weights.get('x-gzip') ?? weights.get('*') ?? 0;
  return weight > 0;
}

export function exportFileName(prefix: string, extension: string, now: Date): string {
  const stamp = now.toISOString().replace(/\.\d{3}Z$/, '').replace(/[-:]/g, '').replace('T', '-');
  return `${prefix}-${stamp}.${extension}`;
}

/** Wraps items in the text of a JSON array, one item per line, across any number of batches. */
export function createJsonArrayWriter(): { items: (items: unknown[]) => string; end: () => string } {
  let count = 0;
  return {
    items(items) {
      const text = items.map((item, index) => `${count + index === 0 ? '' : ','}\n    ${JSON.stringify(item)}`).join('');
      count += items.length;
      return text;
    },
    end: () => (count === 0 ? ']' : '\n  ]'),
  };
}

export interface ExportResponseOptions {
  /** The file's text. Only read as fast as the client accepts it, and not at all for `HEAD`. */
  content: AsyncGenerator<string, void, void>;
  contentType: string;
  fileName: string;
  acceptEncoding: string | undefined;
  /** Called once, when the download ends. */
  onEnd: (outcome: 'success' | 'failure', error?: string) => void;
}

/**
 * Streams generated text as a file download.
 *
 * The response is compressed here and marked `no-transform`, so the global
 * compression middleware leaves it alone: that middleware reads the body ahead
 * of the client, and `onEnd` must describe what the client was sent. It is
 * called by the outermost stream, the one the HTTP server reads only as fast as
 * the connection accepts data.
 */
export function createExportResponse(options: ExportResponseOptions): Response {
  const { content: generator, contentType, fileName, acceptEncoding, onEnd } = options;
  const encoder = new TextEncoder();
  let ended = false;
  const end = (outcome: 'success' | 'failure', error?: string) => {
    if (ended) return;
    ended = true;
    onEnd(outcome, error);
  };

  // With a high-water mark of 0, a batch is only read when the next stage asks
  // for more, so a cancel stops reading the cache.
  let cancelled = false;
  const content = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await generator.next();
        if (cancelled) return;
        if (done) controller.close();
        else controller.enqueue(encoder.encode(value));
      } catch (error) {
        controller.error(error);
      }
    },
    cancel() {
      cancelled = true;
      // Settles only after a batch that is still being read, which a cancel must not wait for.
      void generator.return().catch(() => {});
    },
  }, { highWaterMark: 0 });

  // What the client is sent. The compressor is created on the first read, so
  // a HEAD request, whose body is never read, does not start reading the cache.
  const gzip = acceptsGzip(acceptEncoding);
  let source: ReadableStreamDefaultReader<Uint8Array> | null = null;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        source ??= (gzip ? (content as ReadableStream<BufferSource>).pipeThrough(new CompressionStream('gzip')) : content).getReader();
        const { done, value } = await source.read();
        if (done) {
          // The server asks for more only after the connection took the last chunk.
          controller.close();
          end('success');
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error('Data export failed:', message);
        end('failure', message);
        controller.error(error);
      }
    },
    async cancel(reason) {
      end('failure', 'Download cancelled');
      await (source ? source.cancel(reason) : content.cancel(reason));
    },
  }, { highWaterMark: 0 });

  return new Response(body, {
    headers: {
      'Content-Type': contentType,
      'Content-Disposition': `attachment; filename="${fileName}"`,
      'Cache-Control': 'private, no-store, no-transform',
      Vary: 'Accept-Encoding',
      ...(gzip ? { 'Content-Encoding': 'gzip' } : {}),
    },
  });
}
