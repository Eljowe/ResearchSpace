import type { NodeProps } from '@xyflow/react';
import { StatusChip } from '../../components/StatusChip';
import { nodeAriaLabel, useBoardActions, type BoardFlowNode } from './boardUi';
import { NodeCard } from './NodeCard';

/** A paper on the board: title, short authors and reading status. */
export function PaperNode({ data }: NodeProps<BoardFlowNode>) {
  const actions = useBoardActions();
  const { node, title, meta, status, placeholder } = data;

  return (
    <NodeCard
      node={node}
      variant="paper"
      label={nodeAriaLabel('paper', title)}
      title={title}
      placeholder={placeholder}
      activate={() => actions.open(node)}
    >
      <span className="board-node__kicker">
        <span className="board-node__dot" aria-hidden="true" />
        Paper
        {placeholder ? <span className="board-node__flag">Missing</span> : null}
      </span>
      <span className="board-node__title">{title}</span>
      <span className="board-node__meta">{placeholder ? 'No longer in the library' : meta}</span>
      <span className="board-node__foot">
        {status !== null ? (
          <StatusChip status={status} />
        ) : (
          <span className="status status--archived">
            <span className="status__dot" aria-hidden="true" />
            Unavailable
          </span>
        )}
        <button
          type="button"
          className="board-node__open nodrag nopan"
          aria-label={`Open ${title}`}
          title={placeholder ? 'This paper is no longer in the library.' : undefined}
          disabled={placeholder}
          onClick={(event) => {
            event.stopPropagation();
            actions.open(node);
          }}
          onKeyDown={(event) => {
            event.stopPropagation();
          }}
        >
          Open
        </button>
      </span>
    </NodeCard>
  );
}
