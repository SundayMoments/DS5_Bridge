import { describe, expect, it } from 'vitest';
import { macAppMenuTemplate } from './app-menu';

describe('macOS app menu', () => {
  it('offers Quit and the edit shortcuts, named for the app', () => {
    const [appMenu, editMenu, windowMenu] = macAppMenuTemplate('DS5 Bridge');
    const appItems = appMenu?.submenu as Array<{ role?: string; label?: string }>;
    expect(appMenu?.label).toBe('DS5 Bridge');
    expect(appItems.find((item) => item.role === 'quit')?.label).toBe('Quit DS5 Bridge');
    expect(appItems.find((item) => item.role === 'about')?.label).toBe('About DS5 Bridge');
    expect((editMenu?.submenu as Array<{ role?: string }>).map((item) => item.role).filter(Boolean))
      .toEqual(['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']);
    expect(windowMenu?.role).toBe('windowMenu');
  });
});
