import { describe, expect, it } from 'vitest';
import {
  APP_ZOOM_DEFAULT,
  APP_ZOOM_MAX,
  APP_ZOOM_MIN,
  clampAppZoom,
  formatAppZoom,
  parseAppZoom,
  stepAppZoom,
  zoomActionForKey,
} from '../../../src/lib/layout/appZoom';

describe('clampAppZoom', () => {
  it.each([
    { input: 1, expected: 1 },
    { input: 0.7, expected: APP_ZOOM_MIN },
    { input: 1.5, expected: APP_ZOOM_MAX },
    { input: 0.2, expected: APP_ZOOM_MIN },
    { input: 3.0, expected: APP_ZOOM_MAX },
    { input: 1.1 + 0.1, expected: 1.2 },
    { input: Number.NaN, expected: APP_ZOOM_DEFAULT },
    { input: Number.POSITIVE_INFINITY, expected: APP_ZOOM_DEFAULT },
    { input: Number.NEGATIVE_INFINITY, expected: APP_ZOOM_DEFAULT },
  ])('clamps $input to $expected', ({ input, expected }) => {
    expect(clampAppZoom(input)).toBe(expected);
  });
});

describe('parseAppZoom', () => {
  it.each([
    { raw: null, expected: APP_ZOOM_DEFAULT },
    { raw: undefined, expected: APP_ZOOM_DEFAULT },
    { raw: '', expected: APP_ZOOM_DEFAULT },
    { raw: '   ', expected: APP_ZOOM_DEFAULT },
    { raw: 'not-a-number', expected: APP_ZOOM_DEFAULT },
    { raw: '0', expected: APP_ZOOM_DEFAULT },
    { raw: '-1', expected: APP_ZOOM_DEFAULT },
    { raw: '1.2', expected: 1.2 },
    { raw: ' 0.8 ', expected: 0.8 },
    { raw: '0.3', expected: APP_ZOOM_MIN },
    { raw: '2.5', expected: APP_ZOOM_MAX },
  ])('parses $raw as $expected', ({ raw, expected }) => {
    expect(parseAppZoom(raw)).toBe(expected);
  });
});

describe('stepAppZoom', () => {
  it('steps cleanly across the full range without float drift', () => {
    let zoom = APP_ZOOM_MIN;
    const seen = [zoom];
    for (let i = 0; i < 10; i += 1) {
      zoom = stepAppZoom(zoom, 'in');
      seen.push(zoom);
    }
    expect(seen).toEqual([0.7, 0.8, 0.9, 1, 1.1, 1.2, 1.3, 1.4, 1.5, 1.5, 1.5]);

    for (let i = 0; i < 10; i += 1) {
      zoom = stepAppZoom(zoom, 'out');
    }
    expect(zoom).toBe(APP_ZOOM_MIN);
  });
});

describe('formatAppZoom', () => {
  it.each([
    { zoom: 0.7, expected: '70%' },
    { zoom: 1, expected: '100%' },
    { zoom: 1.1, expected: '110%' },
    { zoom: 1.5, expected: '150%' },
    { zoom: 2.2, expected: '150%' },
  ])('formats $zoom as $expected', ({ zoom, expected }) => {
    expect(formatAppZoom(zoom)).toBe(expected);
  });
});

describe('zoomActionForKey', () => {
  it.each([
    { key: '+', ctrlKey: true, metaKey: false, altKey: false, expected: 'in' },
    { key: '=', ctrlKey: true, metaKey: false, altKey: false, expected: 'in' },
    { key: '+', ctrlKey: false, metaKey: true, altKey: false, expected: 'in' },
    { key: '-', ctrlKey: true, metaKey: false, altKey: false, expected: 'out' },
    { key: '_', ctrlKey: true, metaKey: false, altKey: false, expected: 'out' },
    { key: '0', ctrlKey: true, metaKey: false, altKey: false, expected: 'reset' },
    { key: '0', ctrlKey: false, metaKey: true, altKey: false, expected: 'reset' },
    { key: '0', ctrlKey: false, metaKey: false, altKey: false, expected: null },
    { key: '+', ctrlKey: false, metaKey: false, altKey: false, expected: null },
    { key: '-', ctrlKey: false, metaKey: false, altKey: false, expected: null },
    { key: '+', ctrlKey: true, metaKey: false, altKey: true, expected: null },
    { key: 'k', ctrlKey: true, metaKey: false, altKey: false, expected: null },
  ])(
    'maps key=$key ctrl=$ctrlKey meta=$metaKey alt=$altKey -> $expected',
    ({ expected, ...event }) => {
      expect(zoomActionForKey(event)).toBe(expected);
    },
  );
});
