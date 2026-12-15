import { describe, expect, it, vi } from 'vitest';
import {
  LOGIN_ITEM_ID,
  applyLoginItem,
  linuxAutostartEntry,
  loginItemPath,
  macLaunchAgentPlist,
  type LoginItemFiles
} from './login-item';

const command = { executable: '/Applications/DS5 Bridge.app/Contents/MacOS/DS5 Bridge', args: ['--start-in-tray'] };

function memoryFiles(existing: string[] = []) {
  const written = new Map<string, string>();
  const files: LoginItemFiles = {
    existsSync: (file) => existing.includes(file) || written.has(file),
    mkdirSync: vi.fn(),
    writeFileSync: (file, contents) => { written.set(file, contents); },
    rmSync: vi.fn()
  };
  return { files, written };
}

describe('login item', () => {
  it('lives in LaunchAgents on macOS and in XDG autostart on Linux', () => {
    expect(loginItemPath('darwin', { home: '/Users/pat' })).toBe(`/Users/pat/Library/LaunchAgents/${LOGIN_ITEM_ID}.plist`);
    expect(loginItemPath('linux', { home: '/home/pat' })).toBe(`/home/pat/.config/autostart/${LOGIN_ITEM_ID}.desktop`);
    expect(loginItemPath('linux', { home: '/home/pat', configHome: '/xdg' })).toBe(`/xdg/autostart/${LOGIN_ITEM_ID}.desktop`);
    expect(loginItemPath('win32', { home: 'C:\\Users\\pat' })).toBeNull();
  });

  it('starts the app in the tray from a LaunchAgent, escaping its arguments', () => {
    const plist = macLaunchAgentPlist({ executable: '/Apps/A & B.app/Contents/MacOS/A & B', args: ['--start-in-tray'] });
    expect(plist).toContain(`<key>Label</key>\n  <string>${LOGIN_ITEM_ID}</string>`);
    expect(plist).toContain('<string>/Apps/A &amp; B.app/Contents/MacOS/A &amp; B</string>\n    <string>--start-in-tray</string>');
    expect(plist).toContain('<key>RunAtLoad</key>\n  <true/>');
    expect(plist).not.toContain('KeepAlive');
  });

  it('quotes the autostart Exec line as the Desktop Entry Specification asks', () => {
    const entry = linuxAutostartEntry('DS5 Bridge', {
      executable: '/opt/DS5 Bridge/ds5-bridge',
      args: ['/home/pat/100%"app"', '--start-in-tray']
    });
    expect(entry).toContain('Name=DS5 Bridge\n');
    expect(entry).toContain('Exec="/opt/DS5 Bridge/ds5-bridge" "/home/pat/100%%\\"app\\"" --start-in-tray\n');
  });

  it('writes the item when enabled and removes it when disabled', () => {
    const { files, written } = memoryFiles();
    expect(applyLoginItem('darwin', true, 'DS5 Bridge', command, { home: '/Users/pat' }, files)).toBe(true);
    const file = `/Users/pat/Library/LaunchAgents/${LOGIN_ITEM_ID}.plist`;
    expect(files.mkdirSync).toHaveBeenCalledWith('/Users/pat/Library/LaunchAgents', { recursive: true });
    expect(written.get(file)).toContain('--start-in-tray');

    applyLoginItem('darwin', false, 'DS5 Bridge', command, { home: '/Users/pat' }, files);
    expect(files.rmSync).toHaveBeenCalledWith(file, { force: true });
  });

  it('leaves the file system alone when disabled with nothing registered, and on Windows', () => {
    const { files, written } = memoryFiles();
    applyLoginItem('linux', false, 'DS5 Bridge', command, { home: '/home/pat' }, files);
    expect(files.rmSync).not.toHaveBeenCalled();
    expect(applyLoginItem('win32', true, 'DS5 Bridge', command, { home: 'C:\\Users\\pat' }, files)).toBe(false);
    expect(written.size).toBe(0);
  });
});
