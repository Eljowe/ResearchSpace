/**
 * Opening a node's source (TASKS M4-06): pending board writes are flushed
 * before leaving so a drag that happened in the last 250 ms is not lost.
 */

import { useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import type { BoardNode } from '../../lib/db/types';

export function useOpenNode(flush: () => void): (node: BoardNode) => void {
  const navigate = useNavigate();

  return useCallback(
    (node: BoardNode): void => {
      flush();
      if (node.kind === 'note') {
        navigate('/notes');
        return;
      }
      if (node.kind === 'paper' && node.refId !== null) {
        navigate(`/reader/${encodeURIComponent(node.refId)}`);
      }
    },
    [flush, navigate],
  );
}
