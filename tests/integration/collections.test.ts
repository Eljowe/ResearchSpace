import { beforeEach, describe, expect, it } from 'vitest';
import {
  COLLECTION_NAME_MAX_LENGTH,
  IpcError,
  collectionCreatePayloadSchema,
  collectionDeletePayloadSchema,
  collectionDeleteResultSchema,
  collectionItemPayloadSchema,
  collectionItemsListPayloadSchema,
  collectionMembersResultSchema,
  collectionMembershipSchema,
  collectionMovePayloadSchema,
  collectionRenamePayloadSchema,
  collectionResultSchema,
  collectionSchema,
  collectionsListResultSchema,
  commandResultSchemas,
  resultSchemaFor,
} from '../../src/services/contracts';
import {
  addCollectionItem,
  createCollection,
  deleteCollection,
  listCollectionMembers,
  listCollections,
  moveCollection,
  removeCollectionItem,
  renameCollection,
  resetBrowserCollections,
} from '../../src/services/collections';

const ROW = {
  id: 'col-1',
  name: 'Reading',
  parentId: null,
  ord: 0,
  itemCount: 2,
  createdAt: '2026-11-21T10:00:00.000Z',
};

const COMMANDS = [
  'collections_list',
  'collections_create',
  'collections_rename',
  'collections_move',
  'collections_delete',
  'collection_items_add',
  'collection_items_remove',
  'collection_items_list',
];

beforeEach(() => {
  resetBrowserCollections();
});

describe('collection command contracts', () => {
  it('registers a result schema for every collections command', () => {
    for (const command of COMMANDS) {
      expect(resultSchemaFor(command), command).toBeDefined();
      expect(commandResultSchemas).toHaveProperty(command);
    }
  });

  it('parses a collection row', () => {
    expect(collectionSchema.parse(ROW)).toEqual(ROW);
    expect(collectionSchema.parse({ ...ROW, parentId: 'col-parent' }).parentId).toBe('col-parent');
    expect(collectionsListResultSchema.parse({ collections: [ROW] }).collections).toHaveLength(1);
    expect(collectionResultSchema.parse({ collection: ROW })).toEqual({ collection: ROW });
  });

  it.each([
    ['an empty id', { ...ROW, id: '' }],
    ['a blank name', { ...ROW, name: '   ' }],
    ['an over-long name', { ...ROW, name: 'n'.repeat(COLLECTION_NAME_MAX_LENGTH + 1) }],
    [
      'a missing parentId',
      { id: ROW.id, name: ROW.name, ord: 0, itemCount: 0, createdAt: ROW.createdAt },
    ],
    ['a negative count', { ...ROW, itemCount: -1 }],
    ['a fractional count', { ...ROW, itemCount: 1.5 }],
    ['a non-integer ord', { ...ROW, ord: 0.5 }],
    ['a missing created time', { ...ROW, createdAt: '' }],
  ])('rejects a row with %s', (_label, value) => {
    expect(collectionSchema.safeParse(value).success).toBe(false);
  });

  it('parses and validates the create payload', () => {
    expect(collectionCreatePayloadSchema.parse({ name: '  Reading  ', parentId: null })).toEqual({
      name: 'Reading',
      parentId: null,
    });
    expect(
      collectionCreatePayloadSchema.safeParse({ name: 'Child', parentId: 'col-1' }).success,
    ).toBe(true);

    expect(collectionCreatePayloadSchema.safeParse({ name: '   ', parentId: null }).success).toBe(
      false,
    );
    expect(
      collectionCreatePayloadSchema.safeParse({
        name: 'n'.repeat(COLLECTION_NAME_MAX_LENGTH + 1),
        parentId: null,
      }).success,
    ).toBe(false);
    expect(collectionCreatePayloadSchema.safeParse({ name: 'x' }).success).toBe(false);
  });

  it.each([
    ['rename', collectionRenamePayloadSchema, { id: '   ', name: 'x' }],
    ['delete', collectionDeletePayloadSchema, { id: '' }],
    ['item', collectionItemPayloadSchema, { collectionId: 'col-1', sourceId: '  ' }],
    ['members', collectionItemsListPayloadSchema, { collectionId: '' }],
  ])('rejects a blank id in the %s payload', (_label, schema, payload) => {
    expect(schema.safeParse(payload).success).toBe(false);
  });

  it('allows a null parentId for a root and keeps ids in the move payload', () => {
    expect(collectionMovePayloadSchema.parse({ id: 'col-1', parentId: null })).toEqual({
      id: 'col-1',
      parentId: null,
    });
    expect(collectionMovePayloadSchema.safeParse({ id: 'col-1' }).success).toBe(false);
  });

  it('parses the delete and membership results', () => {
    expect(collectionDeleteResultSchema.parse({ id: 'col-1', removedItems: 2 })).toEqual({
      id: 'col-1',
      removedItems: 2,
    });
    expect(collectionDeleteResultSchema.safeParse({ id: 'col-1', removedItems: -1 }).success).toBe(
      false,
    );

    expect(
      collectionMembershipSchema.parse({
        collectionId: 'col-1',
        sourceId: 'src-1',
        memberCount: 1,
      }),
    ).toMatchObject({ memberCount: 1 });
    expect(
      collectionMembersResultSchema.parse({ collectionId: 'col-1', sourceIds: ['src-1'] }),
    ).toEqual({ collectionId: 'col-1', sourceIds: ['src-1'] });
    expect(
      collectionMembersResultSchema.safeParse({ collectionId: 'col-1', sourceIds: [''] }).success,
    ).toBe(false);
  });
});

describe('browser collections fallback', () => {
  it('creates roots and children and lists them in sibling order', async () => {
    const alpha = await createCollection({ name: '  Alpha  ', parentId: null });
    const beta = await createCollection({ name: 'Beta', parentId: null });
    const child = await createCollection({ name: 'Child', parentId: alpha.id });

    expect(alpha).toMatchObject({ name: 'Alpha', parentId: null, ord: 0, itemCount: 0 });
    expect(beta.ord).toBe(1);
    expect(child).toMatchObject({ parentId: alpha.id, ord: 0 });

    const listed = await listCollections();
    expect(listed.map((entry) => entry.id)).toEqual([alpha.id, child.id, beta.id]);
    expect(Number.isNaN(Date.parse(alpha.createdAt))).toBe(false);
  });

  it('rejects a duplicate sibling name case-insensitively but allows it elsewhere', async () => {
    const alpha = await createCollection({ name: 'Alpha', parentId: null });
    const beta = await createCollection({ name: 'Beta', parentId: null });

    await expect(createCollection({ name: ' alpha ', parentId: null })).rejects.toMatchObject({
      code: 'E_VALIDATION',
      details: { field: 'name' },
    });
    await expect(createCollection({ name: 'ALPHA', parentId: null })).rejects.toBeInstanceOf(
      IpcError,
    );
    expect(alpha.name).toBe('Alpha');

    const nested = await createCollection({ name: 'ALPHA', parentId: beta.id });
    expect(nested.name).toBe('ALPHA');
  });

  it('rejects a blank or over-long name and a missing parent', async () => {
    await expect(createCollection({ name: '   ', parentId: null })).rejects.toMatchObject({
      code: 'E_VALIDATION',
    });
    await expect(
      createCollection({ name: 'n'.repeat(COLLECTION_NAME_MAX_LENGTH + 1), parentId: null }),
    ).rejects.toMatchObject({ code: 'E_VALIDATION' });

    await expect(createCollection({ name: 'Child', parentId: 'missing' })).rejects.toMatchObject({
      code: 'E_NOT_FOUND',
    });
  });

  it('renames and rejects a sibling clash', async () => {
    const alpha = await createCollection({ name: 'Alpha', parentId: null });
    const beta = await createCollection({ name: 'Beta', parentId: null });

    const renamed = await renameCollection({ id: beta.id, name: ' Gamma ' });
    expect(renamed.name).toBe('Gamma');

    const caseOnly = await renameCollection({ id: beta.id, name: 'GAMMA' });
    expect(caseOnly.name).toBe('GAMMA');

    await expect(renameCollection({ id: beta.id, name: 'alpha' })).rejects.toMatchObject({
      code: 'E_VALIDATION',
      details: { field: 'name' },
    });
    await expect(renameCollection({ id: 'missing', name: 'x' })).rejects.toMatchObject({
      code: 'E_NOT_FOUND',
    });
    expect((await listCollections()).find((entry) => entry.id === alpha.id)?.name).toBe('Alpha');
  });

  it('moves a collection and refuses cycles', async () => {
    const alpha = await createCollection({ name: 'Alpha', parentId: null });
    const beta = await createCollection({ name: 'Beta', parentId: null });
    const child = await createCollection({ name: 'Child', parentId: alpha.id });

    const moved = await moveCollection({ id: child.id, parentId: beta.id });
    expect(moved.parentId).toBe(beta.id);

    await expect(moveCollection({ id: beta.id, parentId: child.id })).rejects.toMatchObject({
      code: 'E_VALIDATION',
      details: { field: 'parentId' },
    });
    await expect(moveCollection({ id: alpha.id, parentId: alpha.id })).rejects.toMatchObject({
      code: 'E_VALIDATION',
      details: { field: 'parentId' },
    });
    await expect(moveCollection({ id: alpha.id, parentId: 'missing' })).rejects.toMatchObject({
      code: 'E_NOT_FOUND',
    });

    const promoted = await moveCollection({ id: child.id, parentId: null });
    expect(promoted.parentId).toBeNull();
  });

  it('adds once, counts members and removes them', async () => {
    const collection = await createCollection({ name: 'Reading', parentId: null });

    const first = await addCollectionItem(collection.id, 'paper-1');
    expect(first.memberCount).toBe(1);
    const again = await addCollectionItem(collection.id, 'paper-1');
    expect(again.memberCount).toBe(1);

    const second = await addCollectionItem(collection.id, 'paper-2');
    expect(second.memberCount).toBe(2);
    await expect(listCollectionMembers(collection.id)).resolves.toEqual(['paper-1', 'paper-2']);

    const counts = await listCollections();
    expect(counts.find((entry) => entry.id === collection.id)?.itemCount).toBe(2);

    const removed = await removeCollectionItem(collection.id, 'paper-1');
    expect(removed.memberCount).toBe(1);
    await expect(listCollectionMembers(collection.id)).resolves.toEqual(['paper-2']);

    const removedAgain = await removeCollectionItem(collection.id, 'paper-1');
    expect(removedAgain.memberCount).toBe(1);

    await expect(addCollectionItem('missing', 'paper-1')).rejects.toMatchObject({
      code: 'E_NOT_FOUND',
    });
    await expect(listCollectionMembers('missing')).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
  });

  it('deletes a collection, its children and their memberships but keeps papers listed', async () => {
    const parent = await createCollection({ name: 'Parent', parentId: null });
    const child = await createCollection({ name: 'Child', parentId: parent.id });
    await addCollectionItem(parent.id, 'paper-1');
    await addCollectionItem(child.id, 'paper-2');

    const deleted = await deleteCollection(parent.id);

    expect(deleted).toEqual({ id: parent.id, removedItems: 1 });
    await expect(listCollections()).resolves.toEqual([]);
    await expect(listCollectionMembers(child.id)).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
    await expect(deleteCollection(parent.id)).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
  });

  it('resets between cases', async () => {
    await createCollection({ name: 'Temporary', parentId: null });
    expect(await listCollections()).toHaveLength(1);

    resetBrowserCollections();
    await expect(listCollections()).resolves.toEqual([]);
  });
});
