/**
 * The active project, shared by the top-bar chip, the library rail select and
 * every scoped screen (TASKS M7-04, UX section 3.1).
 *
 * A tiny module store keeps the shell and the screens in step without a
 * provider: `useSyncExternalStore` subscribes, and every switch writes the id
 * through the settings service so a restart restores it. Archived projects are
 * never selectable; if the stored active project was archived, the store falls
 * back to "All projects" on the next load or archive.
 */

import { useEffect, useSyncExternalStore } from 'react';
import type { ProjectRecord } from '../../services/contracts';
import {
  archiveProject as archiveProjectRequest,
  listProjectSources,
  listProjects,
  renameProject as renameProjectRequest,
  unarchiveProject as unarchiveProjectRequest,
} from '../../services/projects';
import { readActiveProject, writeActiveProject } from '../../services/settings';

export type ProjectsStatus = 'loading' | 'ready' | 'failed';

export interface ProjectsSnapshot {
  status: ProjectsStatus;
  /** Every project, archived included; the switchers hide archived ones. */
  projects: readonly ProjectRecord[];
  activeId: string | null;
  /** Member ids of the active project; null for "All projects". */
  activeMembers: ReadonlySet<string> | null;
  /**
   * The membership read for the active project. While it is `loading`,
   * `activeMembers` still holds the previous project's set (or null), so a
   * switch shows the screens' loading state instead of the whole library.
   */
  membersStatus: ProjectsStatus;
  /** One-line notice, such as a missing stored project falling back. */
  notice: string | null;
  error: string | null;
}

const INITIAL: ProjectsSnapshot = {
  status: 'loading',
  projects: [],
  activeId: null,
  activeMembers: null,
  membersStatus: 'loading',
  notice: null,
  error: null,
};

let snapshot: ProjectsSnapshot = INITIAL;
let loadPromise: Promise<void> | null = null;
let generation = 0;
const listeners = new Set<() => void>();

function emit(next: ProjectsSnapshot): void {
  snapshot = next;
  for (const listener of listeners) listener();
}

export function subscribeToProjects(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getProjectsSnapshot(): ProjectsSnapshot {
  return snapshot;
}

/** The active project row, or undefined for "All projects"/a missing id. */
export function activeProjectOf(state: ProjectsSnapshot): ProjectRecord | undefined {
  return state.activeId === null
    ? undefined
    : state.projects.find((project) => project.id === state.activeId);
}

async function readAll(activeId: string | null): Promise<ProjectsSnapshot> {
  const projects = await listProjects(true);
  let resolvedId = activeId;
  let notice: string | null = null;

  if (resolvedId !== null) {
    const active = projects.find((project) => project.id === resolvedId);
    if (active === undefined) {
      resolvedId = null;
      notice = 'That project no longer exists; showing all projects.';
      writeActiveProject(null);
    } else if (active.archivedAt !== null) {
      resolvedId = null;
      notice = 'That project was archived; showing all projects.';
      writeActiveProject(null);
    }
  }

  const activeMembers = resolvedId === null ? null : new Set(await listProjectSources(resolvedId));

  return {
    status: 'ready',
    projects,
    activeId: resolvedId,
    activeMembers,
    membersStatus: 'ready',
    notice,
    error: null,
  };
}

async function load(): Promise<void> {
  const current = ++generation;
  try {
    const next = await readAll(readActiveProject());
    if (current === generation) emit(next);
  } catch (caught) {
    if (current !== generation) return;
    emit({
      ...snapshot,
      status: 'failed',
      error: caught instanceof Error ? caught.message : 'Projects could not be loaded.',
    });
  }
}

/** Loads once on first use; safe to call from every subscriber. */
export async function ensureProjectsLoaded(): Promise<void> {
  if (snapshot.status === 'ready') return;
  if (loadPromise !== null) return loadPromise;
  loadPromise = load().finally(() => {
    loadPromise = null;
  });
  return loadPromise;
}

/** Reloads projects and the active membership, keeping the active id. */
export async function refreshProjects(): Promise<void> {
  const current = ++generation;
  try {
    const next = await readAll(snapshot.activeId ?? readActiveProject());
    if (current === generation) emit(next);
  } catch (caught) {
    if (current !== generation) return;
    emit({
      ...snapshot,
      status: 'failed',
      error: caught instanceof Error ? caught.message : 'Projects could not be loaded.',
    });
  }
}

/**
 * Switches the active project. `null` is "All projects"; the change is written
 * before the membership load so a switch is never lost.
 */
export async function setActiveProject(id: string | null): Promise<void> {
  const nextId = id !== null && id.trim().length > 0 ? id : null;
  writeActiveProject(nextId);

  if (nextId === null) {
    emit({
      ...snapshot,
      activeId: null,
      activeMembers: null,
      membersStatus: 'ready',
      notice: null,
    });
    return;
  }

  // Keep the previous member set while the new project's membership loads.
  // `membersStatus` marks the gap, so the library shows its skeleton instead of
  // briefly listing every paper.
  emit({ ...snapshot, activeId: nextId, membersStatus: 'loading', notice: null });

  const current = ++generation;
  try {
    const members = new Set(await listProjectSources(nextId));
    if (current === generation) {
      emit({ ...snapshot, activeMembers: members, membersStatus: 'ready' });
    }
  } catch (caught) {
    if (current !== generation) return;
    emit({
      ...snapshot,
      status: 'failed',
      membersStatus: 'failed',
      error: caught instanceof Error ? caught.message : 'The project could not be opened.',
    });
  }
}

/**
 * Renames one project and refreshes the snapshot so both switchers show the
 * new name. Errors (a blank or duplicate name) propagate to the caller.
 */
export async function renameProject(id: string, name: string): Promise<ProjectRecord> {
  const renamed = await renameProjectRequest(id, name);
  await refreshProjects();
  return renamed;
}

/**
 * Archives one project. The row and its papers stay; when the archived project
 * was active, the switchers fall back to "All projects".
 */
export async function archiveProject(id: string): Promise<ProjectRecord> {
  const archived = await archiveProjectRequest(id);
  if (snapshot.activeId === id) {
    await setActiveProject(null);
  }
  await refreshProjects();
  return archived;
}

/**
 * Restores an archived project to the switcher list. It stays unselected: the
 * user picks it again from the list, which keeps the archived-active fallback
 * honest.
 */
export async function unarchiveProject(id: string): Promise<ProjectRecord> {
  const restored = await unarchiveProjectRequest(id);
  await refreshProjects();
  return restored;
}

/** React binding; mounts the one-time load and re-renders on every change. */
export function useProjects(): ProjectsSnapshot {
  const state = useSyncExternalStore(subscribeToProjects, getProjectsSnapshot, getProjectsSnapshot);

  useEffect(() => {
    void ensureProjectsLoaded();
  }, []);

  return state;
}

/** Resets the module store; tests call this between cases. */
export function resetProjectsStore(): void {
  generation += 1;
  loadPromise = null;
  snapshot = INITIAL;
  for (const listener of listeners) listener();
}
