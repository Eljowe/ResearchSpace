/**
 * The brief's summary/claims split, shared by the real brief pane and the
 * offline stub so the two boundaries cannot drift (`briefHeadSplit.ts`).
 *
 * The stored height is the user's choice, and its absence means "natural": no
 * variable is set and the head takes the height its content needs. Once a
 * height is stored it is clamped on every render against the measured pane, so
 * a shrinking window reduces the head without overwriting the choice. The
 * component only renders the separator; this hook owns the number.
 *
 * A resize observer watches the pane's own height and its direct `.brief__head`
 * offset, because both feed the clamp and the natural rest height. A hidden
 * pane reports 0 and the model keeps the stored height until it is measured.
 */

import { useCallback, useLayoutEffect, useState, type CSSProperties, type RefObject } from 'react';
import {
  briefHeadRange,
  clampBriefHeadHeight,
  readBriefHeadSplit,
  writeBriefHeadSplit,
} from './briefHeadSplit';

export interface BriefHeadSplit {
  /** True when a ready brief is shown, so the separator can be offered. */
  enabled: boolean;
  /** The height the separator reports and steps from. */
  value: number;
  min: number;
  max: number;
  /** The custom property, or `{}` while the head keeps its natural height. */
  style: CSSProperties;
  onChange: (value: number) => void;
  onCommit: (value: number) => void;
}

/**
 * @param paneRef the brief pane element; its direct `.brief__head` is measured
 * @param enabled whether a ready brief is on screen
 * @param restHeight the head height to report before anything is measured
 */
export function useBriefHeadSplit(
  paneRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  restHeight: number,
): BriefHeadSplit {
  const [stored, setStored] = useState<number | null>(readBriefHeadSplit);
  const [paneHeight, setPaneHeight] = useState(0);
  const [measuredHead, setMeasuredHead] = useState(0);

  useLayoutEffect(() => {
    const element = paneRef.current;
    if (element === null) return undefined;

    const measure = (): void => {
      setPaneHeight(element.clientHeight);
      const head = element.querySelector<HTMLElement>(':scope > .brief__head');
      setMeasuredHead(head?.offsetHeight ?? 0);
    };
    measure();

    const observer = new ResizeObserver(measure);
    observer.observe(element);
    const head = element.querySelector<HTMLElement>(':scope > .brief__head');
    if (head !== null) observer.observe(head);
    return () => observer.disconnect();
  }, [paneRef]);

  const range = briefHeadRange(paneHeight);
  const natural = measuredHead > 0 ? measuredHead : restHeight;
  /** Null while the head is natural: nothing is applied until the user drags. */
  const clamped = stored === null ? null : clampBriefHeadHeight(stored, paneHeight);
  const value = clamped ?? natural;

  // A CSS custom property is not part of `CSSProperties`; the value is a
  // template-built px length, so the cast cannot smuggle anything else.
  const style: CSSProperties =
    enabled && clamped !== null ? ({ '--brief-head-height': `${clamped}px` } as CSSProperties) : {};

  const onChange = useCallback((next: number) => setStored(next), []);
  const onCommit = useCallback((next: number) => {
    setStored(next);
    writeBriefHeadSplit(next);
  }, []);

  return {
    enabled,
    value,
    min: range.min,
    max: range.max,
    style,
    onChange,
    onCommit,
  };
}
