/**
 * Projects and their paper memberships (TASKS M7-01).
 *
 * Desktop: the eight `projects_*` / `project_sources_*` commands own the
 * `projects` and `project_sources` tables. A plain browser has no SQLite, so a
 * module-level store keeps the same rows for the session; it starts empty,
 * matching a fresh library rather than inventing demo projects.
 *
 * A project scopes the library, notes, collections and board without copying a
 * paper: membership is a join row, so one paper may sit in several projects.
 * Archived projects stay readable and keep their memberships; only the default
 * switcher list hides them.
 */

import type { ZodType } from 'zod';
import { repository } from '../db/memory';
import {
  IpcError,
  projectArchivePayloadSchema,
  projectCreatePayloadSchema,
  projectRenamePayloadSchema,
  projectSourcePayloadSchema,
  projectSourcesListPayloadSchema,
  projectsListPayloadSchema,
  type ProjectMembership,
  type ProjectRecord,
  type ProjectResult,
  type ProjectSourceRemoval,
  type ProjectSourcesResult,
  type ProjectsListResult,
} from './contracts';
import { invoke, isTauriRuntime } from './ipc';

const browserProjects = new Map<string, ProjectRecord>();
const browserMembers = new Map<string, string[]>();

/** Resets the browser fallback store; tests call this between cases. */
export function resetBrowserProjects(): void {
  browserProjects.clear();
  browserMembers.clear();
}

function validationError(message: string, field: string): IpcError {
  return new IpcError({ code: 'E_VALIDATION', message, details: { field } });
}

function notFound(id: string): IpcError {
  return new IpcError({ code: 'E_NOT_FOUND', message: `No project with id ${id}.` });
}

function parsePayload<T>(schema: ZodType<T>, input: unknown, message: string): T {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;

  throw new IpcError({
    code: 'E_VALIDATION',
    message,
    details: {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        code: issue.code,
      })),
    },
  });
}

/** Case-insensitive uniqueness, as the `COLLATE NOCASE` unique index enforces. */
function ensureNameAvailable(name: string, ignoreId?: string): void {
  const key = name.toLowerCase();
  for (const project of browserProjects.values()) {
    if (project.id === ignoreId) continue;
    if (project.name.toLowerCase() === key) {
      throw validationError(`A project named "${name}" already exists.`, 'name');
    }
  }
}

function compareProjects(left: ProjectRecord, right: ProjectRecord): number {
  const leftName = left.name.toLowerCase();
  const rightName = right.name.toLowerCase();
  if (leftName !== rightName) return leftName < rightName ? -1 : 1;
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

/** The live member count; soft-deleted papers are not counted, as in Rust. */
function liveMemberCount(projectId: string): number {
  return (browserMembers.get(projectId) ?? []).filter(
    (sourceId) => repository.getSource(sourceId) !== undefined,
  ).length;
}

function toRecord(project: ProjectRecord): ProjectRecord {
  return { ...project, sourceCount: liveMemberCount(project.id) };
}

function newProjectId(): string {
  const source = globalThis.crypto;
  if (source !== undefined && typeof source.randomUUID === 'function') {
    return source.randomUUID();
  }
  return `prj-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function requireBrowserProject(id: string): ProjectRecord {
  const project = browserProjects.get(id);
  if (project === undefined) throw notFound(id);
  return project;
}

/** Lists projects in case-insensitive name order; archived ones only on request. */
export async function listProjects(includeArchived = false): Promise<ProjectRecord[]> {
  const payload = parsePayload(
    projectsListPayloadSchema,
    { includeArchived },
    'The project query is not valid.',
  );

  if (isTauriRuntime()) {
    const result = await invoke<ProjectsListResult>('projects_list', payload);
    return result.projects;
  }

  return [...browserProjects.values()]
    .filter((project) => includeArchived || project.archivedAt === null)
    .map(toRecord)
    .sort(compareProjects);
}

/**
 * Creates a project. Names are trimmed to 1-120 characters and unique
 * case-insensitively, mirroring the Rust command.
 */
export async function createProject(name: string): Promise<ProjectRecord> {
  const payload = parsePayload(
    projectCreatePayloadSchema,
    { name },
    'The project name is not valid.',
  );

  if (isTauriRuntime()) {
    const result = await invoke<ProjectResult>('projects_create', payload);
    return result.project;
  }

  ensureNameAvailable(payload.name);
  const timestamp = new Date().toISOString();
  const project: ProjectRecord = {
    id: newProjectId(),
    name: payload.name,
    sourceCount: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
    archivedAt: null,
  };
  browserProjects.set(project.id, project);
  browserMembers.set(project.id, []);
  return toRecord(project);
}

/** Renames one project under the same name rules as creation. */
export async function renameProject(id: string, name: string): Promise<ProjectRecord> {
  const payload = parsePayload(
    projectRenamePayloadSchema,
    { id, name },
    'The project rename is not valid.',
  );

  if (isTauriRuntime()) {
    const result = await invoke<ProjectResult>('projects_rename', payload);
    return result.project;
  }

  const current = requireBrowserProject(payload.id);
  ensureNameAvailable(payload.name, current.id);
  const renamed: ProjectRecord = {
    ...current,
    name: payload.name,
    updatedAt: new Date().toISOString(),
  };
  browserProjects.set(renamed.id, renamed);
  return toRecord(renamed);
}

/** Archives one project: it leaves the default switcher list, its rows stay. */
export async function archiveProject(id: string): Promise<ProjectRecord> {
  const payload = parsePayload(projectArchivePayloadSchema, { id }, 'A project id is required.');

  if (isTauriRuntime()) {
    const result = await invoke<ProjectResult>('projects_archive', payload);
    return result.project;
  }

  const current = requireBrowserProject(payload.id);
  const timestamp = new Date().toISOString();
  const archived: ProjectRecord = {
    ...current,
    archivedAt: current.archivedAt ?? timestamp,
    updatedAt: timestamp,
  };
  browserProjects.set(archived.id, archived);
  return toRecord(archived);
}

/** Brings an archived project back into the switcher list. */
export async function unarchiveProject(id: string): Promise<ProjectRecord> {
  const payload = parsePayload(projectArchivePayloadSchema, { id }, 'A project id is required.');

  if (isTauriRuntime()) {
    const result = await invoke<ProjectResult>('projects_unarchive', payload);
    return result.project;
  }

  const current = requireBrowserProject(payload.id);
  const unarchived: ProjectRecord = {
    ...current,
    archivedAt: null,
    updatedAt: new Date().toISOString(),
  };
  browserProjects.set(unarchived.id, unarchived);
  return toRecord(unarchived);
}

/**
 * Adds one paper to a project. Adding twice is a no-op reported as
 * `added: false`, which the UI shows as "Already in project".
 */
export async function addProjectSource(
  projectId: string,
  sourceId: string,
): Promise<ProjectMembership> {
  const payload = parsePayload(
    projectSourcePayloadSchema,
    { projectId, sourceId },
    'The project membership is not valid.',
  );

  if (isTauriRuntime()) {
    return invoke<ProjectMembership>('project_sources_add', payload);
  }

  const project = requireBrowserProject(payload.projectId);
  if (repository.getSource(payload.sourceId) === undefined) {
    throw validationError(`No live source with id ${payload.sourceId}.`, 'sourceId');
  }

  const members = browserMembers.get(project.id) ?? [];
  const added = !members.includes(payload.sourceId);
  if (added) {
    members.push(payload.sourceId);
    browserMembers.set(project.id, members);
    const updatedAt = new Date().toISOString();
    browserProjects.set(project.id, { ...project, updatedAt });
  }

  return {
    projectId: payload.projectId,
    sourceId: payload.sourceId,
    added,
    sourceCount: liveMemberCount(payload.projectId),
  };
}

/** Removes one paper from a project; an absent membership is a no-op. */
export async function removeProjectSource(
  projectId: string,
  sourceId: string,
): Promise<ProjectSourceRemoval> {
  const payload = parsePayload(
    projectSourcePayloadSchema,
    { projectId, sourceId },
    'The project membership is not valid.',
  );

  if (isTauriRuntime()) {
    return invoke<ProjectSourceRemoval>('project_sources_remove', payload);
  }

  const project = requireBrowserProject(payload.projectId);
  const members = browserMembers.get(project.id) ?? [];
  const removed = members.includes(payload.sourceId);
  if (removed) {
    browserMembers.set(
      project.id,
      members.filter((member) => member !== payload.sourceId),
    );
    const updatedAt = new Date().toISOString();
    browserProjects.set(project.id, { ...project, updatedAt });
  }

  return {
    projectId: payload.projectId,
    sourceId: payload.sourceId,
    removed,
    sourceCount: liveMemberCount(payload.projectId),
  };
}

/** Lists the live source ids in one project, in the order they joined. */
export async function listProjectSources(projectId: string): Promise<string[]> {
  const payload = parsePayload(
    projectSourcesListPayloadSchema,
    { projectId },
    'A project id is required.',
  );

  if (isTauriRuntime()) {
    const result = await invoke<ProjectSourcesResult>('project_sources_list', payload);
    return result.sourceIds;
  }

  const members = readBrowserProjectSources(payload.projectId);
  if (members === undefined) throw notFound(payload.projectId);
  return members;
}

/**
 * Synchronous browser membership read for the pure fallbacks in `search.ts`.
 * `undefined` means the project does not exist, which scopes a search to
 * nothing instead of throwing.
 */
export function readBrowserProjectSources(projectId: string): string[] | undefined {
  if (!browserProjects.has(projectId)) return undefined;
  return (browserMembers.get(projectId) ?? []).filter(
    (sourceId) => repository.getSource(sourceId) !== undefined,
  );
}
