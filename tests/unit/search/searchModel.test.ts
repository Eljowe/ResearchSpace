import { describe, expect, it } from 'vitest';
import { searchHitPath } from '../../../src/features/search/searchModel';

describe('searchHitPath', () => {
  it('opens a paper in the reader', () => {
    expect(searchHitPath({ kind: 'source', id: 'src-001' })).toBe('/reader/src-001');
  });

  it('opens a note through the notes screen note parameter', () => {
    expect(searchHitPath({ kind: 'note', id: 'note-001' })).toBe('/notes?note=note-001');
  });

  it('encodes an id that would change the route or query', () => {
    expect(searchHitPath({ kind: 'source', id: 'src 1/2' })).toBe('/reader/src%201%2F2');
    expect(searchHitPath({ kind: 'note', id: 'note&1' })).toBe('/notes?note=note%261');
  });
});
