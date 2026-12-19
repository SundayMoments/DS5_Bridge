import { platformCapabilitiesFor } from '@shared/platform-capabilities';
import type { PlatformCapabilities } from '@shared/types';

/** What this computer's platform offers; Windows when the preload gave no platform. */
export function platformCapabilities(): PlatformCapabilities {
  return platformCapabilitiesFor(window.bridge?.platform ?? 'win32');
}
