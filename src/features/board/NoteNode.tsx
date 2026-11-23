import type { NodeProps } from '@xyflow/react';
import { nodeAriaLabel, useBoardActions, type BoardFlowNode } from './boardUi';
import { NodeCard } from './NodeCard';

/** A note on the board: title and the first meaningful line. */
export function NoteNode({ data }: NodeProps<BoardFlowNode>) {
  const actions = useBoardActions();
  const { node, title, meta, placeholder, parentTitle } = data;

  return (
    <NodeCard
      node={node}
      variant="note"
      label={nodeAriaLabel('note', title)}
      title={title}
      placeholder={placeholder}
      parentGroup={parentTitle}
      activate={() => actions.open(node)}
    >
      <span className="board-node__kicker">
        <span className="board-node__dot" aria-hidden="true" />
        Note
        {placeholder ? <span className="board-node__flag">Missing</span> : null}
      </span>
      <span className="board-node__title">{title}</span>
      <span className="board-node__body">{placeholder ? 'No longer in the library' : meta}</span>
      <button
        type="button"
        className="board-node__open nodrag nopan"
        aria-label={`Open ${title}`}
        title={placeholder ? 'This note no longer exists.' : undefined}
        disabled={placeholder}
        onClick={(event) => {
          event.stopPropagation();
          actions.open(node);
        }}
        onKeyDown={(event) => {
          event.stopPropagation();
        }}
      >
        Open note
      </button>
    </NodeCard>
  );
}
