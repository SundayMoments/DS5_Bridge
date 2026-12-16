import { describe, expect, it, vi } from 'vitest';
import { CompanionTransportError } from './companion-transport';
import {
  UsbCompanionTransport,
  bridgeUsbPath,
  describeOpenError,
  findBridgeInterfaceNumber,
  type UsbDeviceLike,
  type UsbLike
} from './usb-companion-transport';

type Endpoint = { endpointNumber: number; direction: string; type: string };
type InterfaceSpec = { interfaceNumber: number; interfaceClass: number; interfaceSubclass: number; endpoints: Endpoint[] };

const AUDIO_AND_HID: InterfaceSpec[] = [
  { interfaceNumber: 0, interfaceClass: 0x01, interfaceSubclass: 0x01, endpoints: [] },
  { interfaceNumber: 1, interfaceClass: 0x01, interfaceSubclass: 0x02, endpoints: [] },
  { interfaceNumber: 2, interfaceClass: 0x01, interfaceSubclass: 0x02, endpoints: [] },
  {
    interfaceNumber: 3,
    interfaceClass: 0x03,
    interfaceSubclass: 0x00,
    endpoints: [
      { endpointNumber: 4, direction: 'in', type: 'interrupt' },
      { endpointNumber: 3, direction: 'out', type: 'interrupt' }
    ]
  }
];

const BRIDGE_INTERFACES: InterfaceSpec[] = [
  ...AUDIO_AND_HID,
  { interfaceNumber: 4, interfaceClass: 0x03, interfaceSubclass: 0x01, endpoints: [{ endpointNumber: 6, direction: 'in', type: 'interrupt' }] },
  { interfaceNumber: 5, interfaceClass: 0xff, interfaceSubclass: 0x00, endpoints: [{ endpointNumber: 7, direction: 'out', type: 'bulk' }] }
];

function fakeDevice(options: {
  handle: string;
  vendorId?: number;
  productId?: number;
  bus?: string;
  ports?: number[];
  interfaces?: InterfaceSpec[];
}) {
  const device = {
    handle: options.handle,
    vendorId: options.vendorId ?? 0x054c,
    productId: options.productId ?? 0x0ce6,
    bus: options.bus ?? '02',
    ports: options.ports ?? [1],
    serialNumber: null,
    configuration: {
      interfaces: (options.interfaces ?? BRIDGE_INTERFACES).map((spec) => ({
        interfaceNumber: spec.interfaceNumber,
        alternates: [{
          interfaceClass: spec.interfaceClass,
          interfaceSubclass: spec.interfaceSubclass,
          endpoints: spec.endpoints
        }]
      }))
    },
    open: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    claimInterface: vi.fn(async (_interfaceNumber: number) => undefined),
    releaseInterface: vi.fn(async (_interfaceNumber: number) => undefined),
    nativeControlTransferIn: vi.fn(async (_setup: unknown, _timeout: number, length: number): Promise<Uint8Array | null> => {
      const report = new Uint8Array(length);
      report[0] = 0x01;
      return report;
    }),
    nativeControlTransferOut: vi.fn(async (_setup: unknown, _timeout: number, data?: Uint8Array | null) => data?.length ?? 0),
    nativeTransferOut: vi.fn(async (_endpoint: number, _timeout: number, data: Uint8Array) => data.length)
  };
  return device satisfies UsbDeviceLike;
}

function fakeUsb(devices: UsbDeviceLike[]) {
  const listeners = new Set<(event: { device: { handle: string } }) => void>();
  const usb = {
    devices,
    getDevices: vi.fn(async () => usb.devices),
    addEventListener: vi.fn((_type: 'disconnect', listener: (event: { device: { handle: string } }) => void) => {
      listeners.add(listener);
    }),
    removeEventListener: vi.fn((_type: 'disconnect', listener: (event: { device: { handle: string } }) => void) => {
      listeners.delete(listener);
    }),
    disconnect(handle: string) {
      for (const listener of [...listeners]) {
        listener({ device: { handle } });
      }
    },
    listenerCount: () => listeners.size
  };
  return usb satisfies UsbLike;
}

function report(id: number): number[] {
  const bytes = new Array<number>(64).fill(0);
  bytes[0] = id;
  bytes[1] = 0xaa;
  return bytes;
}

describe('findBridgeInterfaceNumber', () => {
  it('finds the vendor interface with bulk OUT endpoint 7', () => {
    expect(findBridgeInterfaceNumber(fakeDevice({ handle: 'a' }))).toBe(5);
  });

  it('returns null for a real DualSense, which has no vendor interface', () => {
    expect(findBridgeInterfaceNumber(fakeDevice({ handle: 'a', interfaces: AUDIO_AND_HID }))).toBeNull();
  });

  it('finds interface 1 on the bridge-only receiver', () => {
    const device = fakeDevice({
      handle: 'a',
      vendorId: 0x1209,
      productId: 0xdb08,
      interfaces: [
        { interfaceNumber: 0, interfaceClass: 0x03, interfaceSubclass: 0x00, endpoints: [] },
        { interfaceNumber: 1, interfaceClass: 0xff, interfaceSubclass: 0x00, endpoints: [{ endpointNumber: 7, direction: 'out', type: 'bulk' }] }
      ]
    });
    expect(findBridgeInterfaceNumber(device)).toBe(1);
  });
});

describe('bridgeUsbPath', () => {
  it('carries the persona IDs in the form the persona checks match', () => {
    expect(bridgeUsbPath({ vendorId: 0x054c, productId: 0x0ce6, bus: '02', ports: [1, 3] }))
      .toBe('usb:vid_054c&pid_0ce6:02-1.3');
  });
});

describe('UsbCompanionTransport.open', () => {
  it('opens the bridge, skips a real DualSense with the same IDs, and claims the vendor interface', async () => {
    const realController = fakeDevice({ handle: 'real', interfaces: AUDIO_AND_HID, ports: [2] });
    const bridge = fakeDevice({ handle: 'bridge', ports: [1] });
    const usb = fakeUsb([realController, bridge]);

    const transport = await UsbCompanionTransport.open({}, usb);

    expect(transport.path).toBe('usb:vid_054c&pid_0ce6:02-1');
    expect(realController.open).not.toHaveBeenCalled();
    expect(bridge.open).toHaveBeenCalledOnce();
    expect(bridge.claimInterface).toHaveBeenCalledWith(5);
    transport.close();
  });

  it('ignores devices with other IDs', async () => {
    const other = fakeDevice({ handle: 'other', vendorId: 0x046d, productId: 0xc52b });
    await expect(UsbCompanionTransport.open({}, fakeUsb([other]))).rejects.toThrow('No DS5 Bridge USB interface was found.');
    expect(other.open).not.toHaveBeenCalled();
  });

  it('opens the bridge at the requested path, ignoring case', async () => {
    const first = fakeDevice({ handle: 'first', ports: [1] });
    const second = fakeDevice({ handle: 'second', ports: [2] });

    const transport = await UsbCompanionTransport.open({ devicePath: 'USB:VID_054C&PID_0CE6:02-2' }, fakeUsb([first, second]));

    expect(transport.path).toBe('usb:vid_054c&pid_0ce6:02-2');
    expect(first.open).not.toHaveBeenCalled();
    expect(second.claimInterface).toHaveBeenCalledWith(5);
    transport.close();
  });

  it('reports a requested bridge that is not connected', async () => {
    const usb = fakeUsb([fakeDevice({ handle: 'a', ports: [1] })]);
    await expect(UsbCompanionTransport.open({ devicePath: 'usb:vid_054c&pid_0ce6:02-9' }, usb))
      .rejects.toThrow('DS5 Bridge usb:vid_054c&pid_0ce6:02-9 is not connected.');
  });

  it('closes the device again when the interface cannot be claimed', async () => {
    const bridge = fakeDevice({ handle: 'bridge' });
    bridge.claimInterface.mockRejectedValueOnce(new Error('could not open interface for exclusive access'));

    await expect(UsbCompanionTransport.open({}, fakeUsb([bridge])))
      .rejects.toThrow('Cannot open the DS5 Bridge at usb:vid_054c&pid_0ce6:02-1: could not open interface for exclusive access');
    expect(bridge.close).toHaveBeenCalledOnce();
  });

  it('keeps retrying while a bridge re-enumerates', async () => {
    const usb = fakeUsb([]);
    const bridge = fakeDevice({ handle: 'bridge', productId: 0x0df2 });
    usb.getDevices.mockImplementationOnce(async () => []).mockImplementationOnce(async () => [bridge]);

    const transport = await UsbCompanionTransport.open({ retryTimeoutMs: 1000, retryDelayMs: 1 }, usb);

    expect(transport.path).toBe('usb:vid_054c&pid_0df2:02-1');
    expect(usb.getDevices).toHaveBeenCalledTimes(2);
    transport.close();
  });
});

describe('describeOpenError', () => {
  const path = 'usb:vid_054c&pid_0ce6:02-1';

  it('points to the udev rule when Linux denies access', () => {
    const error = new Error('open error: permission denied (Permission denied (os error 13))');
    expect(describeOpenError(error, path, 'linux').message).toContain('Install the DS5 Bridge udev rule');
    expect(describeOpenError(error, path, 'darwin').message).not.toContain('udev');
  });

  it('does not blame the udev rule when another program holds the interface', () => {
    for (const message of ['claimInterface error: interface is busy', 'could not open interface for exclusive access']) {
      expect(describeOpenError(new Error(message), path, 'linux').message)
        .toBe(`Cannot open the DS5 Bridge at ${path}: ${message}`);
    }
  });
});

describe('UsbCompanionTransport requests', () => {
  async function openBridge() {
    const device = fakeDevice({ handle: 'bridge' });
    const usb = fakeUsb([device]);
    const transport = await UsbCompanionTransport.open({}, usb);
    return { device, usb, transport };
  }

  it('reads a report with vendor request 0x31 addressed to the interface', async () => {
    const { device, transport } = await openBridge();

    const result = await transport.getFeatureReport(0x0d);

    expect(device.nativeControlTransferIn).toHaveBeenCalledWith(
      { requestType: 'vendor', recipient: 'interface', request: 0x31, value: 0x0d, index: 5 },
      1000,
      64
    );
    expect(result).toHaveLength(64);
    expect(result[0]).toBe(0x01);
  });

  it('returns a short reply as received, as the Windows helper does', async () => {
    const { device, transport } = await openBridge();
    device.nativeControlTransferIn.mockResolvedValueOnce(Uint8Array.of(0x05, 1, 2));

    expect(await transport.getFeatureReport(0x05)).toEqual([0x05, 1, 2]);
  });

  it('fails a read the bridge stalls', async () => {
    const { device, transport } = await openBridge();
    device.nativeControlTransferIn.mockResolvedValueOnce(null);

    await expect(transport.getFeatureReport(0x99)).rejects.toThrow('rejected the request for report 0x99');
  });

  it('sends a feature report with vendor request 0x32 and the report ID as wValue', async () => {
    const { device, transport } = await openBridge();

    await transport.sendFeatureReport(report(0x02));

    const [setup, timeout, data] = device.nativeControlTransferOut.mock.calls[0];
    expect(setup).toEqual({ requestType: 'vendor', recipient: 'interface', request: 0x32, value: 0x02, index: 5 });
    expect(timeout).toBe(1000);
    expect(Array.from(data!)).toEqual(report(0x02));
  });

  it('rejects reports that are not 64 bytes', async () => {
    const { device, transport } = await openBridge();

    await expect(transport.sendFeatureReport([0x02, 1, 2])).rejects.toThrow('Expected 64 report bytes, received 3.');
    await expect(transport.write(new Array(65).fill(0))).rejects.toThrow('Expected 64 report bytes, received 65.');
    expect(device.nativeControlTransferOut).not.toHaveBeenCalled();
    expect(device.nativeTransferOut).not.toHaveBeenCalled();
  });

  it('writes reports to bulk OUT endpoint 7 and retries once after a timeout', async () => {
    const { device, transport } = await openBridge();
    device.nativeTransferOut.mockRejectedValueOnce(new Error('transferOut error: timed out'));

    await transport.write(report(0x07));

    expect(device.nativeTransferOut).toHaveBeenCalledTimes(2);
    const [endpoint, timeout, data] = device.nativeTransferOut.mock.calls[1];
    expect(endpoint).toBe(7);
    expect(timeout).toBe(35);
    expect(Array.from(data)).toEqual(report(0x07));
  });

  it('does not retry a write that fails for another reason, or times out twice', async () => {
    const { device, transport } = await openBridge();
    device.nativeTransferOut.mockRejectedValueOnce(new Error('transferOut error: endpoint not found'));
    await expect(transport.write(report(0x07))).rejects.toThrow('endpoint not found');
    expect(device.nativeTransferOut).toHaveBeenCalledTimes(1);

    device.nativeTransferOut
      .mockRejectedValueOnce(new Error('timed out'))
      .mockRejectedValueOnce(new Error('timed out'));
    await expect(transport.write(report(0x07))).rejects.toThrow('timed out');
    expect(device.nativeTransferOut).toHaveBeenCalledTimes(3);
  });

  it('fails a short write', async () => {
    const { device, transport } = await openBridge();
    device.nativeTransferOut.mockResolvedValueOnce(10);

    await expect(transport.write(report(0x07))).rejects.toThrow('short: 10/64 bytes');
  });

  it('runs requests one at a time, in order', async () => {
    const { device, transport } = await openBridge();
    const order: string[] = [];
    let releaseFirst!: () => void;
    device.nativeControlTransferIn.mockImplementationOnce(async () => {
      order.push('get start');
      await new Promise<void>((resolve) => { releaseFirst = resolve; });
      order.push('get end');
      return new Uint8Array(64);
    });
    device.nativeControlTransferOut.mockImplementationOnce(async () => {
      order.push('set');
      return 64;
    });

    const get = transport.getFeatureReport(0x01);
    const set = transport.sendFeatureReport(report(0x02));
    await vi.waitFor(() => expect(order).toEqual(['get start']));
    releaseFirst();
    await Promise.all([get, set]);

    expect(order).toEqual(['get start', 'get end', 'set']);
  });

  it('reports USB-layer failures as transport errors, and refusals by the bridge as plain errors', async () => {
    const { device, transport } = await openBridge();
    device.nativeControlTransferIn.mockRejectedValueOnce(new Error('controlTransferIn error: unknown (error 0xe00002ed)'));
    device.nativeControlTransferOut.mockRejectedValueOnce(new Error('controlTransferOut error: unknown (error 0xe00002ed)'));
    device.nativeTransferOut.mockRejectedValueOnce(new Error('transferOut error: disconnected'));

    const read = transport.getFeatureReport(0x03);
    await expect(read).rejects.toBeInstanceOf(CompanionTransportError);
    await expect(read).rejects.toThrow('DS5 Bridge USB read failed: controlTransferIn error: unknown (error 0xe00002ed)');
    await expect(transport.sendFeatureReport(report(0x02))).rejects.toBeInstanceOf(CompanionTransportError);
    await expect(transport.write(report(0x07))).rejects.toBeInstanceOf(CompanionTransportError);

    device.nativeControlTransferIn.mockResolvedValueOnce(null);
    const stalled = transport.getFeatureReport(0x99);
    await expect(stalled).rejects.toThrow('rejected the request');
    await expect(stalled).rejects.not.toBeInstanceOf(CompanionTransportError);

    device.nativeTransferOut.mockResolvedValueOnce(10);
    await expect(transport.write(report(0x07))).rejects.not.toBeInstanceOf(CompanionTransportError);
  });

  it('keeps serving requests after one fails', async () => {
    const { device, transport } = await openBridge();
    device.nativeControlTransferIn.mockRejectedValueOnce(new Error('pipe error'));

    await expect(transport.getFeatureReport(0x01)).rejects.toThrow('pipe error');
    await expect(transport.getFeatureReport(0x01)).resolves.toHaveLength(64);
  });
});

describe('UsbCompanionTransport close', () => {
  it('closes when its own bridge disconnects, and only then', async () => {
    const bridge = fakeDevice({ handle: 'bridge' });
    const usb = fakeUsb([bridge]);
    const transport = await UsbCompanionTransport.open({}, usb);
    const onClose = vi.fn();
    transport.on('close', onClose);

    usb.disconnect('some-other-device');
    expect(onClose).not.toHaveBeenCalled();

    usb.disconnect('bridge');
    expect(onClose).toHaveBeenCalledOnce();
    expect(usb.listenerCount()).toBe(0);
    await expect(transport.getFeatureReport(0x01)).rejects.toThrow('DS5 Bridge USB transport is closed.');
    await expect(transport.getFeatureReport(0x01)).rejects.toBeInstanceOf(CompanionTransportError);
  });

  it('releases the interface and closes the device once, after a request in flight', async () => {
    const bridge = fakeDevice({ handle: 'bridge' });
    const transport = await UsbCompanionTransport.open({}, fakeUsb([bridge]));
    let finishRead!: () => void;
    bridge.nativeControlTransferIn.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { finishRead = resolve; });
      return new Uint8Array(64);
    });
    const onClose = vi.fn();
    transport.on('close', onClose);

    const read = transport.getFeatureReport(0x01);
    await vi.waitFor(() => expect(finishRead).toBeTypeOf('function'));
    transport.close();
    transport.close();

    expect(onClose).toHaveBeenCalledOnce();
    expect(bridge.releaseInterface).not.toHaveBeenCalled();
    finishRead();
    await expect(read).resolves.toHaveLength(64);
    await vi.waitFor(() => expect(bridge.close).toHaveBeenCalledOnce());
    expect(bridge.releaseInterface).toHaveBeenCalledExactlyOnceWith(5);
  });
});
