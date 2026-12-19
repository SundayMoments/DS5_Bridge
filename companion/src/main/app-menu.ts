import type { MenuItemConstructorOptions } from 'electron';

/**
 * The macOS menu bar. Windows and Linux have none: the window draws its own
 * controls. Without it macOS would have no Quit, and Cmd+C, Cmd+V and the
 * other edit shortcuts would do nothing in text fields.
 */
export function macAppMenuTemplate(appName: string): MenuItemConstructorOptions[] {
  return [
    {
      label: appName,
      submenu: [
        { role: 'about', label: `About ${appName}` },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide', label: `Hide ${appName}` },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit', label: `Quit ${appName}` }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' }
      ]
    },
    {
      // Close follows the window's close button: hide to the menu bar, or quit if chosen.
      role: 'windowMenu'
    }
  ];
}
