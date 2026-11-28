import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { NodeProps } from '@xyflow/react';
import { registerPendingSave } from '../../services/pendingSaves';
import { nodeAriaLabel, useBoardActions, type BoardFlowNode } from './boardUi';
import { NodeCard } from './NodeCard';

/** Debounce before text typed in a card is written to the board layout. */
export const TEXT_NODE_COMMIT_MS = 500;

/** A free-text card; the textarea is the node's focus stop (`.nodrag`). */
export function TextNode({ data }: NodeProps<BoardFlowNode>) {
  const actions = useBoardActions();
  const { node, title, parentTitle } = data;
  const [value, setValue] = useState(node.body ?? '');

  const valueRef = useRef(value);
  valueRef.current = value;
  const nodeRef = useRef(node);
  nodeRef.current = node;
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const timerRef = useRef<number | null>(null);

  const cancelTimer = (): void => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  /** Writes the text now; a text equal to the stored one is not rewritten. */
  const commitNow = (): void => {
    cancelTimer();
    const latest = valueRef.current;
    if ((nodeRef.current.body ?? '') === latest) return;
    actionsRef.current.setBody(nodeRef.current.id, latest);
  };
  const commitRef = useRef(commitNow);
  commitRef.current = commitNow;

  const scheduleCommit = (): void => {
    cancelTimer();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      commitRef.current();
    }, TEXT_NODE_COMMIT_MS);
  };

  useEffect(() => {
    setValue(node.body ?? '');
    valueRef.current = node.body ?? '';
  }, [node.body]);

  // Leaving the board flushes the text, and so does closing the window: the
  // board layout is registered after this card, so its own flush runs last and
  // writes the text in the same close pass.
  useEffect(
    () => registerPendingSave({ label: `board:text:${node.id}`, flush: () => commitRef.current() }),
    [node.id],
  );
  useEffect(
    () => () => {
      commitRef.current();
    },
    [],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Escape') {
      cancelTimer();
      setValue(node.body ?? '');
      valueRef.current = node.body ?? '';
      event.currentTarget.blur();
    }
  };

  return (
    <NodeCard
      node={node}
      variant="text"
      label={nodeAriaLabel('text', title)}
      title={title}
      parentGroup={parentTitle}
      selfFocusing
    >
      <span className="board-node__kicker">
        <span className="board-node__dot" aria-hidden="true" />
        Text
      </span>
      <textarea
        className="board-text__input nodrag nowheel"
        aria-label={nodeAriaLabel('text', title)}
        placeholder="Write a thought…"
        value={value}
        onChange={(event) => {
          const next = event.target.value;
          setValue(next);
          valueRef.current = next;
          scheduleCommit();
        }}
        onBlur={commitNow}
        onKeyDown={handleKeyDown}
        rows={3}
      />
    </NodeCard>
  );
}
