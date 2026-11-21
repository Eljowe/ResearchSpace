/**
 * Import dialog (TASKS M1-08, M1-09).
 *
 * One surface for the three inputs in UX section 4: a drop zone, a path list
 * (the single-file path field, kept as one job per line), and a URL field on
 * its own tab. Everything lands in the same queue, which runs one job at a
 * time through `services/importQueue`.
 *
 * Cancel drops rows that have not started and lets the in-flight job finish, so
 * a cancelled queue never leaves a partially imported source. Duplicate rows
 * link to the existing DuplicateDialog flow; nothing is imported twice.
 */

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { errorLike } from '../../lib/errors';
import { LinkIcon, UploadIcon } from '../../components/Icons';
import type { ImportJob } from './importQueueModel';
import {
  canRetry,
  failureLabel,
  hasPending,
  isWarned,
  parsePathList,
  parseUrlList,
  queueSummaryText,
  statusLabel,
  warningLabel,
} from './importQueueModel';
import { pickPdfPaths } from '../../services/filePicker';
import { isTauriRuntime } from '../../services/ipc';
import { createImportQueue, type ImportQueue } from '../../services/importQueue';
import { addProjectSource } from '../../services/projects';
import type { PickedFile } from '../../services/store';
import { visibleProjects } from '../projects/ProjectSwitcher';
import { refreshProjects, useProjects } from '../projects/projectStore';
import { listenForPdfDrops } from './pdfDrop';
import './import.css';

export interface ImportDialogProps {
  /** Absolute paths dropped on the Library page before the dialog opened. */
  initialPaths?: readonly string[];
  /** Files dropped on the Library page in browser mode. */
  initialFiles?: readonly File[];
  /** Called once per job that reached a final state. */
  onFinished?: (job: ImportJob) => void;
  /** Opens the existing duplicate flow for a `duplicate` row. */
  onDuplicate?: (sourceId: string) => void;
  /** Opens the reader for an `imported` row. */
  onOpen?: (sourceId: string) => void;
  /** Target project preselected in the picker; null means "All projects". */
  defaultProjectId?: string | null;
  onClose: () => void;
}

type Tab = 'files' | 'url';

const backdropStyle = {
  position: 'fixed' as const,
  inset: 0,
  zIndex: 50,
  display: 'grid',
  placeItems: 'center',
  padding: 24,
  overflowY: 'auto' as const,
  background: 'rgba(4, 6, 9, 0.62)',
};

const dialogStyle = {
  display: 'flex',
  flexDirection: 'column' as const,
  gap: 14,
  width: 'min(640px, 100%)',
  maxHeight: 'calc(100vh - 48px)',
  padding: '18px 20px 16px',
  overflowY: 'auto' as const,
  border: '1px solid var(--line-strong)',
  borderRadius: 'var(--radius-lg)',
  background: 'var(--panel)',
  boxShadow: 'var(--shadow-card)',
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** One issue row for a drop that held no PDFs, so it is visible, not silent. */
function skippedDropText(skipped: number): string {
  return skipped === 1
    ? 'Only PDF files can be imported; 1 dropped item was skipped.'
    : `Only PDF files can be imported; ${skipped} dropped items were skipped.`;
}

function statusColor(status: ImportJob['status']): string {
  switch (status) {
    case 'imported':
      return 'var(--ok)';
    case 'duplicate':
      return 'var(--warn)';
    case 'failed':
      return 'var(--danger)';
    case 'linked':
      return 'var(--accent)';
    case 'working':
      return 'var(--accent)';
    case 'queued':
      return 'var(--fg-muted)';
  }
}

interface QueueRowProps {
  job: ImportJob;
  onRetry: (jobId: string) => void;
  onReview?: ((sourceId: string) => void) | undefined;
  onOpen?: ((sourceId: string) => void) | undefined;
}

function QueueRow({ job, onRetry, onReview, onOpen }: QueueRowProps) {
  const sourceId = job.sourceId;

  return (
    <li
      style={{
        display: 'grid',
        gridTemplateColumns: 'minmax(0, 1fr) auto',
        alignItems: 'start',
        gap: 10,
        padding: '8px 10px',
        border: '1px solid var(--line)',
        borderRadius: 'var(--radius-md)',
        background: 'var(--panel-2)',
      }}
    >
      <div style={{ minWidth: 0 }}>
        <p
          style={{
            margin: 0,
            fontWeight: 550,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
          title={job.pathOrUrl}
        >
          {job.name}
        </p>
        <p
          className="field__hint"
          style={{ margin: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
        >
          {job.pathOrUrl}
          {job.bytes === undefined ? '' : ` · ${formatBytes(job.bytes)}`}
        </p>
        {job.status === 'failed' ? (
          <p className="field__hint" style={{ margin: 0, color: 'var(--danger)' }}>
            {failureLabel(job.errorCode)}
            {job.errorCode === undefined ? '' : ` (${job.errorCode})`}
          </p>
        ) : null}
        {isWarned(job) ? (
          <p style={{ margin: '4px 0 0' }}>
            <span className="chip chip--static" style={{ color: 'var(--warning)' }}>
              {job.warning === undefined ? '' : warningLabel(job.warning)}
            </span>
          </p>
        ) : null}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <span className="chip chip--static" style={{ color: statusColor(job.status) }}>
          {statusLabel(job.status)}
        </span>
        {canRetry(job) ? (
          <button type="button" className="btn btn--sm" onClick={() => onRetry(job.id)}>
            Retry
          </button>
        ) : null}
        {job.status === 'duplicate' && sourceId !== undefined && onReview !== undefined ? (
          <button type="button" className="btn btn--sm" onClick={() => onReview(sourceId)}>
            Review
          </button>
        ) : null}
        {job.status === 'imported' && sourceId !== undefined && onOpen !== undefined ? (
          <button type="button" className="btn btn--sm" onClick={() => onOpen(sourceId)}>
            Open
          </button>
        ) : null}
      </div>
    </li>
  );
}

export default function ImportDialog({
  initialPaths,
  initialFiles,
  onFinished,
  onDuplicate,
  onOpen,
  defaultProjectId = null,
  onClose,
}: ImportDialogProps) {
  const isDesktop = isTauriRuntime();
  const projects = useProjects();
  const projectOptions = visibleProjects(projects);
  const [targetProjectId, setTargetProjectId] = useState(defaultProjectId ?? '');
  const targetProjectRef = useRef(defaultProjectId);
  targetProjectRef.current = targetProjectId === '' ? null : targetProjectId;
  const baseId = useId();
  const titleId = `import-title-${baseId}`;
  const pathId = `import-paths-${baseId}`;
  const urlId = `import-url-${baseId}`;

  const dialogRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pathInputRef = useRef<HTMLTextAreaElement>(null);
  const initialFilesRef = useRef<readonly File[]>(initialFiles ?? []);
  const initialPathsRef = useRef<readonly string[]>(initialPaths ?? []);

  // The dialog outlives a render; the callback ref keeps the latest handler.
  // Membership is filed after the page has accepted the import, so a browser
  // placeholder source exists by the time the project store reads it.
  const finishedRef = useRef<(job: ImportJob) => void>(() => undefined);
  finishedRef.current = (job) => {
    onFinished?.(job);
    const projectId = targetProjectRef.current;
    if (projectId === null || job.sourceId === undefined) return;
    void addProjectSource(projectId, job.sourceId)
      .then(() => refreshProjects())
      .catch(() => undefined);
  };

  const [queue] = useState<ImportQueue>(() =>
    createImportQueue({ onFinished: (job) => finishedRef.current?.(job) }),
  );
  const [jobs, setJobs] = useState<readonly ImportJob[]>([]);
  const [tab, setTab] = useState<Tab>('files');
  const [pathText, setPathText] = useState('');
  const [urlText, setUrlText] = useState('');
  const [issues, setIssues] = useState<readonly string[]>([]);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    setJobs([...queue.snapshot()]);
    return queue.subscribe((next) => setJobs([...next]));
  }, [queue]);

  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  useEffect(() => {
    return () => queue.dispose();
  }, [queue]);

  const addFiles = useCallback(
    async (files: readonly File[]): Promise<void> => {
      const pdfs = files.filter(
        (file) => file.type === 'application/pdf' || /\.pdf$/i.test(file.name),
      );
      setIssues(
        files.length === pdfs.length
          ? []
          : ['Only PDF files can be imported; others were skipped.'],
      );

      const picked: PickedFile[] = [];
      for (const file of pdfs) {
        picked.push({
          name: file.name,
          size: file.size,
          mimeType: file.type,
          bytes: new Uint8Array(await file.arrayBuffer()),
          lastModified: file.lastModified,
        });
      }
      if (picked.length > 0) queue.addBrowserFiles(picked);
    },
    [queue],
  );

  // Desktop Browse: the OS picker returns absolute paths, so the files follow
  // the same `addPaths` route as a drop or the path field. Browser mode uses its
  // hidden file input instead, because it needs `File` objects.
  const browseDesktop = useCallback(async (): Promise<void> => {
    const paths = await pickPdfPaths();
    if (paths.length > 0) queue.addPaths(paths);
  }, [queue]);

  useEffect(() => {
    const paths = initialPathsRef.current;
    const files = initialFilesRef.current;
    if (paths.length > 0) queue.addPaths(paths);
    if (files.length > 0) void addFiles(files);
  }, [queue, addFiles]);

  // In Tauri the OS owns drag and drop; the webview reports real paths. A
  // subscription that cannot register is surfaced in the dialog, because the
  // silent version looked exactly like "dragging does nothing".
  useEffect(() => {
    if (!isDesktop) return undefined;

    let cancelled = false;
    let unlisten: (() => void) | undefined;

    void listenForPdfDrops((outcome) => {
      switch (outcome.kind) {
        case 'drop':
          setDragging(false);
          if (outcome.paths.length > 0) {
            setIssues([]);
            queue.addPaths(outcome.paths);
          } else if (outcome.skipped > 0) {
            setIssues([skippedDropText(outcome.skipped)]);
          }
          break;
        case 'dragging':
          setDragging(true);
          break;
        case 'idle':
          setDragging(false);
          break;
      }
    })
      .then((off) => {
        if (cancelled) off();
        else unlisten = off;
      })
      .catch((error: unknown) => {
        console.warn('researchSpace: drag and drop subscription failed', errorLike(error).code);
        if (cancelled) return;
        setDragging(false);
        setIssues(['Drag and drop could not start on this system — use Browse… instead.']);
      });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [isDesktop, queue]);

  const close = useCallback((): void => {
    queue.cancel();
    onClose();
  }, [queue, onClose]);

  const handleDialogKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key !== 'Tab') return;

    const root = dialogRef.current;
    if (root === null) return;

    const focusable = Array.from(
      root.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((element) => element.offsetParent !== null || element === document.activeElement);

    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (first === undefined || last === undefined) return;

    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const handlePathSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const { paths, invalid } = parsePathList(pathText);
    setIssues(invalid.length === 0 ? [] : invalid.map((line) => `Not an absolute path: ${line}`));
    if (paths.length > 0) {
      queue.addPaths(paths);
      setPathText('');
    }
  };

  const handleUrlSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const { urls, invalid } = parseUrlList(urlText);
    setIssues(invalid.length === 0 ? [] : invalid.map((line) => `Not an https:// URL: ${line}`));
    if (urls.length > 0) {
      queue.addUrls(urls);
      setUrlText('');
    }
  };

  const dropZoneProps = isDesktop
    ? {}
    : {
        onDragOver: (event: DragEvent<HTMLDivElement>) => {
          event.preventDefault();
          setDragging(true);
        },
        onDragLeave: () => setDragging(false),
        onDrop: (event: DragEvent<HTMLDivElement>) => {
          event.preventDefault();
          event.stopPropagation();
          setDragging(false);
          void addFiles(Array.from(event.dataTransfer.files));
        },
      };

  const summary = jobs.length === 0 ? 'Nothing queued yet.' : queueSummaryText(jobs);

  return (
    <div style={backdropStyle}>
      <div
        ref={dialogRef}
        className="import-dialog"
        style={dialogStyle}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={handleDialogKeyDown}
      >
        <div className="import-dialog__head">
          <div>
            <p className="eyebrow">Import</p>
            <h2 className="import-dialog__title" id={titleId}>
              Import papers
            </h2>
          </div>
          <button
            type="button"
            className="import-dialog__close"
            onClick={close}
            aria-label="Close import dialog"
            title="Close"
          >
            <span aria-hidden="true">✕</span>
          </button>
        </div>

        <div className="chip-row" role="tablist" aria-label="Import source">
          <button
            type="button"
            role="tab"
            id={`${baseId}-tab-files`}
            aria-selected={tab === 'files'}
            aria-controls={`${baseId}-panel-files`}
            className={tab === 'files' ? 'chip chip--active' : 'chip'}
            onClick={() => setTab('files')}
          >
            Files
          </button>
          <button
            type="button"
            role="tab"
            id={`${baseId}-tab-url`}
            aria-selected={tab === 'url'}
            aria-controls={`${baseId}-panel-url`}
            className={tab === 'url' ? 'chip chip--active' : 'chip'}
            onClick={() => setTab('url')}
          >
            URL
          </button>
        </div>

        <div className="field">
          <label className="field__label" htmlFor={`${baseId}-project`}>
            Import into
          </label>
          <select
            id={`${baseId}-project`}
            className="input"
            value={targetProjectId}
            onChange={(event) => setTargetProjectId(event.target.value)}
          >
            <option value="">All projects (no project membership)</option>
            {projectOptions.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
                {project.archivedAt === null ? '' : ' (archived)'}
              </option>
            ))}
          </select>
          <p className="field__hint" style={{ margin: 0 }}>
            New files become members of the chosen project; “All projects” imports without one.
          </p>
        </div>

        {tab === 'files' ? (
          <div
            id={`${baseId}-panel-files`}
            role="tabpanel"
            aria-labelledby={`${baseId}-tab-files`}
            style={{ display: 'grid', gap: 10 }}
          >
            <div
              {...dropZoneProps}
              style={{
                display: 'grid',
                placeItems: 'center',
                gap: 6,
                padding: '20px 16px',
                textAlign: 'center',
                border: `1px dashed ${dragging ? 'var(--accent)' : 'var(--line-strong)'}`,
                borderRadius: 'var(--radius-md)',
                background: dragging ? 'var(--panel-2)' : 'transparent',
              }}
            >
              <UploadIcon size={20} />
              <p style={{ margin: 0, fontWeight: 550 }}>Drop PDFs here, or browse</p>
              {isDesktop ? (
                <>
                  <p className="field__hint" style={{ margin: 0 }}>
                    The picker accepts several files at once.
                  </p>
                  <button type="button" className="btn" onClick={() => void browseDesktop()}>
                    Browse…
                  </button>
                </>
              ) : (
                <button type="button" className="btn" onClick={() => fileInputRef.current?.click()}>
                  Browse…
                </button>
              )}
            </div>

            {isDesktop ? (
              <form className="field" onSubmit={handlePathSubmit}>
                <label className="field__label" htmlFor={pathId}>
                  PDF paths
                </label>
                <textarea
                  ref={pathInputRef}
                  id={pathId}
                  className="input import-paths"
                  rows={4}
                  value={pathText}
                  onChange={(event) => setPathText(event.target.value)}
                  placeholder={'C:\\Papers\\attention.pdf\nC:\\Papers\\resnet.pdf'}
                  spellCheck={false}
                  autoComplete="off"
                  aria-describedby={`${pathId}-hint`}
                />
                <div className="form-row">
                  <p className="field__hint" id={`${pathId}-hint`} style={{ margin: 0 }}>
                    Or paste paths — one absolute path per line. Files are copied into the library;
                    the originals stay where they are.
                  </p>
                  <button type="submit" className="btn" disabled={pathText.trim().length === 0}>
                    <UploadIcon size={14} />
                    Add to queue
                  </button>
                </div>
              </form>
            ) : (
              <input
                ref={fileInputRef}
                type="file"
                accept="application/pdf,.pdf"
                multiple
                hidden
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []);
                  event.target.value = '';
                  void addFiles(files);
                }}
              />
            )}
          </div>
        ) : (
          <div
            id={`${baseId}-panel-url`}
            role="tabpanel"
            aria-labelledby={`${baseId}-tab-url`}
            style={{ display: 'grid', gap: 10 }}
          >
            <form className="field" onSubmit={handleUrlSubmit}>
              <label className="field__label" htmlFor={urlId}>
                PDF or article URL
              </label>
              <div className="form-row">
                <input
                  id={urlId}
                  className="input"
                  value={urlText}
                  onChange={(event) => setUrlText(event.target.value)}
                  placeholder="https://example.org/paper.pdf"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  aria-describedby={`${urlId}-hint`}
                />
                <button type="submit" className="btn" disabled={urlText.trim().length === 0}>
                  <LinkIcon size={14} />
                  Add to queue
                </button>
              </div>
              <p className="field__hint" id={`${urlId}-hint`}>
                A direct PDF link imports the file. An article page contributes its citation
                metadata, and uses its PDF link when it has one. https:// only.
              </p>
              {isDesktop ? null : (
                <p className="field__hint" role="status">
                  URL import needs the desktop app; the job will be marked failed with that reason.
                </p>
              )}
            </form>
          </div>
        )}

        {issues.length > 0 ? (
          <div className="library-notice" role="alert">
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {issues.map((issue) => (
                <li key={issue}>{issue}</li>
              ))}
            </ul>
          </div>
        ) : null}

        <section
          style={{ display: 'grid', gap: 8 }}
          aria-label="Import queue"
          aria-busy={jobs.some((job) => job.status === 'working')}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <p className="field__label" style={{ margin: 0 }}>
              Queue
            </p>
            <p className="field__hint" role="status" aria-live="polite" style={{ margin: 0 }}>
              {summary}
            </p>
            {hasPending(jobs) ? (
              <button
                type="button"
                className="btn btn--sm"
                style={{ marginLeft: 'auto' }}
                onClick={() => queue.cancel()}
              >
                Cancel queued
              </button>
            ) : null}
          </div>

          {jobs.length === 0 ? (
            <p className="field__hint" style={{ margin: 0 }}>
              Browse, drop PDFs, paste paths, or add a URL. Files import one at a time.
            </p>
          ) : (
            <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 6 }}>
              {jobs.map((job) => (
                <QueueRow
                  key={job.id}
                  job={job}
                  onRetry={(jobId) => queue.retry(jobId)}
                  onReview={onDuplicate}
                  onOpen={onOpen}
                />
              ))}
            </ul>
          )}
        </section>

        <p className="field__hint" style={{ margin: 0 }}>
          Closing cancels queued files but never interrupts the one being copied.
        </p>
      </div>
    </div>
  );
}
