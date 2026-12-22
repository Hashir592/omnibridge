import { ProviderParserError, ProviderUnavailable } from '@omnibridge/provider-kit';

/** The charset Amazon names in the answer (Cp1252 for some marketplaces); UTF-8 when it names none. */
function decoderFor(res: Response): TextDecoderStream {
  const charset = /charset="?([^\s;"]+)/i.exec(res.headers.get('content-type') ?? '')?.[1];
  try {
    return new TextDecoderStream(charset ?? 'utf-8');
  } catch {
    return new TextDecoderStream('utf-8');
  }
}

/** A downloaded report document as text, decompressed and decoded as it arrives. */
export function reportText(res: Response, gzip: boolean): ReadableStream<string> {
  if (res.body === null) throw new ProviderUnavailable('amazon', res.status);
  const bytes = gzip ? res.body.pipeThrough(new DecompressionStream('gzip')) : res.body;
  return bytes.pipeThrough(decoderFor(res));
}

/** Far larger than a year of feedback or a health report: a bigger one is not one of those. */
const MAX_CHARS = 20_000_000;

/** A small report, whole. */
export async function readReportText(
  res: Response,
  gzip: boolean,
  max = MAX_CHARS,
): Promise<string> {
  const reader = reportText(res, gzip).getReader();
  let text = '';
  for (;;) {
    let next: Awaited<ReturnType<typeof reader.read>>;
    try {
      next = await reader.read();
    } catch {
      // A broken connection or a cut-off file: the next try downloads it again.
      throw new ProviderUnavailable('amazon');
    }
    if (next.done) return text;
    text += next.value;
    if (text.length > max) {
      await reader.cancel().catch(() => undefined);
      throw new ProviderParserError('amazon', 'report_document', 1, '(size)');
    }
  }
}
