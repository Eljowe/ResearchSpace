/**
 * Drag-and-drop wiring shared by the Library page and the import dialog.
 *
 * In Tauri the OS owns drag and drop and the webview reports real paths on a
 * single `onDragDropEvent` subscription, so both surfaces need the same rules:
 * highlight on `enter`/`over`, clear on `leave`, and on `drop` keep only PDF
 * paths while counting what was skipped. Keeping that in one place makes the
 * behaviour testable without the OS gesture, which cannot be simulated.
 *
 * The subscription is injectable so tests (and any future fallback) can drive
 * payloads directly; the default loads the Tauri webview module lazily.
 */

/** What one drag-drop payload means for the import flow. */
export type DropOutcome =
  | { kind: 'idle' }
  | { kind: 'dragging' }
  /** `paths` are the dropped PDFs; `skipped` counts the items left out. */
  | { kind: 'drop'; paths: string[]; skipped: number };

/** Registers a payload handler; resolves with the unlisten function. */
export type DragDropSubscription = (onPayload: (payload: unknown) => void) => Promise<() => void>;

const PDF_PATTERN = /\.pdf$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readType(payload: unknown): string | undefined {
  if (!isRecord(payload) || !('type' in payload)) return undefined;
  const { type } = payload;
  return typeof type === 'string' ? type : undefined;
}

function readPaths(payload: unknown): readonly string[] {
  if (!isRecord(payload) || !('paths' in payload)) return [];
  const { paths } = payload;
  if (!Array.isArray(paths)) return [];
  return paths.filter((value): value is string => typeof value === 'string');
}

/**
 * Classifies one raw payload. `drop` splits it into PDF paths and a skipped
 * count, so a folder or a `.txt` can be reported instead of silently ignored.
 */
export function classifyDrop(payload: unknown): DropOutcome {
  const type = readType(payload);
  if (type === 'enter' || type === 'over') return { kind: 'dragging' };
  if (type !== 'drop') return { kind: 'idle' };

  const dropped = readPaths(payload);
  const paths = dropped.filter((path) => PDF_PATTERN.test(path));
  return { kind: 'drop', paths, skipped: dropped.length - paths.length };
}

/**
 * The one copy for a drop that held nothing importable (UX section 4), shared by
 * the dialog's queue and by the Library page when the dialog never opens.
 * Returns null for a drop that skipped nothing, so no caller has to word "0".
 */
export function skippedDropText(skipped: number): string | null {
  if (skipped <= 0) return null;
  return skipped === 1
    ? 'Only PDF files can be imported; 1 dropped item was skipped.'
    : `Only PDF files can be imported; ${skipped} dropped items were skipped.`;
}

async function defaultSubscribe(): Promise<DragDropSubscription> {
  const { getCurrentWebview } = await import('@tauri-apps/api/webview');
  const webview = getCurrentWebview();
  return (onPayload) => webview.onDragDropEvent((event) => onPayload(event.payload));
}

/**
 * Subscribes to desktop drag and drop and resolves the unlisten function.
 *
 * Throws when the subscription cannot be registered (a missing webview or a
 * refused capability), so the caller can tell the user instead of going quiet.
 */
export async function listenForPdfDrops(
  onOutcome: (outcome: DropOutcome) => void,
  subscribe?: DragDropSubscription,
): Promise<() => void> {
  const register = subscribe ?? (await defaultSubscribe());
  return register((payload) => onOutcome(classifyDrop(payload)));
}
