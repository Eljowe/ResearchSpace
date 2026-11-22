import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import { describeError } from '../../lib/errors';
import { type CollectionRecord } from '../../services/contracts';
import {
  createCollection,
  deleteCollection,
  listCollectionMembers,
  listCollections,
  moveCollection,
  renameCollection,
} from '../../services/collections';
import {
  buildCollectionTree,
  collectSubtreeIds,
  membersOfSubtree,
  moveTargets,
  type CollectionTreeNode,
} from './collectionsModel';

/** What the panel asks the library to show. `sourceIds: null` means all papers. */
export interface CollectionFilter {
  collectionId: string | null;
  /** Every paper in the selected collection and its children. */
  sourceIds: ReadonlySet<string> | null;
  /** The selected collection's own members, for row and inspector controls. */
  memberIds: ReadonlySet<string>;
  /** The selected collection's name, for labels; null is All papers. */
  collectionName: string | null;
}

export interface CollectionsProps {
  /** Papers in the library, shown on the "All papers" root. */
  totalSources: number;
  /** Active project id; scopes the tree and files new collections. */
  projectId?: string | null;
  /** Bumped after a membership write so counts and member ids reload. */
  refreshToken?: number;
  /** Called whenever the selection or its membership changes. */
  onFilterChange: (filter: CollectionFilter) => void;
}

type LoadState = 'loading' | 'ready' | 'failed';

function errorMessage(error: unknown): string {
  return describeError(error);
}

/**
 * Collection tree for the library.
 *
 * Create under the current selection, rename inline, delete behind a confirm
 * that states papers are kept, and click a collection to filter the table to
 * its papers (a parent includes its sub-collections). Counts come from the
 * backend row and refresh after every write.
 */
export default function Collections({
  totalSources,
  projectId = null,
  refreshToken = 0,
  onFilterChange,
}: CollectionsProps) {
  const [collections, setCollections] = useState<CollectionRecord[]>([]);
  const [members, setMembers] = useState<Map<string, readonly string[]>>(new Map());
  const [status, setStatus] = useState<LoadState>('loading');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  // The membership target outlives the filter: after All papers, rows still
  // offer to file into the collection the user last picked.
  const [targetId, setTargetId] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmingId, setConfirmingId] = useState<string | null>(null);

  /** Keeps the parent callback out of the effect-dependency loop. */
  const filterCallback = useRef(onFilterChange);
  useEffect(() => {
    filterCallback.current = onFilterChange;
  }, [onFilterChange]);

  const readMembers = useCallback(async (records: readonly CollectionRecord[]) => {
    const entries = await Promise.all(
      records.map(async (record) => [record.id, await listCollectionMembers(record.id)] as const),
    );
    return new Map<string, readonly string[]>(entries);
  }, []);

  const load = useCallback(async () => {
    setStatus('loading');
    setError(null);
    try {
      const records = await listCollections(projectId ?? undefined);
      setCollections(records);
      setMembers(await readMembers(records));
      setStatus('ready');
    } catch (caught) {
      setStatus('failed');
      setError(errorMessage(caught));
    }
  }, [readMembers, projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Reloads after a write; the record list and the membership map always agree. */
  const refresh = useCallback(async () => {
    const records = await listCollections(projectId ?? undefined);
    setCollections(records);
    setMembers(await readMembers(records));
    setStatus('ready');
    return records;
  }, [readMembers, projectId]);

  // Membership writes happen on the library side; each one bumps the token and
  // this reload keeps the tree's counts and the selected member ids in step.
  const seenRefreshToken = useRef(refreshToken);
  useEffect(() => {
    if (seenRefreshToken.current === refreshToken) return;

    seenRefreshToken.current = refreshToken;
    void refresh().catch((caught: unknown) => {
      setStatus('failed');
      setError(errorMessage(caught));
    });
  }, [refreshToken, refresh]);

  useEffect(() => {
    const targetRecord = collections.find((record) => record.id === (selectedId ?? targetId));

    if (selectedId === null) {
      filterCallback.current({
        collectionId: null,
        sourceIds: null,
        memberIds: new Set(targetRecord === undefined ? [] : (members.get(targetRecord.id) ?? [])),
        collectionName: targetRecord?.name ?? null,
      });
      return;
    }

    filterCallback.current({
      collectionId: selectedId,
      sourceIds: membersOfSubtree(collectSubtreeIds(collections, selectedId), members),
      memberIds: new Set(members.get(selectedId) ?? []),
      collectionName: targetRecord?.name ?? null,
    });
  }, [selectedId, targetId, collections, members]);

  const tree = useMemo(() => buildCollectionTree(collections), [collections]);
  const selected = collections.find((record) => record.id === selectedId);
  const target = collections.find((record) => record.id === targetId);
  const moveChoices = selectedId === null ? [] : moveTargets(collections, selectedId);

  const run = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const handleCreate = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const name = newName.trim();
    if (name.length === 0 || busy) return;

    void run(async () => {
      const created = await createCollection({
        name,
        parentId: selectedId,
        ...(projectId === null ? {} : { projectId }),
      });
      setNewName('');
      await refresh();
      setSelectedId(created.id);
      setTargetId(created.id);
      setNotice(`Created "${created.name}".`);
    });
  };

  const startRename = (record: CollectionRecord): void => {
    setRenamingId(record.id);
    setRenameDraft(record.name);
    setConfirmingId(null);
  };

  const commitRename = (record: CollectionRecord): void => {
    const name = renameDraft.trim();
    setRenamingId(null);
    if (name.length === 0 || name === record.name || busy) return;

    void run(async () => {
      const renamed = await renameCollection({ id: record.id, name });
      await refresh();
      setNotice(`Renamed to "${renamed.name}".`);
    });
  };

  const handleDelete = (record: CollectionRecord): void => {
    const subtree = collectSubtreeIds(collections, record.id);
    const removesSelection = selectedId !== null && subtree.includes(selectedId);
    const removesTarget = targetId !== null && subtree.includes(targetId);

    void run(async () => {
      const result = await deleteCollection(record.id);
      setConfirmingId(null);
      if (removesSelection) setSelectedId(null);
      if (removesTarget) setTargetId(null);
      await refresh();
      const memberships =
        result.removedItems === 1 ? '1 membership was' : `${result.removedItems} memberships were`;
      setNotice(`Deleted "${record.name}". ${memberships} removed; every paper is kept.`);
    });
  };

  const handleMove = (parentId: string | null): void => {
    if (selectedId === null || busy) return;

    void run(async () => {
      await moveCollection({ id: selectedId, parentId });
      await refresh();
      setNotice('Collection moved.');
    });
  };

  const renderBranch = (node: CollectionTreeNode): ReactNode => (
    <li key={node.record.id} style={{ listStyle: 'none', margin: 0, padding: 0 }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          paddingLeft: node.depth * 12,
        }}
      >
        {renamingId === node.record.id ? (
          <form
            className="form-row"
            style={{ flex: 1, minWidth: 0 }}
            onSubmit={(event) => {
              event.preventDefault();
              commitRename(node.record);
            }}
          >
            <input
              className="input"
              value={renameDraft}
              onChange={(event) => setRenameDraft(event.target.value)}
              aria-label={`Rename ${node.record.name}`}
              autoFocus
              onKeyDown={(event) => {
                if (event.key === 'Escape') setRenamingId(null);
              }}
              style={{ height: 26 }}
            />
            <button type="submit" className="btn btn--sm" disabled={busy}>
              Save
            </button>
            <button type="button" className="btn btn--sm" onClick={() => setRenamingId(null)}>
              Cancel
            </button>
          </form>
        ) : (
          <button
            type="button"
            className={selectedId === node.record.id ? 'chip chip--active' : 'chip'}
            aria-pressed={selectedId === node.record.id}
            onClick={() => {
              const next = node.record.id === selectedId ? null : node.record.id;
              setSelectedId(next);
              setTargetId(next ?? node.record.id);
              setConfirmingId(null);
              setNotice(null);
            }}
            style={{ flex: '1 1 auto', justifyContent: 'space-between', maxWidth: '100%' }}
          >
            <span className="truncate">{node.record.name}</span>
            <span title={`${node.record.itemCount} papers`}>{node.record.itemCount}</span>
          </button>
        )}
      </div>

      {selectedId === node.record.id && renamingId !== node.record.id ? (
        <div
          className="form-row"
          style={{ gap: 4, paddingLeft: node.depth * 12 + 4, marginTop: 4 }}
        >
          <button
            type="button"
            className="btn btn--sm"
            onClick={() => startRename(node.record)}
            disabled={busy}
          >
            Rename
          </button>
          {confirmingId === node.record.id ? null : (
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => setConfirmingId(node.record.id)}
              disabled={busy}
            >
              Delete
            </button>
          )}
        </div>
      ) : null}

      {confirmingId === node.record.id ? (
        <div
          className="library-notice"
          role="group"
          aria-label={`Confirm deleting ${node.record.name}`}
          style={{ marginTop: 6, marginLeft: node.depth * 12 }}
        >
          <p>
            Delete &ldquo;{node.record.name}&rdquo;? Its papers are kept in the library; only the
            folder and its memberships are removed.
          </p>
          <div className="form-row" style={{ marginTop: 6 }}>
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => handleDelete(node.record)}
              disabled={busy}
            >
              Delete collection
            </button>
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => setConfirmingId(null)}
              disabled={busy}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {node.children.length > 0 ? (
        <ul role="group" style={{ margin: '4px 0 0', padding: 0 }}>
          {node.children.map(renderBranch)}
        </ul>
      ) : null}
    </li>
  );

  return (
    <section aria-label="Collections" style={{ display: 'grid', gap: 10 }}>
      <h2 className="collections__title">Collections</h2>

      <button
        type="button"
        className={selectedId === null ? 'chip chip--active' : 'chip'}
        aria-pressed={selectedId === null}
        onClick={() => {
          setSelectedId(null);
          setConfirmingId(null);
          setNotice(null);
        }}
        style={{ justifyContent: 'space-between' }}
      >
        <span>All papers</span>
        <span title={`${totalSources} papers`}>{totalSources}</span>
      </button>

      {selectedId === null && target !== undefined ? (
        <p className="field__hint">
          Filing into &ldquo;{target.name}&rdquo;. Use a paper&apos;s collection control to add it.
        </p>
      ) : null}

      {status === 'loading' ? (
        <p className="field__hint" role="status">
          Loading collections…
        </p>
      ) : null}

      {status === 'failed' ? (
        <div className="library-notice" role="alert">
          <p>Collections failed to load ({error ?? 'unknown error'}).</p>
          <button type="button" className="btn btn--sm" onClick={() => void load()}>
            Retry
          </button>
        </div>
      ) : null}

      {status === 'ready' && tree.length === 0 ? (
        <p className="field__hint">No collections yet. Create the first one below.</p>
      ) : null}

      {tree.length > 0 ? (
        <ul aria-label="Collection tree" style={{ margin: 0, padding: 0 }}>
          {tree.map(renderBranch)}
        </ul>
      ) : null}

      <form className="field" onSubmit={handleCreate}>
        <label className="field__label" htmlFor="collections-new-name">
          New collection
        </label>
        <div className="form-row">
          <input
            id="collections-new-name"
            className="input"
            value={newName}
            onChange={(event) => setNewName(event.target.value)}
            placeholder="e.g. Chapter 2"
            autoComplete="off"
            disabled={busy}
          />
          <button
            type="submit"
            className="btn btn--sm"
            disabled={busy || newName.trim().length === 0}
          >
            Create
          </button>
        </div>
        <p className="field__hint">
          {selected === undefined
            ? 'Creates at the top level.'
            : `Creates inside "${selected.name}".`}
        </p>
      </form>

      {selected === undefined ? null : (
        <div className="field">
          <label className="field__label" htmlFor="collections-move">
            Move &ldquo;{selected.name}&rdquo; under
          </label>
          <select
            id="collections-move"
            className="input"
            value={selected.parentId ?? ''}
            disabled={busy}
            onChange={(event) => handleMove(event.target.value === '' ? null : event.target.value)}
          >
            <option value="">All papers (top level)</option>
            {moveChoices.map((choice) => (
              <option key={choice.id} value={choice.id}>
                {choice.name}
              </option>
            ))}
          </select>
        </div>
      )}

      {selected === undefined ? null : (
        <p className="field__hint">
          {selected.itemCount === 0
            ? `"${selected.name}" has no papers yet. Use the collection control on a paper in All papers to file it here.`
            : `${selected.itemCount} ${selected.itemCount === 1 ? 'paper' : 'papers'} in "${selected.name}".`}
        </p>
      )}

      {error !== null && status === 'ready' ? (
        <p className="field__hint" role="alert" style={{ color: 'var(--warning)' }}>
          {error}
        </p>
      ) : null}

      {notice === null ? null : (
        <p className="library-notice" role="status">
          {notice}
        </p>
      )}
    </section>
  );
}
