import { describe, expect, it } from 'vitest';
import { START_IN_TRAY_ARG, shouldShowWindowForSecondInstance, shouldStartInTray } from './launch-visibility';

const EXE = 'C:\\Program Files\\DS5 Bridge\\DS5 Bridge.exe';

describe('launch visibility', () => {
  it('opens the window on a normal launch with Start Hidden off', () => {
    expect(shouldStartInTray([EXE], false)).toBe(false);
  });

  it('keeps a Windows login start in the tray whatever Start Hidden says', () => {
    expect(shouldStartInTray([EXE, START_IN_TRAY_ARG], false)).toBe(true);
    expect(shouldStartInTray([EXE, START_IN_TRAY_ARG], true)).toBe(true);
  });

  it('keeps every launch in the tray with Start Hidden on (#176)', () => {
    expect(shouldStartInTray([EXE], true)).toBe(true);
    expect(shouldStartInTray([], true)).toBe(true);
  });

  it('shows the window when the app is launched again, even with Start Hidden on', () => {
    // The first launch stays hidden; launching again is how someone without a
    // tray or taskbar reaches the window, so the setting is not consulted.
    expect(shouldStartInTray([EXE], true)).toBe(true);
    expect(shouldShowWindowForSecondInstance([EXE])).toBe(true);
    expect(shouldShowWindowForSecondInstance([EXE, '--allow-file-access-from-files'])).toBe(true);
  });

  it('leaves the window hidden when a duplicate login start reaches the running app', () => {
    expect(shouldShowWindowForSecondInstance([EXE, START_IN_TRAY_ARG])).toBe(false);
  });
});
