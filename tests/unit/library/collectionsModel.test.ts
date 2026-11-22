import { describe, expect, it } from 'vitest';
import {
  buildCollectionTree,
  collectSubtreeIds,
  collectionFilterFor,
  filterByMembership,
  isDescendant,
  membersOfSubtree,
  membershipIntent,
  membershipNotice,
  moveTargets,
  uniqueMemberCount,
} from '../../../src/features/library/collectionsModel';
import type { CollectionRecord } from '../../../src/services/contracts';

const CREATED_AT = '2026-11-21T10:00:00.000Z';

function record(
  id: string,
  name: string,
  parentId: string | null = null,
  ord = 0,
  itemCount = 0,
): CollectionRecord {
  return { id, name, parentId, ord, itemCount, createdAt: CREATED_AT };
}

/** root
 *  ├─ reading
 *  │   └─ week-1
 *  └─ methods
 */
const TREE: CollectionRecord[] = [
  record('root', 'Root'),
  record('reading', 'Reading', 'root', 0),
  record('week-1', 'Week 1', 'reading', 0),
  record('methods', 'Methods', 'root', 1),
];

describe('buildCollectionTree', () => {
  it('nests children and reports depth', () => {
    const tree = buildCollectionTree(TREE);

    expect(tree).toHaveLength(1);
    expect(tree[0]?.record.id).toBe('root');
    expect(tree[0]?.depth).toBe(0);
    expect(tree[0]?.children.map((child) => child.record.id)).toEqual(['reading', 'methods']);
    expect(tree[0]?.children[0]?.depth).toBe(1);
    expect(tree[0]?.children[0]?.children[0]?.record.id).toBe('week-1');
    expect(tree[0]?.children[0]?.children[0]?.depth).toBe(2);
  });

  it('orders siblings by ord and then case-insensitive name', () => {
    const tree = buildCollectionTree([
      record('c', 'zeta', null, 2),
      record('a', 'beta', null, 2),
      record('b', 'Alpha', null, 1),
    ]);

    expect(tree.map((node) => node.record.id)).toEqual(['b', 'a', 'c']);
  });

  it('shows a collection whose parent is missing as a root', () => {
    const tree = buildCollectionTree([record('orphan', 'Orphan', 'gone')]);

    expect(tree).toHaveLength(1);
    expect(tree[0]?.record.id).toBe('orphan');
    expect(tree[0]?.depth).toBe(0);
  });

  it('breaks a parent cycle without dropping or duplicating a row', () => {
    const tree = buildCollectionTree([record('a', 'A', 'b'), record('b', 'B', 'a')]);

    const ids = tree.flatMap((node) => [node.record.id, ...node.children.map((c) => c.record.id)]);
    expect(ids.sort()).toEqual(['a', 'b']);
  });

  it('returns an empty tree for no collections', () => {
    expect(buildCollectionTree([])).toEqual([]);
  });
});

describe('collectSubtreeIds', () => {
  it.each([
    { label: 'a leaf', root: 'methods', expected: ['methods'] },
    { label: 'a nested parent', root: 'reading', expected: ['reading', 'week-1'] },
    {
      label: 'the whole tree',
      root: 'root',
      expected: ['root', 'reading', 'methods', 'week-1'],
    },
  ])('collects $label', ({ root, expected }) => {
    expect(collectSubtreeIds(TREE, root)).toEqual(expected);
  });

  it('returns the id alone when it is not in the list', () => {
    expect(collectSubtreeIds(TREE, 'missing')).toEqual(['missing']);
  });
});

describe('isDescendant', () => {
  it.each([
    { label: 'itself', candidate: 'root', ancestor: 'root', expected: true },
    { label: 'a child', candidate: 'reading', ancestor: 'root', expected: true },
    { label: 'a grandchild', candidate: 'week-1', ancestor: 'root', expected: true },
    { label: 'a parent of the candidate', candidate: 'root', ancestor: 'reading', expected: false },
    { label: 'a sibling', candidate: 'methods', ancestor: 'reading', expected: false },
    { label: 'an unknown candidate', candidate: 'missing', ancestor: 'root', expected: false },
  ])('handles $label', ({ candidate, ancestor, expected }) => {
    expect(isDescendant(TREE, candidate, ancestor)).toBe(expected);
  });
});

describe('moveTargets', () => {
  it('excludes the collection and its descendants', () => {
    const targets = moveTargets(TREE, 'reading').map((entry) => entry.id);

    expect(targets).toEqual(['root', 'methods']);
    expect(targets).not.toContain('week-1');
    expect(targets).not.toContain('reading');
  });

  it('offers every other collection for a leaf', () => {
    expect(moveTargets(TREE, 'methods').map((entry) => entry.id)).toEqual([
      'reading',
      'root',
      'week-1',
    ]);
  });

  it('offers nothing when there is only one collection', () => {
    expect(moveTargets([record('only', 'Only')], 'only')).toEqual([]);
  });
});

describe('membersOfSubtree', () => {
  const members = new Map<string, readonly string[]>([
    ['root', ['paper-1']],
    ['reading', ['paper-1', 'paper-2']],
    ['week-1', ['paper-3']],
  ]);

  it('unions the members of every collection in the subtree', () => {
    const union = membersOfSubtree(collectSubtreeIds(TREE, 'reading'), members);

    expect([...union].sort()).toEqual(['paper-1', 'paper-2', 'paper-3']);
  });

  it('ignores collections with no member entry', () => {
    expect([...membersOfSubtree(['methods'], members)]).toEqual([]);
    expect(membersOfSubtree([], members).size).toBe(0);
  });
});

describe('filterByMembership', () => {
  const papers = [{ id: 'paper-1' }, { id: 'paper-2' }, { id: 'paper-3' }];
  const ids = (items: readonly { id: string }[]): string[] => items.map((item) => item.id);

  it('keeps everything for a null set', () => {
    expect(ids(filterByMembership(papers, null))).toEqual(['paper-1', 'paper-2', 'paper-3']);
  });

  it('keeps only members and preserves order', () => {
    expect(ids(filterByMembership(papers, new Set(['paper-3', 'paper-1'])))).toEqual([
      'paper-1',
      'paper-3',
    ]);
  });

  it('returns nothing for an empty set', () => {
    expect(filterByMembership(papers, new Set<string>())).toEqual([]);
  });
});

describe('uniqueMemberCount', () => {
  it('counts a paper once even when it sits in several collections', () => {
    const members = new Map<string, readonly string[]>([
      ['a', ['paper-1', 'paper-2']],
      ['b', ['paper-2', 'paper-3']],
      ['c', []],
    ]);

    expect(uniqueMemberCount(members)).toBe(3);
    expect(uniqueMemberCount(new Map())).toBe(0);
  });
});

describe('collectionFilterFor', () => {
  const members = new Map<string, readonly string[]>([
    ['root', ['paper-1']],
    ['reading', ['paper-1', 'paper-2']],
    ['week-1', ['paper-2', 'paper-3']],
  ]);

  function sorted(set: ReadonlySet<string> | null): string[] {
    return set === null ? [] : [...set].sort();
  }

  it('shows All papers while keeping the last target and its own members', () => {
    const filter = collectionFilterFor({
      selectedId: null,
      targetId: 'reading',
      collections: TREE,
      members,
    });

    expect(filter.collectionId).toBeNull();
    expect(filter.sourceIds).toBeNull();
    expect(filter.collectionName).toBeNull();
    expect(filter.targetId).toBe('reading');
    expect(filter.targetName).toBe('Reading');
    // The target's own members, not its subtree: root is not included.
    expect(sorted(filter.memberIds)).toEqual(['paper-1', 'paper-2']);
  });

  it('filters to the selected subtree while filing into a different target', () => {
    const filter = collectionFilterFor({
      selectedId: 'reading',
      targetId: 'root',
      collections: TREE,
      members,
    });

    expect(filter.collectionId).toBe('reading');
    expect(filter.collectionName).toBe('Reading');
    expect(sorted(filter.sourceIds)).toEqual(['paper-1', 'paper-2', 'paper-3']);
    expect(filter.targetId).toBe('root');
    expect(filter.targetName).toBe('Root');
    expect(sorted(filter.memberIds)).toEqual(['paper-1']);
  });

  it('drops a target that is no longer in the tree', () => {
    const filter = collectionFilterFor({
      selectedId: null,
      targetId: 'gone',
      collections: TREE,
      members,
    });

    expect(filter.targetId).toBeNull();
    expect(filter.targetName).toBeNull();
    expect(filter.memberIds.size).toBe(0);
  });

  it('keeps a view name even when the id is not in the tree', () => {
    const filter = collectionFilterFor({
      selectedId: 'missing',
      targetId: null,
      collections: TREE,
      members,
    });

    expect(filter.collectionId).toBe('missing');
    expect(filter.collectionName).toBeNull();
    expect(sorted(filter.sourceIds)).toEqual([]);
    expect(filter.targetId).toBeNull();
  });
});

describe('membershipIntent', () => {
  it.each([
    { label: 'a member', memberIds: new Set(['paper-1']), sourceId: 'paper-1', expected: 'remove' },
    { label: 'a stranger', memberIds: new Set(['paper-1']), sourceId: 'paper-2', expected: 'add' },
    {
      label: 'an empty collection',
      memberIds: new Set<string>(),
      sourceId: 'paper-1',
      expected: 'add',
    },
  ] as const)('toggles $label', ({ memberIds, sourceId, expected }) => {
    expect(membershipIntent(memberIds, sourceId)).toBe(expected);
  });
});

describe('membershipNotice', () => {
  it.each([
    {
      label: 'a first add',
      intent: 'add' as const,
      before: 1,
      after: 2,
      expected: 'Added to "Chapter 2".',
    },
    {
      // The service dedupes a repeated add, so the count stays put.
      label: 'an add already in the collection',
      intent: 'add' as const,
      before: 2,
      after: 2,
      expected: 'Already in "Chapter 2".',
    },
    {
      label: 'a remove',
      intent: 'remove' as const,
      before: 2,
      after: 1,
      expected: 'Removed from "Chapter 2".',
    },
  ])('describes $label', ({ intent, before, after, expected }) => {
    expect(membershipNotice(intent, 'Chapter 2', before, after)).toBe(expected);
  });
});
