import { describe, expect, it } from 'vitest';
import {
  centerWindowInWorkArea,
  clampWindowToWorkArea,
  toWindowCoordinate,
  type WindowArea,
  type WindowPosition
} from './main-window-placement';

/** What Electron's int32 conversion accepts; anything else throws in the main process. */
function isElectronInt(value: number): boolean {
  return Number.isInteger(value) && !Object.is(value, -0) && value >= -(2 ** 31) && value < 2 ** 31;
}

function expectElectronPosition(position: WindowPosition): void {
  expect(isElectronInt(position.x), `x ${Object.is(position.x, -0) ? '-0' : position.x}`).toBe(true);
  expect(isElectronInt(position.y), `y ${Object.is(position.y, -0) ? '-0' : position.y}`).toBe(true);
}

describe('main window placement', () => {
  it('turns any number into an int Electron accepts', () => {
    expect(Object.is(toWindowCoordinate(-0), 0)).toBe(true);
    expect(Object.is(toWindowCoordinate(-0.5), 0)).toBe(true);
    expect(Object.is(toWindowCoordinate(-0.4), 0)).toBe(true);
    expect(toWindowCoordinate(12.5)).toBe(13);
    expect(toWindowCoordinate(-7)).toBe(-7);
    expect(toWindowCoordinate(Number.NaN)).toBe(0);
    expect(toWindowCoordinate(Number.NaN, 40)).toBe(40);
    expect(toWindowCoordinate(Number.POSITIVE_INFINITY, Number.NaN)).toBe(0);
    expect(toWindowCoordinate(2 ** 40)).toBe(2 ** 31 - 1);
    expect(toWindowCoordinate(-(2 ** 40))).toBe(-(2 ** 31));
  });

  it('centers a window that fits the work area', () => {
    expect(centerWindowInWorkArea({ width: 1400, height: 788 }, { x: 0, y: 0, width: 1920, height: 1032 }))
      .toEqual({ x: 260, y: 122 });
    expect(centerWindowInWorkArea({ width: 1401, height: 789 }, { x: 0, y: 48, width: 1920, height: 1032 }))
      .toEqual({ x: 260, y: 170 });
  });

  // #177: at 125-175% Windows scaling a window fitted to the work-area height
  // reads back one pixel taller, and Math.round(-0.5) gave setPosition a -0.
  it('places a window a pixel taller than the work area at its top, not at -0', () => {
    const position = centerWindowInWorkArea({ width: 1223, height: 673 }, { x: 0, y: 0, width: 1280, height: 672 });
    expect(position).toEqual({ x: 29, y: 0 });
    expectElectronPosition(position);
  });

  it('pins a window larger than the work area to its origin', () => {
    expect(centerWindowInWorkArea({ width: 2000, height: 1200 }, { x: 0, y: 40, width: 1920, height: 1040 }))
      .toEqual({ x: 0, y: 40 });
    expect(centerWindowInWorkArea({ width: 1400, height: 800 }, { x: -1366, y: -1, width: 1366, height: 728 }))
      .toEqual({ x: -1366, y: -1 });
  });

  it('keeps a window inside the work area when recentering around its old center', () => {
    const workArea: WindowArea = { x: 1920, y: 0, width: 2560, height: 1400 };
    const size = { width: 1400, height: 788 };
    expect(clampWindowToWorkArea({ x: 1500.5, y: -20.5 }, size, workArea)).toEqual({ x: 1920, y: 0 });
    expect(clampWindowToWorkArea({ x: 4000, y: 900 }, size, workArea)).toEqual({ x: 3080, y: 612 });
    expect(clampWindowToWorkArea({ x: 2100.5, y: 300.4 }, size, workArea)).toEqual({ x: 2101, y: 300 });
  });

  it('falls back to the work-area origin for bounds that are not finite', () => {
    const workArea: WindowArea = { x: 0, y: 0, width: 1920, height: 1032 };
    expect(centerWindowInWorkArea({ width: Number.NaN, height: Number.NaN }, workArea)).toEqual({ x: 0, y: 0 });
    expect(clampWindowToWorkArea({ x: Number.NaN, y: Number.POSITIVE_INFINITY }, { width: 800, height: 600 }, workArea))
      .toEqual({ x: 0, y: 0 });
    const position = centerWindowInWorkArea({ width: 800, height: 600 }, { x: Number.NaN, y: -0, width: Number.NaN, height: 1032 });
    expectElectronPosition(position);
    expect(position).toEqual({ x: 0, y: 216 });
  });

  it('always returns ints inside the work area across sizes and offsets', () => {
    for (const origin of [-1081, -1080, -1, 0, 1, 47, 48]) {
      const workArea: WindowArea = { x: origin, y: origin, width: 1280, height: 672 };
      for (let delta = -3; delta <= 3; delta += 1) {
        const size = { width: 1223 + delta, height: 672 + delta };
        const position = centerWindowInWorkArea(size, workArea);
        expectElectronPosition(position);
        expect(position.y).toBeGreaterThanOrEqual(workArea.y);
        expect(position.x).toBeGreaterThanOrEqual(workArea.x);
        if (size.height <= workArea.height) {
          expect(position.y + size.height).toBeLessThanOrEqual(workArea.y + workArea.height);
        } else {
          expect(position.y).toBe(workArea.y);
        }
      }
    }
  });
});
