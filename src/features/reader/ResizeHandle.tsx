import { useRef, type KeyboardEvent, type PointerEvent } from 'react';

export interface ResizeHandleProps {
  value: number;
  min: number;
  max: number;
  /** Accessible name, e.g. "Resize section rail". */
  label: string;
  /**
   * Which pane a vertical handle resizes. `'right'` (the default) grows a pane
   * on the left as the pointer moves right; `'left'` grows a pane on the right
   * as the pointer moves left. Ignored for a horizontal handle.
   */
  direction?: 'right' | 'left';
  /**
   * `'vertical'` (the default) separates two columns and follows pointer X.
   * `'horizontal'` separates two stacked panes and follows pointer Y: the value
   * is the height of the pane BELOW the handle, so moving the handle up grows
   * that pane (value increases) and moving it down shrinks it (value decreases).
   * ArrowUp therefore increases the value by 16 px and ArrowDown decreases it.
   */
  orientation?: 'vertical' | 'horizontal';
  onChange: (value: number) => void;
  onCommit: (value: number) => void;
  className?: string;
}

const KEYBOARD_STEP = 16;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * Separator that resizes the pane beside it.
 *
 * Pointer drag updates continuously; the commit callback fires once on release
 * so storage is not written on every pixel. Arrow keys move 16 px, Home/End jump
 * to the value's limits. A horizontal handle's value is the lower pane's height,
 * so dragging or stepping down shrinks it and dragging or stepping up grows it.
 * The separator is focusable and labelled for screen readers, and carries a
 * matching `title` so a mouse user sees the drag hint too.
 */
export function ResizeHandle({
  value,
  min,
  max,
  label,
  direction = 'right',
  orientation = 'vertical',
  onChange,
  onCommit,
  className,
}: ResizeHandleProps) {
  const startPosition = useRef(0);
  const startValue = useRef(value);
  const latest = useRef(value);

  const horizontal = orientation === 'horizontal';

  /** Drag distance in the value's own sense: positive grows the pane. */
  const dragDelta = (event: PointerEvent<HTMLDivElement>, start: number): number => {
    // A horizontal handle's value is the height of the pane BELOW it, so the
    // pane grows when the handle moves up and shrinks when it moves down.
    if (horizontal) return start - event.clientY;
    return direction === 'left' ? start - event.clientX : event.clientX - start;
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    startPosition.current = horizontal ? event.clientY : event.clientX;
    startValue.current = value;
    latest.current = value;
    event.preventDefault();
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const next = clamp(startValue.current + dragDelta(event, startPosition.current), min, max);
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

    if (event.key === 'Home') next = min;
    else if (event.key === 'End') next = max;
    else if (horizontal) {
      // Down shortens the pane below the handle, up grows it: the boundary
      // follows the pointer, and Home/End stay the value's min and max.
      if (event.key === 'ArrowDown') next = value - KEYBOARD_STEP;
      else if (event.key === 'ArrowUp') next = value + KEYBOARD_STEP;
    } else if (event.key === 'ArrowLeft') {
      // Vertical arrows follow the same sense as the drag: a `'left'` pane
      // grows with ArrowLeft and shrinks with ArrowRight.
      next = direction === 'left' ? value + KEYBOARD_STEP : value - KEYBOARD_STEP;
    } else if (event.key === 'ArrowRight') {
      next = direction === 'left' ? value - KEYBOARD_STEP : value + KEYBOARD_STEP;
    }

    if (next === null) return;
    event.preventDefault();
    const clamped = clamp(next, min, max);
    onChange(clamped);
    onCommit(clamped);
  };

  return (
    <div
      role="separator"
      aria-orientation={horizontal ? 'horizontal' : 'vertical'}
      aria-label={label}
      title={`${label} — drag to resize`}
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
