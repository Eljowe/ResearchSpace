/**
 * tesseract.js behind a promise, with every runtime file local (M8-01).
 *
 * `createOcrRecognizer` is the actual engine: it loads the worker, core and
 * traineddata from one local directory, feeds tesseract an encoded PNG built
 * from raw RGBA, and maps tesseract's JSON tree onto `OcrPageResult`. It runs
 * unchanged in a web worker (via `workers/ocr.worker.ts`), in the renderer when
 * no `Worker` global exists (Node tests and the planned OCR eval), and in Node
 * with a filesystem asset base.
 *
 * The paths are always explicit. tesseract.js defaults to jsdelivr for the
 * worker, core and traineddata; passing `workerPath`, `corePath` and `langPath`
 * is what keeps recognition offline. In Node the core and worker come from the
 * installed package (tesseract picks them itself), and `langPath` is the
 * injected directory.
 *
 * Calls are serialised by the engine, not here: tesseract keeps one API
 * instance per worker, and its message loop reports progress against the latest
 * job, so two overlapping `recognize` calls would cross their output.
 */

import * as Tesseract from 'tesseract.js';
import { z } from 'zod';
import { encodeGrayscalePng } from '../../lib/ocr/png';
import type {
  OcrBitmap,
  OcrBlock,
  OcrLine,
  OcrPageResult,
  OcrProgress,
  OcrWord,
} from '../../lib/ocr/types';
import { OcrError } from './errors';
import { resolveOcrAssetPaths } from './paths';

export interface OcrRecognizerOptions {
  /** Tesseract language codes; `['eng']` is the only data shipped today. */
  readonly langs: readonly string[];
  /** Directory holding `worker.min.js`, the cores and `<lang>.traineddata.gz`. */
  readonly assetBase: string;
  /** Progress callback; runs on the recogniser's own thread. */
  readonly logger?: (progress: OcrProgress) => void;
}

export interface OcrRecognizer {
  readonly langs: readonly string[];
  recognize(bitmap: OcrBitmap): Promise<OcrPageResult>;
  dispose(): Promise<void>;
}

const DEFAULT_LANGS = ['eng'];

/**
 * True inside a dedicated web worker. tesseract.js takes its browser worker and
 * core paths only there; in Node those come from the package and a browser
 * `workerPath` would be handed to `worker_threads` as a file path.
 */
function isWebWorker(): boolean {
  // `WorkerGlobalScope` is a lib.webworker global, absent from lib.dom's types,
  // so read it through the runtime global with an explicit shape.
  const globals = globalThis as unknown as { WorkerGlobalScope?: unknown };
  return typeof globals.WorkerGlobalScope !== 'undefined';
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const rawBboxSchema = z.object({
  x0: z.number(),
  y0: z.number(),
  x1: z.number(),
  y1: z.number(),
});

const rawWordSchema = z.object({
  text: z.string().catch(''),
  confidence: z.number().catch(0),
  bbox: rawBboxSchema,
});

const rawLineSchema = z.object({
  text: z.string().catch(''),
  confidence: z.number().catch(0),
  bbox: rawBboxSchema,
  words: z.array(rawWordSchema).catch([]),
});

const rawParagraphSchema = z.object({
  text: z.string().catch(''),
  confidence: z.number().catch(0),
  bbox: rawBboxSchema,
  lines: z.array(rawLineSchema).catch([]),
});

const rawBlockSchema = z.object({
  text: z.string().catch(''),
  confidence: z.number().catch(0),
  bbox: rawBboxSchema,
  paragraphs: z.array(rawParagraphSchema).catch([]),
});

const rawBlocksSchema = z.array(rawBlockSchema).nullish();

function toBox(bbox: { x0: number; y0: number; x1: number; y1: number }): OcrWord['box'] {
  return {
    x: bbox.x0,
    y: bbox.y0,
    w: Math.max(0, bbox.x1 - bbox.x0),
    h: Math.max(0, bbox.y1 - bbox.y0),
  };
}

function toWords(words: readonly z.infer<typeof rawWordSchema>[]): OcrWord[] {
  return words.map((word) => ({
    text: word.text,
    confidence: word.confidence,
    box: toBox(word.bbox),
  }));
}

function toLines(lines: readonly z.infer<typeof rawLineSchema>[]): OcrLine[] {
  return lines.map((line) => ({
    text: line.text,
    confidence: line.confidence,
    box: toBox(line.bbox),
    words: toWords(line.words),
  }));
}

function toBlocks(blocks: readonly z.infer<typeof rawBlockSchema>[]): OcrBlock[] {
  return blocks.map((block) => {
    const lines = block.paragraphs.flatMap((paragraph) => toLines(paragraph.lines));
    return {
      text: block.text,
      confidence: block.confidence,
      box: toBox(block.bbox),
      lines,
    };
  });
}

/**
 * One page's recognised text. `blocks` is the only structural field; a parser
 * failure is a typed error rather than an empty page, because a silent empty
 * result would look like a blank scan.
 */
function toPageResult(
  data: Tesseract.Page,
  bitmap: OcrBitmap,
  langs: readonly string[],
  durationMs: number,
): OcrPageResult {
  const parsed = rawBlocksSchema.safeParse(data.blocks);
  if (!parsed.success) {
    throw new OcrError(
      'E_OCR_RECOGNIZE',
      'tesseract block output did not match the expected shape',
    );
  }

  return {
    text: typeof data.text === 'string' ? data.text : '',
    confidence: typeof data.confidence === 'number' ? data.confidence : 0,
    width: bitmap.width,
    height: bitmap.height,
    langs,
    blocks: toBlocks(parsed.data ?? []),
    durationMs,
  };
}

export async function createOcrRecognizer(options: OcrRecognizerOptions): Promise<OcrRecognizer> {
  const paths = resolveOcrAssetPaths(options.assetBase);
  const langs = options.langs.length > 0 ? [...options.langs] : DEFAULT_LANGS;

  const workerOptions: Partial<Tesseract.WorkerOptions> = {
    langPath: paths.langPath,
    gzip: paths.gzip,
    logger: (message) => options.logger?.({ status: message.status, progress: message.progress }),
    // A rejection also settles the job promise, which is where the engine reads
    // it; without this handler tesseract throws from its message callback.
    errorHandler: () => undefined,
  };
  if (isWebWorker()) {
    workerOptions.workerPath = paths.workerPath;
    workerOptions.corePath = paths.corePath;
    workerOptions.workerBlobURL = false;
  } else {
    // tesseract's Node cache is a plain file next to the working directory. In
    // a test or eval run that would drop a 10 MB `eng.traineddata` into the
    // repo root, so the Node path reads the local data every time instead.
    workerOptions.cacheMethod = 'none';
  }

  let worker: Tesseract.Worker;
  try {
    worker = await Tesseract.createWorker(langs.join('+'), Tesseract.OEM.LSTM_ONLY, workerOptions);
  } catch (error) {
    throw new OcrError('E_OCR_ASSET', `OCR runtime failed to start: ${messageOf(error)}`, {
      cause: error,
    });
  }

  let disposed = false;

  return {
    langs,

    async recognize(bitmap: OcrBitmap): Promise<OcrPageResult> {
      if (disposed) {
        throw new OcrError('E_OCR_DISPOSED', 'the OCR recogniser has been disposed');
      }

      const png = encodeGrayscalePng(bitmap);
      // tesseract.js accepts an encoded byte array at runtime (its loaders copy
      // any Uint8Array through), but its published type lists only Node's
      // Buffer; `encodeGrayscalePng` guarantees the value is a Uint8Array.
      const image = png as unknown as Tesseract.ImageLike;

      const started = performance.now();
      let data: Tesseract.Page;
      try {
        ({ data } = await worker.recognize(image, {}, { text: true, blocks: true }));
      } catch (error) {
        throw new OcrError('E_OCR_RECOGNIZE', `OCR failed: ${messageOf(error)}`, { cause: error });
      }

      return toPageResult(data, bitmap, langs, performance.now() - started);
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      try {
        await worker.terminate();
      } catch {
        // A worker that already died needs no further cleanup.
      }
    },
  };
}
