export interface WindowPosition {
  x: number;
  y: number;
}

export interface WindowSize {
  width: number;
  height: number;
}

export interface WindowArea extends WindowPosition, WindowSize {}

const INT32_MIN = -(2 ** 31);
const INT32_MAX = 2 ** 31 - 1;

/**
 * Electron's setPosition, setSize and setMinimumSize/setMaximumSize take
 * int32 arguments and throw "conversion failure" in the main process for
 * anything else: NaN, Infinity, fractions and -0, which Math.round(-0.5)
 * returns (#177).
 */
export function toWindowCoordinate(value: number, fallback = 0): number {
  const finite = Number.isFinite(value) ? value : Number.isFinite(fallback) ? fallback : 0;
  const rounded = Math.min(INT32_MAX, Math.max(INT32_MIN, Math.round(finite)));
  return rounded === 0 ? 0 : rounded;
}

/**
 * Centers a window in the work area. Under fractional Windows scaling a
 * window fitted to the work area can read back a pixel larger than it, so
 * the result is clamped like clampWindowToWorkArea.
 */
export function centerWindowInWorkArea(size: WindowSize, workArea: WindowArea): WindowPosition {
  return clampWindowToWorkArea({
    x: workArea.x + (workArea.width - size.width) / 2,
    y: workArea.y + (workArea.height - size.height) / 2
  }, size, workArea);
}

/**
 * Keeps a window's top-left corner where the whole window stays inside the
 * work area. A window larger than the area is pinned to its origin, so the
 * window bar (its only drag handle) is never above or left of the screen.
 */
export function clampWindowToWorkArea(position: WindowPosition, size: WindowSize, workArea: WindowArea): WindowPosition {
  return {
    x: clampAxis(position.x, size.width, workArea.x, workArea.width),
    y: clampAxis(position.y, size.height, workArea.y, workArea.height)
  };
}

function clampAxis(start: number, length: number, areaStart: number, areaLength: number): number {
  const first = toWindowCoordinate(areaStart);
  const room = finiteOrZero(areaLength) - finiteOrZero(length);
  const last = first + Math.max(0, Math.floor(room));
  return toWindowCoordinate(Math.min(Math.max(toWindowCoordinate(start, first), first), last));
}

function finiteOrZero(value: number): number {
  return Number.isFinite(value) ? value : 0;
}
