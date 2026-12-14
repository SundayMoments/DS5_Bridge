import { describe, expect, it, vi } from 'vitest';

const transports = vi.hoisted(() => ({
  winUsbOpen: vi.fn(async () => ({ kind: 'winusb' })),
  usbOpen: vi.fn(async () => ({ kind: 'usb' }))
}));

vi.mock('./winusb-companion-transport', () => ({
  WinUsbCompanionTransport: { open: transports.winUsbOpen }
}));

vi.mock('./usb-companion-transport', () => ({
  UsbCompanionTransport: { open: transports.usbOpen }
}));

import { openCompanionTransport } from './open-companion-transport';

describe('openCompanionTransport', () => {
  it('uses the WinUSB helper on Windows', async () => {
    const options = { devicePath: '\\\\?\\usb#vid_054c&pid_0ce6&mi_05', retryTimeoutMs: 500 };

    await expect(openCompanionTransport(options, 'win32')).resolves.toEqual({ kind: 'winusb' });
    expect(transports.winUsbOpen).toHaveBeenCalledWith(options);
    expect(transports.usbOpen).not.toHaveBeenCalled();
  });

  it.each(['darwin', 'linux'] as const)('uses the usb package on %s', async (platform) => {
    transports.winUsbOpen.mockClear();
    const options = { devicePath: 'usb:vid_054c&pid_0ce6:02-1' };

    await expect(openCompanionTransport(options, platform)).resolves.toEqual({ kind: 'usb' });
    expect(transports.usbOpen).toHaveBeenCalledWith(options);
    expect(transports.winUsbOpen).not.toHaveBeenCalled();
  });
});
