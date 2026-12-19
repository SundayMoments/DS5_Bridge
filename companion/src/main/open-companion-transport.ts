import type { CompanionTransport, CompanionTransportOpenOptions } from './companion-transport';
import { UsbCompanionTransport } from './usb-companion-transport';
import { WinUsbCompanionTransport } from './winusb-companion-transport';

/**
 * Opens the bridge with the platform's transport: the WinUSB helper on
 * Windows, where WinUSB owns the vendor interface, and the `usb` package
 * everywhere else.
 */
export function openCompanionTransport(
  options: CompanionTransportOpenOptions = {},
  platform: NodeJS.Platform = process.platform
): Promise<CompanionTransport> {
  return platform === 'win32'
    ? WinUsbCompanionTransport.open(options)
    : UsbCompanionTransport.open(options);
}
