import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import type { HidDeviceSummary } from '../shared/types';
import type { BridgeCensus, BridgeCensusEntry, BridgeCensusHidDevice } from './audio-helper';
import type { BridgeCensusPort } from './bridge-census-client';
import { listUsbBridges, loadUsb, type UsbDeviceLike, type UsbLike } from './usb-companion-transport';

// The bridge census for macOS and Linux, built from the `usb` package and
// node-hid. It gives the same answer as the Windows helper's census
// (BridgeCensus.cs), with each bridge's USB port standing in for its Windows
// ContainerId: Windows also derives the ContainerId of a device without a
// serial number, as every controller persona is, from where it is plugged in.

const SONY_VENDOR_ID = 0x054c;
/** The Sony controllers the Windows census reports (BridgeCensus.cs KnownProductIds). */
const KNOWN_SONY_PRODUCT_IDS = new Set([0x0ce6, 0x0df2, 0x05c4, 0x09cc]);
const IOREG_TIMEOUT_MS = 3000;

/** A USB port: the bus number and the port numbers from the root hub down. */
export type UsbPortLocation = { bus: number; ports: number[] };

/**
 * Finds the USB port of each HID device path, or null for a device that is
 * not on USB (such as a controller paired to the PC over Bluetooth).
 */
export type HidUsbLocator = (hidPaths: string[]) => Promise<Map<string, UsbPortLocation | null>>;

export type UsbBridgeCensusOptions = {
  listHidDevices: () => Promise<HidDeviceSummary[]>;
  loadUsb?: () => Promise<UsbLike>;
  locateHidDevices?: HidUsbLocator;
  platform?: NodeJS.Platform;
};

export function usbPortKey(location: UsbPortLocation): string {
  return `usb-port:${location.bus}-${location.ports.join('.') || '0'}`;
}

/**
 * Reads a bridge's port from the `usb` package. Its bus ID is the
 * LocationID's top byte in hex on macOS, and the bus number in decimal on Linux.
 */
export function usbDevicePortLocation(device: Pick<UsbDeviceLike, 'bus' | 'ports'>, platform: NodeJS.Platform): UsbPortLocation {
  return {
    bus: Number.parseInt(device.bus, platform === 'darwin' ? 16 : 10),
    ports: [...device.ports]
  };
}

/** Splits a macOS USB LocationID (0xBBPPPPPP, one port per nibble) into bus and ports. */
export function locationIdToPortLocation(locationId: number): UsbPortLocation {
  const bus = (locationId >>> 24) & 0xff;
  const ports: number[] = [];
  for (let shift = 20; shift >= 0; shift -= 4) {
    const port = (locationId >>> shift) & 0xf;
    if (port === 0) break;
    ports.push(port);
  }
  return { bus, ports };
}

/**
 * Reads the IOHIDDevice entries from `ioreg -r -c IOHIDDevice -d 1 -w0`,
 * keyed by registry entry ID, the number in a node-hid path `DevSrvsID:<id>`.
 */
export function parseIoregHidLocations(text: string): Map<string, UsbPortLocation | null> {
  const locations = new Map<string, UsbPortLocation | null>();
  for (const block of text.split(/^\+-o /m).slice(1)) {
    const id = /\bid 0x([0-9a-f]+)/i.exec(block)?.[1];
    if (!id) continue;
    const transport = /"Transport" = "([^"]*)"/.exec(block)?.[1];
    const locationId = /"LocationID" = (\d+)/.exec(block)?.[1];
    locations.set(
      BigInt(`0x${id}`).toString(10),
      transport === 'USB' && locationId !== undefined ? locationIdToPortLocation(Number(locationId)) : null
    );
  }
  return locations;
}

function runIoreg(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('ioreg', ['-r', '-c', 'IOHIDDevice', '-d', '1', '-w0'], {
      timeout: IOREG_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024
    }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

/** macOS: looks the HID devices up in the IORegistry, which node-hid paths name by entry ID. */
export function createMacHidUsbLocator(readIoreg: () => Promise<string> = runIoreg): HidUsbLocator {
  return async (hidPaths) => {
    const byEntryId = parseIoregHidLocations(await readIoreg());
    const result = new Map<string, UsbPortLocation | null>();
    for (const hidPath of hidPaths) {
      const entryId = /^DevSrvsID:(\d+)$/.exec(hidPath)?.[1];
      result.set(hidPath, entryId ? byEntryId.get(entryId) ?? null : null);
    }
    return result;
  };
}

/**
 * Finds the USB device in a sysfs device path, such as
 * `/sys/devices/pci0000:00/0000:00:14.0/usb2/2-1/2-1:1.3/0003:054C:0CE6.0005`
 * for bus 2, port 1. A Bluetooth device's path has no USB device in it.
 */
export function sysfsPathToPortLocation(sysfsPath: string): UsbPortLocation | null {
  let found: UsbPortLocation | null = null;
  for (const segment of sysfsPath.split('/')) {
    const match = /^(\d+)-(\d+(?:\.\d+)*)$/.exec(segment);
    if (match) {
      found = { bus: Number(match[1]), ports: match[2].split('.').map(Number) };
    }
  }
  return found;
}

/** Linux: follows each `/dev/hidrawN` to its device in sysfs. */
export function createLinuxHidUsbLocator(
  resolveRealPath: (target: string) => Promise<string> = realpath
): HidUsbLocator {
  return async (hidPaths) => {
    const result = new Map<string, UsbPortLocation | null>();
    await Promise.all(hidPaths.map(async (hidPath) => {
      const name = path.posix.basename(hidPath);
      if (!/^hidraw\d+$/.test(name)) {
        result.set(hidPath, null);
        return;
      }
      try {
        result.set(hidPath, sysfsPathToPortLocation(await resolveRealPath(`/sys/class/hidraw/${name}/device`)));
      } catch {
        result.set(hidPath, null);
      }
    }));
    return result;
  };
}

function defaultHidUsbLocator(platform: NodeJS.Platform): HidUsbLocator {
  if (platform === 'darwin') return createMacHidUsbLocator();
  if (platform === 'linux') return createLinuxHidUsbLocator();
  return async (hidPaths) => new Map(hidPaths.map((hidPath) => [hidPath, null]));
}

/** The board ID a bridge-only receiver reports as its USB serial, as on Windows. */
function serialUniqueId(serialNumber: string | null): string | null {
  const serial = serialNumber?.trim().toLowerCase() ?? '';
  return /^[0-9a-f]{16}$/.test(serial) ? serial : null;
}

export class UsbBridgeCensus implements BridgeCensusPort {
  private readonly platform: NodeJS.Platform;
  private readonly locateHidDevices: HidUsbLocator;
  /**
   * On macOS a HID path is a registry entry ID that is never reused, so each
   * is located once (ioreg is slow enough to matter every census). Linux
   * reuses hidraw names, and its sysfs lookup is cheap, so it looks every time.
   */
  private readonly knownHidLocations = new Map<string, UsbPortLocation | null>();
  private queue: Promise<unknown> = Promise.resolve();
  private stopped = false;

  constructor(private readonly options: UsbBridgeCensusOptions) {
    this.platform = options.platform ?? process.platform;
    this.locateHidDevices = options.locateHidDevices ?? defaultHidUsbLocator(this.platform);
  }

  /** Censuses run one at a time, in the order they were asked for. */
  list(): Promise<BridgeCensus> {
    const result = this.queue.then(() => this.listNow(), () => this.listNow());
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** A census here is cheap, so it is always as fresh as the resident Windows helper's. */
  isResident(): boolean {
    return true;
  }

  stop(): void {
    this.stopped = true;
  }

  private async listNow(): Promise<BridgeCensus> {
    if (this.stopped) return { bridges: [], hidDevices: [] };
    const usb = await (this.options.loadUsb ?? loadUsb)();
    const usbBridges = await listUsbBridges(usb);

    const bridges: BridgeCensusEntry[] = usbBridges.map(({ device, path: bridgePath }) => {
      const uniqueId = serialUniqueId(device.serialNumber);
      return {
        path: bridgePath,
        containerId: usbPortKey(usbDevicePortLocation(device, this.platform)),
        ...(uniqueId ? { uniqueId } : {})
      };
    });
    const bridgePorts = new Set(bridges.map((bridge) => bridge.containerId));

    const sonyHidDevices = (await this.options.listHidDevices()).filter((device) => (
      device.vendorId === SONY_VENDOR_ID
      && device.productId !== undefined
      && KNOWN_SONY_PRODUCT_IDS.has(device.productId)
      && typeof device.path === 'string'
    ));
    const locations = await this.locate(sonyHidDevices.map((device) => device.path!));

    const hidDevices: BridgeCensusHidDevice[] = sonyHidDevices.map((device) => {
      const location = locations.get(device.path!) ?? null;
      const containerId = location ? usbPortKey(location) : null;
      return {
        path: device.path!,
        productId: device.productId!,
        product: device.product ?? null,
        containerId,
        isBridge: containerId !== null && bridgePorts.has(containerId)
      };
    });

    return { bridges, hidDevices };
  }

  private async locate(hidPaths: string[]): Promise<Map<string, UsbPortLocation | null>> {
    if (this.platform !== 'darwin') this.knownHidLocations.clear();
    const unknown = hidPaths.filter((hidPath) => !this.knownHidLocations.has(hidPath));
    if (unknown.length > 0) {
      try {
        for (const [hidPath, location] of await this.locateHidDevices(unknown)) {
          this.knownHidLocations.set(hidPath, location);
        }
      } catch {
        // Unlocated devices count as direct controllers until a later census places them.
      }
    }
    const current = new Set(hidPaths);
    for (const hidPath of this.knownHidLocations.keys()) {
      if (!current.has(hidPath)) this.knownHidLocations.delete(hidPath);
    }
    return this.knownHidLocations;
  }
}
