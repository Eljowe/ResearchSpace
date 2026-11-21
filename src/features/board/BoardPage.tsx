import { useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { ResetIcon } from '../../components/Icons';

interface BoardCard {
  id: string;
  kicker: string;
  title: string;
  body: string;
  foot: string;
  tone: 'accent' | 'success' | 'warning';
  x: number;
  y: number;
}

const CARD_WIDTH = 238;
const CARD_HEIGHT = 150;
const MARGIN = 8;

const INITIAL_CARDS: BoardCard[] = [
  {
    id: 'card-1',
    kicker: 'Thesis',
    title: 'Routing is only cheap when it stays balanced',
    body: 'Sparse routing lowers FLOPs per token, but only if the auxiliary loss keeps expert utilisation in a narrow band.',
    foot: 'Okafor et al. 2024 · src-001',
    tone: 'accent',
    x: 72,
    y: 64,
  },
  {
    id: 'card-2',
    kicker: 'Evidence',
    title: '38% fewer FLOPs at matched loss',
    body: 'The result holds for three model sizes; the gain is largest in the mid-sized regime where routing entropy stays high.',
    foot: '§3 Results · p. 7',
    tone: 'success',
    x: 352,
    y: 132,
  },
  {
    id: 'card-3',
    kicker: 'Open question',
    title: 'Does the inference story match training?',
    body: 'The paper measures training FLOPs per token only. Serving cost depends on expert placement and batching.',
    foot: 'Follow-up · notes',
    tone: 'warning',
    x: 196,
    y: 316,
  },
];

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

interface DragState {
  id: string;
  pointerId: number;
  offsetX: number;
  offsetY: number;
}

export default function Board() {
  const [cards, setCards] = useState<BoardCard[]>(INITIAL_CARDS);
  const [dragging, setDragging] = useState<string | null>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>, card: BoardCard): void => {
    const cardRect = event.currentTarget.getBoundingClientRect();
    dragRef.current = {
      id: card.id,
      pointerId: event.pointerId,
      offsetX: event.clientX - cardRect.left,
      offsetY: event.clientY - cardRect.top,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(card.id);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    const canvas = canvasRef.current;
    if (drag === null || canvas === null || drag.pointerId !== event.pointerId) return;

    const bounds = canvas.getBoundingClientRect();
    const x = clamp(
      event.clientX - bounds.left - drag.offsetX,
      MARGIN,
      bounds.width - CARD_WIDTH - MARGIN,
    );
    const y = clamp(
      event.clientY - bounds.top - drag.offsetY,
      MARGIN,
      bounds.height - CARD_HEIGHT - MARGIN,
    );

    setCards((current) => current.map((card) => (card.id === drag.id ? { ...card, x, y } : card)));
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    if (drag !== null && event.currentTarget.hasPointerCapture(drag.pointerId)) {
      event.currentTarget.releasePointerCapture(drag.pointerId);
    }
    dragRef.current = null;
    setDragging(null);
  };

  return (
    <div className="board">
      <div className="page__head">
        <div className="page__head-main">
          <p className="eyebrow">Board</p>
          <h1 className="page__title">Spatial canvas</h1>
          <p className="page__sub">
            Three seed cards · drag them with the pointer · positions are in memory only
          </p>
        </div>
        <div className="page__actions">
          <button type="button" className="btn" onClick={() => setCards(INITIAL_CARDS)}>
            <ResetIcon size={14} />
            Reset layout
          </button>
        </div>
      </div>

      <div className="board__canvas" ref={canvasRef} aria-label="Board canvas">
        <div className="board__note">
          <span className="status status--reading" style={{ height: 18 }}>
            stub
          </span>
          Pan, zoom and edges arrive with the canvas engine
        </div>

        {cards.map((card) => (
          <div
            key={card.id}
            className={dragging === card.id ? 'board-card board-card--dragging' : 'board-card'}
            style={{ left: card.x, top: card.y, width: CARD_WIDTH }}
            data-tone={card.tone}
            onPointerDown={(event) => handlePointerDown(event, card)}
            onPointerMove={handlePointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            role="group"
            aria-label={`${card.kicker}: ${card.title}`}
          >
            <div className="board-card__kicker">
              <span className="board-card__dot" aria-hidden="true" />
              {card.kicker}
            </div>
            <div className="board-card__title">{card.title}</div>
            <p className="board-card__body">{card.body}</p>
            <div className="board-card__foot">{card.foot}</div>
          </div>
        ))}
      </div>
    </div>
  );
}
