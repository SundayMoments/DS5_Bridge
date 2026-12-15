import fs from 'node:fs';
import path from 'node:path';

/**
 * Launch at login on macOS and Linux. Windows keeps Electron's
 * setLoginItemSettings, which writes the Run value with its arguments; on
 * macOS that API registers the app without arguments, so it could not start
 * in the tray. Both platforms here get a file that runs the app with
 * --start-in-tray instead: a LaunchAgent on macOS, an XDG autostart entry on
 * Linux.
 */

export const LOGIN_ITEM_ID = 'io.github.sundaymoments.ds5bridge';

export interface LoginItemCommand {
  /** The executable to start: the app, or Electron with the app path in development. */
  readonly executable: string;
  readonly args: readonly string[];
}

export interface LoginItemFiles {
  existsSync(file: string): boolean;
  mkdirSync(directory: string, options: { recursive: true }): unknown;
  writeFileSync(file: string, contents: string, encoding: 'utf8'): void;
  rmSync(file: string, options: { force: true }): void;
}

export interface LoginItemEnvironment {
  readonly home: string;
  /** XDG_CONFIG_HOME, when set. */
  readonly configHome?: string;
}

/** Where the login item lives, or null on a platform that uses Electron's own. */
export function loginItemPath(platform: string, environment: LoginItemEnvironment): string | null {
  if (platform === 'darwin') {
    return path.posix.join(environment.home, 'Library', 'LaunchAgents', `${LOGIN_ITEM_ID}.plist`);
  }
  if (platform === 'linux') {
    const configHome = environment.configHome || path.posix.join(environment.home, '.config');
    return path.posix.join(configHome, 'autostart', `${LOGIN_ITEM_ID}.desktop`);
  }
  return null;
}

function xmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function macLaunchAgentPlist(command: LoginItemCommand): string {
  const programArguments = [command.executable, ...command.args]
    .map((argument) => `    <string>${xmlText(argument)}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LOGIN_ITEM_ID}</string>
  <key>ProgramArguments</key>
  <array>
${programArguments}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
`;
}

/** Quotes one argument of an Exec line, as the Desktop Entry Specification asks. */
function desktopExecArgument(argument: string): string {
  if (!/[\s"'\\`$<>|&;*?#()]/.test(argument) && argument !== '') {
    return argument.replace(/%/g, '%%');
  }
  return `"${argument.replace(/(["`$\\])/g, '\\$1').replace(/%/g, '%%')}"`;
}

export function linuxAutostartEntry(appName: string, command: LoginItemCommand): string {
  const exec = [command.executable, ...command.args].map(desktopExecArgument).join(' ');
  return `[Desktop Entry]
Type=Application
Name=${appName}
Exec=${exec}
Terminal=false
X-GNOME-Autostart-enabled=true
`;
}

/**
 * Writes or removes the login item. Returns false on a platform that uses
 * Electron's setLoginItemSettings instead.
 */
export function applyLoginItem(
  platform: string,
  enabled: boolean,
  appName: string,
  command: LoginItemCommand,
  environment: LoginItemEnvironment,
  files: LoginItemFiles = fs
): boolean {
  const file = loginItemPath(platform, environment);
  if (!file) {
    return false;
  }
  if (!enabled) {
    if (files.existsSync(file)) {
      files.rmSync(file, { force: true });
    }
    return true;
  }
  const contents = platform === 'darwin'
    ? macLaunchAgentPlist(command)
    : linuxAutostartEntry(appName, command);
  files.mkdirSync(path.posix.dirname(file), { recursive: true });
  files.writeFileSync(file, contents, 'utf8');
  return true;
}
