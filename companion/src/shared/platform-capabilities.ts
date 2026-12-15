import type { PlatformCapabilities } from './types';

/**
 * What the companion can do on a platform. Every flag here needs the Windows
 * audio helper or a Windows API, so each is Windows-only until another
 * platform gets its own implementation; the UI hides or explains the rest.
 */
export function platformCapabilitiesFor(platform: string): PlatformCapabilities {
  const windows = platform === 'win32';
  return {
    windowsAudioHelper: windows,
    systemAudioHaptics: windows,
    keyboardChords: windows,
    defaultOutputSwitch: windows,
    micKeepalive: windows,
    wakeOnLanSetup: windows,
    deviceRepair: windows,
    xboxPersona: windows
  };
}
