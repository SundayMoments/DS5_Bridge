import { describe, expect, it, vi } from 'vitest';
import type { HidDeviceSummary } from '../shared/types';
import {
  UsbBridgeCensus,
  createLinuxHidUsbLocator,
  createMacHidUsbLocator,
  locationIdToPortLocation,
  parseIoregHidLocations,
  sysfsPathToPortLocation,
  usbDevicePortLocation,
  type HidUsbLocator,
  type UsbPortLocation
} from './usb-bridge-census';
import type { UsbDeviceLike, UsbLike } from './usb-companion-transport';

const VENDOR_INTERFACE = {
  interfaceNumber: 5,
  alternates: [{
    interfaceClass: 0xff,
    interfaceSubclass: 0x00,
    endpoints: [{ endpointNumber: 7, direction: 'out', type: 'bulk' }]
  }]
};
const GAMEPAD_INTERFACE = {
  interfaceNumber: 3,
  alternates: [{ interfaceClass: 0x03, interfaceSubclass: 0x00, endpoints: [] }]
};

function usbDevice(options: {
  bus: string;
  ports: number[];
  vendorId?: number;
  productId?: number;
  serialNumber?: string | null;
  bridge?: boolean;
}): UsbDeviceLike {
  const unused = async () => { throw new Error('not used by the census'); };
  return {
    handle: `${options.bus}-${options.ports.join('.')}`,
    vendorId: options.vendorId ?? 0x054c,
    productId: options.productId ?? 0x0ce6,
    bus: options.bus,
    ports: options.ports,
    serialNumber: options.serialNumber ?? null,
    configuration: { interfaces: options.bridge === false ? [GAMEPAD_INTERFACE] : [GAMEPAD_INTERFACE, VENDOR_INTERFACE] },
    open: unused,
    close: unused,
    claimInterface: unused,
    releaseInterface: unused,
    nativeControlTransferIn: unused,
    nativeControlTransferOut: unused,
    nativeTransferOut: unused
  };
}

function usbWith(devices: UsbDeviceLike[]): UsbLike {
  return {
    getDevices: async () => devices,
    addEventListener: () => undefined,
    removeEventListener: () => undefined
  };
}

function hid(path: string, productId = 0x0ce6, vendorId = 0x054c): HidDeviceSummary {
  return { path, vendorId, productId, product: 'DualSense Wireless Controller' };
}

function locator(entries: Record<string, UsbPortLocation | null>): HidUsbLocator & { calls: string[][] } {
  const calls: string[][] = [];
  const locate = async (paths: string[]) => {
    calls.push(paths);
    return new Map(paths.map((hidPath) => [hidPath, entries[hidPath] ?? null]));
  };
  return Object.assign(locate, { calls });
}

describe('port locations', () => {
  it('reads the macOS bus ID as hex and the Linux bus ID as decimal', () => {
    expect(usbDevicePortLocation({ bus: '1a', ports: [2, 1] }, 'darwin')).toEqual({ bus: 0x1a, ports: [2, 1] });
    expect(usbDevicePortLocation({ bus: '003', ports: [4] }, 'linux')).toEqual({ bus: 3, ports: [4] });
  });

  it('splits a macOS LocationID into bus and ports', () => {
    expect(locationIdToPortLocation(0x02100000)).toEqual({ bus: 2, ports: [1] });
    expect(locationIdToPortLocation(0x14320000)).toEqual({ bus: 0x14, ports: [3, 2] });
  });

  it('finds the USB device in a Linux sysfs path, and none for Bluetooth', () => {
    expect(sysfsPathToPortLocation('/sys/devices/pci0000:00/0000:00:14.0/usb2/2-1/2-1.4/2-1.4:1.3/0003:054C:0CE6.0005/hidraw/hidraw3'))
      .toEqual({ bus: 2, ports: [1, 4] });
    expect(sysfsPathToPortLocation('/sys/devices/virtual/misc/uhid/0005:054C:0CE6.0007')).toBeNull();
  });
});

describe('parseIoregHidLocations', () => {
  const IOREG = [
    '+-o AppleUserUSBHostHIDDevice  <class AppleUserHIDDevice, id 0x100013c99, registered, matched, active, busy 0 (13 ms), retain 21>',
    '    {',
    '      "VendorID" = 1356',
    '      "Transport" = "USB"',
    '      "ProductID" = 3302',
    '      "LocationID" = 34603008',
    '    }',
    '+-o IOHIDDevice  <class IOHIDDevice, id 0x100000c00, registered, matched, active, busy 0 (0 ms), retain 9>',
    '    {',
    '      "VendorID" = 1356',
    '      "Transport" = "Bluetooth"',
    '      "LocationID" = 1234',
    '    }'
  ].join('\n');

  it('keys entries by decimal registry ID, with USB ports only for USB devices', () => {
    const locations = parseIoregHidLocations(IOREG);
    expect(locations.get(String(0x100013c99))).toEqual({ bus: 2, ports: [1] });
    expect(locations.get(String(0x100000c00))).toBeNull();
  });

  it('maps node-hid DevSrvsID paths through the registry', async () => {
    const locate = createMacHidUsbLocator(async () => IOREG);
    const result = await locate([`DevSrvsID:${0x100013c99}`, `DevSrvsID:${0x100000c00}`, 'DevSrvsID:1', 'weird']);
    expect([...result.values()]).toEqual([{ bus: 2, ports: [1] }, null, null, null]);
  });
});

describe('createLinuxHidUsbLocator', () => {
  it('follows hidraw nodes to sysfs and tolerates ones that vanished', async () => {
    const resolve = vi.fn(async (target: string) => {
      if (target === '/sys/class/hidraw/hidraw3/device') return '/sys/devices/pci0000:00/usb3/3-2/3-2:1.3/0003:054C:0CE6.0001';
      throw new Error('ENOENT');
    });
    const result = await createLinuxHidUsbLocator(resolve)(['/dev/hidraw3', '/dev/hidraw9', '/dev/other']);
    expect(result.get('/dev/hidraw3')).toEqual({ bus: 3, ports: [2] });
    expect(result.get('/dev/hidraw9')).toBeNull();
    expect(result.get('/dev/other')).toBeNull();
    expect(resolve).toHaveBeenCalledTimes(2);
  });
});

describe('UsbBridgeCensus', () => {
  it('lists bridges with port container IDs and tells bridge HID devices from direct controllers', async () => {
    const census = new UsbBridgeCensus({
      platform: 'darwin',
      loadUsb: async () => usbWith([
        usbDevice({ bus: '02', ports: [1] }),
        usbDevice({ bus: '02', ports: [2], bridge: false }),
        usbDevice({ bus: '01', ports: [3], vendorId: 0x046d, productId: 0xc52b })
      ]),
      listHidDevices: async () => [
        hid('DevSrvsID:10'),
        hid('DevSrvsID:11'),
        hid('DevSrvsID:20'),
        hid('DevSrvsID:30', 0x0df2),
        hid('DevSrvsID:40', 0x1234),
        hid('DevSrvsID:50', 0xc52b, 0x046d)
      ],
      locateHidDevices: locator({
        'DevSrvsID:10': { bus: 2, ports: [1] },
        'DevSrvsID:11': { bus: 2, ports: [1] },
        'DevSrvsID:20': { bus: 2, ports: [2] },
        'DevSrvsID:30': null
      })
    });

    expect(await census.list()).toEqual({
      bridges: [{ path: 'usb:vid_054c&pid_0ce6:02-1', containerId: 'usb-port:2-1' }],
      hidDevices: [
        { path: 'DevSrvsID:10', productId: 0x0ce6, product: 'DualSense Wireless Controller', containerId: 'usb-port:2-1', isBridge: true },
        { path: 'DevSrvsID:11', productId: 0x0ce6, product: 'DualSense Wireless Controller', containerId: 'usb-port:2-1', isBridge: true },
        { path: 'DevSrvsID:20', productId: 0x0ce6, product: 'DualSense Wireless Controller', containerId: 'usb-port:2-2', isBridge: false },
        { path: 'DevSrvsID:30', productId: 0x0df2, product: 'DualSense Wireless Controller', containerId: null, isBridge: false }
      ]
    });
  });

  it('keeps one container per port across persona switches, and the board ID of a bridge-only receiver', async () => {
    let devices = [usbDevice({ bus: '02', ports: [1] })];
    const census = new UsbBridgeCensus({
      platform: 'darwin',
      loadUsb: async () => usbWith(devices),
      listHidDevices: async () => [],
      locateHidDevices: locator({})
    });
    const persona = (await census.list()).bridges[0];

    devices = [usbDevice({ bus: '02', ports: [1], vendorId: 0x1209, productId: 0xdb08, serialNumber: '0123456789ABCDEF' })];
    const receiver = (await census.list()).bridges[0];

    expect(persona.containerId).toBe('usb-port:2-1');
    expect(receiver).toEqual({
      path: 'usb:vid_1209&pid_db08:02-1',
      containerId: 'usb-port:2-1',
      uniqueId: '0123456789abcdef'
    });
  });

  it('ignores a serial that is not a board ID', async () => {
    const census = new UsbBridgeCensus({
      platform: 'linux',
      loadUsb: async () => usbWith([usbDevice({ bus: '1', ports: [2], vendorId: 0x1209, productId: 0xdb08, serialNumber: 'E6614103E7' })]),
      listHidDevices: async () => [],
      locateHidDevices: locator({})
    });
    expect((await census.list()).bridges).toEqual([{ path: 'usb:vid_1209&pid_db08:1-2', containerId: 'usb-port:1-2' }]);
  });

  it('locates each macOS HID path once, and forgets paths that went away', async () => {
    let hidPaths = ['DevSrvsID:10', 'DevSrvsID:11'];
    const locate = locator({ 'DevSrvsID:10': { bus: 2, ports: [1] } });
    const census = new UsbBridgeCensus({
      platform: 'darwin',
      loadUsb: async () => usbWith([usbDevice({ bus: '02', ports: [1] })]),
      listHidDevices: async () => hidPaths.map((hidPath) => hid(hidPath)),
      locateHidDevices: locate
    });

    await census.list();
    await census.list();
    hidPaths = ['DevSrvsID:10', 'DevSrvsID:12'];
    await census.list();

    expect(locate.calls).toEqual([['DevSrvsID:10', 'DevSrvsID:11'], ['DevSrvsID:12']]);
  });

  it('locates Linux HID paths every time, since hidraw names are reused', async () => {
    const locate = locator({});
    const census = new UsbBridgeCensus({
      platform: 'linux',
      loadUsb: async () => usbWith([]),
      listHidDevices: async () => [hid('/dev/hidraw3')],
      locateHidDevices: locate
    });

    await census.list();
    await census.list();

    expect(locate.calls).toEqual([['/dev/hidraw3'], ['/dev/hidraw3']]);
  });

  it('reports controllers it cannot locate as direct, and tries them again next time', async () => {
    let fail = true;
    const census = new UsbBridgeCensus({
      platform: 'darwin',
      loadUsb: async () => usbWith([usbDevice({ bus: '02', ports: [1] })]),
      listHidDevices: async () => [hid('DevSrvsID:10')],
      locateHidDevices: async (paths) => {
        if (fail) throw new Error('ioreg timed out');
        return new Map(paths.map((hidPath) => [hidPath, { bus: 2, ports: [1] }]));
      }
    });

    expect((await census.list()).hidDevices[0].isBridge).toBe(false);
    fail = false;
    expect((await census.list()).hidDevices[0].isBridge).toBe(true);
  });

  it('is always resident and returns an empty census once stopped', async () => {
    const listHidDevices = vi.fn(async () => [hid('DevSrvsID:10')]);
    const census = new UsbBridgeCensus({
      platform: 'darwin',
      loadUsb: async () => usbWith([usbDevice({ bus: '02', ports: [1] })]),
      listHidDevices,
      locateHidDevices: locator({})
    });
    expect(census.isResident()).toBe(true);

    census.stop();

    expect(await census.list()).toEqual({ bridges: [], hidDevices: [] });
    expect(listHidDevices).not.toHaveBeenCalled();
  });
});
