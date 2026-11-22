import { describe, expect, it } from 'vitest';
import { removeConfirmPrompt } from '../../../src/features/board/NodeCard';

describe('removeConfirmPrompt', () => {
  it('asks before removing an ordinary card', () => {
    expect(removeConfirmPrompt('paper')).toBe('Remove this card?');
    expect(removeConfirmPrompt('note')).toBe('Remove this card?');
    expect(removeConfirmPrompt('text')).toBe('Remove this card?');
  });

  it('promises a group keeps its cards on the board', () => {
    expect(removeConfirmPrompt('group')).toBe('Remove this group? Its cards stay on the board.');
  });
});
