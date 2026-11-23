import { useState } from 'react';
import type { NodeProps } from '@xyflow/react';
import { StatusChip } from '../../components/StatusChip';
import { nodeAriaLabel, useBoardActions, type BoardFlowNode } from './boardUi';
import { NodeCard, NodeRename } from './NodeCard';

/**
 * A paper on the board: title, a two-line summary of the abstract, first author
 * and year, the origin line (previous title after a rename, else URL or DOI)
 * and the reading status. `Rename` swaps the title for an inline field.
 */
export function PaperNode({ data }: NodeProps<BoardFlowNode>) {
  const actions = useBoardActions();
  const { node, title, summary, origin, meta, status, placeholder, parentTitle } = data;
  const [renaming, setRenaming] = useState(false);

  return (
    <NodeCard
      node={node}
      variant="paper"
      label={nodeAriaLabel('paper', title)}
      title={title}
      placeholder={placeholder}
      parentGroup={parentTitle}
      activate={() => actions.open(node)}
    >
      <span className="board-node__kicker">
        <span className="board-node__dot" aria-hidden="true" />
        Paper
        {placeholder ? <span className="board-node__flag">Missing</span> : null}
      </span>
      {renaming ? (
        <NodeRename
          value={node.title ?? ''}
          placeholder={title}
          label={`Rename ${title}`}
          onCommit={(next) => {
            setRenaming(false);
            actions.setTitle(node.id, next);
          }}
          onCancel={() => setRenaming(false)}
        />
      ) : (
        <span className="board-node__title">{title}</span>
      )}
      {summary.length > 0 ? <span className="board-node__summary">{summary}</span> : null}
      <span className="board-node__meta">{placeholder ? 'No longer in the library' : meta}</span>
      {origin.length > 0 ? <span className="board-node__origin">{origin}</span> : null}
      <span className="board-node__foot">
        {status !== null ? (
          <StatusChip status={status} />
        ) : (
          <span className="status status--archived">
            <span className="status__dot" aria-hidden="true" />
            Unavailable
          </span>
        )}
        <span className="board-node__actions">
          {renaming ? null : (
            <button
              type="button"
              className="board-node__rename-trigger nodrag nopan"
              aria-label={`Rename ${title}`}
              onClick={(event) => {
                event.stopPropagation();
                setRenaming(true);
              }}
              onKeyDown={(event) => {
                event.stopPropagation();
              }}
            >
              Rename
            </button>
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
      </span>
    </NodeCard>
  );
}
