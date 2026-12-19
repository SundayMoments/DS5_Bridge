import { EventEmitter } from 'node:events';
import {
  COMPANION_REPORT_LENGTH,
  CompanionTransportError,
  normalizeCompanionReport,
  openWithRetry,
  type CompanionTransport,
  type CompanionTransportOpenOptions
} from './companion-transport';

/** VID/PID of every persona the bridge can enumerate as. */
export const BRIDGE_USB_IDS: ReadonlyArray<{ vendorId: number; productId: number }> = [
  { vendorId: 0x054c, productId: 0x0ce6 }, // DualSense
  { vendorId: 0x054c, productId: 0x0df2 }, // DualSense Edge
  { vendorId: 0x054c, productId: 0x09cc }, // DualShock 4
  { vendorId: 0x1209, productId: 0xdb05 }, // Xbox 360
  { vendorId: 0x1209, productId: 0xdb08 } // bridge-only receiver
];

const VENDOR_INTERFACE_CLASS = 0xff;
const VENDOR_INTERFACE_SUBCLASS = 0x00;
/** The bridge's bulk OUT endpoint (src/host_bridge.h HOST_BRIDGE_EP_OUT). */
export const BRIDGE_OUT_ENDPOINT = 0x07;
const CONTROL_GET_REPORT = 0x31;
const CONTROL_SET_REPORT = 0x32;
const CONTROL_TIMEOUT_MS = 1000;
/** Matches WinUsbBridgeTransport's PIPE_TRANSFER_TIMEOUT for bulk writes. */
const BULK_OUT_TIMEOUT_MS = 35;

type ControlSetup = {
  requestType: 'vendor';
  recipient: 'interface';
  request: number;
  value: number;
  index: number;
};

/** The parts of the `usb` package's UsbDevice this transport uses. */
export type UsbDeviceLike = {
  readonly handle: string;
  readonly vendorId: number;
  readonly productId: number;
  readonly bus: string;
  readonly ports: number[];
  readonly serialNumber: string | null;
  readonly configuration: {
    interfaces: Array<{
      interfaceNumber: number;
      alternates: Array<{
        interfaceClass: number;
        interfaceSubclass: number;
        endpoints: Array<{ endpointNumber: number; direction: string; type: string }>;
      }>;
    }>;
  } | null | undefined;
  open(): Promise<void>;
  close(): Promise<void>;
  claimInterface(interfaceNumber: number): Promise<void>;
  releaseInterface(interfaceNumber: number): Promise<void>;
  nativeControlTransferIn(setup: ControlSetup, timeout: number, length: number): Promise<Uint8Array | null>;
  nativeControlTransferOut(setup: ControlSetup, timeout: number, data?: Uint8Array | null): Promise<number>;
  nativeTransferOut(endpointNumber: number, timeout: number, data: Uint8Array): Promise<number>;
};

type DisconnectEvent = { device: { handle: string } };
type DisconnectListener = (event: DisconnectEvent) => void;

/** The parts of the `usb` package's default `usb` object this transport uses. */
export type UsbLike = {
  getDevices(): Promise<UsbDeviceLike[]>;
  addEventListener(type: 'disconnect', listener: DisconnectListener): void;
  removeEventListener(type: 'disconnect', listener: DisconnectListener): void;
};

export function isBridgeUsbId(vendorId: number, productId: number): boolean {
  return BRIDGE_USB_IDS.some((id) => id.vendorId === vendorId && id.productId === productId);
}

/**
 * Returns the bridge's vendor interface number, or null when the device has
 * none: a real DualSense on USB shares the VID/PID but not this interface.
 */
export function findBridgeInterfaceNumber(device: UsbDeviceLike): number | null {
  for (const iface of device.configuration?.interfaces ?? []) {
    const isBridgeInterface = iface.alternates.some((alternate) => alternate.interfaceClass === VENDOR_INTERFACE_CLASS
      && alternate.interfaceSubclass === VENDOR_INTERFACE_SUBCLASS
      && alternate.endpoints.some((endpoint) => endpoint.direction === 'out'
        && endpoint.type === 'bulk'
        && endpoint.endpointNumber === BRIDGE_OUT_ENDPOINT));
    if (isBridgeInterface) {
      return iface.interfaceNumber;
    }
  }
  return null;
}

/**
 * A stable path for a bridge: its persona's IDs (in the `vid_xxxx&pid_xxxx`
 * form the persona checks look for) and its place on the USB bus.
 */
export function bridgeUsbPath(device: Pick<UsbDeviceLike, 'vendorId' | 'productId' | 'bus' | 'ports'>): string {
  const hex = (value: number) => value.toString(16).padStart(4, '0');
  const location = device.ports.length > 0 ? device.ports.join('.') : '0';
  return `usb:vid_${hex(device.vendorId)}&pid_${hex(device.productId)}:${device.bus}-${location}`;
}

/** Lists every connected bridge with its vendor interface. */
export async function listUsbBridges(usb: UsbLike): Promise<Array<{ device: UsbDeviceLike; interfaceNumber: number; path: string }>> {
  const bridges: Array<{ device: UsbDeviceLike; interfaceNumber: number; path: string }> = [];
  for (const device of await usb.getDevices()) {
    if (!isBridgeUsbId(device.vendorId, device.productId)) {
      continue;
    }
    const interfaceNumber = findBridgeInterfaceNumber(device);
    if (interfaceNumber !== null) {
      bridges.push({ device, interfaceNumber, path: bridgeUsbPath(device) });
    }
  }
  return bridges;
}

export async function loadUsb(): Promise<UsbLike> {
  const module = await import('usb');
  return module.usb as unknown as UsbLike;
}

/** Runs one USB transfer, reporting a failure in the USB layer as a CompanionTransportError. */
async function usbIo<T>(what: string, transfer: () => Promise<T>): Promise<T> {
  try {
    return await transfer();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new CompanionTransportError(`DS5 Bridge USB ${what} failed: ${message}`, { cause: error });
  }
}

export function describeOpenError(error: unknown, path: string, platform: NodeJS.Platform = process.platform): Error {
  const message = error instanceof Error ? error.message : String(error);
  // nusb reports EACCES and EPERM as "permission denied"; a busy interface is a different problem.
  if (platform === 'linux' && /permission denied/i.test(message)) {
    return new Error(
      `Cannot open the DS5 Bridge at ${path}: permission denied. Install the DS5 Bridge udev rule, then reconnect the bridge. (${message})`
    );
  }
  return new Error(`Cannot open the DS5 Bridge at ${path}: ${message}`);
}

/**
 * The companion transport for macOS and Linux. It talks to the vendor
 * interface directly through the `usb` package, with the same requests
 * WinUsbBridgeTransport.cs sends on Windows. The interface stays claimed while
 * the transport is open: the `usb` package only sends interface-addressed
 * control transfers on a claimed interface.
 */
export class UsbCompanionTransport extends EventEmitter implements CompanionTransport {
  private closed = false;
  /** Requests run one at a time and in order, as through the Windows helper's stdio. */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly onDisconnect: DisconnectListener = (event) => {
    if (event.device.handle === this.device.handle) {
      this.close();
    }
  };

  private constructor(
    private readonly usb: UsbLike,
    private readonly device: UsbDeviceLike,
    private readonly interfaceNumber: number,
    readonly path: string
  ) {
    super();
    usb.addEventListener('disconnect', this.onDisconnect);
  }

  static open(options: CompanionTransportOpenOptions = {}, usb?: UsbLike): Promise<UsbCompanionTransport> {
    return openWithRetry(options, async () => UsbCompanionTransport.openOnce(usb ?? await loadUsb(), options.devicePath));
  }

  private static async openOnce(usb: UsbLike, devicePath?: string): Promise<UsbCompanionTransport> {
    const bridges = await listUsbBridges(usb);
    const wanted = devicePath?.toLowerCase();
    const bridge = wanted === undefined
      ? bridges[0]
      : bridges.find((candidate) => candidate.path.toLowerCase() === wanted);
    if (!bridge) {
      throw new Error(devicePath
        ? `DS5 Bridge ${devicePath} is not connected.`
        : 'No DS5 Bridge USB interface was found.');
    }

    try {
      await bridge.device.open();
    } catch (error) {
      throw describeOpenError(error, bridge.path);
    }
    try {
      await bridge.device.claimInterface(bridge.interfaceNumber);
    } catch (error) {
      await bridge.device.close().catch(() => undefined);
      throw describeOpenError(error, bridge.path);
    }
    return new UsbCompanionTransport(usb, bridge.device, bridge.interfaceNumber, bridge.path);
  }

  getFeatureReport(reportId: number, length = COMPANION_REPORT_LENGTH): Promise<number[]> {
    return this.enqueue(async () => {
      const data = await usbIo('read', () => this.device.nativeControlTransferIn(
        this.controlSetup(CONTROL_GET_REPORT, reportId & 0xff),
        CONTROL_TIMEOUT_MS,
        length
      ));
      if (!data) {
        throw new Error(`DS5 Bridge rejected the request for report 0x${(reportId & 0xff).toString(16)}.`);
      }
      return Array.from(data);
    });
  }

  async sendFeatureReport(report: ArrayLike<number>): Promise<void> {
    const bytes = normalizeCompanionReport(report);
    await this.enqueue(async () => {
      const written = await usbIo('feature report', () => this.device.nativeControlTransferOut(
        this.controlSetup(CONTROL_SET_REPORT, bytes[0]),
        CONTROL_TIMEOUT_MS,
        Uint8Array.from(bytes)
      ));
      if (written < 0) {
        throw new Error(`DS5 Bridge rejected report 0x${bytes[0].toString(16)}.`);
      }
    });
  }

  async write(report: ArrayLike<number>): Promise<void> {
    const bytes = Uint8Array.from(normalizeCompanionReport(report));
    await this.enqueue(async () => {
      const written = await usbIo('write', () => this.transferOutRetryingOnce(bytes));
      if (written !== COMPANION_REPORT_LENGTH) {
        throw new Error(`DS5 Bridge write was short: ${written}/${COMPANION_REPORT_LENGTH} bytes.`);
      }
    });
  }

  /** One retry after a timeout, as WinUsbBridgeTransport.WriteReport does. */
  private async transferOutRetryingOnce(bytes: Uint8Array): Promise<number> {
    try {
      return await this.device.nativeTransferOut(BRIDGE_OUT_ENDPOINT, BULK_OUT_TIMEOUT_MS, bytes);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/timed? ?out/i.test(message)) {
        throw error;
      }
      return this.device.nativeTransferOut(BRIDGE_OUT_ENDPOINT, BULK_OUT_TIMEOUT_MS, bytes);
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.usb.removeEventListener('disconnect', this.onDisconnect);
    const device = this.device;
    const interfaceNumber = this.interfaceNumber;
    // Let a request already sent finish before the interface is released.
    void this.queue
      .catch(() => undefined)
      .then(() => device.releaseInterface(interfaceNumber))
      .catch(() => undefined)
      .then(() => device.close())
      .catch(() => undefined);
    this.emit('close');
  }

  private controlSetup(request: number, value: number): ControlSetup {
    return {
      requestType: 'vendor',
      recipient: 'interface',
      request,
      value,
      index: this.interfaceNumber
    };
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed) {
      return Promise.reject(new CompanionTransportError('DS5 Bridge USB transport is closed.'));
    }
    const run = this.queue.catch(() => undefined).then(() => {
      if (this.closed) {
        throw new CompanionTransportError('DS5 Bridge USB transport is closed.');
      }
      return operation();
    });
    this.queue = run;
    return run;
  }
}
