import { useRef, type KeyboardEvent, type PointerEvent } from 'react';

export interface ResizeHandleProps {
  value: number;
  min: number;
  max: number;
  /** Accessible name, e.g. "Resize section rail". */
  label: string;
  /**
   * Which pane the handle resizes. `'right'` (the default) grows a pane on the
   * left as the pointer moves right; `'left'` grows a pane on the right as the
   * pointer moves left.
   */
  direction?: 'right' | 'left';
  onChange: (value: number) => void;
  onCommit: (value: number) => void;
  className?: string;
}

const KEYBOARD_STEP = 16;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * Vertical separator that resizes the pane beside it.
 *
 * Pointer drag updates continuously; the commit callback fires once on release
 * so storage is not written on every pixel. Arrow keys move 16 px, Home/End jump
 * to the limits. The separator is focusable and labelled for screen readers.
 */
export function ResizeHandle({
  value,
  min,
  max,
  label,
  direction = 'right',
  onChange,
  onCommit,
  className,
}: ResizeHandleProps) {
  const startX = useRef(0);
  const startValue = useRef(value);
  const latest = useRef(value);

  /** Drag distance in the pane's own sense: positive grows the pane. */
  const dragDelta = (event: PointerEvent<HTMLDivElement>, start: number): number =>
    direction === 'left' ? start - event.clientX : event.clientX - start;

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    startX.current = event.clientX;
    startValue.current = value;
    latest.current = value;
    event.preventDefault();
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const next = clamp(startValue.current + dragDelta(event, startX.current), min, max);
    latest.current = next;
    onChange(next);
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>): void => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    event.currentTarget.releasePointerCapture(event.pointerId);
    onCommit(latest.current);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    let next: number | null = null;

    // Arrow keys follow the same sense as the drag: a `'left'` pane grows with
    // ArrowLeft and shrinks with ArrowRight.
    if (event.key === 'ArrowLeft') {
      next = direction === 'left' ? value + KEYBOARD_STEP : value - KEYBOARD_STEP;
    } else if (event.key === 'ArrowRight') {
      next = direction === 'left' ? value - KEYBOARD_STEP : value + KEYBOARD_STEP;
    } else if (event.key === 'Home') next = min;
    else if (event.key === 'End') next = max;

    if (next === null) return;
    event.preventDefault();
    const clamped = clamp(next, min, max);
    onChange(clamped);
    onCommit(clamped);
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      className={className === undefined ? 'resize-handle' : `resize-handle ${className}`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onKeyDown={handleKeyDown}
    >
      <span className="resize-handle__grip" aria-hidden="true" />
    </div>
  );
}
