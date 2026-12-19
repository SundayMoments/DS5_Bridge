/** Windows' Run-at-login entry passes this so a login start stays in the tray. */
export const START_IN_TRAY_ARG = '--start-in-tray';

/**
 * Whether this launch opens no window. Start Hidden covers launches Windows
 * never makes, such as a Steam (or other) shell that skips Run-at-login (#176).
 */
export function shouldStartInTray(argv: readonly string[], startHiddenEnabled: boolean): boolean {
  return startHiddenEnabled || argv.includes(START_IN_TRAY_ARG);
}

/**
 * Whether launching the app again while it runs shows the window. Start
 * Hidden does not apply: launching again is how someone with no tray or
 * taskbar reaches the window. Only a duplicate login start stays hidden.
 */
export function shouldShowWindowForSecondInstance(argv: readonly string[]): boolean {
  return !argv.includes(START_IN_TRAY_ARG);
}
