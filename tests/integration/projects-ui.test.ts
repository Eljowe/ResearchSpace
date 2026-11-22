import { beforeEach, describe, expect, it } from 'vitest';
import { repository } from '../../src/db/memory';
import type { BoardEdge, BoardNode } from '../../src/lib/db/types';
import {
  filterBoardEdgesForNodes,
  filterBoardNodesByProject,
  planAddNode,
} from '../../src/features/board/boardModel';
import {
  getProjectsSnapshot,
  refreshProjects,
  resetProjectsStore,
  setActiveProject,
  unarchiveProject as unarchiveProjectThroughStore,
} from '../../src/features/projects/projectStore';
import { archivedProjects, visibleProjects } from '../../src/features/projects/ProjectSwitcher';
import { listCollections, resetBrowserCollections } from '../../src/services/collections';
import { createCollection } from '../../src/services/collections';
import { resetBrowserNotes } from '../../src/services/notes';
import { createNote, listNotes } from '../../src/services/notes';
import {
  addProjectSource,
  archiveProject,
  createProject,
  listProjectSources,
  listProjects,
  removeProjectSource,
  resetBrowserProjects,
} from '../../src/services/projects';
import { searchAll } from '../../src/services/search';
import {
  readActiveProject,
  resetBrowserActiveProject,
  writeActiveProject,
} from '../../src/services/settings';
import { listSources } from '../../src/services/sources';

beforeEach(() => {
  resetBrowserProjects();
  resetBrowserNotes();
  resetBrowserCollections();
  resetBrowserActiveProject();
  resetProjectsStore();
});

describe('project store and membership', () => {
  it('creates, renames through the service, archives and lists live projects', async () => {
    const thesis = await createProject('  Thesis  ');
    expect(thesis.name).toBe('Thesis');
    expect(thesis.sourceCount).toBe(0);

    await expect(createProject('thesis')).rejects.toThrow(/already exists/);

    const grant = await createProject('Grant');
    expect((await listProjects()).map((project) => project.name)).toEqual(['Grant', 'Thesis']);

    const archived = await archiveProject(thesis.id);
    expect(archived.archivedAt).not.toBeNull();
    expect((await listProjects()).map((project) => project.id)).toEqual([grant.id]);
    expect((await listProjects(true)).map((project) => project.id)).toContain(thesis.id);
  });

  it('adds a paper to several projects and treats a second add as a no-op', async () => {
    const thesis = await createProject('Thesis');
    const grant = await createProject('Grant');

    const first = await addProjectSource(thesis.id, 'src-001');
    expect(first.added).toBe(true);
    expect(first.sourceCount).toBe(1);

    const again = await addProjectSource(thesis.id, 'src-001');
    expect(again.added).toBe(false);
    expect(again.sourceCount).toBe(1);

    await addProjectSource(grant.id, 'src-001');
    expect(await listProjectSources(thesis.id)).toEqual(['src-001']);
    expect(await listProjectSources(grant.id)).toEqual(['src-001']);

    const removed = await removeProjectSource(thesis.id, 'src-001');
    expect(removed.removed).toBe(true);
    expect(removed.sourceCount).toBe(0);
    expect(await listProjectSources(grant.id)).toEqual(['src-001']);
  });

  it('persists the active project and falls back when the stored id is missing', async () => {
    const thesis = await createProject('Thesis');
    await refreshProjects();
    await setActiveProject(thesis.id);

    expect(getProjectsSnapshot().activeId).toBe(thesis.id);
    expect(getProjectsSnapshot().activeMembers?.has('src-001')).toBe(false);
    expect(readActiveProject()).toBe(thesis.id);

    resetProjectsStore();
    writeActiveProject('missing');
    await refreshProjects();

    expect(getProjectsSnapshot().activeId).toBeNull();
    expect(getProjectsSnapshot().notice).toMatch(/no longer exists/);
    expect(readActiveProject()).toBeNull();
  });

  it('hides archived projects and falls back from an archived active project', async () => {
    const thesis = await createProject('Thesis');
    const grant = await createProject('Grant');
    await refreshProjects();
    await setActiveProject(thesis.id);

    expect(
      visibleProjects(getProjectsSnapshot())
        .map((project) => project.id)
        .sort(),
    ).toEqual([grant.id, thesis.id].sort());

    await archiveProject(thesis.id);
    await refreshProjects();

    const state = getProjectsSnapshot();
    expect(state.activeId).toBeNull();
    expect(state.notice).toMatch(/archived/);
    expect(readActiveProject()).toBeNull();
    expect(visibleProjects(state).map((project) => project.id)).toEqual([grant.id]);
  });

  it('offers archived projects for restore without activating the restored one', async () => {
    const thesis = await createProject('Thesis');
    const grant = await createProject('Grant');
    await refreshProjects();
    await setActiveProject(thesis.id);

    await archiveProject(thesis.id);
    await refreshProjects();

    expect(archivedProjects(getProjectsSnapshot()).map((project) => project.id)).toEqual([
      thesis.id,
    ]);
    // The archive fallback already reset the active project.
    expect(getProjectsSnapshot().activeId).toBeNull();

    const restored = await unarchiveProjectThroughStore(thesis.id);
    const state = getProjectsSnapshot();

    expect(restored.archivedAt).toBeNull();
    expect(archivedProjects(state)).toEqual([]);
    expect(
      visibleProjects(state)
        .map((project) => project.id)
        .sort(),
    ).toEqual([grant.id, thesis.id].sort());
    // Restoring refreshes the list but does not re-select the project.
    expect(state.activeId).toBeNull();
    expect(readActiveProject()).toBeNull();
  });
});

describe('scoped browser queries', () => {
  it('lists only member papers while a project is active', async () => {
    const thesis = await createProject('Thesis');
    await addProjectSource(thesis.id, 'src-002');
    await addProjectSource(thesis.id, 'src-003');

    const scoped = await listSources({ projectId: thesis.id });
    expect(scoped.map((row) => row.id).sort()).toEqual(['src-002', 'src-003']);
    expect(await listSources()).toHaveLength(repository.listSources().length);
  });

  it('scopes search hits to members and unfiled notes', async () => {
    const thesis = await createProject('Thesis');

    expect(
      (await searchAll('Attention', 50, thesis.id)).hits.every((hit) => hit.kind === 'note'),
    ).toBe(true);
    await addProjectSource(thesis.id, 'src-002');
    const response = await searchAll('Attention', 50, thesis.id);
    expect(response.hits.some((hit) => hit.kind === 'source' && hit.id === 'src-002')).toBe(true);

    expect((await searchAll('Attention', 50, 'missing')).hits).toEqual([]);
    expect((await searchAll('Attention', 50)).hits.length).toBeGreaterThan(0);
  });

  it('files new notes under the active project and keeps unfiled notes shared', async () => {
    const thesis = await createProject('Thesis');
    const grant = await createProject('Grant');
    const created = await createNote({ title: 'Thesis log', projectId: thesis.id });

    const thesisNotes = await listNotes(thesis.id);
    expect(thesisNotes.map((note) => note.id)).toContain(created.id);
    expect(thesisNotes.length).toBeGreaterThan(1);
    expect((await listNotes(grant.id)).map((note) => note.id)).not.toContain(created.id);
    expect((await listNotes()).map((note) => note.id)).toContain(created.id);
  });

  it('files new collections under the active project and keeps unfiled ones shared', async () => {
    const thesis = await createProject('Thesis');
    const shared = await createCollection({ name: 'Shared', parentId: null });
    const filed = await createCollection({
      name: 'Chapter 1',
      parentId: null,
      projectId: thesis.id,
    });

    const scoped = await listCollections(thesis.id);
    expect(scoped.map((collection) => collection.id).sort()).toEqual([shared.id, filed.id].sort());
    expect((await listCollections()).map((collection) => collection.id).sort()).toEqual(
      [shared.id, filed.id].sort(),
    );
    expect(await listCollections('missing')).toEqual([shared]);
  });

  it('stamps and filters board nodes by project with unfiled nodes always visible', () => {
    const plan = planAddNode([], {
      id: 'board-1',
      kind: 'text',
      x: 0,
      y: 0,
      projectId: 'prj-1',
    });
    expect(plan.action).toBe('add');
    expect(plan.node.projectId).toBe('prj-1');

    const nodes: BoardNode[] = [
      { id: 'unfiled', kind: 'text', refId: null, x: 0, y: 0, z: 1, collapsed: false },
      {
        id: 'thesis',
        kind: 'text',
        refId: null,
        x: 0,
        y: 0,
        z: 2,
        collapsed: false,
        projectId: 'prj-1',
      },
      {
        id: 'grant',
        kind: 'text',
        refId: null,
        x: 0,
        y: 0,
        z: 3,
        collapsed: false,
        projectId: 'prj-2',
      },
    ];
    const edges: BoardEdge[] = [
      { id: 'e1', from: 'unfiled', to: 'thesis', kind: 'related' },
      { id: 'e2', from: 'thesis', to: 'grant', kind: 'related' },
    ];

    expect(filterBoardNodesByProject(nodes, 'prj-1').map((node) => node.id)).toEqual([
      'unfiled',
      'thesis',
    ]);
    expect(filterBoardNodesByProject(nodes, null)).toHaveLength(3);
    expect(
      filterBoardEdgesForNodes(edges, filterBoardNodesByProject(nodes, 'prj-1')).map(
        (edge) => edge.id,
      ),
    ).toEqual(['e1']);
  });
});
