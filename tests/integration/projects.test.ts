import { describe, expect, it } from 'vitest';
import {
  PROJECT_NAME_MAX_LENGTH,
  collectionsListPayloadSchema,
  commandResultSchemas,
  notesListPayloadSchema,
  projectArchivePayloadSchema,
  projectCreatePayloadSchema,
  projectMembershipSchema,
  projectRenamePayloadSchema,
  projectResultSchema,
  projectSchema,
  projectSourcePayloadSchema,
  projectSourceRemovalSchema,
  projectSourcesListPayloadSchema,
  projectSourcesResultSchema,
  projectsListPayloadSchema,
  projectsListResultSchema,
  resultSchemaFor,
  searchAllPayloadSchema,
  sourcesListPayloadSchema,
} from '../../src/services/contracts';

const ROW = {
  id: 'prj-1',
  name: 'Thesis',
  sourceCount: 34,
  createdAt: '2026-11-21T10:00:00.000Z',
  updatedAt: '2026-11-21T10:00:00.000Z',
  archivedAt: null,
};

const WITHOUT_ARCHIVE_FLAG = {
  id: ROW.id,
  name: ROW.name,
  sourceCount: ROW.sourceCount,
  createdAt: ROW.createdAt,
  updatedAt: ROW.updatedAt,
};

const COMMANDS = [
  'projects_list',
  'projects_create',
  'projects_rename',
  'projects_archive',
  'projects_unarchive',
  'project_sources_add',
  'project_sources_remove',
  'project_sources_list',
];

describe('project command contracts', () => {
  it('registers a result schema for every projects command', () => {
    for (const command of COMMANDS) {
      expect(resultSchemaFor(command), command).toBeDefined();
      expect(commandResultSchemas).toHaveProperty(command);
    }
  });

  it('parses a live and an archived project row', () => {
    expect(projectSchema.parse(ROW)).toEqual(ROW);

    const archived = projectSchema.parse({
      ...ROW,
      archivedAt: '2026-11-22T09:00:00.000Z',
    });
    expect(archived.archivedAt).toBe('2026-11-22T09:00:00.000Z');

    expect(projectsListResultSchema.parse({ projects: [ROW] }).projects).toHaveLength(1);
    expect(projectsListResultSchema.safeParse({ projects: 'nope' }).success).toBe(false);
    expect(projectResultSchema.parse({ project: ROW })).toEqual({ project: ROW });
  });

  it.each([
    ['an empty id', { ...ROW, id: '' }],
    ['a blank name', { ...ROW, name: '   ' }],
    ['an over-long name', { ...ROW, name: 'n'.repeat(PROJECT_NAME_MAX_LENGTH + 1) }],
    ['a negative source count', { ...ROW, sourceCount: -1 }],
    ['a fractional source count', { ...ROW, sourceCount: 1.5 }],
    ['a numeric archive flag', { ...ROW, archivedAt: 7 }],
    ['no archive flag at all', WITHOUT_ARCHIVE_FLAG],
  ])('rejects a project row with %s', (_label, value) => {
    expect(projectSchema.safeParse(value).success).toBe(false);
  });

  it('trims names and enforces the 1-120 character rule on create and rename', () => {
    expect(projectCreatePayloadSchema.parse({ name: '  Thesis  ' })).toEqual({ name: 'Thesis' });
    expect(projectCreatePayloadSchema.safeParse({ name: '   ' }).success).toBe(false);
    expect(projectCreatePayloadSchema.safeParse({ name: '' }).success).toBe(false);
    expect(
      projectCreatePayloadSchema.safeParse({ name: 'n'.repeat(PROJECT_NAME_MAX_LENGTH) }).success,
    ).toBe(true);
    expect(
      projectCreatePayloadSchema.safeParse({ name: 'n'.repeat(PROJECT_NAME_MAX_LENGTH + 1) })
        .success,
    ).toBe(false);

    expect(projectRenamePayloadSchema.parse({ id: ' prj-1 ', name: 'Grant' })).toEqual({
      id: 'prj-1',
      name: 'Grant',
    });
    expect(projectRenamePayloadSchema.safeParse({ id: '', name: 'Grant' }).success).toBe(false);
    expect(projectRenamePayloadSchema.safeParse({ id: '   ', name: 'Grant' }).success).toBe(false);
    // Case-insensitive uniqueness is enforced in Rust; the schema keeps the text.
    expect(projectRenamePayloadSchema.safeParse({ id: 'prj-1', name: 'thesis' }).success).toBe(
      true,
    );
  });

  it('parses the archive and list payloads', () => {
    expect(projectArchivePayloadSchema.parse({ id: 'prj-1' })).toEqual({ id: 'prj-1' });
    expect(projectArchivePayloadSchema.safeParse({ id: '   ' }).success).toBe(false);
    expect(projectArchivePayloadSchema.safeParse({}).success).toBe(false);

    expect(projectsListPayloadSchema.parse({})).toEqual({});
    expect(projectsListPayloadSchema.parse({ includeArchived: true })).toEqual({
      includeArchived: true,
    });
    expect(projectsListPayloadSchema.parse({ includeArchived: false })).toEqual({
      includeArchived: false,
    });
    expect(projectsListPayloadSchema.safeParse({ includeArchived: 'yes' }).success).toBe(false);
  });

  it('parses membership add and remove results with their flags', () => {
    const added = projectMembershipSchema.parse({
      projectId: 'prj-1',
      sourceId: 'src-1',
      added: true,
      sourceCount: 1,
    });
    expect(added.added).toBe(true);
    expect(
      projectMembershipSchema.parse({
        projectId: 'prj-1',
        sourceId: 'src-1',
        added: false,
        sourceCount: 1,
      }).added,
    ).toBe(false);
    expect(
      projectMembershipSchema.safeParse({ projectId: 'prj-1', sourceId: 'src-1', added: true })
        .success,
    ).toBe(false);

    const removed = projectSourceRemovalSchema.parse({
      projectId: 'prj-1',
      sourceId: 'src-1',
      removed: false,
      sourceCount: 0,
    });
    expect(removed.removed).toBe(false);
    expect(
      projectSourceRemovalSchema.safeParse({
        projectId: 'prj-1',
        sourceId: 'src-1',
        removed: false,
        sourceCount: -1,
      }).success,
    ).toBe(false);

    expect(projectSourcePayloadSchema.parse({ projectId: ' prj-1 ', sourceId: ' src-1 ' })).toEqual(
      { projectId: 'prj-1', sourceId: 'src-1' },
    );
    expect(projectSourcePayloadSchema.safeParse({ projectId: '', sourceId: 'src-1' }).success).toBe(
      false,
    );
    expect(
      projectSourcePayloadSchema.safeParse({ projectId: 'prj-1', sourceId: '  ' }).success,
    ).toBe(false);
  });

  it('parses the project source list payload and result', () => {
    expect(projectSourcesListPayloadSchema.parse({ projectId: ' prj-1 ' })).toEqual({
      projectId: 'prj-1',
    });
    expect(projectSourcesListPayloadSchema.safeParse({}).success).toBe(false);
    expect(projectSourcesListPayloadSchema.safeParse({ projectId: '  ' }).success).toBe(false);

    expect(
      projectSourcesResultSchema.parse({ projectId: 'prj-1', sourceIds: ['src-1', 'src-2'] })
        .sourceIds,
    ).toEqual(['src-1', 'src-2']);
    expect(
      projectSourcesResultSchema.safeParse({ projectId: 'prj-1', sourceIds: [''] }).success,
    ).toBe(false);
  });
});

describe('project-scoped list payloads', () => {
  it('keeps the sources list defaults and accepts a project scope', () => {
    expect(sourcesListPayloadSchema.parse({})).toEqual({ sort: 'added', order: 'desc' });
    expect(sourcesListPayloadSchema.parse({ projectId: ' prj-1 ' })).toEqual({
      sort: 'added',
      order: 'desc',
      projectId: 'prj-1',
    });
    expect(
      sourcesListPayloadSchema.parse({ projectId: 'prj-1', tag: 'ml', readingStatus: 'read' }),
    ).toMatchObject({ projectId: 'prj-1', tag: 'ml', readingStatus: 'read' });
    expect(sourcesListPayloadSchema.safeParse({ projectId: '' }).success).toBe(false);
    expect(sourcesListPayloadSchema.safeParse({ projectId: '   ' }).success).toBe(false);
  });

  it('accepts an optional project scope on search, notes and collections', () => {
    expect(searchAllPayloadSchema.parse({ query: 'attention' })).toEqual({ query: 'attention' });
    expect(searchAllPayloadSchema.parse({ query: 'attention', projectId: 'prj-1' })).toEqual({
      query: 'attention',
      projectId: 'prj-1',
    });
    expect(searchAllPayloadSchema.safeParse({ query: 'x', projectId: '' }).success).toBe(false);
    expect(searchAllPayloadSchema.safeParse({ query: 'x', projectId: '  ' }).success).toBe(false);

    expect(notesListPayloadSchema.parse({})).toEqual({});
    expect(notesListPayloadSchema.parse({ projectId: ' prj-1 ' })).toEqual({ projectId: 'prj-1' });
    expect(notesListPayloadSchema.safeParse({ projectId: '' }).success).toBe(false);
    expect(notesListPayloadSchema.safeParse({ projectId: '   ' }).success).toBe(false);

    expect(collectionsListPayloadSchema.parse({})).toEqual({});
    expect(collectionsListPayloadSchema.parse({ projectId: 'prj-1' })).toEqual({
      projectId: 'prj-1',
    });
    expect(collectionsListPayloadSchema.safeParse({ projectId: '  ' }).success).toBe(false);
  });

  it('leaves the unfiltered calls byte-for-byte compatible', () => {
    // A client that never sends the new field parses exactly as before, and an
    // absent scope is what Rust reads as "all projects".
    expect(sourcesListPayloadSchema.parse({ sort: 'title', order: 'asc' })).toEqual({
      sort: 'title',
      order: 'asc',
    });
    expect(notesListPayloadSchema.parse({ projectId: undefined })).toEqual({});
    expect(collectionsListPayloadSchema.parse({ projectId: undefined })).toEqual({});
  });
});
