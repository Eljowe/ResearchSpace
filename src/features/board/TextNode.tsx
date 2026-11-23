import { useEffect, useState, type KeyboardEvent } from 'react';
import type { NodeProps } from '@xyflow/react';
import { nodeAriaLabel, useBoardActions, type BoardFlowNode } from './boardUi';
import { NodeCard } from './NodeCard';

/** A free-text card; the textarea is the node's focus stop (`.nodrag`). */
export function TextNode({ data }: NodeProps<BoardFlowNode>) {
  const actions = useBoardActions();
  const { node, title, parentTitle } = data;
  const [value, setValue] = useState(node.body ?? '');

  useEffect(() => {
    setValue(node.body ?? '');
  }, [node.body]);

  const commit = (): void => {
    if ((node.body ?? '') !== value) actions.setBody(node.id, value);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Escape') {
      setValue(node.body ?? '');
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
        onChange={(event) => setValue(event.target.value)}
        onBlur={commit}
        onKeyDown={handleKeyDown}
        rows={3}
      />
    </NodeCard>
  );
}
