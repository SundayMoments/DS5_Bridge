import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACK_RESULT,
  AUDIO_DEBUG_EVENT,
  CHORD_FUNCTION_EVENT_BASE,
  COMMAND_ID,
  COMPANION_USAGE,
  COMPANION_USAGE_PAGE,
  DEFAULT_CONTROLLER_PROFILE_ID,
  MAGIC,
  PROTOCOL_MAJOR,
  PROTOCOL_MINOR,
  REPORT_ID,
  REPORT_LENGTH,
  SHORTCUT_EVENT
} from '../shared/protocol';

const hidMock = vi.hoisted(() => {
  process.env.DS5_BRIDGE_AUDIO_DEBUG_DIAGNOSTICS = '1';

  const state = {
    devicesList: [] as Array<Record<string, unknown>>,
    openDevices: new Map<string, MockHidDevice>()
  };

  function HidConstructor(this: unknown, devicePath: string) {
    const device = state.openDevices.get(devicePath);
    if (!device) {
      throw new Error(`Unexpected HID open: ${devicePath}`);
    }
    return device;
  }

  return {
    state,
    devices: vi.fn(() => state.devicesList),
    HID: vi.fn(HidConstructor)
  };
});

const winUsbTransportMock = vi.hoisted(() => ({
  open: vi.fn(async (options?: { devicePath?: string }) => {
    if (options?.devicePath) {
      const selected = [...hidMock.state.openDevices.values()].find((candidate) => (
        candidate.path.toLowerCase() === options.devicePath!.toLowerCase()
      ));
      if (!selected) {
        throw new Error('Selected WinUSB bridge transport is unavailable');
      }
      return selected;
    }
    const listedPath = hidMock.state.devicesList[0]?.path;
    const device = (typeof listedPath === 'string' ? hidMock.state.openDevices.get(listedPath) : null)
      ?? hidMock.state.openDevices.values().next().value;
    if (!device) {
      throw new Error('No WinUSB bridge transport');
    }
    return device;
  })
}));

const audioHelperMock = vi.hoisted(() => ({
  playBridgeHapticsTestPattern: vi.fn(async () => undefined),
  playBridgeSpeakerTestTone: vi.fn(async () => undefined),
  listBridges: vi.fn(async () => ({ bridges: [], hidDevices: [] })),
  setAudioHelperBridgeTarget: vi.fn()
}));

vi.mock('node-hid', () => ({
  default: {
    devices: hidMock.devices,
    HID: hidMock.HID
  }
}));

vi.mock('./winusb-companion-transport', () => ({
  WinUsbCompanionTransport: {
    open: winUsbTransportMock.open
  }
}));

vi.mock('./audio-helper', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./audio-helper')>();
  return {
    ...actual,
    playBridgeHapticsTestPattern: audioHelperMock.playBridgeHapticsTestPattern,
    playBridgeSpeakerTestTone: audioHelperMock.playBridgeSpeakerTestTone,
    listBridges: audioHelperMock.listBridges,
    setAudioHelperBridgeTarget: audioHelperMock.setAudioHelperBridgeTarget
  };
});

// The resident census helper is covered by bridge-census-client.test.ts; here
// each census is the mocked list.
const censusClientMock = vi.hoisted(() => ({ resident: true }));
vi.mock('./bridge-census-client', () => ({
  BridgeCensusClient: class {
    list() {
      return audioHelperMock.listBridges();
    }

    isResident() {
      return censusClientMock.resident;
    }

    stop() {}
  }
}));

import { BridgeService } from './bridge-service';
import { SettingsStore } from './settings-store';

type StatusOverrides = {
  controllerConnected?: boolean;
  batteryPercent?: number;
  speakerVolumePercent?: number;
  speakerGainLevel?: number;
  idleDisconnectTimeoutMinutes?: number;
  settingsRevision?: number;
  uptimeSeconds?: number;
  protocolMajor?: number;
  protocolMinor?: number;
  magic?: string;
  firmwareMajor?: number;
  firmwareMinor?: number;
  firmwarePatch?: number;
  firmwareFlags?: number;
  statusFlags?: number;
  hostPersonaMode?: 'dualsense' | 'dualsense-edge' | 'xbox' | 'ds4';
  supportedHostPersonaModesMask?: number;
  micMuted?: boolean;
  wakeOnConnectEnabled?: boolean;
};

// Sent ahead to a bridge that is still waiting for a controller.
const SPEAKER_SETTINGS_COMMANDS = [
  COMMAND_ID.SET_SPEAKER_GAIN_AUTO,
  COMMAND_ID.SET_SPEAKER_GAIN,
  COMMAND_ID.SET_HEADPHONES_ONLY,
  COMMAND_ID.SET_SPEAKER_VOLUME
];

const FULL_REAPPLY_COMMANDS = [
  COMMAND_ID.SET_LIGHTBAR_RESTORE_ENABLED,
  COMMAND_ID.SET_LIGHTBAR_COLOR,
  COMMAND_ID.SET_LIGHTBAR_OVERRIDE,
  COMMAND_ID.SET_LIGHTBAR_BATTERY_MODE,
  COMMAND_ID.SET_MUTE_BUTTON_ACTION,
  COMMAND_ID.SET_RADIAL_DEADZONES,
  COMMAND_ID.SET_HAPTICS_GAIN,
  COMMAND_ID.SET_HAPTICS_BUFFER_LENGTH,
  COMMAND_ID.SET_AUDIO_INTERLEAVE,
  COMMAND_ID.SET_AUDIO_REACTIVE_HAPTICS,
  COMMAND_ID.SET_CLASSIC_RUMBLE_GAIN,
  COMMAND_ID.SET_CLASSIC_RUMBLE_V1,
  COMMAND_ID.SET_TRIGGER_EFFECT_INTENSITY,
  // Auto speaker gain is set before the gain level, whose route refresh then
  // already carries the game's amp settings.
  COMMAND_ID.SET_SPEAKER_GAIN_AUTO,
  COMMAND_ID.SET_SPEAKER_GAIN,
  COMMAND_ID.SET_HEADPHONES_ONLY,
  COMMAND_ID.SET_SPEAKER_VOLUME,
  // The mic is enabled by default, so its mute state is set before enabling.
  COMMAND_ID.SET_MIC_VOLUME,
  COMMAND_ID.SET_MIC_MUTE,
  COMMAND_ID.SET_DUPLEX_ENABLED,
  COMMAND_ID.SET_LED_ENABLED,
  COMMAND_ID.SET_PLAYER_LED_ENABLED,
  COMMAND_ID.SET_IDLE_DISCONNECT_ENABLED,
  COMMAND_ID.SET_IDLE_DISCONNECT_TIMEOUT,
  COMMAND_ID.SET_USB_SUSPEND_DISCONNECT_ENABLED,
  COMMAND_ID.SET_DOCK_POWER_OFF_ENABLED,
  COMMAND_ID.SET_WAKE_ON_CONNECT,
  COMMAND_ID.SET_SLEEP_KEYBIND_ENABLED,
  COMMAND_ID.SET_SPEAKER_VOLUME_SHORTCUT_ENABLED,
  COMMAND_ID.SET_BUTTON_REMAP,
  COMMAND_ID.SET_CHORD_BINDINGS,
  COMMAND_ID.SET_EDGE_PROFILE_SWITCHING_BLOCKED,
  COMMAND_ID.SET_POLLING_RATE_MODE,
  COMMAND_ID.SET_HOST_PERSONA
];

class MockHidDevice extends EventEmitter {
  path = 'winusb-path';
  status = statusReport();
  audioDebugReports: number[][] = [];
  audioStatsReports: number[][] = [];
  audioStatusReports: number[][] = [];
  firmwareLogReports: number[][] = [];
  deviceIdentity = deviceIdentityReport();
  /** Firmware before 2.0 has no reset evidence report. */
  resetEvidence: number[] | null = null;
  shortcutEvents: number[] = [];
  inputReports: number[][] = [];
  shortcutReadError: Error | null = null;
  featureReportIds: number[] = [];
  sentReports: number[][] = [];
  outReports: number[][] = [];
  ackResults: number[] = [];
  ackReports: number[][] = [];
  writeError: Error | null = null;
  statusReadError: Error | null = null;
  ackReadErrorOnce: Error | null = null;
  featureReportWriteErrorOnce: Error | null = null;
  closeCount = 0;
  settingsRevision = 0;
  fixedAckRevision: number | null = null;

  constructor() {
    super();
  }

  getFeatureReport(reportId: number, length: number): number[] {
    expect(length).toBe(REPORT_LENGTH);
    this.featureReportIds.push(reportId);
    if (reportId === REPORT_ID.STATUS) {
      if (this.statusReadError) {
        throw this.statusReadError;
      }
      return [...this.status];
    }
    if (reportId === REPORT_ID.ACK) {
      if (this.ackReadErrorOnce) {
        const error = this.ackReadErrorOnce;
        this.ackReadErrorOnce = null;
        throw error;
      }
      const queuedAck = this.ackReports.shift();
      if (queuedAck) {
        return [...queuedAck];
      }
      const command = this.sentReports.at(-1);
      const result = this.ackResults.shift() ?? ACK_RESULT.OK;
      if (result === ACK_RESULT.OK && this.fixedAckRevision === null) {
        this.settingsRevision = (this.settingsRevision + 1) & 0xffff;
      }
      return ackReport({
        commandId: command?.[7] ?? 0,
        sequence: command?.[8] ?? 0,
        result,
        settingsRevision: this.fixedAckRevision ?? this.settingsRevision
      });
    }
    if (reportId === REPORT_ID.AUDIO_DEBUG) {
      return [...(this.audioDebugReports.shift() ?? audioDebugReport())];
    }
    if (reportId === REPORT_ID.AUDIO_STATS) {
      return [...(this.audioStatsReports.shift() ?? audioStatsReport())];
    }
    if (reportId === REPORT_ID.AUDIO_STATUS) {
      return [...(this.audioStatusReports.shift() ?? audioStatusReport())];
    }
    if (reportId === REPORT_ID.DEVICE_IDENTITY) {
      return [...this.deviceIdentity];
    }
    if (reportId === REPORT_ID.RESET_EVIDENCE) {
      if (!this.resetEvidence) {
        throw new Error('Unexpected report ID: 19');
      }
      return [...this.resetEvidence];
    }
    if (reportId === REPORT_ID.FIRMWARE_LOG) {
      return [...(this.firmwareLogReports.shift() ?? firmwareLogReport([], { enabled: false }))];
    }
    if (reportId === REPORT_ID.INPUT) {
      if (this.shortcutReadError) {
        throw this.shortcutReadError;
      }
      return [...(this.inputReports.shift() ?? shortcutEventReport(this.shortcutEvents.shift() ?? 0))];
    }
    throw new Error(`Unexpected report ID: ${reportId}`);
  }

  sendFeatureReport(report: number[]): number {
    this.sentReports.push([...report]);
    if (this.featureReportWriteErrorOnce) {
      const error = this.featureReportWriteErrorOnce;
      this.featureReportWriteErrorOnce = null;
      throw error;
    }
    return report.length;
  }

  write(report: number[]): number {
    if (this.writeError) {
      throw this.writeError;
    }
    this.outReports.push([...report]);
    return report.length;
  }

  queueShortcutEvent(event: number): void {
    this.shortcutEvents.push(event);
  }

  close(): void {
    this.closeCount += 1;
  }
}

function companionDeviceInfo(devicePath = 'companion-path') {
  return {
    path: devicePath,
    vendorId: 0x054c,
    productId: 0x0ce6,
    usagePage: COMPANION_USAGE_PAGE,
    usage: COMPANION_USAGE,
    product: 'DS5 Bridge Companion',
    manufacturer: 'DS5 Bridge',
    interface: 4
  };
}

function normalFirmwareDeviceInfo() {
  return {
    path: 'dualsense-path',
    vendorId: 0x054c,
    productId: 0x0ce6,
    usagePage: 0x0001,
    usage: 0x0005,
    product: 'DualSense Wireless Controller',
    manufacturer: 'Sony Interactive Entertainment',
    interface: 0
  };
}

function writeU16(report: number[], offset: number, value: number): void {
  report[offset] = value & 0xff;
  report[offset + 1] = (value >> 8) & 0xff;
}

function writeU32(report: number[], offset: number, value: number): void {
  report[offset] = value & 0xff;
  report[offset + 1] = (value >> 8) & 0xff;
  report[offset + 2] = (value >> 16) & 0xff;
  report[offset + 3] = (value >> 24) & 0xff;
}

function writeMagic(report: number[], magic = MAGIC): void {
  report[1] = magic.charCodeAt(0);
  report[2] = magic.charCodeAt(1);
  report[3] = magic.charCodeAt(2);
  report[4] = magic.charCodeAt(3);
}

function writeVersion(report: number[]): void {
  report[5] = PROTOCOL_MAJOR;
  report[6] = PROTOCOL_MINOR;
}

function statusReport(overrides: StatusOverrides = {}): number[] {
  const report = new Array<number>(REPORT_LENGTH).fill(0);
  report[0] = REPORT_ID.STATUS;
  writeMagic(report, overrides.magic);
  report[5] = overrides.protocolMajor ?? PROTOCOL_MAJOR;
  report[6] = overrides.protocolMinor ?? PROTOCOL_MINOR;
  report[7] = overrides.controllerConnected ?? true ? 1 : 0;
  report[8] = 1;
  report[9] = overrides.batteryPercent ?? 78;
  report[10] = 1;
  report[11] = 1;
  report[12] = 1;
  writeU16(report, 13, 100);
  report[15] = 1;
  report[16] = 1;
  writeU16(report, 17, overrides.settingsRevision ?? 0);
  report[19] = ACK_RESULT.OK;
  report[20] = overrides.statusFlags ?? 0xb0;
  writeU32(report, 21, overrides.uptimeSeconds ?? 10);
  report[25] = overrides.firmwareMajor ?? 1;
  report[26] = overrides.firmwareMinor ?? 6;
  report[27] = overrides.firmwarePatch ?? 3;
  report[28] = overrides.firmwareFlags ?? 1;
  writeU16(report, 29, overrides.speakerVolumePercent ?? 30);
  writeU16(report, 43, overrides.idleDisconnectTimeoutMinutes ?? 15);
  report[48] = overrides.hostPersonaMode === 'dualsense-edge'
    ? 7
    : overrides.hostPersonaMode === 'xbox'
      ? 1
      : overrides.hostPersonaMode === 'ds4' ? 2 : 0;
  report[49] = overrides.supportedHostPersonaModesMask ?? 0;
  report[50] = overrides.wakeOnConnectEnabled === false ? 0 : 1;
  report[51] = overrides.micMuted ? 1 : 0;
  report[57] = overrides.speakerGainLevel ?? 4;
  return report;
}

function deviceIdentityReport(options: {
  bridgeId?: string | null;
  address?: string | null;
  name?: string;
  connected?: boolean;
  pairingActive?: boolean;
  linkKeyKnown?: boolean;
  linkKeyType?: number;
  vendorId?: number;
  productId?: number;
} = {}): number[] {
  const report = new Array<number>(REPORT_LENGTH).fill(0);
  report[0] = REPORT_ID.DEVICE_IDENTITY;
  writeMagic(report);
  writeVersion(report);
  report[7] = options.bridgeId === undefined ? 1 : 2;
  const address = options.address === undefined ? 'AA:BB:CC:DD:EE:FF' : options.address;
  report[8] = (address ? 0x01 : 0)
    | (options.linkKeyKnown === false ? 0 : 0x02)
    | (options.connected === false ? 0 : 0x04)
    | (options.pairingActive ? 0x08 : 0);
  report[9] = options.linkKeyType ?? 5;
  if (address) {
    [...address].forEach((value, index) => {
      report[10 + index] = value.charCodeAt(0);
    });
  }
  [...(options.name ?? 'DualSense')].forEach((value, index) => {
    report[28 + index] = value.charCodeAt(0);
  });
  writeU16(report, 52, options.vendorId ?? 0x054c);
  writeU16(report, 54, options.productId ?? 0x0ce6);
  if (options.bridgeId) {
    const bytes = options.bridgeId.match(/.{2}/g) ?? [];
    bytes.slice(0, 8).forEach((value, index) => {
      report[56 + index] = Number.parseInt(value, 16);
    });
  }
  return report;
}

function ackReport(options: {
  commandId: number;
  sequence: number;
  result: number;
  settingsRevision: number;
  protocolMajor?: number;
  protocolMinor?: number;
}): number[] {
  const report = new Array<number>(REPORT_LENGTH).fill(0);
  report[0] = REPORT_ID.ACK;
  writeMagic(report);
  report[5] = options.protocolMajor ?? PROTOCOL_MAJOR;
  report[6] = options.protocolMinor ?? PROTOCOL_MINOR;
  report[7] = options.commandId;
  report[8] = options.sequence;
  report[9] = options.result;
  writeU16(report, 11, options.settingsRevision);
  writeU32(report, 13, 12);
  return report;
}

function shortcutEventReport(event = 0): number[] {
  const report = new Array<number>(REPORT_LENGTH).fill(0);
  report[0] = REPORT_ID.INPUT;
  report[1] = event;
  return report;
}

function audioDebugReport(events: Array<{
  sequence: number;
  timeUs: number;
  eventCode: number;
  args: number[];
}> = [], droppedCount = 0): number[] {
  const report = new Array<number>(REPORT_LENGTH).fill(0);
  report[0] = REPORT_ID.AUDIO_DEBUG;
  writeMagic(report);
  writeVersion(report);
  report[7] = Math.min(events.length, 3);
  report[8] = 14;
  writeU32(report, 9, events.at(-1)?.sequence ?? 0);
  writeU16(report, 13, droppedCount);
  events.slice(0, 3).forEach((event, index) => {
    const offset = 15 + index * 14;
    writeU32(report, offset, event.sequence);
    writeU32(report, offset + 4, event.timeUs);
    report[offset + 8] = event.eventCode;
    for (let argIndex = 0; argIndex < 5; argIndex += 1) {
      report[offset + 9 + argIndex] = event.args[argIndex] ?? 0;
    }
  });
  return report;
}

function audioStatsReport(values: Partial<{
  usbAudioGapMaxUs: number;
  usbAudioGapOver1500Count: number;
  opusEncodeMaxUs: number;
  opusEncodeOverBudgetCount: number;
  audio0x36EnqueueToSendMaxUs: number;
  audio0x36SendGapMaxUs: number;
  audio0x36LateCountOver12000Us: number;
  audio0x36DropOldestCount: number;
  audioGenerationDropCount: number;
  nonAudioReportsBetweenAudioMax: number;
  btAudioQueueDepthMax: number;
  audio0x36EnqueuedCount: number;
  audio0x36SentCount: number;
  criticalStarvingAudioCount: number;
}> = {}): number[] {
  const report = new Array<number>(REPORT_LENGTH).fill(0);
  report[0] = REPORT_ID.AUDIO_STATS;
  writeMagic(report);
  writeVersion(report);
  report[7] = 1;
  writeU32(report, 8, values.usbAudioGapMaxUs ?? 0);
  writeU32(report, 12, values.usbAudioGapOver1500Count ?? 0);
  writeU32(report, 16, values.opusEncodeMaxUs ?? 0);
  writeU32(report, 20, values.opusEncodeOverBudgetCount ?? 0);
  writeU32(report, 24, values.audio0x36EnqueueToSendMaxUs ?? 0);
  writeU32(report, 28, values.audio0x36SendGapMaxUs ?? 0);
  writeU32(report, 32, values.audio0x36LateCountOver12000Us ?? 0);
  writeU32(report, 36, values.audio0x36DropOldestCount ?? 0);
  writeU32(report, 40, values.audioGenerationDropCount ?? 0);
  writeU32(report, 44, values.nonAudioReportsBetweenAudioMax ?? 0);
  writeU32(report, 48, values.btAudioQueueDepthMax ?? 0);
  writeU32(report, 52, values.audio0x36EnqueuedCount ?? 0);
  writeU32(report, 56, values.audio0x36SentCount ?? 0);
  writeU32(report, 60, values.criticalStarvingAudioCount ?? 0);
  return report;
}

function audioStatusReport(overrides: Partial<{
  duplexRequested: boolean;
  duplexActive: boolean;
  controllerStateReady: boolean;
  headsetPlugged: boolean;
  headsetAudioRoute: boolean;
  micUsbConcealCount: number;
  micPlcCount: number;
}> = {}): number[] {
  const report = new Array<number>(REPORT_LENGTH).fill(0);
  report[0] = REPORT_ID.AUDIO_STATUS;
  writeMagic(report);
  writeVersion(report);
  report[7] = 1;
  report[9] = (overrides.duplexRequested ? 0x10 : 0x00)
    | (overrides.duplexActive ? 0x20 : 0x00)
    | (overrides.controllerStateReady ? 0x40 : 0x00);
  report[10] = (overrides.headsetPlugged ? 0x01 : 0x00)
    | (overrides.headsetAudioRoute ? 0x02 : 0x00);
  writeU32(report, 49, overrides.micUsbConcealCount ?? 0);
  writeU32(report, 53, overrides.micPlcCount ?? 0);
  return report;
}

function stickInputReport(
  raw: { lx: number; ly: number; rx: number; ry: number },
  sequence: number,
  event = 0
): number[] {
  const report = shortcutEventReport(event);
  report[2] = 1;
  report[3] = 0x01;
  report[4] = raw.lx;
  report[5] = raw.ly;
  report[6] = raw.rx;
  report[7] = raw.ry;
  writeU32(report, 8, sequence);
  return report;
}

function firmwareLogReport(bytes: number[], options: {
  enabled?: boolean;
  sequence?: number;
  nextSequence?: number;
  droppedBytes?: number;
} = {}): number[] {
  const report = new Array<number>(REPORT_LENGTH).fill(0);
  report[0] = REPORT_ID.FIRMWARE_LOG;
  writeMagic(report);
  writeVersion(report);
  report[7] = options.enabled === false ? 0 : 0x01;
  report[8] = Math.min(bytes.length, 43);
  writeU32(report, 9, options.sequence ?? 0);
  writeU32(report, 13, options.nextSequence ?? bytes.length);
  writeU32(report, 17, options.droppedBytes ?? 0);
  bytes.slice(0, 43).forEach((value, index) => {
    report[21 + index] = value;
  });
  return report;
}

function createService(initialSettings?: Parameters<SettingsStore['update']>[0]): { service: BridgeService; tempDir: string } {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'ds5-bridge-companion-'));
  const settingsStore = new SettingsStore(tempDir);
  if (initialSettings) {
    settingsStore.update(initialSettings);
  }
  return {
    service: new BridgeService(settingsStore),
    tempDir
  };
}

async function poll(service: BridgeService): Promise<void> {
  await (service as unknown as { poll(): Promise<void> }).poll();
}

async function pollAndPublishErrors(service: BridgeService): Promise<void> {
  try {
    await poll(service);
  } catch (error) {
    (service as unknown as { publishError(error: unknown): void }).publishError(error);
  }
}

async function pollShortcut(service: BridgeService): Promise<void> {
  await (service as unknown as { pollShortcutEvent(): Promise<void> }).pollShortcutEvent();
}

async function flushShortcutActions(service: BridgeService): Promise<void> {
  await (service as unknown as { shortcutActionQueue: Promise<void> }).shortcutActionQueue;
}

async function flushReapply(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function flushImmediate(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

/** A persona switch reattaches the bridge's USB: the transport closes and the next poll opens it again. */
async function reattachAfterPersonaSwitch(device: MockHidDevice): Promise<void> {
  device.emit('close');
  await flushImmediate();
}

describe('BridgeService', () => {
  let tempDirs: string[] = [];
  let services: BridgeService[] = [];

  beforeEach(() => {
    hidMock.state.devicesList = [];
    hidMock.state.openDevices.clear();
    hidMock.devices.mockClear();
    hidMock.HID.mockClear();
    winUsbTransportMock.open.mockClear();
    audioHelperMock.playBridgeHapticsTestPattern.mockClear();
    audioHelperMock.playBridgeSpeakerTestTone.mockClear();
    audioHelperMock.listBridges.mockReset();
    audioHelperMock.listBridges.mockResolvedValue({ bridges: [], hidDevices: [] });
    audioHelperMock.setAudioHelperBridgeTarget.mockClear();
    tempDirs = [];
    services = [];
  });

  afterEach(async () => {
    await Promise.allSettled(services.map((service) => service.stop()));
    for (const tempDir of tempDirs) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  function serviceFixture(initialSettings?: Parameters<SettingsStore['update']>[0]): BridgeService {
    const fixture = createService(initialSettings);
    tempDirs.push(fixture.tempDir);
    services.push(fixture.service);
    return fixture.service;
  }

  it('reports no bridge when no matching HID device is present', async () => {
    const service = serviceFixture();

    await poll(service);

    expect(service.getSnapshot().state).toBe('no-bridge');
    expect(service.getSnapshot().message).toBe('No bridge detected');
  });

  it('reports normal firmware when only the game-facing DualSense HID exists', async () => {
    const service = serviceFixture();
    hidMock.state.devicesList = [normalFirmwareDeviceInfo()];

    await poll(service);

    expect(service.getSnapshot().state).toBe('normal-firmware');
    expect(service.getSnapshot().message).toBe('Companion firmware required');
  });

  it('does not repeat full HID discovery during disconnected polling', async () => {
    const service = serviceFixture();

    await poll(service);
    await poll(service);
    await poll(service);

    expect(hidMock.devices).toHaveBeenCalledTimes(1);

    hidMock.state.devicesList = [normalFirmwareDeviceInfo()];
    const refreshed = await service.refreshBridgeDevices();

    expect(hidMock.devices).toHaveBeenCalledTimes(2);
    expect(refreshed.state).toBe('normal-firmware');
    expect(refreshed.message).toBe('Companion firmware required');
  });

  it('connects when the Pico enumerates after the initial HID discovery', async () => {
    const service = serviceFixture();

    await poll(service);
    await poll(service);
    expect(service.getSnapshot().state).toBe('no-bridge');
    expect(hidMock.devices).toHaveBeenCalledTimes(1);

    const device = new MockHidDevice();
    hidMock.state.openDevices.set('companion-path', device);
    await poll(service);

    expect(service.getSnapshot().state).toBe('connected');
    expect(service.getSnapshot().message).toBe('Companion firmware connected');
    expect(winUsbTransportMock.open).toHaveBeenCalledTimes(3);
    expect(hidMock.devices).toHaveBeenCalledTimes(1);
  });

  it('treats WinUSB transport close as a bridge disconnect', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);

    device.emit('close');
    await flushImmediate();

    expect(service.getSnapshot().state).toBe('no-bridge');
    expect(service.getSnapshot().message).toBe('No bridge detected');
  });

  it('does not mark the bridge disconnected when optional shortcut feature polling fails', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.shortcutReadError = new Error('could not read from HID device');
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);

    expect(service.getSnapshot().state).toBe('connected');
    expect(service.getSnapshot().message).toBe('Companion firmware connected');
  });

  it('retries shortcut polling after a transient shortcut report read failure', async () => {
    const service = serviceFixture({
      duplexMicEnabled: true,
      micMuted: true,
      muteButtonMode: 'normal'
    });
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false, micMuted: true });
    device.shortcutReadError = new Error('could not read from HID device');
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await pollShortcut(service);

    device.shortcutReadError = null;
    (service as unknown as { shortcutFeaturePollRetryAt: number }).shortcutFeaturePollRetryAt = 0;
    device.queueShortcutEvent(SHORTCUT_EVENT.MIC_MUTE_OFF);
    await pollShortcut(service);
    await flushImmediate();

    expect(service.getSnapshot().settings.micMuted).toBe(false);
  });

  it('leaves the 20 Hz shortcut timer idle while no controller is connected', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);
    const runShortcutPoll = () => (service as unknown as { runShortcutPoll(): void }).runShortcutPoll();

    await poll(service);
    const reads = () => device.featureReportIds.filter((id) => id === REPORT_ID.INPUT).length;
    const afterStatusPoll = reads();
    runShortcutPoll();
    await flushImmediate();
    expect(reads()).toBe(afterStatusPoll);

    device.status = statusReport({ controllerConnected: true });
    await poll(service);
    const afterConnect = reads();
    runShortcutPoll();
    await flushImmediate();
    expect(reads()).toBe(afterConnect + 1);
  });

  it('does not start the companion interrupt input read loop', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);

    expect(device.listenerCount('data')).toBe(0);
  });

  it('publishes raw stick movement only while the deadzone preview lease is active', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);
    await poll(service);

    device.inputReports.push(stickInputReport({ lx: 140, ly: 128, rx: 200, ry: 64 }, 7));
    service.requestStickInputPreview();
    await pollShortcut(service);

    expect(service.getSnapshot().stickInputPreview).toEqual({
      sequence: 7,
      raw: { lx: 140, ly: 128, rx: 200, ry: 64 }
    });
    expect(service.releaseStickInputPreview().stickInputPreview).toBeNull();

    device.inputReports.push(stickInputReport({ lx: 255, ly: 255, rx: 0, ry: 0 }, 8));
    await pollShortcut(service);
    expect(service.getSnapshot().stickInputPreview).toBeNull();
  });

  it('blocks emergency Windows device repair while a controller is connected to the bridge', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: true });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);

    await expect(service.repairWindowsDeviceCache()).rejects.toThrow(
      'Disconnect the controller from the bridge before running emergency device repair.'
    );
  });

  it('polls audio debug diagnostics during normal polling', async () => {
    const fixture = createService();
    tempDirs.push(fixture.tempDir);
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    device.audioDebugReports.push(audioDebugReport([
      {
        sequence: 7,
        timeUs: 123456,
        eventCode: AUDIO_DEBUG_EVENT.RESET_GAP,
        args: [1, 2, 255, 9, 2]
      }
    ], 3));
    device.audioStatsReports.push(audioStatsReport({
      usbAudioGapMaxUs: 2100,
      audio0x36SendGapMaxUs: 13000,
      nonAudioReportsBetweenAudioMax: 3
    }));
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(fixture.service);

    const snapshot = fixture.service.getSnapshot();
    expect(snapshot.diagnostics.audioDebugDroppedCount).toBe(3);
    expect(snapshot.diagnostics.audioDebugLogPath).toBeNull();
    expect(snapshot.diagnostics.audioDebugStats?.usbAudioGapMaxUs).toBe(2100);
    expect(snapshot.diagnostics.audioDebugLogLines).toEqual([
      '#7 t=123456us [Audio] RESET: gap detected audio_fifo=1 opus_ready=2 gap_ms=255+ packet=9 skip=2',
      '[AudioStats] version=1 usbAudioGapMaxUs=2100 usbAudioGapOver1500Count=0 opusEncodeMaxUs=0 opusEncodeOverBudgetCount=0 audio0x36EnqueueToSendMaxUs=0 audio0x36SendGapMaxUs=13000 audio0x36LateCountOver12000Us=0 audio0x36DropOldestCount=0 audioGenerationDropCount=0 nonAudioReportsBetweenAudioMax=3 btAudioQueueDepthMax=0 audio0x36EnqueuedCount=0 audio0x36SentCount=0 criticalStarvingAudioCount=0'
    ]);
    expect(device.featureReportIds).toContain(REPORT_ID.AUDIO_DEBUG);
    expect(device.featureReportIds).toContain(REPORT_ID.AUDIO_STATS);
    expect(existsSync(path.join(fixture.tempDir, 'logs'))).toBe(false);
  });

  it('rejects companion candidates with bad magic or unsupported protocol', async () => {
    const badMagicService = serviceFixture();
    const badMagicDevice = new MockHidDevice();
    badMagicDevice.status = statusReport({ magic: 'NOPE' });
    hidMock.state.devicesList = [companionDeviceInfo('bad-magic')];
    hidMock.state.openDevices.set('bad-magic', badMagicDevice);

    await poll(badMagicService);

    expect(badMagicService.getSnapshot().state).toBe('incompatible');

    const badVersionService = serviceFixture();
    const badVersionDevice = new MockHidDevice();
    badVersionDevice.status = statusReport({ protocolMajor: 2 });
    hidMock.state.devicesList = [companionDeviceInfo('bad-version')];
    hidMock.state.openDevices.set('bad-version', badVersionDevice);

    await pollAndPublishErrors(badVersionService);

    expect(badVersionService.getSnapshot().state).toBe('incompatible');
    expect(badVersionService.getSnapshot().message).toBe('Firmware 1.6.1 update required');
    expect(badVersionService.getSnapshot().diagnostics.lastError).toContain('Firmware update required');
  });

  it('requires users to update pre-1.6.1 bridge firmware', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ firmwareMajor: 0, firmwareMinor: 5, firmwarePatch: 15 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);

    const snapshot = service.getSnapshot();
    expect(snapshot.state).toBe('incompatible');
    expect(snapshot.message).toBe('Firmware 1.6.1 update required');
    expect(snapshot.status?.firmwareVersion).toBe('0.5.15');
    expect(snapshot.diagnostics.lastError).toContain('Update the bridge firmware to 1.6.1 or newer');
    expect(snapshot.diagnostics.firmwareUpdateAvailable).toBeNull();
    expect(device.sentReports).toEqual([]);
  });

  it('surfaces a compatible older bridge firmware as an available update', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ firmwareMajor: 1, firmwareMinor: 6, firmwarePatch: 3 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);

    const snapshot = service.getSnapshot();
    expect(snapshot.state).toBe('connected');
    expect(snapshot.status?.firmwareVersion).toBe('1.6.3');
    expect(snapshot.diagnostics.lastError).toBeNull();
    expect(snapshot.diagnostics.firmwareUpdateAvailable).toEqual({
      currentVersion: '1.6.3',
      availableVersion: '2.1.0'
    });
  });

  it('does not surface an available update for the bundled bridge firmware', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ firmwareMajor: 2, firmwareMinor: 1, firmwarePatch: 0 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);

    const snapshot = service.getSnapshot();
    expect(snapshot.state).toBe('connected');
    expect(snapshot.status?.firmwareVersion).toBe('2.1.0');
    expect(snapshot.diagnostics.firmwareUpdateAvailable).toBeNull();
  });

  it('reapplies saved settings once per companion session and again after uptime drops', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.settingsRevision = 4;
    device.status = statusReport({ controllerConnected: true, settingsRevision: 4, uptimeSeconds: 30 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await flushReapply();

    expect(service.getSnapshot().state).toBe('connected');
    expect(device.sentReports.map((report) => report[7])).toEqual(FULL_REAPPLY_COMMANDS);

    device.status = statusReport({
      controllerConnected: true,
      settingsRevision: device.settingsRevision,
      uptimeSeconds: 30
    });
    await poll(service);
    await flushReapply();
    expect(device.sentReports).toHaveLength(FULL_REAPPLY_COMMANDS.length);

    device.status = statusReport({
      controllerConnected: true,
      settingsRevision: device.settingsRevision,
      uptimeSeconds: 1
    });
    await poll(service);
    await flushReapply();
    expect(device.sentReports).toHaveLength(FULL_REAPPLY_COMMANDS.length * 2);
  });

  it('reapplies settings and restarts audio haptics after reconnecting in the same companion session', async () => {
    const service = serviceFixture({ audioReactiveHapticsEnabled: true });
    const device = new MockHidDevice();
    device.settingsRevision = 4;
    device.status = statusReport({ controllerConnected: true, settingsRevision: 4, uptimeSeconds: 30 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    let running = false;
    const start = vi.fn(async () => {
      running = true;
    });
    const stop = vi.fn(async () => {
      running = false;
    });
    const internals = service as unknown as {
      systemAudioHapticsEngine: {
        start: typeof start;
        stop: typeof stop;
        isActive(): boolean;
      };
    };
    internals.systemAudioHapticsEngine = {
      start,
      stop,
      isActive: () => running
    };

    await poll(service);
    await flushReapply();
    expect(device.sentReports).toHaveLength(FULL_REAPPLY_COMMANDS.length);
    expect(start).toHaveBeenCalledOnce();

    device.status = statusReport({
      controllerConnected: false,
      settingsRevision: device.settingsRevision,
      uptimeSeconds: 31
    });
    await poll(service);
    await poll(service);

    device.status = statusReport({
      controllerConnected: true,
      settingsRevision: device.settingsRevision,
      uptimeSeconds: 32
    });
    await poll(service);
    await flushReapply();
    await poll(service);
    await flushReapply();

    expect(device.sentReports).toHaveLength(FULL_REAPPLY_COMMANDS.length * 2);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('starts saved audio haptics after startup settings reapply', async () => {
    const appSource = {
      kind: 'app-session' as const,
      processId: 4321,
      displayName: 'Microsoft Edge',
      executableName: 'msedge.exe',
      processPath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
    };
    const service = serviceFixture({
      audioReactiveHapticsEnabled: true,
      audioReactiveHapticsSource: appSource
    });
    const device = new MockHidDevice();
    device.settingsRevision = 4;
    device.status = statusReport({
      controllerConnected: true,
      hostPersonaMode: 'dualsense',
      settingsRevision: 4,
      uptimeSeconds: 30
    });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    const start = vi.fn(async () => undefined);
    const stop = vi.fn(async () => undefined);
    const internals = service as unknown as {
      systemAudioHapticsEngine: {
        start: typeof start;
        stop: typeof stop;
        isActive(): boolean;
      };
    };
    internals.systemAudioHapticsEngine = {
      start,
      stop,
      isActive: () => false
    };

    await poll(service);
    await flushReapply();

    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      source: appSource,
      gainPercent: 100
    }), 'dualsense');
  });

  it('resumes app audio haptics when the selected app comes back under a new process', async () => {
    const appSource = {
      kind: 'app-session' as const,
      processId: 4321,
      displayName: 'Microsoft Edge',
      executableName: 'msedge.exe',
      processPath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
    };
    const service = serviceFixture({
      audioReactiveHapticsEnabled: true,
      audioReactiveHapticsSource: appSource
    });
    const device = new MockHidDevice();
    device.settingsRevision = 4;
    device.status = statusReport({ controllerConnected: true, settingsRevision: 4, uptimeSeconds: 30 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    let running = false;
    const start = vi.fn(async () => {
      running = true;
    });
    const stop = vi.fn(async () => {
      running = false;
    });
    const session = (processId: number, state: string) => ({
      processId,
      displayName: 'Microsoft Edge',
      executableName: 'msedge.exe',
      processPath: appSource.processPath,
      iconPath: null,
      sessionIdentifier: null,
      sessionInstanceIdentifier: null,
      state,
      endpointName: 'Speakers',
      isSelected: true
    });
    let sessions = [session(4321, 'inactive')];
    const listSessions = vi.fn(async () => sessions);
    const internals = service as unknown as {
      systemAudioHapticsEngine: { start: typeof start; stop: typeof stop; isActive(): boolean };
      audioHapticsSessionMonitor: { listSessions: typeof listSessions; stop(): Promise<void> };
      audioHapticsSessionCache: unknown;
      systemAudioHapticsRetryAt: number;
      handleSystemAudioHapticsStatus(line: string): Promise<void>;
    };
    internals.systemAudioHapticsEngine = { start, stop, isActive: () => running };
    internals.audioHapticsSessionMonitor = { listSessions, stop: async () => undefined };

    await poll(service);
    await flushReapply();
    expect(start).toHaveBeenCalledOnce();

    // The app exits; until it returns, the helper reports its session missing.
    start.mockRejectedValueOnce(Object.assign(
      new Error('Selected audio app is not available for haptics yet.'),
      { reason: 'app-session-unavailable' }
    ));
    await internals.handleSystemAudioHapticsStatus('status: route-changed reason=app-session-exited processId=4321');
    expect(start).toHaveBeenCalledTimes(2);

    // The exited process's lingering session does not count as the app returning.
    internals.systemAudioHapticsRetryAt = 0;
    await poll(service);
    expect(listSessions).toHaveBeenCalled();
    expect(start).toHaveBeenCalledTimes(2);

    sessions = [session(4321, 'expired'), session(9876, 'active')];
    internals.audioHapticsSessionCache = null;
    internals.systemAudioHapticsRetryAt = 0;
    await poll(service);
    expect(start).toHaveBeenCalledTimes(3);
    expect(running).toBe(true);
  });

  it('ignores firmware-reported mic unmute when duplex mic is disabled', async () => {
    const service = serviceFixture({ duplexMicEnabled: false, micMuted: true });
    const device = new MockHidDevice();
    device.settingsRevision = 4;
    device.status = statusReport({
      controllerConnected: true,
      micMuted: false,
      settingsRevision: 4,
      uptimeSeconds: 30
    });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    expect(service.getSnapshot().settings.micMuted).toBe(true);

    await flushReapply();
    expect(device.sentReports.find((report) => report[7] === COMMAND_ID.SET_MIC_MUTE)?.[9]).toBe(1);

    device.status = statusReport({
      controllerConnected: true,
      micMuted: false,
      settingsRevision: device.settingsRevision,
      uptimeSeconds: 31
    });
    await poll(service);

    expect(service.getSnapshot().settings.micMuted).toBe(true);
  });

  it('marks reapplied lightbar colors as refreshes and explicit changes as immediate', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.settingsRevision = 4;
    device.status = statusReport({ controllerConnected: true, settingsRevision: 4, uptimeSeconds: 30 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await flushReapply();
    const lightbarFlags = (from: number) => device.sentReports.slice(from)
      .filter((report) => report[7] === COMMAND_ID.SET_LIGHTBAR_COLOR)
      .map((report) => report[14]);

    // Firmware only saves a refreshed color while a game shows its own.
    expect(lightbarFlags(0)).toEqual([1]);

    let mark = device.sentReports.length;
    await service.setLightbarColor('#112233', 50);
    expect(lightbarFlags(mark)).toEqual([0]);

    mark = device.sentReports.length;
    await service.setLightbarEnabled(false);
    expect(lightbarFlags(mark)).toEqual([0]);
  });

  it('toggles Mic Enabled without passing through an enabled, muted mic', async () => {
    const service = serviceFixture({ duplexMicEnabled: true, micMuted: false });
    const device = new MockHidDevice();
    device.settingsRevision = 4;
    device.status = statusReport({ controllerConnected: true, settingsRevision: 4, uptimeSeconds: 30 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await flushReapply();
    const micCommands = (from: number) => device.sentReports.slice(from)
      .filter((report) => report[7] === COMMAND_ID.SET_DUPLEX_ENABLED || report[7] === COMMAND_ID.SET_MIC_MUTE)
      .map((report) => [report[7], report[9]]);

    let mark = device.sentReports.length;
    await service.setDuplexMicEnabled(false);
    expect(micCommands(mark)).toEqual([
      [COMMAND_ID.SET_DUPLEX_ENABLED, 0],
      [COMMAND_ID.SET_MIC_MUTE, 1]
    ]);

    mark = device.sentReports.length;
    await service.setDuplexMicEnabled(true);
    expect(micCommands(mark)).toEqual([
      [COMMAND_ID.SET_MIC_MUTE, 0],
      [COMMAND_ID.SET_DUPLEX_ENABLED, 1]
    ]);
  });

  it('syncs firmware-reported mic mute after startup settings reapply when duplex mic is enabled', async () => {
    const service = serviceFixture({ duplexMicEnabled: true, micMuted: true });
    const device = new MockHidDevice();
    device.settingsRevision = 4;
    device.status = statusReport({
      controllerConnected: true,
      micMuted: false,
      settingsRevision: 4,
      uptimeSeconds: 30
    });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    expect(service.getSnapshot().settings.micMuted).toBe(true);

    await flushReapply();
    expect(device.sentReports.find((report) => report[7] === COMMAND_ID.SET_MIC_MUTE)?.[9]).toBe(1);

    device.status = statusReport({
      controllerConnected: true,
      micMuted: false,
      settingsRevision: device.settingsRevision,
      uptimeSeconds: 31
    });
    await poll(service);

    expect(service.getSnapshot().settings.micMuted).toBe(false);
  });

  it('reapplies current settings without feature-bit fallbacks', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({
      controllerConnected: true,
      settingsRevision: 4,
      uptimeSeconds: 30,
      statusFlags: 0
    });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await flushReapply();

    expect(device.sentReports.map((report) => report[7])).toEqual(FULL_REAPPLY_COMMANDS);
  });

  it('plays test haptics through the bridge audio helper', async () => {
    const service = serviceFixture({ hapticsGainPercent: 130 });
    const device = new MockHidDevice();
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const snapshot = await service.testHaptics();

    expect(audioHelperMock.playBridgeHapticsTestPattern).toHaveBeenCalledWith(130, 'dualsense');
    expect(device.sentReports.some((report) => report[7] === COMMAND_ID.TEST_HAPTICS)).toBe(false);
    expect(snapshot.settings.hapticsGainPercent).toBe(130);
  });

  it.each([
    ['dualsense-edge' as const],
    ['ds4' as const],
    ['xbox' as const]
  ])('plays test haptics through the %s persona audio endpoint', async (hostPersonaMode) => {
    const service = serviceFixture({ hapticsGainPercent: 130 });
    const device = new MockHidDevice();
    device.status = statusReport({ hostPersonaMode, supportedHostPersonaModesMask: 0x07 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await service.testHaptics();

    expect(audioHelperMock.playBridgeHapticsTestPattern).toHaveBeenCalledWith(130, hostPersonaMode);
  });

  it('rejects test haptics with guidance while a host persona transition is active', async () => {
    const service = serviceFixture({ hapticsGainPercent: 130 });
    const device = new MockHidDevice();
    device.status = statusReport({
      controllerConnected: false,
      hostPersonaMode: 'dualsense',
      supportedHostPersonaModesMask: 0x07
    });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await service.setHostPersonaMode('xbox');
    await expect(service.testHaptics()).rejects.toThrow(
      'Haptics test could not start while switching controller modes. Wait for the controller to reconnect, then try again.'
    );

    const snapshot = await service.getSnapshot();
    expect(audioHelperMock.playBridgeHapticsTestPattern).not.toHaveBeenCalled();
    expect(snapshot.personaTransition?.to).toBe('xbox');
    expect(snapshot.state).toBe('transitioning');
  });

  it('waits for a persona audio endpoint that is still reconnecting', async () => {
    const service = serviceFixture({ hapticsGainPercent: 130 });
    const device = new MockHidDevice();
    device.status = statusReport({ hostPersonaMode: 'xbox', supportedHostPersonaModesMask: 0x07 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);
    audioHelperMock.playBridgeHapticsTestPattern.mockRejectedValueOnce(new Error(
      "Unhandled exception. System.InvalidOperationException: Render endpoint matching persona 'xbox' ('Xbox 360 Controller for Windows') was not found."
    ));

    await poll(service);
    const snapshot = await service.testHaptics();

    expect(audioHelperMock.playBridgeHapticsTestPattern).toHaveBeenCalledTimes(2);
    expect(audioHelperMock.playBridgeHapticsTestPattern).toHaveBeenLastCalledWith(130, 'xbox');
    expect(snapshot.settings.hapticsGainPercent).toBe(130);
  });

  it('reports a missing persona audio endpoint once the wait expires', async () => {
    const service = serviceFixture({ hapticsGainPercent: 130 });
    const device = new MockHidDevice();
    device.status = statusReport({ hostPersonaMode: 'xbox', supportedHostPersonaModesMask: 0x07 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);
    audioHelperMock.playBridgeHapticsTestPattern.mockRejectedValue(new Error(
      "Unhandled exception. System.InvalidOperationException: Render endpoint matching persona 'xbox' ('Xbox 360 Controller for Windows') was not found."
    ));

    await poll(service);
    let now = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      now += 3000;
      return now;
    });
    try {
      await expect(service.testHaptics()).rejects.toThrow(
        'The controller audio endpoint is unavailable. Close any games using the controller and try again.'
      );
    } finally {
      nowSpy.mockRestore();
    }
    expect(audioHelperMock.playBridgeHapticsTestPattern).toHaveBeenCalledTimes(2);
  });

  it('says how to fix a bridge audio endpoint that is disabled in Windows, without waiting for it', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ hostPersonaMode: 'dualsense', supportedHostPersonaModesMask: 0x07 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);
    audioHelperMock.playBridgeHapticsTestPattern.mockRejectedValueOnce(new Error(
      "Unhandled exception. System.InvalidOperationException: The bridge's render endpoint 'Speakers (DualSense Wireless Controller)' is disabled in Windows Sound settings."
    ));

    await poll(service);
    await expect(service.testHaptics()).rejects.toThrow(
      'The controller audio device is disabled in Windows. Enable it under Sound settings > More sound settings, then try again.'
    );
    expect(audioHelperMock.playBridgeHapticsTestPattern).toHaveBeenCalledOnce();
  });

  it('rejects other test haptics failures with retry guidance', async () => {
    const service = serviceFixture({ hapticsGainPercent: 130 });
    const device = new MockHidDevice();
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);
    audioHelperMock.playBridgeHapticsTestPattern.mockRejectedValueOnce(new Error('Haptics test helper timed out.'));

    await poll(service);

    await expect(service.testHaptics()).rejects.toThrow(
      'Haptics test failed. Close any games using the controller and try again. If it still fails, reconnect the controller.'
    );
    expect(audioHelperMock.playBridgeHapticsTestPattern).toHaveBeenCalledOnce();
  });

  it('pauses system audio haptics while test haptics plays and runs one test at a time', async () => {
    const service = serviceFixture({ audioReactiveHapticsEnabled: true, hapticsGainPercent: 130 });
    const device = new MockHidDevice();
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await flushReapply();

    const events: string[] = [];
    let running = true;
    const internals = service as unknown as {
      systemAudioHapticsEngine: {
        start(): Promise<void>;
        stop(): Promise<void>;
        isActive(): boolean;
      };
      resetSystemAudioHapticsRecovery(): void;
    };
    // The fixture's real helper cannot launch here; clear its retry backoff.
    internals.resetSystemAudioHapticsRecovery();
    internals.systemAudioHapticsEngine = {
      start: vi.fn(async () => {
        events.push('system-start');
        running = true;
      }),
      stop: vi.fn(async () => {
        if (running) {
          events.push('system-stop');
        }
        running = false;
      }),
      isActive: () => running
    };
    let finishPattern: () => void = () => undefined;
    audioHelperMock.playBridgeHapticsTestPattern.mockImplementationOnce(async () => {
      events.push('test-start');
      await new Promise<void>((resolve) => {
        finishPattern = resolve;
      });
      events.push('test-end');
    });

    const first = service.testHaptics();
    const second = service.testHaptics();
    await vi.waitFor(() => expect(events).toContain('test-start'));
    finishPattern();
    await Promise.all([first, second]);

    expect(audioHelperMock.playBridgeHapticsTestPattern).toHaveBeenCalledOnce();
    expect(events).toEqual(['system-stop', 'test-start', 'test-end', 'system-start']);
  });

  it('plays test speaker through the current persona audio endpoint', async () => {
    const service = serviceFixture({ speakerVolumePercent: 65 });
    const device = new MockHidDevice();
    device.status = statusReport({ hostPersonaMode: 'xbox', supportedHostPersonaModesMask: 0x07 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await service.testSpeaker();

    expect(audioHelperMock.playBridgeSpeakerTestTone).toHaveBeenCalledWith(65, 'xbox');
  });

  it('sends rumble test commands without rejecting busy ACKs', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.ackResults = [ACK_RESULT.ERR_BUSY];
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    const snapshot = await service.testClassicRumble();

    expect(device.sentReports.at(-1)?.[7]).toBe(COMMAND_ID.TEST_CLASSIC_RUMBLE);
    expect(snapshot.diagnostics.lastError).toBe('Test is busy');
    expect(snapshot.diagnostics.lastAck?.resultCode).toBe(ACK_RESULT.ERR_BUSY);
  });

  it('does not persist setting updates when firmware rejects the command', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.ackResults = [ACK_RESULT.ERR_INVALID_VALUE];
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await expect(service.setHapticsGain(80)).rejects.toThrow('Invalid value');

    const snapshot = service.getSnapshot();
    expect(snapshot.settings.hapticsGainPercent).toBe(100);
    expect(snapshot.settings.selectedPresetId).toBe('balanced');
    expect(snapshot.diagnostics.lastError).toBe('Invalid value');
    expect(snapshot.diagnostics.lastAck?.resultCode).toBe(ACK_RESULT.ERR_INVALID_VALUE);
  });

  it('rejects stale ACKs instead of applying them to a different command', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false, settingsRevision: 10 });
    device.settingsRevision = 10;
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    // The poll sent the speaker settings ahead; the stale ACK is for what follows.
    const settingsRevision = service.getSnapshot().diagnostics.settingsRevision;
    device.ackReports.push(ackReport({
      commandId: COMMAND_ID.SET_SPEAKER_VOLUME,
      sequence: 99,
      result: ACK_RESULT.OK,
      settingsRevision: device.settingsRevision + 1
    }));

    await expect(service.setHapticsGain(80)).rejects.toThrow('Stale companion ACK');

    const snapshot = service.getSnapshot();
    expect(device.sentReports.at(-1)?.[7]).toBe(COMMAND_ID.SET_HAPTICS_GAIN);
    expect(snapshot.settings.hapticsGainPercent).toBe(100);
    expect(snapshot.diagnostics.settingsRevision).toBe(settingsRevision);
    expect(snapshot.diagnostics.lastAck).toMatchObject({
      commandId: COMMAND_ID.SET_SPEAKER_VOLUME,
      commandSequence: 99,
      resultCode: ACK_RESULT.OK
    });
    expect(snapshot.diagnostics.lastError).toContain('expected command 0x01 sequence');
  });

  it('sends the speaker settings to a bridge that is still waiting for a controller', async () => {
    const service = serviceFixture({
      speakerEnabled: true,
      speakerVolumePercent: 70,
      speakerGainLevel: 3,
      speakerGainAutoEnabled: false,
      headphonesOnlyEnabled: true
    });
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false, uptimeSeconds: 10 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);
    const sent = () => device.sentReports.map((report) => [report[7], report[9]]);
    const speakerSettings = [
      [COMMAND_ID.SET_SPEAKER_GAIN_AUTO, 0],
      [COMMAND_ID.SET_SPEAKER_GAIN, 3],
      [COMMAND_ID.SET_HEADPHONES_ONLY, 1],
      [COMMAND_ID.SET_SPEAKER_VOLUME, 70]
    ];

    // A bridge that just started has Headphones Only off; without this the
    // speaker played until the full re-send that follows a controller connect.
    await poll(service);
    expect(sent()).toEqual(speakerSettings);

    // Once per bridge session.
    await poll(service);
    expect(sent()).toEqual(speakerSettings);

    // A lower uptime means the bridge restarted and is back at its defaults.
    device.status = statusReport({ controllerConnected: false, uptimeSeconds: 2 });
    await poll(service);
    expect(sent()).toEqual([...speakerSettings, ...speakerSettings]);
  });

  it('retries speaker settings a waiting bridge rejected, a limited number of times', async () => {
    const service = serviceFixture({ headphonesOnlyEnabled: true });
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);
    const sentIds = () => device.sentReports.map((report) => report[7]);

    // The first command of each attempt fails, so each attempt stops there.
    device.ackResults.push(ACK_RESULT.ERR_INVALID_VALUE, ACK_RESULT.ERR_INVALID_VALUE);
    await poll(service);
    await poll(service);
    expect(sentIds()).toEqual([COMMAND_ID.SET_SPEAKER_GAIN_AUTO, COMMAND_ID.SET_SPEAKER_GAIN_AUTO]);

    // The third attempt goes through, and nothing is sent after that.
    await poll(service);
    await poll(service);
    expect(sentIds()).toEqual([
      COMMAND_ID.SET_SPEAKER_GAIN_AUTO,
      COMMAND_ID.SET_SPEAKER_GAIN_AUTO,
      ...SPEAKER_SETTINGS_COMMANDS
    ]);
  });

  it('stops sending speaker settings ahead after three failed attempts', async () => {
    const service = serviceFixture({ headphonesOnlyEnabled: true });
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    device.ackResults.push(
      ACK_RESULT.ERR_INVALID_VALUE,
      ACK_RESULT.ERR_INVALID_VALUE,
      ACK_RESULT.ERR_INVALID_VALUE
    );
    for (let attempt = 0; attempt < 5; attempt++) {
      await poll(service);
    }
    expect(device.sentReports).toHaveLength(3);
  });

  it('reads why the bridge last reset once per bridge session', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false, uptimeSeconds: 10 });
    const evidence = new Array<number>(REPORT_LENGTH).fill(0);
    evidence[0] = REPORT_ID.RESET_EVIDENCE;
    writeMagic(evidence);
    writeVersion(evidence);
    evidence[7] = 1;
    evidence[8] = 0x03;
    evidence[9] = 5;
    evidence[11] = 1;
    writeU32(evidence, 12, 60_000);
    device.resetEvidence = evidence;
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await poll(service);

    expect(service.getSnapshot().diagnostics.resetEvidence).toMatchObject({
      watchdogReset: true, phase: 'audio', reason: 'watchdog-timeout', uptimeBeforeResetMs: 60_000
    });
    expect(device.featureReportIds.filter((id) => id === REPORT_ID.RESET_EVIDENCE)).toHaveLength(1);

    // A lower uptime means the bridge rebooted: its new evidence is read again.
    device.status = statusReport({ controllerConnected: false, uptimeSeconds: 2 });
    evidence[8] = 0;
    await poll(service);
    expect(service.getSnapshot().diagnostics.resetEvidence).toMatchObject({ watchdogReset: false });
    expect(device.featureReportIds.filter((id) => id === REPORT_ID.RESET_EVIDENCE)).toHaveLength(2);
  });

  it('waits for the deferred Wake-on-LAN ACK instead of rejecting the previous one', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    // Firmware ACKs a queued Wake-on-LAN command on its next main-loop pass,
    // so the first reads can still show the previous command.
    for (let index = 0; index < 2; index++) {
      device.ackReports.push(ackReport({
        commandId: COMMAND_ID.SET_SPEAKER_VOLUME,
        sequence: 99,
        result: ACK_RESULT.OK,
        settingsRevision: 0
      }));
    }
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);
    await poll(service);

    await (service as unknown as {
      sendWakeOnLanCommand(operation: number, payload: Uint8Array): Promise<void>;
    }).sendWakeOnLanCommand(7, new Uint8Array([4, 0, 0, 0]));

    const sent = device.sentReports.at(-1)!;
    expect(sent[7]).toBe(COMMAND_ID.WAKE_ON_LAN);
    expect(sent[9]).toBe(7);
    expect(sent.slice(11, 15)).toEqual([4, 0, 0, 0]);
    expect(device.featureReportIds.filter((id) => id === REPORT_ID.ACK).length).toBeGreaterThanOrEqual(3);
    expect(service.getSnapshot().diagnostics.lastError).toBeNull();
  });

  it('serializes overlapping companion commands before reading ACK reports', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    const internals = service as unknown as {
      device: MockHidDevice;
      sendCommand(commandId: number, value: number, options?: { extraPayload?: number[] }): Promise<{
        commandId: number;
        commandSequence: number;
      }>;
    };
    internals.device = device;

    const [lightbarAck, speakerAck] = await Promise.all([
      internals.sendCommand(COMMAND_ID.SET_LIGHTBAR_COLOR, 60, { extraPayload: [1, 2, 3] }),
      internals.sendCommand(COMMAND_ID.SET_SPEAKER_VOLUME, 80)
    ]);

    expect(lightbarAck.commandId).toBe(COMMAND_ID.SET_LIGHTBAR_COLOR);
    expect(speakerAck.commandId).toBe(COMMAND_ID.SET_SPEAKER_VOLUME);
    expect(lightbarAck.commandSequence).toBe(1);
    expect(speakerAck.commandSequence).toBe(2);
    expect(device.sentReports.map((report) => report[7])).toEqual([
      COMMAND_ID.SET_LIGHTBAR_COLOR,
      COMMAND_ID.SET_SPEAKER_VOLUME
    ]);
    expect(service.getSnapshot().diagnostics.lastError).toBeNull();
  });

  it('sends and stores mute button keyboard bindings', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false, firmwareFlags: 0x21 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const snapshot = await service.setMuteButtonAction('keyboard', 0x68, 0x02, 'hold', true);

    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_MUTE_BUTTON_ACTION);
    expect(command?.[9]).toBe(1);
    expect(command?.[11]).toBe(0x68);
    expect(command?.[12]).toBe(0x92);
    expect(snapshot.settings.muteButtonMode).toBe('keyboard');
    expect(snapshot.settings.muteKeyboardUsage).toBe(0x68);
    expect(snapshot.settings.muteKeyboardModifiers).toBe(0x02);
    expect(snapshot.settings.muteKeyboardBehavior).toBe('hold');
    expect(snapshot.settings.muteKeyboardChordStarterEnabled).toBe(true);
  });

  it('sends and stores mute button chord mode', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false, firmwareFlags: 0x21 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const snapshot = await service.setMuteButtonAction('chord', 0x68, 0, 'tap');

    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_MUTE_BUTTON_ACTION);
    expect(command?.[9]).toBe(3);
    expect(command?.[12]).toBe(0);
    expect(snapshot.settings.muteButtonMode).toBe('chord');
    expect(snapshot.settings.muteKeyboardChordStarterEnabled).toBe(false);
  });

  it('sends and stores clamped haptics buffer length', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false, firmwareFlags: 0x41 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    let snapshot = await service.setHapticsBufferLength(2);

    let command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_HAPTICS_BUFFER_LENGTH);
    expect(command?.[9]).toBe(16);
    expect(snapshot.settings.hapticsBufferLength).toBe(16);

    snapshot = await service.setHapticsBufferLength(64);

    command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_HAPTICS_BUFFER_LENGTH);
    expect(command?.[9]).toBe(64);
    expect(snapshot.settings.hapticsBufferLength).toBe(64);

    snapshot = await service.setHapticsBufferLength(255);

    command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_HAPTICS_BUFFER_LENGTH);
    expect(command?.[9]).toBe(128);
    expect(snapshot.settings.hapticsBufferLength).toBe(128);
  });

  it('sends and stores adaptive trigger intensity', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false, firmwareFlags: 0x81 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const snapshot = await service.setTriggerEffectIntensity(45);

    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_TRIGGER_EFFECT_INTENSITY);
    expect(command?.[9]).toBe(45);
    expect(snapshot.settings.triggerEffectIntensityPercent).toBe(45);
  });

  it('caps power-hungry controller settings while headphones are plugged in', async () => {
    const service = serviceFixture({
      controllerPowerSavingEnabled: true
    });
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    device.audioStatusReports = [audioStatusReport({ headsetPlugged: true })];
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);

    let snapshot = await service.setHapticsGain(140);
    expect(device.sentReports.at(-1)?.[7]).toBe(COMMAND_ID.SET_HAPTICS_GAIN);
    expect(device.sentReports.at(-1)?.[9]).toBe(60);
    expect(snapshot.settings.hapticsGainPercent).toBe(140);

    snapshot = await service.setClassicRumbleGain(120);
    expect(device.sentReports.at(-1)?.[7]).toBe(COMMAND_ID.SET_CLASSIC_RUMBLE_GAIN);
    expect(device.sentReports.at(-1)?.[9]).toBe(60);
    expect(snapshot.settings.classicRumbleGainPercent).toBe(120);

    snapshot = await service.setTriggerEffectIntensity(80);
    expect(device.sentReports.at(-1)?.[7]).toBe(COMMAND_ID.SET_TRIGGER_EFFECT_INTENSITY);
    expect(device.sentReports.at(-1)?.[9]).toBe(60);
    expect(snapshot.settings.triggerEffectIntensityPercent).toBe(80);

    snapshot = await service.setLightbarColor('#ffffff', 100);
    expect(device.sentReports.at(-1)?.[7]).toBe(COMMAND_ID.SET_LIGHTBAR_COLOR);
    expect(device.sentReports.at(-1)?.[9]).toBe(60);
    expect(snapshot.settings.lightbarBrightnessPercent).toBe(100);

    snapshot = await service.setTriggerEffectIntensity(45);
    expect(device.sentReports.at(-1)?.[7]).toBe(COMMAND_ID.SET_TRIGGER_EFFECT_INTENSITY);
    expect(device.sentReports.at(-1)?.[9]).toBe(45);
    expect(snapshot.settings.triggerEffectIntensityPercent).toBe(45);
  });

  it('applies and removes power-saving caps as headphones connect and disconnect', async () => {
    const service = serviceFixture({
      controllerPowerSavingEnabled: true,
      hapticsGainPercent: 100,
      classicRumbleGainPercent: 120,
      triggerEffectIntensityPercent: 80,
      lightbarBrightnessPercent: 90
    });
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    device.audioStatusReports = [audioStatusReport({ headsetPlugged: false })];
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    // No caps yet: only the speaker settings a waiting bridge is sent ahead.
    expect(device.sentReports.map((report) => report[7])).toEqual(SPEAKER_SETTINGS_COMMANDS);

    device.sentReports = [];
    device.audioStatusReports = [audioStatusReport({ headsetPlugged: true })];
    await poll(service);
    expect(device.sentReports.map((report) => [report[7], report[9]])).toEqual([
      [COMMAND_ID.SET_HAPTICS_GAIN, 60],
      [COMMAND_ID.SET_CLASSIC_RUMBLE_GAIN, 60],
      [COMMAND_ID.SET_TRIGGER_EFFECT_INTENSITY, 60],
      [COMMAND_ID.SET_AUDIO_REACTIVE_HAPTICS, 0],
      [COMMAND_ID.SET_LIGHTBAR_COLOR, 60],
      [COMMAND_ID.SET_LIGHTBAR_OVERRIDE, 0]
    ]);
    expect(service.getSnapshot().settings).toMatchObject({
      hapticsGainPercent: 100,
      classicRumbleGainPercent: 120,
      triggerEffectIntensityPercent: 80,
      lightbarBrightnessPercent: 90
    });

    device.sentReports = [];
    device.audioStatusReports = [audioStatusReport({ headsetPlugged: false })];
    await poll(service);
    expect(device.sentReports.map((report) => [report[7], report[9]])).toEqual([
      [COMMAND_ID.SET_HAPTICS_GAIN, 100],
      [COMMAND_ID.SET_CLASSIC_RUMBLE_GAIN, 120],
      [COMMAND_ID.SET_TRIGGER_EFFECT_INTENSITY, 80],
      [COMMAND_ID.SET_AUDIO_REACTIVE_HAPTICS, 0],
      [COMMAND_ID.SET_LIGHTBAR_COLOR, 90],
      [COMMAND_ID.SET_LIGHTBAR_OVERRIDE, 0]
    ]);
  });

  it('sends speaker volume as firmware gain', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false, firmwareFlags: 0x05 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const snapshot = await service.setSpeakerVolume(25);

    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_SPEAKER_VOLUME);
    expect(command?.[9]).toBe(25);
    expect(snapshot.settings.speakerVolumePercent).toBe(25);
    expect(snapshot.status?.speakerVolumePercent).toBe(25);
  });

  it('sends speaker gain as a global pinned firmware amp setting', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false, firmwareFlags: 0x05 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const snapshot = await service.setSpeakerGainLevel(6);

    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_SPEAKER_GAIN);
    expect(command?.[9]).toBe(6);
    expect(snapshot.settings.speakerGainLevel).toBe(6);
    expect(snapshot.status?.speakerGainLevel).toBe(6);
    expect(snapshot.settings.controllerProfiles[0]?.settings).not.toHaveProperty('speakerGainLevel');
  });

  it.each([
    ['setSpeakerGainAutoEnabled', COMMAND_ID.SET_SPEAKER_GAIN_AUTO, 'speakerGainAutoEnabled'],
    ['setHeadphonesOnlyEnabled', COMMAND_ID.SET_HEADPHONES_ONLY, 'headphonesOnlyEnabled']
  ] as const)('sends and stores %s', async (method, commandId, key) => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: true });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await flushReapply();
    device.sentReports = [];
    let snapshot = await service[method](true);
    expect(device.sentReports.at(-1)?.[7]).toBe(commandId);
    expect(device.sentReports.at(-1)?.[9]).toBe(1);
    expect(snapshot.settings[key]).toBe(true);
    expect(snapshot.settings.controllerProfiles[0]?.settings).not.toHaveProperty(key);

    snapshot = await service[method](false);
    expect(device.sentReports.at(-1)?.[7]).toBe(commandId);
    expect(device.sentReports.at(-1)?.[9]).toBe(0);
    expect(snapshot.settings[key]).toBe(false);
  });

  it('stores audio reactive haptics settings and enables firmware DSP only for bridge output passthrough', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const snapshot = await service.setAudioReactiveHapticsConfig({
      enabled: true,
      mode: 'replace',
      gainPercent: 150,
      bassFocus: 'punchy',
      response: 'strong',
      attack: 'sharp',
      release: 'smooth'
    });

    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_AUDIO_REACTIVE_HAPTICS);
    expect(command?.[9]).toBe(0);
    expect(command?.slice(11, 19)).toEqual([0x81, 150, 0, 2, 2, 3, 2, 1]);
    expect(snapshot.settings).toMatchObject({
      audioReactiveHapticsEnabled: true,
      audioReactiveHapticsMode: 'replace',
      audioReactiveHapticsGainPercent: 150,
      audioReactiveHapticsBassFocus: 'punchy',
      audioReactiveHapticsResponse: 'strong',
      audioReactiveHapticsAttack: 'sharp',
      audioReactiveHapticsRelease: 'smooth'
    });

    await (service as unknown as {
      handleSystemAudioHapticsStatus(line: string): Promise<void>;
    }).handleSystemAudioHapticsStatus(
      "status: system-haptics-bypassed reason=source-is-bridge device='DS5 Bridge'"
    );
    const passthroughCommand = device.sentReports.at(-1);
    expect(passthroughCommand?.[7]).toBe(COMMAND_ID.SET_AUDIO_REACTIVE_HAPTICS);
    expect(passthroughCommand?.[9]).toBe(1);
    expect(passthroughCommand?.slice(11, 19)).toEqual([0x81, 150, 0, 2, 2, 3, 2, 1]);
  });

  it('restarts system audio haptics immediately after a route change', async () => {
    const service = serviceFixture({
      audioReactiveHapticsEnabled: true
    });
    const device = new MockHidDevice();
    device.status = statusReport({ hostPersonaMode: 'ds4', supportedHostPersonaModesMask: 0x07 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);

    const start = vi.fn(async () => undefined);
    const stop = vi.fn(async () => undefined);
    const internals = service as unknown as {
      systemAudioHapticsEngine: {
        start: typeof start;
        stop: typeof stop;
        isActive(): boolean;
      };
      handleSystemAudioHapticsStatus(line: string): Promise<void>;
    };
    internals.systemAudioHapticsEngine = {
      start,
      stop,
      isActive: () => true
    };

    await internals.handleSystemAudioHapticsStatus('status: route-changed reason=default-render-changed');

    expect(stop).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      source: 'system-audio',
      gainPercent: 100
    }), 'ds4');
  });

  it('backs off system audio haptics restarts while the helper keeps exiting', async () => {
    const service = serviceFixture({
      audioReactiveHapticsEnabled: true
    });
    const device = new MockHidDevice();
    device.status = statusReport({ hostPersonaMode: 'ds4', supportedHostPersonaModesMask: 0x07 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);

    let running = false;
    const start = vi.fn(async () => {
      running = true;
    });
    const stop = vi.fn(async () => {
      running = false;
    });
    const internals = service as unknown as {
      systemAudioHapticsEngine: {
        start: typeof start;
        stop: typeof stop;
        isActive(): boolean;
      };
      systemAudioHapticsRetryAt: number;
      handleSystemAudioHapticsStatus(line: string): Promise<void>;
      updateSystemAudioHapticsEngine(): Promise<void>;
      resetSystemAudioHapticsRecovery(): void;
    };
    internals.systemAudioHapticsEngine = {
      start,
      stop,
      isActive: () => running
    };
    await flushReapply();
    running = false;
    internals.resetSystemAudioHapticsRecovery();

    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const crashAfterStart = async () => {
        await internals.updateSystemAudioHapticsEngine();
        now += 1000;
        running = false;
        await internals.handleSystemAudioHapticsStatus('system audio haptics helper exited (1)');
        return internals.systemAudioHapticsRetryAt - now;
      };

      expect(await crashAfterStart()).toBe(5000);
      start.mockClear();
      await internals.updateSystemAudioHapticsEngine();
      expect(start).not.toHaveBeenCalled();

      now = internals.systemAudioHapticsRetryAt;
      expect(await crashAfterStart()).toBe(10000);
      now = internals.systemAudioHapticsRetryAt;
      expect(await crashAfterStart()).toBe(20000);
      now = internals.systemAudioHapticsRetryAt;
      expect(await crashAfterStart()).toBe(30000);
      now = internals.systemAudioHapticsRetryAt;
      expect(await crashAfterStart()).toBe(30000);

      // A run that lasts past the stability window clears the backoff.
      now = internals.systemAudioHapticsRetryAt;
      await internals.updateSystemAudioHapticsEngine();
      now += 15000;
      running = false;
      await internals.handleSystemAudioHapticsStatus('system audio haptics helper exited (0)');
      expect(internals.systemAudioHapticsRetryAt).toBe(0);
      expect(await crashAfterStart()).toBe(5000);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('restarts system audio haptics after a host persona transition completes', async () => {
    const service = serviceFixture({
      audioReactiveHapticsEnabled: true
    });
    const device = new MockHidDevice();
    device.status = statusReport({
      controllerConnected: false,
      hostPersonaMode: 'dualsense',
      supportedHostPersonaModesMask: 0x07
    });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);

    const start = vi.fn(async () => undefined);
    const stop = vi.fn(async () => undefined);
    const getDefaultRenderEndpointStatus = vi.fn(async () => ({
      deviceName: 'Speakers (Yeti Classic)',
      isBridgeEndpoint: false
    }));
    const internals = service as unknown as {
      systemAudioHapticsEngine: {
        start: typeof start;
        stop: typeof stop;
        isActive(): boolean;
      };
      getDefaultRenderEndpointStatus: typeof getDefaultRenderEndpointStatus;
    };
    internals.systemAudioHapticsEngine = {
      start,
      stop,
      isActive: () => false
    };
    internals.getDefaultRenderEndpointStatus = getDefaultRenderEndpointStatus;

    await service.setHostPersonaMode('xbox');
    expect(stop).toHaveBeenCalledOnce();

    device.status = statusReport({
      controllerConnected: true,
      hostPersonaMode: 'xbox',
      supportedHostPersonaModesMask: 0x07
    });
    await reattachAfterPersonaSwitch(device);
    stop.mockClear();
    await poll(service);

    expect(stop).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      source: 'system-audio',
      gainPercent: 100
    }), 'xbox');
  });

  it('notifies once when a host persona switch completes, unless turned off', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({
      controllerConnected: false,
      hostPersonaMode: 'dualsense',
      supportedHostPersonaModesMask: 0x07
    });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);
    const toasts: Array<{ title: string; body: string }> = [];
    service.on('toast', (toast) => toasts.push(toast));
    (service as unknown as { getDefaultRenderEndpointStatus(): Promise<unknown> }).getDefaultRenderEndpointStatus = vi.fn(
      async () => ({ deviceName: 'Speakers', isBridgeEndpoint: false })
    );
    await poll(service);
    expect(service.getSnapshot().settings.notifyPersonaChange).toBe(true);

    await service.setHostPersonaMode('ds4');
    expect(toasts).toEqual([]);
    device.status = statusReport({
      controllerConnected: false,
      hostPersonaMode: 'ds4',
      supportedHostPersonaModesMask: 0x07
    });
    await reattachAfterPersonaSwitch(device);
    await poll(service);
    await poll(service);
    expect(toasts).toEqual([{ title: 'DS5 Bridge', body: 'Switched to DualShock 4 mode' }]);

    await service.setNotifyPersonaChange(false);
    await service.setHostPersonaMode('dualsense');
    device.status = statusReport({
      controllerConnected: false,
      hostPersonaMode: 'dualsense',
      supportedHostPersonaModesMask: 0x07
    });
    await reattachAfterPersonaSwitch(device);
    await poll(service);
    expect(toasts).toHaveLength(1);
  });

  it('preserves selected audio haptics app source on partial config updates', async () => {
    const appSource = {
      kind: 'app-session' as const,
      processId: 4321,
      displayName: 'Battlefront II',
      executableName: 'starwarsbattlefrontii.exe',
      processPath: 'C:\\Games\\Battlefront\\starwarsbattlefrontii.exe'
    };
    const service = serviceFixture({
      audioReactiveHapticsSource: appSource
    });
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const snapshot = await service.setAudioReactiveHapticsConfig({
      gainPercent: 130
    });

    expect(snapshot.settings.audioReactiveHapticsSource).toEqual(appSource);
  });

  it('does not poll app audio sessions while the controller is disconnected', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);
    const monitor = (service as unknown as {
      audioHapticsSessionMonitor: {
        listSessions: () => Promise<unknown[]>;
        stop: () => Promise<void>;
      };
    }).audioHapticsSessionMonitor;
    const listSessions = vi.spyOn(monitor, 'listSessions').mockResolvedValue([{
      processId: 4321,
      displayName: 'Battlefront II'
    }]);
    const stop = vi.spyOn(monitor, 'stop').mockResolvedValue(undefined);

    await poll(service);

    await expect(service.listAudioHapticsSessions()).resolves.toEqual([]);
    expect(listSessions).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalled();
  });

  it('does not request classic rumble suppression when audio reactive haptics is disabled', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await service.setAudioReactiveHapticsConfig({
      enabled: false,
      mode: 'replace'
    });

    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_AUDIO_REACTIVE_HAPTICS);
    expect(command?.[9]).toBe(0);
    expect(command?.slice(11, 19)).toEqual([1, 100, 0, 1, 1, 1, 1, 0]);
  });

  it('sends and stores USB suspend disconnect settings', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false, statusFlags: 0x30 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const snapshot = await service.setUsbSuspendDisconnectEnabled(false);

    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_USB_SUSPEND_DISCONNECT_ENABLED);
    expect(command?.[9]).toBe(0);
    expect(snapshot.settings.usbSuspendDisconnectEnabled).toBe(false);
  });

  it('sends and stores the charging dock power-off setting, on by default', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: true });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await flushReapply();
    const reapplied = device.sentReports.find((report) => report[7] === COMMAND_ID.SET_DOCK_POWER_OFF_ENABLED);
    expect(reapplied?.[9]).toBe(1);

    device.sentReports = [];
    const snapshot = await service.setDockPowerOffEnabled(false);
    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_DOCK_POWER_OFF_ENABLED);
    expect(command?.[9]).toBe(0);
    expect(snapshot.settings.dockPowerOffEnabled).toBe(false);

    device.ackResults = [ACK_RESULT.ERR_INVALID_VALUE];
    await expect(service.setDockPowerOffEnabled(true)).rejects.toThrow();
    expect(service.getSnapshot().settings.dockPowerOffEnabled).toBe(false);
  });

  it('re-sends a saved charging dock power-off choice on connect', async () => {
    const service = serviceFixture({ dockPowerOffEnabled: false });
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: true });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await flushReapply();

    const reapplied = device.sentReports.filter((report) => report[7] === COMMAND_ID.SET_DOCK_POWER_OFF_ENABLED);
    expect(reapplied).toHaveLength(1);
    expect(reapplied[0]?.[9]).toBe(0);
  });

  it('plays test speaker through the isolated DualSense Edge audio endpoint', async () => {
    const service = serviceFixture({ speakerVolumePercent: 65 });
    const device = new MockHidDevice();
    device.status = statusReport({
      hostPersonaMode: 'dualsense-edge',
      supportedHostPersonaModesMask: 0x80
    });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await service.testSpeaker();

    expect(audioHelperMock.playBridgeSpeakerTestTone).toHaveBeenCalledWith(65, 'dualsense-edge');
  });

  it('sends and stores wake-on-connect settings', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const snapshot = await service.setWakeOnConnectEnabled(false);

    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_WAKE_ON_CONNECT);
    expect(command?.[9]).toBe(0);
    expect(snapshot.settings.wakeOnConnectEnabled).toBe(false);
    expect(snapshot.status?.wakeOnConnectEnabled).toBe(false);
  });

  it('sends and stores idle disconnect timeout settings', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const snapshot = await service.setIdleDisconnectTimeoutMinutes(20);

    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_IDLE_DISCONNECT_TIMEOUT);
    expect(command?.[9]).toBe(20);
    expect(snapshot.settings.idleDisconnectTimeoutMinutes).toBe(20);
  });

  it('sends and stores player slot LED settings', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: true });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await flushReapply();
    device.sentReports = [];
    const snapshot = await service.setPlayerLedEnabled(false);

    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_PLAYER_LED_ENABLED);
    expect(command?.[9]).toBe(0);
    expect(snapshot.settings.playerLedEnabled).toBe(false);
  });

  it('sends and stores clamped audio interleave values', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const snapshot = await service.setAudioInterleave(1000, 999999);

    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_AUDIO_INTERLEAVE);
    expect(command?.[9]).toBe(64);
    expect(command?.[11]).toBe(60000 & 0xff);
    expect(command?.[12]).toBe((60000 >> 8) & 0xff);
    expect(snapshot.settings.audioInterleaveMaxConsecutiveAudioSends).toBe(64);
    expect(snapshot.settings.audioInterleaveStateMaxAgeUs).toBe(60000);
  });

  it('writes retained UART firmware bytes into the selected folder', async () => {
    const fixture = createService();
    tempDirs.push(fixture.tempDir);
    const logDirectory = path.join(fixture.tempDir, 'firmware-logs');
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    const bytes = [...Buffer.from('[FirmwareLog] ready\n')];
    device.firmwareLogReports.push(
      firmwareLogReport(bytes, {
        sequence: 12,
        nextSequence: 12 + bytes.length,
        droppedBytes: 5
      }),
      firmwareLogReport([], {
        sequence: 12 + bytes.length,
        nextSequence: 12 + bytes.length,
        droppedBytes: 5
      })
    );
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(fixture.service);
    await fixture.service.setFirmwareLogDirectory(logDirectory);

    const snapshot = fixture.service.getSnapshot();
    expect(snapshot.settings.firmwareLogDirectory).toBe(path.resolve(logDirectory));
    expect(snapshot.diagnostics.firmwareLogEnabled).toBe(true);
    expect(snapshot.diagnostics.firmwareLogDroppedBytes).toBe(5);
    expect(snapshot.diagnostics.firmwareLogPath).toMatch(/ds5-bridge-firmware-.+\.log$/);
    expect(readFileSync(snapshot.diagnostics.firmwareLogPath!, 'utf8')).toBe('[FirmwareLog] ready\n');
  });

  it('does not create a file when firmware UART logging is compiled out', async () => {
    const fixture = createService();
    tempDirs.push(fixture.tempDir);
    const logDirectory = path.join(fixture.tempDir, 'firmware-logs');
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    device.firmwareLogReports.push(firmwareLogReport([], { enabled: false }));
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(fixture.service);
    await fixture.service.setFirmwareLogDirectory(logDirectory);

    const snapshot = fixture.service.getSnapshot();
    expect(snapshot.diagnostics.firmwareLogEnabled).toBe(false);
    expect(snapshot.diagnostics.firmwareLogPath).toBeNull();
    expect(existsSync(logDirectory)).toBe(false);
  });

  it('sends and stores automatic lightbar restore settings', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: true });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await flushReapply();
    device.sentReports = [];
    const snapshot = await service.setLightbarRestoreEnabled(false);

    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_LIGHTBAR_RESTORE_ENABLED);
    expect(command?.[9]).toBe(0);
    expect(snapshot.settings.lightbarRestoreEnabled).toBe(false);
  });

  it('sends the light bar battery mode, and Off while lighting is disabled', async () => {
    const service = serviceFixture({ lightbarBatteryMode: 'battery-color' });
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: true });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);
    const batteryModes = (from: number) => device.sentReports.slice(from)
      .filter((report) => report[7] === COMMAND_ID.SET_LIGHTBAR_BATTERY_MODE)
      .map((report) => report[9]);

    // The firmware keeps running the mode with the app closed, so every
    // reapply restores it.
    await poll(service);
    await flushReapply();
    expect(batteryModes(0)).toEqual([2]);

    let mark = device.sentReports.length;
    let snapshot = await service.setLightbarBatteryMode('low-warning');
    expect(batteryModes(mark)).toEqual([1]);
    expect(snapshot.settings.lightbarBatteryMode).toBe('low-warning');

    // Lighting off keeps the light bar dark, warning pulse included, but the
    // choice is remembered for when lighting comes back.
    mark = device.sentReports.length;
    snapshot = await service.setLightbarEnabled(false);
    expect(batteryModes(mark)).toEqual([0]);
    expect(snapshot.settings.lightbarBatteryMode).toBe('low-warning');

    mark = device.sentReports.length;
    await service.setLightbarEnabled(true);
    expect(batteryModes(mark)).toEqual([1]);

    mark = device.sentReports.length;
    snapshot = await service.setLightbarBatteryMode('off');
    expect(batteryModes(mark)).toEqual([0]);
    expect(snapshot.settings.lightbarBatteryMode).toBe('off');
  });

  it('sends and stores sleep keybind settings', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false, statusFlags: 0x80 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const snapshot = await service.setSleepKeybindEnabled(true);

    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_SLEEP_KEYBIND_ENABLED);
    expect(command?.[9]).toBe(1);
    expect(snapshot.settings.sleepKeybindEnabled).toBe(true);
    expect(snapshot.status?.sleepKeybindEnabled).toBe(true);
  });

  it('applies sleep shortcut input through the normal sleep command path', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false, statusFlags: 0x80 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await service.setSleepKeybindEnabled(true);

    device.queueShortcutEvent(SHORTCUT_EVENT.SLEEP_CONTROLLER);
    await pollShortcut(service);
    await flushReapply();
    await flushReapply();

    expect(device.sentReports.at(-1)?.[7]).toBe(COMMAND_ID.SLEEP_CONTROLLER);
    expect(device.sentReports.at(-1)?.[9]).toBe(0);
  });

  it('sends and stores speaker volume shortcut settings', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const snapshot = await service.setSpeakerVolumeShortcutEnabled(true);

    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_SPEAKER_VOLUME_SHORTCUT_ENABLED);
    expect(command?.[9]).toBe(1);
    expect(snapshot.settings.speakerVolumeShortcutEnabled).toBe(true);
  });

  it('applies speaker volume shortcut input through the normal volume command path', async () => {
    const service = serviceFixture({ speakerVolumePercent: 30 });
    const device = new MockHidDevice();
    device.status = statusReport({
      controllerConnected: false,
      settingsRevision: 4,
      speakerVolumePercent: 30
    });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await service.setSpeakerVolumeShortcutEnabled(true);
    expect(service.getSnapshot().settings.speakerEnabled).toBe(true);

    device.queueShortcutEvent(SHORTCUT_EVENT.CONTROLLER_VOLUME_UP);
    await pollShortcut(service);
    await flushReapply();
    await flushReapply();

    expect(service.getSnapshot().settings.speakerVolumePercent).toBe(40);
    expect(service.getSnapshot().status?.speakerVolumePercent).toBe(40);
    const volumeCommand = device.sentReports.filter((report) => report[7] === COMMAND_ID.SET_SPEAKER_VOLUME).at(-1);
    expect(volumeCommand?.[9]).toBe(40);
  });

  it('applies notch chord functions through the normal setting command path', async () => {
    const service = serviceFixture({ speakerVolumePercent: 30 });
    const device = new MockHidDevice();
    device.status = statusReport({
      controllerConnected: false,
      settingsRevision: 4,
      speakerVolumePercent: 30
    });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await service.setChordConfiguration([{
      id: 'speaker-up',
      name: 'Speaker Up',
      type: 'controller-setting',
      action: 'speaker-up',
      stepPercent: 25
    }], [{
      id: 'ps-triangle',
      kind: 'chord',
      starter: 'ps',
      button: 'triangle',
      functionId: 'speaker-up'
    }]);

    device.queueShortcutEvent(CHORD_FUNCTION_EVENT_BASE);
    await pollShortcut(service);
    await flushReapply();
    await flushReapply();

    expect(service.getSnapshot().settings.speakerVolumePercent).toBe(55);
    const volumeCommand = device.sentReports.filter((report) => report[7] === COMMAND_ID.SET_SPEAKER_VOLUME).at(-1);
    expect(volumeCommand?.[9]).toBe(55);
  });

  it('orders the Edge profile blocker safely and keeps reserved chords stored while inactive', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({
      controllerConnected: true,
      settingsRevision: 4
    });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await flushReapply();
    device.sentReports = [];
    await service.setChordConfiguration([{
      id: 'edge-action',
      name: 'Edge Action',
      type: 'keyboard',
      keys: ['F13']
    }], [{
      id: 'lfn-triangle',
      kind: 'chord',
      starter: 'lfn',
      button: 'triangle',
      functionId: 'edge-action'
    }]);

    expect(device.sentReports.at(-1)?.[7]).toBe(COMMAND_ID.SET_CHORD_BINDINGS);
    expect(device.sentReports.at(-1)?.[9]).toBe(0);

    device.sentReports = [];
    let snapshot = await service.setEdgeProfileSwitchingBlocked(true);
    expect(device.sentReports.map((report) => [report[7], report[9]])).toEqual([
      [COMMAND_ID.SET_EDGE_PROFILE_SWITCHING_BLOCKED, 1],
      [COMMAND_ID.SET_CHORD_BINDINGS, 1]
    ]);
    expect(snapshot.settings.edgeProfileSwitchingBlocked).toBe(true);
    expect(snapshot.settings.chordAssignments).toHaveLength(1);

    device.sentReports = [];
    snapshot = await service.setEdgeProfileSwitchingBlocked(false);
    expect(device.sentReports.map((report) => [report[7], report[9]])).toEqual([
      [COMMAND_ID.SET_CHORD_BINDINGS, 0],
      [COMMAND_ID.SET_EDGE_PROFILE_SWITCHING_BLOCKED, 0],
      [COMMAND_ID.SET_CHORD_BINDINGS, 0]
    ]);
    expect(snapshot.settings.edgeProfileSwitchingBlocked).toBe(false);
    expect(snapshot.settings.chordAssignments).toHaveLength(1);
  });

  it('applies only the two radial deadzone percentages to firmware', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: true, settingsRevision: 4 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await flushReapply();
    device.sentReports = [];

    const snapshot = await service.setRadialDeadzones(12.4, 99);
    const report = device.sentReports.at(-1);
    expect(report?.[7]).toBe(COMMAND_ID.SET_RADIAL_DEADZONES);
    expect(report?.slice(9, 13)).toEqual([0, 0, 12, 50]);
    expect(snapshot.settings).toMatchObject({
      leftStickRadialDeadzonePercent: 12,
      rightStickRadialDeadzonePercent: 50
    });
  });

  it('applies arbitrary whole-number chord steps without coarse slider notches', async () => {
    const service = serviceFixture({ hapticsGainPercent: 30 });
    const device = new MockHidDevice();
    device.status = statusReport({
      controllerConnected: false,
      settingsRevision: 4
    });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await service.setChordConfiguration([{
      id: 'haptics-up',
      name: 'Haptics Up',
      type: 'controller-setting',
      action: 'haptics-up',
      stepPercent: 3
    }], [{
      id: 'ps-triangle',
      kind: 'chord',
      starter: 'ps',
      button: 'triangle',
      functionId: 'haptics-up'
    }]);

    device.queueShortcutEvent(CHORD_FUNCTION_EVENT_BASE);
    await pollShortcut(service);
    await flushShortcutActions(service);

    expect(service.getSnapshot().settings.hapticsGainPercent).toBe(33);
    const hapticsCommand = device.sentReports.filter((report) => report[7] === COMMAND_ID.SET_HAPTICS_GAIN).at(-1);
    expect(hapticsCommand?.[9]).toBe(33);
  });

  it('applies host persona chord functions through the normal persona command path', async () => {
    const service = serviceFixture({ hostPersonaMode: 'dualsense' });
    const device = new MockHidDevice();
    device.status = statusReport({
      controllerConnected: false,
      hostPersonaMode: 'dualsense',
      supportedHostPersonaModesMask: 0x07
    });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await service.setChordConfiguration([{
      id: 'persona-xbox',
      name: 'Xbox Persona',
      type: 'controller-setting',
      action: 'persona-xbox',
      stepPercent: 10
    }], [{
      id: 'ps-options',
      kind: 'chord',
      starter: 'ps',
      button: 'options',
      functionId: 'persona-xbox'
    }]);

    device.queueShortcutEvent(CHORD_FUNCTION_EVENT_BASE);
    await pollShortcut(service);
    await flushShortcutActions(service);

    expect(service.getSnapshot().settings.hostPersonaMode).toBe('xbox');
    const personaCommand = device.sentReports.filter((report) => report[7] === COMMAND_ID.SET_HOST_PERSONA).at(-1);
    expect(personaCommand?.[9]).toBe(1);
  });

  it('shows the battery level when a Show Battery chord fires', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: true, batteryPercent: 42 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);
    const toasts: Array<{ title: string; body: string }> = [];
    service.on('toast', (toast) => toasts.push(toast));

    await poll(service);
    await service.setChordConfiguration([{
      id: 'battery',
      name: 'Battery',
      type: 'controller-setting',
      action: 'show-battery',
      stepPercent: 10
    }], [{
      id: 'ps-create',
      kind: 'chord',
      starter: 'ps',
      button: 'create',
      functionId: 'battery'
    }]);
    expect(service.getSnapshot().settings.chordFunctions[0]).toMatchObject({ action: 'show-battery' });

    device.queueShortcutEvent(CHORD_FUNCTION_EVENT_BASE);
    await pollShortcut(service);
    await flushShortcutActions(service);

    // Notification settings are off; the chord asked for this one.
    expect(toasts).toEqual([{ title: 'DS5 Bridge', body: 'Controller battery: 42% (charging)' }]);
  });

  it('applies controller mic mute events without waiting for a status poll', async () => {
    const service = serviceFixture({
      duplexMicEnabled: true,
      micMuted: true,
      muteButtonMode: 'normal'
    });
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false, micMuted: true });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);

    device.queueShortcutEvent(SHORTCUT_EVENT.MIC_MUTE_OFF);
    await pollShortcut(service);

    expect(service.getSnapshot().settings.micMuted).toBe(false);
    expect(service.getSnapshot().status?.micMuted).toBe(false);
  });

  it('emits controller mic mute snapshots before mic keepalive refresh completes', async () => {
    const service = serviceFixture({
      duplexMicEnabled: true,
      micMuted: true,
      muteButtonMode: 'normal'
    });
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: true, micMuted: true });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);

    let releaseKeepalive!: () => void;
    const keepaliveRefresh = vi.fn(() => new Promise<void>((resolve) => {
      releaseKeepalive = resolve;
    }));
    (service as unknown as {
      updateMicKeepaliveEngine(controllerConnected: boolean): Promise<void>;
    }).updateMicKeepaliveEngine = keepaliveRefresh;
    const emittedMicStates: boolean[] = [];
    service.on('snapshot', (snapshot) => {
      emittedMicStates.push(snapshot.settings.micMuted);
    });

    device.queueShortcutEvent(SHORTCUT_EVENT.MIC_MUTE_OFF);
    await pollShortcut(service);
    await flushImmediate();

    expect(keepaliveRefresh).toHaveBeenCalledWith(true);
    expect(service.getSnapshot().settings.micMuted).toBe(false);
    expect(emittedMicStates).toContain(false);

    releaseKeepalive();
    await flushImmediate();
  });

  it('notifies about controller mic mute changes only when asked to', async () => {
    const service = serviceFixture({
      duplexMicEnabled: true,
      micMuted: true,
      muteButtonMode: 'normal'
    });
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false, micMuted: true });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);
    const toasts: Array<{ title: string; body: string }> = [];
    service.on('toast', (toast) => toasts.push(toast));
    await poll(service);
    expect(service.getSnapshot().settings.notifyMicMute).toBe(false);

    device.queueShortcutEvent(SHORTCUT_EVENT.MIC_MUTE_OFF);
    await pollShortcut(service);
    await flushShortcutActions(service);
    expect(toasts).toEqual([]);

    await service.setNotifyMicMute(true);
    device.queueShortcutEvent(SHORTCUT_EVENT.MIC_MUTE_ON);
    await pollShortcut(service);
    await flushShortcutActions(service);
    device.queueShortcutEvent(SHORTCUT_EVENT.MIC_MUTE_OFF);
    await pollShortcut(service);
    await flushShortcutActions(service);
    expect(toasts.map((toast) => toast.body)).toEqual(['Controller mic muted', 'Controller mic unmuted']);
  });

  it('ignores controller mic mute events when mic pass-through is not armed', async () => {
    const service = serviceFixture({
      duplexMicEnabled: true,
      micMuted: true,
      muteButtonMode: 'keyboard'
    });
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false, micMuted: true });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);

    device.queueShortcutEvent(SHORTCUT_EVENT.MIC_MUTE_OFF);
    await pollShortcut(service);

    expect(service.getSnapshot().settings.micMuted).toBe(true);
    expect(service.getSnapshot().status?.micMuted).toBe(true);
  });

  it('sends and stores classic rumble gain', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const snapshot = await service.setClassicRumbleGain(140);

    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_CLASSIC_RUMBLE_GAIN);
    expect(command?.[9]).toBe(140);
    expect(snapshot.settings.classicRumbleGainPercent).toBe(140);
  });

  it('sends and stores classic rumble v1 compatibility mode', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const snapshot = await service.setClassicRumbleV1Enabled(true);

    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_CLASSIC_RUMBLE_V1);
    expect(command?.[9]).toBe(1);
    expect(snapshot.settings.classicRumbleV1Enabled).toBe(true);
  });

  it('allows boosted haptics and rumble gains up to 500 percent', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    let snapshot = await service.setFeedbackBoostEnabled(true);
    expect(snapshot.settings.feedbackBoostEnabled).toBe(true);

    snapshot = await service.setHapticsGain(500);
    let command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_HAPTICS_GAIN);
    expect(command?.[9]).toBe(244);
    expect(command?.[10]).toBe(1);
    expect(snapshot.settings.hapticsGainPercent).toBe(500);

    snapshot = await service.setClassicRumbleGain(500);
    command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_CLASSIC_RUMBLE_GAIN);
    expect(command?.[9]).toBe(244);
    expect(command?.[10]).toBe(1);
    expect(snapshot.settings.classicRumbleGainPercent).toBe(500);

    snapshot = await service.setFeedbackBoostEnabled(false);
    expect(snapshot.settings.feedbackBoostEnabled).toBe(false);
    expect(snapshot.settings.hapticsGainPercent).toBe(200);
    expect(snapshot.settings.classicRumbleGainPercent).toBe(200);
  });

  it('sends and stores polling rate settings', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const snapshot = await service.setPollingRateMode('500');

    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_POLLING_RATE_MODE);
    expect(command?.[9]).toBe(1);
    expect(snapshot.settings.pollingRateMode).toBe('500');
  });

  it('sends and stores host persona settings', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false, supportedHostPersonaModesMask: 0x07 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const snapshot = await service.setHostPersonaMode('xbox');

    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_HOST_PERSONA);
    expect(command?.[9]).toBe(1);
    expect(snapshot.settings.hostPersonaMode).toBe('xbox');
  });

  it('sends and stores DS4 host persona settings', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false, supportedHostPersonaModesMask: 0x07 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const snapshot = await service.setHostPersonaMode('ds4');

    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_HOST_PERSONA);
    expect(command?.[9]).toBe(2);
    expect(snapshot.settings.hostPersonaMode).toBe('ds4');
    expect(snapshot.message).toBe('Switching to DualShock 4 mode');
    expect(snapshot.personaTransition?.to).toBe('ds4');
  });

  it('restores controller default output after a host persona transition reconnects', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({
      controllerConnected: false,
      hostPersonaMode: 'dualsense',
      supportedHostPersonaModesMask: 0x07
    });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);
    await poll(service);

    const getDefaultRenderEndpointStatus = vi.fn(async () => ({
      deviceName: 'Speakers (DualSense Wireless Controller)',
      isBridgeEndpoint: true
    }));
    const setDefaultRenderBridgeEndpoint = vi.fn(async () => undefined);
    const internals = service as unknown as {
      getDefaultRenderEndpointStatus: typeof getDefaultRenderEndpointStatus;
      setDefaultRenderBridgeEndpoint(mode: 'dualsense' | 'xbox' | 'ds4'): Promise<void>;
    };
    internals.getDefaultRenderEndpointStatus = getDefaultRenderEndpointStatus;
    internals.setDefaultRenderBridgeEndpoint = setDefaultRenderBridgeEndpoint;

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      await service.setHostPersonaMode('ds4');
      expect(getDefaultRenderEndpointStatus).toHaveBeenCalledOnce();
      expect(setDefaultRenderBridgeEndpoint).not.toHaveBeenCalled();

      device.status = statusReport({
        controllerConnected: false,
        hostPersonaMode: 'ds4',
        supportedHostPersonaModesMask: 0x07
      });
      await reattachAfterPersonaSwitch(device);
      nowSpy.mockReturnValue(1_000_050);
      await poll(service);
      expect(setDefaultRenderBridgeEndpoint).toHaveBeenCalledOnce();
      expect(setDefaultRenderBridgeEndpoint).toHaveBeenCalledWith('ds4');

      nowSpy.mockReturnValue(1_001_251);
      await poll(service);
      expect(setDefaultRenderBridgeEndpoint).toHaveBeenCalledOnce();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('does not let a slow default-render query stall a host persona switch', async () => {
    vi.useFakeTimers();
    try {
      const service = serviceFixture();
      const device = new MockHidDevice();
      device.status = statusReport({
        controllerConnected: false,
        hostPersonaMode: 'dualsense',
        supportedHostPersonaModesMask: 0x07
      });
      hidMock.state.devicesList = [companionDeviceInfo()];
      hidMock.state.openDevices.set('companion-path', device);
      await poll(service);

      const getDefaultRenderEndpointStatus = vi.fn(() => new Promise<never>(() => undefined));
      (service as unknown as {
        getDefaultRenderEndpointStatus: typeof getDefaultRenderEndpointStatus;
      }).getDefaultRenderEndpointStatus = getDefaultRenderEndpointStatus;

      const switching = service.setHostPersonaMode('ds4');
      await vi.advanceTimersByTimeAsync(199);
      expect(device.sentReports.at(-1)?.[7]).not.toBe(COMMAND_ID.SET_HOST_PERSONA);

      await vi.advanceTimersByTimeAsync(1);
      const snapshot = await switching;

      expect(device.sentReports.at(-1)?.[7]).toBe(COMMAND_ID.SET_HOST_PERSONA);
      expect(snapshot.personaTransition?.to).toBe('ds4');
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses cached default-render state without delaying a host persona switch', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({
      controllerConnected: false,
      hostPersonaMode: 'dualsense',
      supportedHostPersonaModesMask: 0x07
    });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);
    await poll(service);

    const getDefaultRenderEndpointStatus = vi.fn(() => new Promise<never>(() => undefined));
    const internals = service as unknown as {
      getDefaultRenderEndpointStatus: typeof getDefaultRenderEndpointStatus;
      lastDefaultRenderEndpointStatus: {
        deviceName: string;
        isBridgeEndpoint: boolean;
      } | null;
      lastDefaultRenderEndpointStatusAt: number;
    };
    internals.lastDefaultRenderEndpointStatus = {
      deviceName: 'Speakers (DualSense Wireless Controller)',
      isBridgeEndpoint: true
    };
    internals.lastDefaultRenderEndpointStatusAt = Date.now();
    internals.getDefaultRenderEndpointStatus = getDefaultRenderEndpointStatus;

    const snapshot = await service.setHostPersonaMode('ds4');

    expect(getDefaultRenderEndpointStatus).toHaveBeenCalledOnce();
    expect(snapshot.personaTransition?.to).toBe('ds4');
    expect(snapshot.settings.hostPersonaMode).toBe('ds4');
  });

  it('does not wait for audio haptics process disposal after a host persona switch', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({
      controllerConnected: false,
      hostPersonaMode: 'dualsense',
      supportedHostPersonaModesMask: 0x07
    });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);
    await poll(service);

    let finishStop: (() => void) | null = null;
    const stop = vi.fn(() => new Promise<void>((resolve) => {
      finishStop = resolve;
    }));
    const getDefaultRenderEndpointStatus = vi.fn(async () => ({
      deviceName: 'Speakers (Yeti Classic)',
      isBridgeEndpoint: false
    }));
    const internals = service as unknown as {
      systemAudioHapticsEngine: {
        stop: typeof stop;
        isActive(): boolean;
      };
      getDefaultRenderEndpointStatus: typeof getDefaultRenderEndpointStatus;
    };
    internals.systemAudioHapticsEngine = {
      stop,
      isActive: () => false
    };
    internals.getDefaultRenderEndpointStatus = getDefaultRenderEndpointStatus;

    const snapshot = await service.setHostPersonaMode('ds4');

    expect(stop).toHaveBeenCalledOnce();
    expect(snapshot.personaTransition?.to).toBe('ds4');
    stop.mockResolvedValue(undefined);
    finishStop?.();
  });

  it('masks transient bridge loss during host persona re-enumeration', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({
      controllerConnected: false,
      hostPersonaMode: 'dualsense',
      supportedHostPersonaModesMask: 0x07
    });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const switchingSnapshot = await service.setHostPersonaMode('xbox');

    expect(switchingSnapshot.state).toBe('transitioning');
    expect(switchingSnapshot.message).toBe('Switching to Xbox Controller mode');
    expect(switchingSnapshot.personaTransition).toMatchObject({
      from: 'dualsense',
      to: 'xbox'
    });
    expect(switchingSnapshot.diagnostics.lastError).toBeNull();

    device.statusReadError = new Error('No WinUSB bridge transport');
    await poll(service);

    const maskedSnapshot = service.getSnapshot();
    expect(maskedSnapshot.state).toBe('transitioning');
    expect(maskedSnapshot.message).toBe('Switching to Xbox Controller mode');
    expect(maskedSnapshot.diagnostics.lastError).toBeNull();
    expect(maskedSnapshot.personaTransition?.to).toBe('xbox');
  });

  it('keeps transition status when the WinUSB helper closes during host persona re-enumeration', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({
      controllerConnected: false,
      hostPersonaMode: 'dualsense',
      supportedHostPersonaModesMask: 0x07
    });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await service.setHostPersonaMode('xbox');
    device.emit('close');
    await flushImmediate();

    const maskedSnapshot = service.getSnapshot();
    expect(maskedSnapshot.state).toBe('transitioning');
    expect(maskedSnapshot.message).toBe('Switching to Xbox Controller mode');
    expect(maskedSnapshot.diagnostics.lastError).toBeNull();
    expect(maskedSnapshot.personaTransition?.to).toBe('xbox');
  });

  it('uses a short rediscovery retry while a host persona transition is active', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({
      controllerConnected: false,
      hostPersonaMode: 'dualsense',
      supportedHostPersonaModesMask: 0x07
    });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('xbox-path', device);

    await poll(service);
    await service.setHostPersonaMode('xbox');
    device.statusReadError = new Error('WinUSB path vanished');
    await poll(service);

    device.statusReadError = null;
    hidMock.state.devicesList = [companionDeviceInfo('xbox-path')];
    await poll(service);

    expect(winUsbTransportMock.open).toHaveBeenLastCalledWith({ retryTimeoutMs: 250 });
    expect(service.getSnapshot().state).toBe('transitioning');
  });

  it('keeps a reconnecting grace state before reporting no bridge after a host persona switch', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const service = serviceFixture();
      const device = new MockHidDevice();
      device.status = statusReport({
        controllerConnected: false,
        hostPersonaMode: 'dualsense',
        supportedHostPersonaModesMask: 0x07
      });
      hidMock.state.devicesList = [companionDeviceInfo()];
      hidMock.state.openDevices.set('companion-path', device);

      await poll(service);
      const switchingSnapshot = await service.setHostPersonaMode('xbox');
      const deadlineAt = switchingSnapshot.personaTransition?.deadlineAt ?? 1_008_000;

      device.statusReadError = new Error('WinUSB path vanished');
      nowSpy.mockReturnValue(deadlineAt + 1);
      await poll(service);

      const reconnectingSnapshot = service.getSnapshot();
      expect(reconnectingSnapshot.state).toBe('transitioning');
      expect(reconnectingSnapshot.message).toBe('Please wait, reconnecting to Xbox Controller mode');
      expect(reconnectingSnapshot.diagnostics.lastError).toBeNull();
      expect(reconnectingSnapshot.personaTransition?.to).toBe('xbox');

      nowSpy.mockReturnValue(deadlineAt + 5001);
      await poll(service);

      expect(service.getSnapshot().state).toBe('no-bridge');
      expect(service.getSnapshot().message).toBe('No bridge detected');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('keeps reconnecting grace if the bridge drops after the target persona was seen', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const service = serviceFixture();
      const device = new MockHidDevice();
      device.status = statusReport({
        controllerConnected: false,
        hostPersonaMode: 'dualsense',
        supportedHostPersonaModesMask: 0x07
      });
      hidMock.state.devicesList = [companionDeviceInfo()];
      hidMock.state.openDevices.set('companion-path', device);

      await poll(service);
      await flushReapply();
      await service.setHostPersonaMode('xbox');

      device.status = statusReport({
        controllerConnected: false,
        hostPersonaMode: 'xbox',
        supportedHostPersonaModesMask: 0x07
      });
      // The firmware reports the new persona before it reattaches USB: the
      // switch is not over on the transport opened before it.
      nowSpy.mockReturnValue(1_000_100);
      await poll(service);
      expect(service.getSnapshot().state).toBe('transitioning');

      await reattachAfterPersonaSwitch(device);
      nowSpy.mockReturnValue(1_000_500);
      await poll(service);

      expect(service.getSnapshot().state).toBe('connected');
      expect(service.getSnapshot().message).toBe('Companion firmware connected');

      nowSpy.mockReturnValue(1_001_701);
      await poll(service);

      expect(service.getSnapshot().state).toBe('connected');
      expect(service.getSnapshot().personaTransition).toBeNull();

      device.statusReadError = new Error('WinUSB path vanished after target persona was seen');
      nowSpy.mockReturnValue(1_001_800);
      await poll(service);

      const reconnectingSnapshot = service.getSnapshot();
      expect(reconnectingSnapshot.state).toBe('transitioning');
      expect(reconnectingSnapshot.message).toBe('Please wait, reconnecting to Xbox Controller mode');
      expect(reconnectingSnapshot.diagnostics.lastError).toBeNull();
      expect(reconnectingSnapshot.personaTransition?.to).toBe('xbox');

      nowSpy.mockReturnValue(1_006_702);
      await poll(service);

      expect(service.getSnapshot().state).toBe('no-bridge');
      expect(service.getSnapshot().message).toBe('No bridge detected');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('sends manual sleep command without requiring a settings revision change', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.fixedAckRevision = 4;
    device.settingsRevision = 4;
    device.status = statusReport({ controllerConnected: true, settingsRevision: 4, statusFlags: 0x80 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const snapshot = await service.sleepController();

    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SLEEP_CONTROLLER);
    expect(command?.[9]).toBe(0);
    expect(snapshot.diagnostics.lastAck?.resultCode).toBe(ACK_RESULT.OK);
  });

  it('sends and stores DualSense Edge host persona settings', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({
      controllerConnected: false,
      supportedHostPersonaModesMask: 0x80
    });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const snapshot = await service.setHostPersonaMode('dualsense-edge');

    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_HOST_PERSONA);
    expect(command?.[9]).toBe(7);
    expect(snapshot.settings.hostPersonaMode).toBe('dualsense-edge');
    expect(snapshot.message).toBe('Switching to DualSense Edge mode');
    expect(snapshot.personaTransition?.to).toBe('dualsense-edge');
  });

  it('polls controller identity as supplementary bridge diagnostics', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.deviceIdentity = deviceIdentityReport({
      address: '11:22:33:44:55:66',
      name: 'DualSense Edge',
      connected: true,
      pairingActive: true,
      vendorId: 0x054c,
      productId: 0x0df2
    });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);

    expect(service.getSnapshot().diagnostics.deviceIdentity).toMatchObject({
      bluetoothAddress: '11:22:33:44:55:66',
      controllerName: 'DualSense Edge',
      controllerConnected: true,
      pairingActive: true,
      linkKeyKnown: true,
      vendorId: 0x054c,
      productId: 0x0df2
    });
    expect(device.featureReportIds).toContain(REPORT_ID.DEVICE_IDENTITY);
  });

  it('selects one enumerated bridge and exposes the full device census', async () => {
    const service = serviceFixture();
    const bridgeA = new MockHidDevice();
    bridgeA.path = 'winusb://bridge-a';
    const bridgeB = new MockHidDevice();
    bridgeB.path = 'winusb://bridge-b';
    bridgeB.deviceIdentity = deviceIdentityReport({ bridgeId: '0011223344556677' });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('bridge-a', bridgeA);
    hidMock.state.openDevices.set('bridge-b', bridgeB);
    audioHelperMock.listBridges.mockResolvedValue({
      bridges: [
        { path: bridgeA.path, containerId: '11111111-1111-1111-1111-111111111111' },
        { path: bridgeB.path, containerId: '22222222-2222-2222-2222-222222222222' }
      ],
      hidDevices: [{
        path: 'hid://direct-controller',
        productId: 0x0df2,
        product: 'DualSense Edge',
        containerId: '33333333-3333-3333-3333-333333333333',
        isBridge: false
      }]
    });

    await service.selectBridge(bridgeB.path);
    await poll(service);

    const snapshot = service.getSnapshot();
    expect(winUsbTransportMock.open).toHaveBeenCalledWith(expect.objectContaining({ devicePath: bridgeB.path }));
    expect(snapshot.settings.selectedBridgePath).toBe(bridgeB.path);
    expect(snapshot.bridgeDevices?.bridges.find((bridge) => bridge.path === bridgeB.path)).toMatchObject({
      selected: true,
      connected: true,
      uniqueId: '0011223344556677'
    });
    expect(snapshot.bridgeDevices?.directControllers).toEqual([{
      path: 'hid://direct-controller',
      productId: 0x0df2,
      product: 'DualSense Edge'
    }]);
    expect(audioHelperMock.setAudioHelperBridgeTarget).toHaveBeenLastCalledWith({
      devicePath: bridgeB.path,
      containerId: '22222222-2222-2222-2222-222222222222'
    });

    const named = await service.setBridgeLabel('0011223344556677', 'Desk');
    expect(named.bridgeDevices?.bridges.find((bridge) => bridge.path === bridgeB.path)?.name).toBe('Desk');
  });

  it('keeps each bridge’s profiles to that bridge across selections', async () => {
    const service = serviceFixture();
    const bridgeA = new MockHidDevice();
    bridgeA.path = 'winusb://bridge-a';
    bridgeA.deviceIdentity = deviceIdentityReport({ bridgeId: 'aaaaaaaaaaaaaaaa' });
    const bridgeB = new MockHidDevice();
    bridgeB.path = 'winusb://bridge-b';
    bridgeB.deviceIdentity = deviceIdentityReport({ bridgeId: 'bbbbbbbbbbbbbbbb' });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('bridge-a', bridgeA);
    hidMock.state.openDevices.set('bridge-b', bridgeB);
    audioHelperMock.listBridges.mockResolvedValue({
      bridges: [
        { path: bridgeA.path, containerId: '11111111-1111-1111-1111-111111111111' },
        { path: bridgeB.path, containerId: '22222222-2222-2222-2222-222222222222' }
      ],
      hidDevices: []
    });
    const profileNames = () => service.getSnapshot().settings.controllerProfiles.map((profile) => profile.name);

    await service.selectBridge(bridgeA.path);
    await poll(service);
    expect(service.getSnapshot().settings.selectedBridgeUniqueId).toBe('aaaaaaaaaaaaaaaa');
    await service.saveControllerProfile('Racing');

    // B has never been used, so it starts from defaults, then takes its own ID.
    await service.selectBridge(bridgeB.path);
    expect(profileNames()).toEqual(['Default']);
    await poll(service);
    expect(service.getSnapshot().settings.selectedBridgeUniqueId).toBe('bbbbbbbbbbbbbbbb');
    await service.saveControllerProfile('Couch');

    // A is recognized by its recorded container and gets its own profiles back.
    await service.selectBridge(bridgeA.path);
    expect(service.getSnapshot().settings.selectedBridgeUniqueId).toBe('aaaaaaaaaaaaaaaa');
    expect(profileNames()).toEqual(['Default', 'Racing']);
    await poll(service);
    expect(profileNames()).toEqual(['Default', 'Racing']);
    await service.selectBridge(bridgeB.path);
    expect(profileNames()).toEqual(['Default', 'Couch']);
  });

  it('adopts the only connected bridge when the saved device path is stale', async () => {
    const stalePath = 'winusb://disconnected-waveshare';
    const currentPath = 'winusb://regular-pico';
    const service = serviceFixture({ selectedBridgePath: stalePath });
    const device = new MockHidDevice();
    device.path = currentPath;
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set(currentPath, device);
    audioHelperMock.listBridges.mockResolvedValue({
      bridges: [{
        path: currentPath,
        containerId: '11111111-1111-1111-1111-111111111111'
      }],
      hidDevices: []
    });

    await poll(service);

    expect(winUsbTransportMock.open).toHaveBeenCalledWith(expect.objectContaining({
      devicePath: currentPath
    }));
    expect(service.getSnapshot()).toMatchObject({
      state: 'connected',
      settings: { selectedBridgePath: currentPath }
    });
  });

  it('opens the bridge-only receiver without replacing the saved full-persona identity', async () => {
    const uniqueId = '0011223344556677';
    const fullPath = 'winusb://vid_054c&pid_0ce6&mi_05#full-persona';
    const bridgeOnlyPath = 'winusb://vid_1209&pid_db08&mi_01#bridge-only';
    const service = serviceFixture({
      selectedBridgePath: fullPath,
      bridgeIdentities: {
        [uniqueId]: {
          label: 'Desk Bridge',
          containerId: '11111111-1111-1111-1111-111111111111'
        }
      }
    });
    const device = new MockHidDevice();
    device.path = bridgeOnlyPath;
    device.status = statusReport({ controllerConnected: false });
    device.deviceIdentity = deviceIdentityReport({ bridgeId: uniqueId });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set(bridgeOnlyPath, device);
    audioHelperMock.listBridges.mockResolvedValue({
      bridges: [{
        path: bridgeOnlyPath,
        containerId: '22222222-2222-2222-2222-222222222222'
      }],
      hidDevices: []
    });

    await poll(service);

    expect(winUsbTransportMock.open).toHaveBeenCalledWith(expect.objectContaining({
      devicePath: bridgeOnlyPath
    }));
    expect(service.getSnapshot()).toMatchObject({
      state: 'connected',
      settings: {
        selectedBridgePath: fullPath,
        bridgeIdentities: {
          [uniqueId]: {
            label: 'Desk Bridge',
            containerId: '11111111-1111-1111-1111-111111111111'
          }
        }
      }
    });
    expect(service.getSnapshot().bridgeDevices?.bridges).toEqual([
      expect.objectContaining({
        path: bridgeOnlyPath,
        selected: true,
        connected: true,
        uniqueId,
        name: 'Desk Bridge'
      })
    ]);

    const disabledSnapshot = await service.setWakeOnConnectEnabled(false);
    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_WAKE_ON_CONNECT);
    expect(command?.[9]).toBe(0);
    expect(device.closeCount).toBe(0);
    expect(disabledSnapshot.state).toBe('connected');
    expect(disabledSnapshot.settings.selectedBridgePath).toBe(fullPath);
    expect(disabledSnapshot.bridgeDevices?.bridges).toEqual([
      expect.objectContaining({
        path: bridgeOnlyPath,
        selected: true,
        connected: true,
        uniqueId,
        name: 'Desk Bridge'
      })
    ]);
  });

  it('lists a hot-plugged bridge within Kitsune Input’s two-second census', async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const service = serviceFixture();
      await poll(service);
      expect(service.getSnapshot().bridgeDevices?.bridges).toEqual([]);

      audioHelperMock.listBridges.mockResolvedValue({
        bridges: [{ path: 'winusb://plugged-in', containerId: '11111111-1111-1111-1111-111111111111' }],
        hidDevices: []
      });
      now += 1_500;
      await poll(service);
      expect(service.getSnapshot().bridgeDevices?.bridges).toEqual([]);

      now += 500;
      await poll(service);
      expect(service.getSnapshot().bridgeDevices?.bridges).toEqual([
        expect.objectContaining({ path: 'winusb://plugged-in', connected: false })
      ]);

      audioHelperMock.listBridges.mockResolvedValue({ bridges: [], hidDevices: [] });
      now += 2_000;
      await poll(service);
      expect(service.getSnapshot().bridgeDevices?.bridges).toEqual([]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('keeps the ten-second census while each census needs a helper process of its own', async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    censusClientMock.resident = false;
    try {
      const service = serviceFixture();
      await poll(service);
      audioHelperMock.listBridges.mockClear();

      now += 2_000;
      await poll(service);
      expect(audioHelperMock.listBridges).not.toHaveBeenCalled();

      now += 8_000;
      await poll(service);
      expect(audioHelperMock.listBridges).toHaveBeenCalledTimes(1);
    } finally {
      censusClientMock.resident = true;
      nowSpy.mockRestore();
    }
  });

  it('lists a bridge with its name the moment its transport connects', async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const uniqueId = '0011223344556677';
      const service = serviceFixture({
        bridgeIdentities: { [uniqueId]: { label: 'Desk', containerId: '11111111-1111-1111-1111-111111111111' } }
      });
      await poll(service);
      expect(service.getSnapshot().bridgeDevices?.bridges).toEqual([]);

      // The bridge attaches between censuses and the transport finds it first.
      const device = new MockHidDevice();
      device.path = 'winusb://desk';
      device.deviceIdentity = deviceIdentityReport({ bridgeId: uniqueId });
      hidMock.state.devicesList = [companionDeviceInfo(device.path)];
      hidMock.state.openDevices.set(device.path, device);
      audioHelperMock.listBridges.mockResolvedValue({
        bridges: [{ path: device.path, containerId: '11111111-1111-1111-1111-111111111111' }],
        hidDevices: []
      });
      now += 500;
      await poll(service);

      expect(service.getSnapshot().state).toBe('connected');
      expect(service.getSnapshot().bridgeDevices?.bridges).toEqual([
        expect.objectContaining({ path: device.path, connected: true, selected: true, uniqueId, name: 'Desk' })
      ]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('switches to a listed bridge without waiting for a new census', async () => {
    const service = serviceFixture();
    audioHelperMock.listBridges.mockResolvedValue({
      bridges: [
        { path: 'winusb://bridge-a', containerId: '11111111-1111-1111-1111-111111111111' },
        { path: 'winusb://bridge-b', containerId: '22222222-2222-2222-2222-222222222222' }
      ],
      hidDevices: []
    });
    await service.refreshBridgeDevices();
    audioHelperMock.listBridges.mockClear();

    await service.selectBridge('winusb://bridge-b');
    expect(audioHelperMock.listBridges).not.toHaveBeenCalled();
    expect(service.getSnapshot().settings.selectedBridgePath).toBe('winusb://bridge-b');

    await expect(service.selectBridge('winusb://bridge-c')).rejects.toThrow('no longer connected');
    expect(audioHelperMock.listBridges).toHaveBeenCalledTimes(1);
  });

  it('follows the selected bridge to its bridge-only path while another bridge is plugged in', async () => {
    const desk = '0011223344556677';
    const personaPath = 'winusb://vid_054c&pid_0ce6&mi_05#desk';
    const bridgeOnlyPath = 'winusb://vid_1209&pid_db08&mi_01#desk';
    const service = serviceFixture({
      selectedBridgePath: personaPath,
      selectedBridgeUniqueId: desk,
      bridgeIdentities: {
        [desk]: {
          label: 'Desk',
          containerId: '11111111-1111-1111-1111-111111111111',
          containerIds: ['11111111-1111-1111-1111-111111111111', '11111111-0000-0000-0000-000000000000']
        },
        bbbbbbbbbbbbbbbb: { label: 'Couch', containerId: '22222222-2222-2222-2222-222222222222' }
      }
    });
    const device = new MockHidDevice();
    device.path = bridgeOnlyPath;
    device.status = statusReport({ controllerConnected: false });
    device.deviceIdentity = deviceIdentityReport({ bridgeId: desk });
    const couch = new MockHidDevice();
    couch.path = 'winusb://couch';
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set(couch.path, couch);
    hidMock.state.openDevices.set(bridgeOnlyPath, device);
    // The controller disconnected, so the bridge reattached as its bridge-only receiver.
    audioHelperMock.listBridges.mockResolvedValue({
      bridges: [
        { path: couch.path, containerId: '22222222-2222-2222-2222-222222222222' },
        { path: bridgeOnlyPath, containerId: '11111111-0000-0000-0000-000000000000' }
      ],
      hidDevices: []
    });

    await poll(service);

    expect(winUsbTransportMock.open).toHaveBeenLastCalledWith(expect.objectContaining({ devicePath: bridgeOnlyPath }));
    expect(service.getSnapshot()).toMatchObject({
      state: 'connected',
      // The bridge-only path is not saved: the next controller moves the bridge again.
      settings: { selectedBridgePath: personaPath, selectedBridgeUniqueId: desk }
    });
    expect(service.getSnapshot().bridgeDevices?.bridges.map((bridge) => [bridge.name, bridge.selected])).toEqual([
      ['Desk', true],
      ['Couch', false]
    ]);
  });

  it('remembers a bridge’s bridge-only container, so it keeps its name and rank while idle', async () => {
    const desk = '0011223344556677';
    const bridgeOnlyPath = 'winusb://vid_1209&pid_db08&mi_01#desk';
    const service = serviceFixture({
      bridgeIdentities: {
        [desk]: { label: 'Desk', containerId: '11111111-1111-1111-1111-111111111111' },
        bbbbbbbbbbbbbbbb: { label: 'Couch', containerId: '22222222-2222-2222-2222-222222222222' }
      }
    });
    const device = new MockHidDevice();
    device.path = bridgeOnlyPath;
    device.status = statusReport({ controllerConnected: false });
    device.deviceIdentity = deviceIdentityReport({ bridgeId: desk });
    const couch = new MockHidDevice();
    couch.path = 'winusb://couch';
    couch.deviceIdentity = deviceIdentityReport({ bridgeId: 'bbbbbbbbbbbbbbbb' });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set(bridgeOnlyPath, device);
    hidMock.state.openDevices.set(couch.path, couch);
    audioHelperMock.listBridges.mockResolvedValue({
      bridges: [
        { path: bridgeOnlyPath, containerId: '11111111-0000-0000-0000-000000000000' },
        { path: couch.path, containerId: '22222222-2222-2222-2222-222222222222' }
      ],
      hidDevices: []
    });

    await service.selectBridge(bridgeOnlyPath);
    await poll(service);
    expect(service.getSnapshot().settings.bridgeIdentities[desk]).toEqual({
      label: 'Desk',
      containerId: '11111111-1111-1111-1111-111111111111',
      containerIds: ['11111111-1111-1111-1111-111111111111', '11111111-0000-0000-0000-000000000000']
    });

    await service.selectBridge(couch.path);
    await poll(service);
    expect(service.getSnapshot().bridgeDevices?.bridges.map((bridge) => [bridge.name, bridge.connected])).toEqual([
      ['Desk', false],
      ['Couch', true]
    ]);
  });

  describe('when a controller switch re-enumerates the selected bridge', () => {
    const waveShare = 'c7a9c48819b4825a';
    const pico = 'b06621e46c7ecbd1';
    const oldPersonaPath = 'winusb://vid_054c&pid_0ce6&mi_05#8&1fb63bb6&0&7';
    const newPersonaPath = 'winusb://vid_054c&pid_0df2&mi_05#8&1fb63bb6&0&7';
    const picoBridgeOnlyPath = 'winusb://vid_1209&pid_db08&mi_01#9&2c29198e&0&0001';
    const picoPersonaPath = 'winusb://vid_054c&pid_0ce6&mi_05#8&2aa0c1d2&0&3';

    function twoBridgeService() {
      return serviceFixture({
        selectedBridgePath: oldPersonaPath,
        selectedBridgeUniqueId: waveShare,
        bridgeIdentities: {
          [waveShare]: { label: 'WaveShare', containerId: '11111111-1111-1111-1111-111111111111' },
          [pico]: { label: 'Pico 2W', containerId: '22222222-2222-2222-2222-222222222222' }
        }
      });
    }

    function bridge(path: string, bridgeId: string): MockHidDevice {
      const device = new MockHidDevice();
      device.path = path;
      device.deviceIdentity = deviceIdentityReport({ bridgeId });
      hidMock.state.openDevices.set(path, device);
      return device;
    }

    it('reconnects to the same bridge under its new PID and keeps both names', async () => {
      const service = twoBridgeService();
      bridge(newPersonaPath, waveShare);
      const picoDevice = bridge(picoBridgeOnlyPath, pico);
      hidMock.state.devicesList = [companionDeviceInfo()];
      // A DualSense Edge now: a container no identity has recorded. The Pico
      // 2W idles as its bridge-only receiver, whose USB serial is its ID.
      audioHelperMock.listBridges.mockResolvedValue({
        bridges: [
          { path: picoBridgeOnlyPath, containerId: '22222222-0000-0000-0000-000000000000', uniqueId: pico },
          { path: newPersonaPath, containerId: '33333333-3333-3333-3333-333333333333' }
        ],
        hidDevices: []
      });

      await poll(service);

      expect(winUsbTransportMock.open).toHaveBeenLastCalledWith(expect.objectContaining({ devicePath: newPersonaPath }));
      expect(winUsbTransportMock.open).not.toHaveBeenCalledWith(expect.objectContaining({ devicePath: oldPersonaPath }));
      expect(picoDevice.featureReportIds).toEqual([]);
      const snapshot = service.getSnapshot();
      expect(snapshot.state).toBe('connected');
      expect(snapshot.settings).toMatchObject({ selectedBridgePath: newPersonaPath, selectedBridgeUniqueId: waveShare });
      expect(snapshot.settings.bridgeIdentities[waveShare]?.containerIds)
        .toContain('33333333-3333-3333-3333-333333333333');
      expect(snapshot.bridgeDevices?.bridges.map((row) => [row.name, row.connected, row.selected])).toEqual([
        ['WaveShare', true, true],
        ['Pico 2W', false, false]
      ]);
    });

    it('checks an unknown bridge’s ID before sending it anything, and names it if it is the other one', async () => {
      const service = twoBridgeService();
      const picoDevice = bridge(picoPersonaPath, pico);
      bridge(newPersonaPath, waveShare);
      hidMock.state.devicesList = [companionDeviceInfo()];
      // Both bridges are on containers no identity has recorded yet.
      audioHelperMock.listBridges.mockResolvedValue({
        bridges: [
          { path: picoPersonaPath, containerId: '44444444-4444-4444-4444-444444444444' },
          { path: newPersonaPath, containerId: '33333333-3333-3333-3333-333333333333' }
        ],
        hidDevices: []
      });

      await poll(service);

      // The Pico 2W was opened only to read its ID: no settings, then closed.
      expect(picoDevice.featureReportIds).toEqual([REPORT_ID.STATUS, REPORT_ID.DEVICE_IDENTITY]);
      expect(picoDevice.sentReports).toEqual([]);
      expect(picoDevice.closeCount).toBe(1);
      expect(service.getSnapshot().state).toBe('no-bridge');
      expect(service.getSnapshot().settings.bridgeIdentities[pico]?.containerIds)
        .toContain('44444444-4444-4444-4444-444444444444');

      await poll(service);

      expect(winUsbTransportMock.open).toHaveBeenLastCalledWith(expect.objectContaining({ devicePath: newPersonaPath }));
      expect(service.getSnapshot().state).toBe('connected');
      expect(service.getSnapshot().bridgeDevices?.bridges.map((row) => [row.name, row.connected])).toEqual([
        ['WaveShare', true],
        ['Pico 2W', false]
      ]);
    });

    it('opens nothing, and does not report normal firmware, while the selected bridge is unplugged', async () => {
      const service = twoBridgeService();
      bridge(picoBridgeOnlyPath, pico);
      const other = bridge('winusb://other', 'dddddddddddddddd');
      hidMock.state.devicesList = [normalFirmwareDeviceInfo()];
      audioHelperMock.listBridges.mockResolvedValue({
        bridges: [
          { path: picoBridgeOnlyPath, containerId: '22222222-0000-0000-0000-000000000000', uniqueId: pico },
          { path: other.path, containerId: null, uniqueId: 'dddddddddddddddd' }
        ],
        hidDevices: []
      });

      await poll(service);
      await poll(service);

      expect(winUsbTransportMock.open).not.toHaveBeenCalled();
      expect(service.getSnapshot()).toMatchObject({
        state: 'no-bridge',
        settings: { selectedBridgePath: oldPersonaPath, selectedBridgeUniqueId: waveShare }
      });
      expect(service.getSnapshot().bridgeDevices?.bridges.map((row) => [row.name, row.selected])).toEqual([
        ['Pico 2W', false],
        [null, false]
      ]);
    });

    describe('while it leaves USB for a moment', () => {
      const xboxPersonaPath = 'winusb://vid_1209&pid_db05&mi_05#8&1fb63bb6&0&7';
      const picoRow = { path: picoBridgeOnlyPath, containerId: '22222222-0000-0000-0000-000000000000', uniqueId: pico };
      let clock = 1_000_000;

      beforeEach(() => {
        clock = 1_000_000;
        vi.spyOn(Date, 'now').mockImplementation(() => clock);
      });

      afterEach(() => {
        vi.mocked(Date.now).mockRestore();
      });

      /** The WaveShare connected on its DualSense persona, the Pico 2W idle beside it. */
      async function connectedWaveShare() {
        const service = twoBridgeService();
        const waveShareDevice = bridge(oldPersonaPath, waveShare);
        waveShareDevice.status = statusReport({
          controllerConnected: true,
          hostPersonaMode: 'dualsense',
          supportedHostPersonaModesMask: 0x0f
        });
        const picoDevice = bridge(picoBridgeOnlyPath, pico);
        hidMock.state.devicesList = [companionDeviceInfo()];
        audioHelperMock.listBridges.mockResolvedValue({
          bridges: [picoRow, { path: oldPersonaPath, containerId: '11111111-1111-1111-1111-111111111111' }],
          hidDevices: []
        });
        await poll(service);
        expect(service.getSnapshot().state).toBe('connected');
        return { service, waveShareDevice, picoDevice };
      }

      /** The WaveShare leaves USB; for a moment the census lists only the Pico 2W. */
      async function waveShareLeaves(waveShareDevice: MockHidDevice) {
        audioHelperMock.listBridges.mockResolvedValue({ bridges: [picoRow], hidDevices: [] });
        hidMock.state.openDevices.delete(oldPersonaPath);
        waveShareDevice.emit('close');
        await flushImmediate();
      }

      it('keeps the selection through a persona switch and finds the bridge on its new path', async () => {
        const { service, waveShareDevice, picoDevice } = await connectedWaveShare();
        await service.setHostPersonaMode('xbox');
        await waveShareLeaves(waveShareDevice);

        clock += 3000;
        await poll(service);

        expect(service.getSnapshot().settings).toMatchObject({ selectedBridgeUniqueId: waveShare });
        expect(picoDevice.featureReportIds).toEqual([]);

        // It comes back as the Xbox persona, on a container no identity records.
        const xboxDevice = bridge(xboxPersonaPath, waveShare);
        xboxDevice.status = statusReport({
          controllerConnected: true,
          hostPersonaMode: 'xbox',
          supportedHostPersonaModesMask: 0x0f
        });
        audioHelperMock.listBridges.mockResolvedValue({
          bridges: [picoRow, { path: xboxPersonaPath, containerId: '55555555-5555-5555-5555-555555555555' }],
          hidDevices: []
        });
        clock += 3000;
        await poll(service);

        expect(service.getSnapshot()).toMatchObject({
          state: 'connected',
          settings: { selectedBridgePath: xboxPersonaPath, selectedBridgeUniqueId: waveShare }
        });
        expect(service.getSnapshot().status?.hostPersonaMode).toBe('xbox');
        expect(picoDevice.featureReportIds).toEqual([]);
        expect(service.getSnapshot().bridgeDevices?.bridges.map((row) => [row.name, row.connected, row.selected])).toEqual([
          ['WaveShare', true, true],
          ['Pico 2W', false, false]
        ]);
      });

      it('does not reopen the persona the bridge is leaving while a switch is in flight', async () => {
        const { service, waveShareDevice } = await connectedWaveShare();
        await service.setHostPersonaMode('xbox');
        // The transport drops, but this census still lists the old DualSense path.
        waveShareDevice.emit('close');
        await flushImmediate();
        vi.mocked(winUsbTransportMock.open).mockClear();

        clock += 300;
        await poll(service);

        expect(winUsbTransportMock.open).not.toHaveBeenCalledWith(expect.objectContaining({ devicePath: oldPersonaPath }));
        expect(service.getSnapshot()).toMatchObject({ state: 'transitioning', settings: { selectedBridgeUniqueId: waveShare } });
      });

      it('waits out a controller swap before letting the other bridge take the selection', async () => {
        const { service, waveShareDevice } = await connectedWaveShare();
        await waveShareLeaves(waveShareDevice);

        clock += 3000;
        await poll(service);
        clock += 3000;
        await poll(service);
        expect(service.getSnapshot().settings.selectedBridgeUniqueId).toBe(waveShare);

        // Gone for good: past the grace period, the only bridge left is selected.
        clock += 10000;
        await poll(service);
        expect(service.getSnapshot().settings).toMatchObject({
          selectedBridgePath: picoBridgeOnlyPath,
          selectedBridgeUniqueId: pico
        });
      });
    });
  });

  it('rejects bridge paths and identities that were not enumerated', async () => {
    const service = serviceFixture();

    await expect(service.selectBridge('winusb://injected')).rejects.toThrow('no longer connected');
    await expect(service.setBridgeLabel('0011223344556677', 'Unknown')).rejects.toThrow('not known');
  });

  it('applies the profile bound to the connected controller identity', async () => {
    const service = serviceFixture();
    const settingsStore = (service as unknown as { settingsStore: SettingsStore }).settingsStore;
    const saved = settingsStore.saveControllerProfile('Racing');
    const racingProfileId = saved.selectedControllerProfileId;
    settingsStore.selectControllerProfile(DEFAULT_CONTROLLER_PROFILE_ID);
    settingsStore.update({ controllerBindings: { aabbccddeeff: racingProfileId } });
    const device = new MockHidDevice();
    device.deviceIdentity = deviceIdentityReport({
      bridgeId: '8899aabbccddeeff',
      address: 'AA:BB:CC:DD:EE:FF'
    });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);

    expect(service.getSnapshot().settings.selectedControllerProfileId).toBe(racingProfileId);
    const manuallySelected = await service.selectControllerProfile(DEFAULT_CONTROLLER_PROFILE_ID);
    expect(manuallySelected.settings.controllerBindings.aabbccddeeff).toBe(DEFAULT_CONTROLLER_PROFILE_ID);
  });

  it('sends scan, forget-all, and address-specific forget commands', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await service.requestControllerScan();
    await service.forgetControllerPairings();
    await service.forgetControllerPairing('AA:BB:CC:DD:EE:FF');

    const commands = device.sentReports.filter((report) => [
      COMMAND_ID.REQUEST_CONTROLLER_SCAN,
      COMMAND_ID.FORGET_CONTROLLER_PAIRINGS,
      COMMAND_ID.FORGET_CONTROLLER_PAIRING
    ].includes(report[7]));
    expect(commands.map((report) => report[7])).toEqual([
      COMMAND_ID.REQUEST_CONTROLLER_SCAN,
      COMMAND_ID.FORGET_CONTROLLER_PAIRINGS,
      COMMAND_ID.FORGET_CONTROLLER_PAIRING
    ]);
    expect(commands[2]?.slice(11, 17)).toEqual([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]);
  });

  it('sends Pico bootloader command and tolerates the expected transport drop', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);

    device.ackReadErrorOnce = new Error('WinUSB bridge GET_REPORT failed: A device attached to the system is not functioning.');
    await service.mountPicoBootloader();

    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.ENTER_BOOTLOADER);
    expect(command?.[9]).toBe(0);
    expect(device.closeCount).toBe(1);
    expect(service.getSnapshot().diagnostics.lastAck?.resultCode).toBe(ACK_RESULT.OK);
  });

  it('sends Pico bootloader command using an older incompatible firmware protocol minor', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    const oldMinor = PROTOCOL_MINOR - 1;
    device.status = statusReport({ protocolMinor: oldMinor });
    device.ackReports.push(ackReport({
      commandId: COMMAND_ID.ENTER_BOOTLOADER,
      sequence: 1,
      result: ACK_RESULT.OK,
      settingsRevision: 0,
      protocolMinor: oldMinor
    }));
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    expect(service.getSnapshot().state).toBe('incompatible');

    await service.mountPicoBootloader();

    const command = device.sentReports.find((report) => report[7] === COMMAND_ID.ENTER_BOOTLOADER);
    expect(command?.[5]).toBe(PROTOCOL_MAJOR);
    expect(command?.[6]).toBe(oldMinor);
    expect(command?.[7]).toBe(COMMAND_ID.ENTER_BOOTLOADER);
    expect(command?.[9]).toBe(0);
    expect(service.getSnapshot().diagnostics.lastAck?.protocolVersion).toBe(`${PROTOCOL_MAJOR}.${oldMinor}`);
  });

  it('tolerates Pico bootloader transport loss while sending the command', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);

    device.featureReportWriteErrorOnce = new Error('WinUSB bridge helper request timed out.');
    await service.mountPicoBootloader();

    const command = device.sentReports.at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.ENTER_BOOTLOADER);
    expect(command?.[9]).toBe(0);
    expect(device.closeCount).toBe(1);
    expect(service.getSnapshot().diagnostics.lastAck?.resultCode).toBe(ACK_RESULT.OK);
  });

  it('stores notification preferences without sending firmware commands', async () => {
    const service = serviceFixture();

    let snapshot = await service.setNotifyControllerConnection(true);
    expect(snapshot.settings.notifyControllerConnection).toBe(true);

    snapshot = await service.setNotifyLowBattery(true);
    expect(snapshot.settings.notifyLowBattery).toBe(true);

    snapshot = await service.setNotifyPersonaChange(false);
    expect(snapshot.settings.notifyPersonaChange).toBe(false);

    snapshot = await service.setNotifyMicMute(true);
    expect(snapshot.settings.notifyMicMute).toBe(true);
  });

  it('marks the one-time Kitsune Input offer shown and tells the renderer', () => {
    const service = serviceFixture();
    const emitted: boolean[] = [];
    service.on('snapshot', (snapshot: { settings: { kitsuneInputLaunchOfferShown: boolean } }) => {
      emitted.push(snapshot.settings.kitsuneInputLaunchOfferShown);
    });

    expect(service.getSnapshot().settings.kitsuneInputLaunchOfferShown).toBe(false);
    expect(service.markKitsuneInputLaunchOfferShown().settings.kitsuneInputLaunchOfferShown).toBe(true);
    expect(emitted).toEqual([true]);
  });

  it('emits controller connect and disconnect toasts on status transitions', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    const toasts: Array<{ title: string; body: string }> = [];
    service.on('toast', (toast) => toasts.push(toast));
    await service.setNotifyControllerConnection(true);
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    expect(toasts).toEqual([]);

    device.status = statusReport({ controllerConnected: true, uptimeSeconds: 11 });
    await poll(service);
    expect(toasts).toEqual([]);
    await poll(service);
    // The status fixture reports a charging controller.
    expect(toasts.at(-1)?.body).toBe('Controller connected — battery 78% (charging)');

    device.status = statusReport({ controllerConnected: false, uptimeSeconds: 12 });
    await poll(service);
    expect(toasts.at(-1)?.body).toBe('Controller disconnected');
    expect(toasts).toHaveLength(2);
  });

  it('ignores the battery level on the poll that first sees a reconnect', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    const toasts: Array<{ title: string; body: string }> = [];
    service.on('toast', (toast) => toasts.push(toast));
    await service.setNotifyControllerConnection(true);
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);
    await poll(service);

    // The bridge still holds the report from before the disconnect.
    device.status = statusReport({ controllerConnected: true, batteryPercent: 5, uptimeSeconds: 11 });
    await poll(service);
    expect(toasts).toEqual([]);

    device.status = statusReport({ controllerConnected: true, batteryPercent: 64, uptimeSeconds: 12 });
    await poll(service);
    expect(toasts.map((toast) => toast.body)).toEqual(['Controller connected — battery 64% (charging)']);
  });

  it('holds the connect toast briefly for the first battery level', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false });
    const toasts: Array<{ title: string; body: string }> = [];
    service.on('toast', (toast) => toasts.push(toast));
    await service.setNotifyControllerConnection(true);
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);
    await poll(service);

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      device.status = statusReport({ controllerConnected: true, batteryPercent: 255, uptimeSeconds: 11 });
      await poll(service);
      expect(toasts).toEqual([]);

      device.status = statusReport({ controllerConnected: true, batteryPercent: 64, uptimeSeconds: 12 });
      nowSpy.mockReturnValue(1_001_000);
      await poll(service);
      expect(toasts.map((toast) => toast.body)).toEqual(['Controller connected — battery 64% (charging)']);

      // A battery level that never arrives does not hold the toast back for good.
      device.status = statusReport({ controllerConnected: false, uptimeSeconds: 13 });
      await poll(service);
      device.status = statusReport({ controllerConnected: true, batteryPercent: 255, uptimeSeconds: 14 });
      await poll(service);
      expect(toasts).toHaveLength(2);
      nowSpy.mockReturnValue(1_004_001);
      await poll(service);
      expect(toasts.map((toast) => toast.body)).toEqual([
        'Controller connected — battery 64% (charging)',
        'Controller disconnected',
        'Controller connected'
      ]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('emits controller toasts when the companion interface disappears and returns', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: true });
    const toasts: Array<{ title: string; body: string }> = [];
    service.on('toast', (toast) => toasts.push(toast));
    await service.setNotifyControllerConnection(true);
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    expect(toasts).toEqual([]);

    device.emit('close');
    await flushImmediate();
    expect(toasts.at(-1)?.body).toBe('Controller disconnected');

    device.status = statusReport({ controllerConnected: true, uptimeSeconds: 1 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    await poll(service);
    await poll(service);
    expect(toasts.at(-1)?.body).toBe('Controller connected — battery 78% (charging)');
    expect(toasts).toHaveLength(2);
  });

  it('emits low battery toasts once until battery recovers', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: true, batteryPercent: 30 });
    const toasts: Array<{ title: string; body: string }> = [];
    service.on('toast', (toast) => toasts.push(toast));
    await service.setNotifyLowBattery(true);
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    expect(toasts).toEqual([]);

    device.status = statusReport({ controllerConnected: true, batteryPercent: 20, uptimeSeconds: 11 });
    await poll(service);
    expect(toasts.at(-1)?.body).toBe('Controller battery low: 20%');
    expect(toasts).toHaveLength(1);

    device.status = statusReport({ controllerConnected: true, batteryPercent: 10, uptimeSeconds: 12 });
    await poll(service);
    expect(toasts).toHaveLength(1);

    device.status = statusReport({ controllerConnected: true, batteryPercent: 30, uptimeSeconds: 13 });
    await poll(service);
    device.status = statusReport({ controllerConnected: true, batteryPercent: 20, uptimeSeconds: 14 });
    await poll(service);
    expect(toasts).toHaveLength(2);
  });

  it('emits a test notification toast on demand', async () => {
    const service = serviceFixture();
    const toasts: Array<{ title: string; body: string }> = [];
    service.on('toast', (toast) => toasts.push(toast));

    await service.testNotification();

    expect(toasts).toEqual([{ title: 'DS5 Bridge', body: 'Notifications are working.' }]);
  });

  it('turns feature kill switches into effective zero-value firmware commands', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false, firmwareFlags: 0x85 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await service.setHapticsEnabled(false);
    await service.setClassicRumbleEnabled(false);
    await service.setSpeakerEnabled(false);
    const snapshot = await service.setAdaptiveTriggersEnabled(false);

    expect(device.sentReports.slice(-6).map((report) => [report[7], report[9]])).toEqual([
      [COMMAND_ID.SET_HAPTICS_GAIN, 0],
      [COMMAND_ID.SET_AUDIO_REACTIVE_HAPTICS, 0],
      [COMMAND_ID.SET_CLASSIC_RUMBLE_GAIN, 0],
      [COMMAND_ID.SET_SPEAKER_VOLUME, 0],
      [COMMAND_ID.SET_TRIGGER_EFFECT_INTENSITY, 0],
      [COMMAND_ID.RESET_ADAPTIVE_TRIGGERS, 0]
    ]);
    expect(snapshot.settings.hapticsEnabled).toBe(false);
    expect(snapshot.settings.classicRumbleEnabled).toBe(false);
    expect(snapshot.settings.speakerEnabled).toBe(false);
    expect(snapshot.settings.adaptiveTriggersEnabled).toBe(false);
  });

  it('re-enables haptics when a positive gain is applied from an off state', async () => {
    const service = serviceFixture({
      hapticsEnabled: false,
      hapticsGainPercent: 0
    });
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false, firmwareFlags: 0x85 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const snapshot = await service.setHapticsGain(100);

    expect(device.sentReports.at(-1)?.[7]).toBe(COMMAND_ID.SET_HAPTICS_GAIN);
    expect(device.sentReports.at(-1)?.[9]).toBe(100);
    expect(snapshot.settings.hapticsEnabled).toBe(true);
    expect(snapshot.settings.hapticsGainPercent).toBe(100);
  });

  it('sends a positive haptics gain when moving up from an enabled zero state', async () => {
    const service = serviceFixture({
      hapticsEnabled: true,
      hapticsGainPercent: 0
    });
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false, firmwareFlags: 0x85 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const snapshot = await service.setHapticsGain(100);

    expect(device.sentReports.at(-1)?.[7]).toBe(COMMAND_ID.SET_HAPTICS_GAIN);
    expect(device.sentReports.at(-1)?.[9]).toBe(100);
    expect(snapshot.settings.hapticsEnabled).toBe(true);
    expect(snapshot.settings.hapticsGainPercent).toBe(100);
  });

  it('preserves an explicit zero haptics gain when toggling the feature on', async () => {
    const service = serviceFixture({
      hapticsEnabled: false,
      hapticsGainPercent: 0
    });
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: false, firmwareFlags: 0x85 });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    const snapshot = await service.setHapticsEnabled(true);

    expect(device.sentReports.at(-2)?.[7]).toBe(COMMAND_ID.SET_HAPTICS_GAIN);
    expect(device.sentReports.at(-2)?.[9]).toBe(0);
    expect(device.sentReports.at(-1)?.[7]).toBe(COMMAND_ID.SET_AUDIO_REACTIVE_HAPTICS);
    expect(device.sentReports.at(-1)?.[9]).toBe(0);
    expect(snapshot.settings.hapticsEnabled).toBe(true);
    expect(snapshot.settings.hapticsGainPercent).toBe(0);
  });

  it('applies quiet preset as persisted app settings plus zeroed runtime features', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: true, firmwareFlags: 0xff });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await flushReapply();
    device.sentReports = [];

    const snapshot = await service.applyPreset('quiet');
    const commands = device.sentReports.map((report) => [report[7], report[9]]);

    expect(commands).toContainEqual([COMMAND_ID.SET_HAPTICS_GAIN, 0]);
    expect(commands).toContainEqual([COMMAND_ID.SET_CLASSIC_RUMBLE_GAIN, 0]);
    expect(commands).toContainEqual([COMMAND_ID.SET_TRIGGER_EFFECT_INTENSITY, 0]);
    expect(commands).toContainEqual([COMMAND_ID.RESET_ADAPTIVE_TRIGGERS, 0]);
    expect(commands).toContainEqual([COMMAND_ID.SET_SPEAKER_VOLUME, 0]);
    expect(snapshot.settings.selectedPresetId).toBe('quiet');
    expect(snapshot.settings.muteButtonMode).toBe('quiet');
  });

  it('restores the remembered custom profile after switching through presets', async () => {
    const fixture = createService();
    tempDirs.push(fixture.tempDir);
    const { service } = fixture;
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: true, firmwareFlags: 0xff });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await flushReapply();

    await service.setHapticsEnabled(false);
    await service.setSpeakerEnabled(false);
    expect(service.getSnapshot().settings.selectedPresetId).toBe('custom');

    const presetSnapshot = await service.applyPreset('balanced');
    expect(presetSnapshot.settings.selectedPresetId).toBe('balanced');
    expect(presetSnapshot.settings.hapticsEnabled).toBe(true);
    expect(presetSnapshot.settings.speakerEnabled).toBe(true);

    const restartedService = new BridgeService(new SettingsStore(fixture.tempDir));
    const customSnapshot = await restartedService.applyPreset('custom');
    expect(customSnapshot.settings.selectedPresetId).toBe('custom');
    expect(customSnapshot.settings.hapticsEnabled).toBe(false);
    expect(customSnapshot.settings.speakerEnabled).toBe(false);
  });

  it('falls back when applying or loading a deleted preset id', async () => {
    const fixture = createService();
    tempDirs.push(fixture.tempDir);

    const appliedSnapshot = await fixture.service.applyPreset('ptt-f24' as never);
    expect(appliedSnapshot.settings.selectedPresetId).toBe('balanced');

    const settingsPath = path.join(fixture.tempDir, 'settings.json');
    mkdirSync(path.dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({
      selectedPresetId: 'ptt-f24',
      hapticsEnabled: false
    }), 'utf8');

    const restartedService = new BridgeService(new SettingsStore(fixture.tempDir));
    expect(restartedService.getSnapshot().settings.selectedPresetId).toBe('balanced');
  });

  it('adds the protected default controller profile without changing the selected profile', () => {
    const fixture = createService();
    tempDirs.push(fixture.tempDir);
    const settingsPath = path.join(fixture.tempDir, 'settings.json');
    mkdirSync(path.dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({
      selectedControllerProfileId: 'profile-personalized',
      controllerProfiles: [{
        id: 'profile-personalized',
        name: 'Personalized',
        settings: {
          speakerVolumePercent: 30,
          micMuted: true
        }
      }]
    }), 'utf8');

    const restartedService = new BridgeService(new SettingsStore(fixture.tempDir));
    const profiles = restartedService.getSnapshot().settings.controllerProfiles;
    expect(profiles.find((profile) => profile.id === DEFAULT_CONTROLLER_PROFILE_ID)?.name).toBe('Default');
    expect(profiles.find((profile) => profile.id === 'profile-personalized')?.name).toBe('Personalized');
    expect(restartedService.getSnapshot().settings.selectedControllerProfileId).toBe('profile-personalized');
  });

  it('forks default controller settings into an auto-saved custom profile', () => {
    const fixture = createService();
    tempDirs.push(fixture.tempDir);
    const store = new SettingsStore(fixture.tempDir);

    const updated = store.update({ speakerVolumePercent: 30 });

    expect(updated.selectedControllerProfileId).toBe('custom');
    expect(updated.controllerProfiles.map((profile) => profile.name)).toEqual(['Default', 'Custom']);
    expect(updated.controllerProfiles.find((profile) => profile.id === DEFAULT_CONTROLLER_PROFILE_ID)?.settings.speakerVolumePercent).toBe(100);
    expect(updated.controllerProfiles.find((profile) => profile.id === 'custom')?.settings.speakerVolumePercent).toBe(30);
  });

  it('keeps default protected and restores it when requested', async () => {
    const fixture = createService();
    tempDirs.push(fixture.tempDir);

    const initialProfiles = fixture.service.getSnapshot().settings.controllerProfiles;
    expect(initialProfiles.map((profile) => profile.name)).toEqual(['Default']);

    const afterBlockedDelete = await fixture.service.deleteControllerProfile(DEFAULT_CONTROLLER_PROFILE_ID);
    expect(afterBlockedDelete.settings.controllerProfiles).toHaveLength(1);
    expect(afterBlockedDelete.settings.controllerProfiles[0]?.name).toBe('Default');

    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: true, firmwareFlags: 0xff });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);
    await poll(fixture.service);

    const restored = await fixture.service.restoreDefaults();
    expect(restored.settings.controllerProfiles[0]?.id).toBe(DEFAULT_CONTROLLER_PROFILE_ID);
    expect(restored.settings.controllerProfiles[0]?.name).toBe('Default');
    expect(restored.settings.controllerProfiles[0]?.settings.speakerVolumePercent).toBe(100);
    expect(restored.settings.selectedControllerProfileId).toBe(DEFAULT_CONTROLLER_PROFILE_ID);
  });

  it('persists button remapping drafts and profiles without a connected device', async () => {
    const fixture = createService();
    tempDirs.push(fixture.tempDir);

    const changedSnapshot = await fixture.service.setButtonRemap('cross', 'circle');
    expect(changedSnapshot.settings.buttonRemappingDraft.cross).toBe('circle');
    expect(changedSnapshot.settings.selectedButtonRemappingProfileId).toBe('custom');
    expect(changedSnapshot.settings.buttonRemappingProfiles.find((profile) => profile.id === 'custom')?.mappings.cross).toBe('circle');

    const savedSnapshot = await fixture.service.saveButtonRemappingProfile('Fighting Game');
    const savedProfile = savedSnapshot.settings.buttonRemappingProfiles.find((profile) => profile.name === 'Fighting Game');
    expect(savedProfile?.mappings.cross).toBe('circle');
    expect(savedSnapshot.settings.selectedButtonRemappingProfileId).toBe(savedProfile?.id);

    const updatedDraftSnapshot = await fixture.service.setButtonRemap('square', 'triangle');
    const updatedProfile = updatedDraftSnapshot.settings.buttonRemappingProfiles.find((profile) => (
      profile.id === savedProfile?.id
    ));
    expect(updatedDraftSnapshot.settings.buttonRemappingDraft.square).toBe('triangle');
    expect(updatedProfile?.mappings.square).toBe('triangle');
    expect(updatedDraftSnapshot.settings.buttonRemappingProfiles).toHaveLength(3);

    const restoredSnapshot = await fixture.service.restoreButtonRemappingDefaults();
    expect(restoredSnapshot.settings.buttonRemappingDraft.cross).toBe('cross');
    expect(restoredSnapshot.settings.selectedButtonRemappingProfileId).toBe('default');

    const restartedService = new BridgeService(new SettingsStore(fixture.tempDir));
    const restartedProfile = restartedService.getSnapshot().settings.buttonRemappingProfiles.find((profile) => (
      profile.name === 'Fighting Game'
    ));
    expect(restartedProfile?.mappings.cross).toBe('circle');
  });

  it('sends button remapping settings to firmware', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.status = statusReport({ controllerConnected: true, firmwareFlags: 0xff });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    await service.setButtonRemap('lb', 'square');
    await service.setButtonRemap('cross', 'circle');
    const snapshot = await service.setButtonRemap('rfn', 'ps');

    const command = device.sentReports.filter((report) => report[7] === COMMAND_ID.SET_BUTTON_REMAP).at(-1);
    expect(command?.[7]).toBe(COMMAND_ID.SET_BUTTON_REMAP);
    expect(command?.[9]).toBe(0);
    expect(command?.[11 + 13]).toBe(12);
    expect(command?.[11 + 16]).toBe(14);
    expect(command?.[11 + 19]).toBe(20);
    expect(snapshot.settings.buttonRemappingDraft.cross).toBe('circle');
    expect(snapshot.settings.buttonRemappingDraft.lb).toBe('square');
    expect(snapshot.settings.buttonRemappingDraft.rfn).toBe('ps');
  });

  it('sends adaptive trigger test commands without rejecting busy ACKs', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.ackResults = [ACK_RESULT.ERR_BUSY, ACK_RESULT.OK];
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await service.setTriggerTestMode('vibration');
    const modeCommand = device.sentReports.at(-1);
    const testSnapshot = await service.testAdaptiveTriggers('weapon');
    const resetSnapshot = await service.resetAdaptiveTriggers();

    expect(modeCommand).toBeUndefined();
    expect(device.sentReports.at(-2)?.[7]).toBe(COMMAND_ID.TEST_ADAPTIVE_TRIGGERS);
    expect(device.sentReports.at(-2)?.[9]).toBe(1);
    expect(device.sentReports.at(-1)?.[7]).toBe(COMMAND_ID.RESET_ADAPTIVE_TRIGGERS);
    expect(testSnapshot.settings.triggerTestMode).toBe('vibration');
    expect(testSnapshot.diagnostics.lastError).toBe('Test is busy');
    expect(resetSnapshot.diagnostics.lastAck?.resultCode).toBe(ACK_RESULT.OK);
  });

  it('packs adaptive trigger target into the test command value', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await service.testAdaptiveTriggers('vibration', 'l2');
    expect(device.sentReports.at(-1)?.[7]).toBe(COMMAND_ID.TEST_ADAPTIVE_TRIGGERS);
    expect(device.sentReports.at(-1)?.[9]).toBe(0x02);
    expect(device.sentReports.at(-1)?.[10]).toBe(0x01);

    await service.testAdaptiveTriggers('feedback', 'r2');
    expect(device.sentReports.at(-1)?.[9]).toBe(0x00);
    expect(device.sentReports.at(-1)?.[10]).toBe(0x02);
  });

  it('packs adaptive trigger lab preview parameters', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await service.previewAdaptiveTriggerEffect({
      mode: 'weapon',
      target: 'both',
      startPercent: 18,
      wallPercent: 62,
      forcePercent: 85
    });

    expect(device.sentReports.at(-1)?.[7]).toBe(COMMAND_ID.PREVIEW_ADAPTIVE_TRIGGER_EFFECT);
    expect(device.sentReports.at(-1)?.[9]).toBe(0x01);
    expect(device.sentReports.at(-1)?.[10]).toBe(0x00);
    expect(device.sentReports.at(-1)?.[11]).toBe(18);
    expect(device.sentReports.at(-1)?.[12]).toBe(62);
    expect(device.sentReports.at(-1)?.[13]).toBe(85);
  });

  it('normalizes adaptive trigger preview input before packing the command', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await service.previewAdaptiveTriggerEffect({
      mode: 'invalid-mode',
      target: 'invalid-target',
      startPercent: -12,
      wallPercent: 160.4,
      forcePercent: Number.NaN
    } as never);

    expect(device.sentReports.at(-1)?.[7]).toBe(COMMAND_ID.PREVIEW_ADAPTIVE_TRIGGER_EFFECT);
    expect(device.sentReports.at(-1)?.[9]).toBe(0x00);
    expect(device.sentReports.at(-1)?.[10]).toBe(0x00);
    expect(device.sentReports.at(-1)?.[11]).toBe(0);
    expect(device.sentReports.at(-1)?.[12]).toBe(100);
    expect(device.sentReports.at(-1)?.[13]).toBe(0);
  });

  it('packs persistent adaptive trigger lab parameters', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await service.applyAdaptiveTriggerEffect({
      mode: 'vibration',
      target: 'r2',
      startPercent: 25,
      wallPercent: 50,
      forcePercent: 75
    });

    expect(device.sentReports.at(-1)?.[7]).toBe(COMMAND_ID.APPLY_ADAPTIVE_TRIGGER_EFFECT);
    expect(device.sentReports.at(-1)?.[9]).toBe(0x02);
    expect(device.sentReports.at(-1)?.[10]).toBe(0x02);
    expect(device.sentReports.at(-1)?.[11]).toBe(25);
    expect(device.sentReports.at(-1)?.[12]).toBe(50);
    expect(device.sentReports.at(-1)?.[13]).toBe(75);
  });

  it('publishes local audio status reads into the snapshot immediately', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);
    expect(service.getSnapshot().diagnostics.audioStatus).toMatchObject({
      duplexRequested: false,
      headsetPlugged: false
    });

    device.audioStatusReports = [
      audioStatusReport({
        controllerStateReady: true,
        duplexRequested: true,
        duplexActive: true,
        headsetPlugged: true,
        headsetAudioRoute: true
      })
    ];

    await (service as unknown as { readAudioStatus(): Promise<void> }).readAudioStatus();

    expect(service.getSnapshot().diagnostics.audioStatus).toMatchObject({
      controllerStateReady: true,
      duplexRequested: true,
      duplexActive: true,
      headsetPlugged: true,
      headsetAudioRoute: true
    });
  });

  it('rejects accepted setting commands that do not advance settings_revision', async () => {
    const service = serviceFixture();
    const device = new MockHidDevice();
    device.settingsRevision = 8;
    device.fixedAckRevision = 8;
    device.status = statusReport({
      controllerConnected: false,
      settingsRevision: 8
    });
    hidMock.state.devicesList = [companionDeviceInfo()];
    hidMock.state.openDevices.set('companion-path', device);

    await poll(service);

    await expect(service.setHapticsGain(80)).rejects.toThrow('did not advance settings_revision');
  });
});
