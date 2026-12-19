import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, promises as fsPromises, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ACK_RESULT,
  AUDIO_DEBUG_EVENT,
  COMMAND_ID,
  PROTOCOL_MAJOR,
  PROTOCOL_MINOR,
  REPORT_ID,
  REPORT_LENGTH,
  CHORD_FUNCTION_EVENT_BASE,
  MAX_CHORD_ASSIGNMENTS,
  MUTE_KEYBOARD_CHORD_STARTER_FLAG,
  MUTE_KEYBOARD_HOLD_FLAG,
  MUTE_KEYBOARD_MODIFIER_MASK,
  ProtocolError,
  ackUserMessage,
  bluetoothAddressPayload,
  buildChordBindingsPayload,
  buildCommandReport,
  buildRadialDeadzonePayload,
  clampAudioInterleaveValues,
  isChordBindingAllowed,
  parseAckReport,
  parseAudioDebugReport,
  parseAudioStatsReport,
  parseAudioStatusReport,
  parseDeviceIdentityReport,
  parseTriggerTraceReport,
  parseFeedbackTraceReport,
  parseFirmwareLogReport,
  parseCompanionInputReport,
  parseResetEvidenceReport,
  parseStatusReport,
  readReportProtocolVersion,
  SHORTCUT_EVENT,
  buildButtonRemapPayload,
  hostPersonaModeValue,
  lightbarBatteryModeValue,
  normalizeChordControllerSettingStepPercent,
  normalizeBridgePresetId,
  pollingRateModeValue
} from '../shared/protocol';
import type {
  AdaptiveTriggerPreviewEffect,
  AudioReactiveHapticsAttack,
  AudioReactiveHapticsBassFocus,
  AudioReactiveHapticsConfig,
  AudioReactiveHapticsMode,
  AudioReactiveHapticsRelease,
  AudioReactiveHapticsResponse,
  AudioReactiveHapticsSource,
  AudioDebugEventPayload,
  AudioDebugStatsPayload,
  BridgeAckPayload,
  BridgePresetId,
  ChordAssignment,
  ChordFunction,
  RemapButtonId,
  HostPersonaMode,
  LightbarBatteryMode,
  AudioStatusPayload,
  TriggerTraceEventPayload,
  FeedbackTraceEventPayload,
  BridgeStatusPayload,
  CompanionDeviceIdentityPayload,
  MuteButtonMode,
  MuteKeyboardBehavior,
  PollingRateMode,
  ReportProtocolVersion,
  ResetEvidencePayload,
  ShortcutEvent,
  StickInputPreviewPayload,
  TriggerTestMode,
  TriggerTestTarget
} from '../shared/protocol';
import type {
  BootloaderConfirmationPresentation,
  BridgeDiagnostics,
  BridgeSnapshot,
  CompanionSettings,
  AudioHapticsSession,
  HostPersonaTransition,
  HidDeviceSummary,
  UiLocalePreference,
  UiScalePercent,
  UiTextScalePercent,
  UiThemePreset,
  WindowsDeviceCleanupResult,
  BridgeDeviceCensus
} from '../shared/types';
import {
  AudioHapticsSessionMonitor,
  MicKeepaliveEngine,
  SystemAudioHapticsEngine,
  playBridgeHapticsTestPattern,
  playBridgeSpeakerTestTone,
  getDefaultRenderEndpointStatus,
  setDefaultRenderBridgeEndpoint,
  setAudioHelperBridgeTarget,
  type BridgeCensus,
  type BridgeCensusEntry,
  type DefaultRenderEndpointStatus,
  type SystemAudioHapticsConfig
} from './audio-helper';
import type { BootloaderAuthorizationStorePort } from './bootloader-authorization-store';
import { BridgeCensusClient, type BridgeCensusPort } from './bridge-census-client';
import { claimBridgeContainer, isBridgeOnlyPath, projectBridgeDevices, uniqueIdForCensusRow } from './bridge-order';
import { CompanionDebugConfig } from './debug-config';
import { PicoBootloaderAuthorizationCoordinator } from './pico-bootloader-authorization-coordinator';
import { HidDiscoveryClient } from './hid-discovery-client';
import {
  SettingsStore,
  normalizeUiLocalePreference,
  normalizeUiScalePercent,
  normalizeUiTextScalePercent,
  normalizeUiThemePreset
} from './settings-store';
import { WinUsbCompanionTransport } from './winusb-companion-transport';
import { WakeOnLanService, wakeOnLanAckError, type WakeOnLanBridgeSession } from './wake-on-lan-service';
import { WindowsWakeOnLanTargets, type WakeOnLanTargetsPort } from './wake-on-lan-targets';
import { WakeOnLanReadinessService } from './wake-on-lan-readiness';
import { KeyboardInputHelper, type KeyboardInputPort } from './keyboard-input-helper';
import type {
  WakeOnLanConfigurationInput,
  WakeOnLanMetadata,
  WakeOnLanReadiness,
  WakeOnLanTarget
} from '../shared/wake-on-lan-types';

const POLL_INTERVAL_MS = 500;
// A queued Wake-on-LAN command is ACKed on the firmware's next main-loop pass;
// saving waits for a flash sector erase and program.
const WAKE_ON_LAN_ACK_TIMEOUT_MS = 1500;
const SHORTCUT_POLL_INTERVAL_MS = 50;
const SHORTCUT_POLL_ERROR_RETRY_MS = 250;
const STICK_INPUT_PREVIEW_LEASE_MS = 1500;
const AUDIO_STATUS_READ_INTERVAL_MS = 500;
const AUDIO_DEBUG_READ_INTERVAL_MS = 500;
const TRIGGER_TRACE_READ_INTERVAL_MS = 250;
const FEEDBACK_TRACE_READ_INTERVAL_MS = 250;
// Kitsune Input's bridge registry interval. A census is a line from the
// resident census helper, so the bridge list keeps up with hot-plugs and with
// the bridge reattaching each time a controller connects or disconnects.
const BRIDGE_CENSUS_INTERVAL_MS = 2000;
// While censuses fall back to a helper process each, they keep 1.x's pace.
const ONE_SHOT_BRIDGE_CENSUS_INTERVAL_MS = 10000;
// The selected bridge leaves USB for a moment whenever it changes persona or a
// controller connects, disconnects or is swapped. Until it has been gone this
// long, the selection stays on it and no other bridge takes its place.
const SELECTED_BRIDGE_REATTACH_GRACE_MS = 12000;
const AUDIO_DEBUG_DIAGNOSTICS_ENABLED = CompanionDebugConfig.audioDebugDiagnosticsEnabled;
const TRIGGER_TRACE_DIAGNOSTICS_ENABLED = CompanionDebugConfig.triggerTraceDiagnosticsEnabled;
const FEEDBACK_TRACE_DIAGNOSTICS_ENABLED = CompanionDebugConfig.feedbackTraceDiagnosticsEnabled;
const MIC_KEEPALIVE_ENABLED = CompanionDebugConfig.micKeepaliveEnabled;
const SYSTEM_AUDIO_HAPTICS_RETRY_MS = 5000;
const SYSTEM_AUDIO_HAPTICS_MAX_RETRY_MS = 30000;
const SYSTEM_AUDIO_HAPTICS_STABLE_MS = 10000;
const SYSTEM_AUDIO_HAPTICS_APP_CHECK_MS = 1000;
// SET_LIGHTBAR_COLOR flags byte: save the color without replacing a game's.
const LIGHTBAR_COLOR_REFRESH_FLAG = 0x01;
const TEST_HAPTICS_ENDPOINT_WAIT_MS = 5000;
const TEST_HAPTICS_ENDPOINT_RETRY_MS = 250;
const TEST_HAPTICS_SWITCHING_MESSAGE =
  'Haptics test could not start while switching controller modes. Wait for the controller to reconnect, then try again.';
const TEST_HAPTICS_ENDPOINT_UNAVAILABLE_MESSAGE =
  'The controller audio endpoint is unavailable. Close any games using the controller and try again.';
const TEST_HAPTICS_ENDPOINT_DISABLED_MESSAGE =
  'The controller audio device is disabled in Windows. Enable it under Sound settings > More sound settings, then try again.';
const TEST_HAPTICS_FAILED_MESSAGE =
  'Haptics test failed. Close any games using the controller and try again. If it still fails, reconnect the controller.';
const SYSTEM_AUDIO_HAPTICS_BYPASS_RETRY_MS = 2000;
const AUDIO_HAPTICS_SESSION_CACHE_MS = 2500;
const LOW_BATTERY_PERCENT = 20;
// The battery level arrives a moment after the controller connects; the
// connect toast waits this long for it before going out without it.
const CONNECT_TOAST_BATTERY_WAIT_MS = 3000;
const BUNDLED_FIRMWARE_VERSION = '2.1.0';
const MIN_SUPPORTED_FIRMWARE_VERSION = '1.6.1';
const FIRMWARE_UPDATE_REQUIRED_MESSAGE = `Firmware ${MIN_SUPPORTED_FIRMWARE_VERSION} update required`;
const AUDIO_DEBUG_LOG_LINE_LIMIT = 300;
const TRIGGER_TRACE_LOG_LINE_LIMIT = 300;
const TRIGGER_TRACE_MAX_READS_PER_POLL = 32;
const FEEDBACK_TRACE_LOG_LINE_LIMIT = 300;
const FEEDBACK_TRACE_MAX_READS_PER_POLL = 32;
const FIRMWARE_LOG_MAX_READS_PER_POLL = 64;
const STARTUP_REAPPLY_MIN_SETTLE_MS = 0;
const SPEAKER_SETTINGS_AHEAD_MAX_ATTEMPTS = 3;
const STARTUP_REAPPLY_RETRY_DELAYS_MS = [250, 650, 1300] as const;
const HOST_PERSONA_TRANSITION_TIMEOUT_MS = 8000;
const HOST_PERSONA_TRANSITION_SETTLE_MS = 0;
const HOST_PERSONA_TRANSITION_REDISCOVERY_POLL_MS = 50;
const HOST_PERSONA_TRANSITION_OPEN_RETRY_MS = 250;
const HOST_PERSONA_RECONNECT_GRACE_MS = 5000;
const HOST_PERSONA_DEFAULT_RENDER_CAPTURE_BUDGET_MS = 200;
const HOST_PERSONA_DEFAULT_RENDER_CACHE_MAX_AGE_MS = 5000;
const HOST_PERSONA_DEFAULT_RENDER_RESTORE_RETRY_MS = 500;
const HOST_PERSONA_DEFAULT_RENDER_RESTORE_GRACE_MS = 4000;
const MIN_IDLE_DISCONNECT_TIMEOUT_MINUTES = 1;
const MAX_IDLE_DISCONNECT_TIMEOUT_MINUTES = 120;
const CONTROLLER_POWER_SAVING_CAP_PERCENT = 60;
const STANDARD_FEEDBACK_GAIN_PERCENT = 200;
const BOOSTED_FEEDBACK_GAIN_PERCENT = 500;
const HAPTICS_STEP = 20;
const SPEAKER_VOLUME_STEP = 10;
const MIC_VOLUME_STEP = 10;
const LIGHTBAR_BRIGHTNESS_STEP = 10;
const TRIGGER_EFFECT_STEP = 10;
const AUDIO_REACTIVE_HAPTICS_FIXED_GAIN_PERCENT = 100;
const AUDIO_REACTIVE_HAPTICS_SUPPRESS_CLASSIC_RUMBLE_MODE_FLAG = 0x80;
const SONY_VENDOR_ID = 0x054c;
const DUALSENSE_PRODUCT_IDS = new Set([0x0ce6, 0x0df2]);
const WINDOWS_DEVICE_CLEANUP_RELATIVE_PATH = path.join('tools', 'windows', 'clean-ds5bridge-devices.ps1');
const POWERSHELL_ERROR_OUTPUT_MAX_CHARS = 8192;
const CLEANUP_LOG_EXCERPT_MAX_CHARS = 3000;
type BridgeDiagnosticsWithoutAudioLog = Omit<
  BridgeDiagnostics,
  | 'audioDebugLogPath'
  | 'firmwareLogDirectory'
  | 'firmwareLogPath'
  | 'firmwareLogEnabled'
  | 'firmwareLogDroppedBytes'
  | 'firmwareLogLastError'
  | 'audioDebugLogLines'
  | 'audioDebugDroppedCount'
  | 'audioDebugStats'
  | 'triggerTraceLines'
  | 'triggerTraceDroppedCount'
  | 'feedbackTraceLines'
  | 'feedbackTraceDroppedCount'
  | 'audioStatus'
>;

type CommandOptions = {
  expectSettingsRevisionChange?: boolean;
  throwOnCommandError?: boolean;
  extraPayload?: ArrayLike<number>;
  allowAckTransportLoss?: boolean;
  allowProtocolMismatch?: boolean;
  /**
   * The firmware queues this command and ACKs it from its main loop, so the
   * first ACK read can still hold the previous command's result. Re-read it
   * until the sequence matches or this many milliseconds pass.
   */
  deferredAckTimeoutMs?: number;
};

const DEFERRED_ACK_POLL_MS = 5;

type HostPersonaTransitionState = HostPersonaTransition & {
  settlingUntil: number | null;
  reconnectingUntil: number;
  completedAt: number | null;
  /** The transport generation open when the switch began; the switch completes only on a later one. */
  openGeneration: number;
};

type HostPersonaDefaultRenderRestore = {
  to: HostPersonaMode;
  deadlineAt: number;
  nextAttemptAt: number;
  attempts: number;
  inFlight: boolean;
};

export type BridgeToast = {
  title: string;
  body: string;
};

const PRESET_SETTINGS: Record<Exclude<BridgePresetId, 'custom'>, Partial<CompanionSettings>> = {
  balanced: {
    selectedPresetId: 'balanced',
    hapticsEnabled: true,
    hapticsGainPercent: 100,
    feedbackBoostEnabled: false,
    classicRumbleEnabled: true,
    classicRumbleGainPercent: 100,
    speakerEnabled: true,
    speakerVolumePercent: 100,
    adaptiveTriggersEnabled: true,
    triggerEffectIntensityPercent: 100,
    lightbarEnabled: true,
    lightbarColor: '#0000ff',
    lightbarBrightnessPercent: 100,
    lightbarOverrideEnabled: false,
    muteButtonMode: 'normal',
    muteKeyboardBehavior: 'tap'
  },
  quiet: {
    selectedPresetId: 'quiet',
    hapticsEnabled: false,
    classicRumbleEnabled: false,
    speakerEnabled: false,
    adaptiveTriggersEnabled: false,
    lightbarEnabled: true,
    lightbarBrightnessPercent: 35,
    lightbarOverrideEnabled: true,
    muteButtonMode: 'quiet'
  },
  'no-speaker': {
    selectedPresetId: 'no-speaker',
    speakerEnabled: false
  },
  'no-haptics': {
    selectedPresetId: 'no-haptics',
    hapticsEnabled: false,
    classicRumbleEnabled: false
  },
  'no-triggers': {
    selectedPresetId: 'no-triggers',
    adaptiveTriggersEnabled: false,
    triggerEffectIntensityPercent: 0
  },
  'lights-off': {
    selectedPresetId: 'lights-off',
    lightbarEnabled: false,
    lightbarOverrideEnabled: true
  }
};

function isDualSenseDevice(device: HidDeviceSummary): boolean {
  return device.vendorId === SONY_VENDOR_ID
    && DUALSENSE_PRODUCT_IDS.has(device.productId ?? 0)
    && /DualSense/i.test(device.product ?? '');
}

function parseFirmwareVersion(version: string): { major: number; minor: number; patch: number } | null {
  const [major = 0, minor = 0, patch = 0] = version.split('.').map((part) => Number.parseInt(part, 10));
  if (![major, minor, patch].every(Number.isFinite)) {
    return null;
  }
  return { major, minor, patch };
}

function compareFirmwareVersions(left: string, right: string): number | null {
  const leftVersion = parseFirmwareVersion(left);
  const rightVersion = parseFirmwareVersion(right);
  if (!leftVersion || !rightVersion) {
    return null;
  }
  for (const part of ['major', 'minor', 'patch'] as const) {
    const delta = leftVersion[part] - rightVersion[part];
    if (delta !== 0) {
      return delta;
    }
  }
  return 0;
}

function isSupportedFirmwareVersion(version: string): boolean {
  const comparison = compareFirmwareVersions(version, MIN_SUPPORTED_FIRMWARE_VERSION);
  return comparison !== null && comparison >= 0;
}

function firmwareUpdateAvailable(
  version: string
): BridgeDiagnostics['firmwareUpdateAvailable'] {
  const comparison = compareFirmwareVersions(version, BUNDLED_FIRMWARE_VERSION);
  if (comparison === null || comparison >= 0) {
    return null;
  }
  return {
    currentVersion: version,
    availableVersion: BUNDLED_FIRMWARE_VERSION
  };
}

function isBridgeTransportError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /WinUSB bridge (?:GET_REPORT|SET_REPORT|sendFeatureReport|getFeatureReport) failed/i.test(message)
    || /WinUSB bridge helper request timed out/i.test(message)
    || /A device attached to the system is not functioning/i.test(message)
    || /No companion bridge is connected/i.test(message);
}

function isProtocolMismatch(error: unknown): error is ProtocolError {
  return error instanceof ProtocolError && error.code === 'bad-version';
}

function emptyDiagnostics(rawDevices: HidDeviceSummary[]): BridgeDiagnostics {
  return {
    hidPath: null,
    protocolVersion: null,
    uptimeSeconds: null,
    settingsRevision: null,
    lastAck: null,
    lastError: null,
    firmwareUpdateAvailable: null,
    lastPollAt: null,
    rawDevices,
    deviceIdentity: null,
    firmwareLogDirectory: null,
    firmwareLogPath: null,
    firmwareLogEnabled: null,
    firmwareLogDroppedBytes: 0,
    firmwareLogLastError: null,
    audioDebugLogPath: null,
    audioDebugLogLines: [],
    audioDebugDroppedCount: 0,
    audioDebugStats: null,
    triggerTraceLines: [],
    triggerTraceDroppedCount: 0,
    feedbackTraceLines: [],
    feedbackTraceDroppedCount: 0,
    audioStatus: null
  };
}

function parseHexColor(color: string): { hex: string; red: number; green: number; blue: number } {
  const hex = /^#[0-9a-fA-F]{6}$/.test(color) ? color.toLowerCase() : '#0000ff';
  return {
    hex,
    red: Number.parseInt(hex.slice(1, 3), 16),
    green: Number.parseInt(hex.slice(3, 5), 16),
    blue: Number.parseInt(hex.slice(5, 7), 16)
  };
}

function muteButtonModeValue(mode: MuteButtonMode): number {
  if (mode === 'keyboard') return 1;
  if (mode === 'quiet') return 2;
  if (mode === 'chord') return 3;
  return 0;
}

function encodeMuteKeyboardOptions(
  modifiers: number,
  behavior: MuteKeyboardBehavior,
  chordStarterEnabled = false
): number {
  const modifierBits = Math.max(0, Math.min(MUTE_KEYBOARD_MODIFIER_MASK, Math.round(modifiers)));
  return modifierBits
    | (behavior === 'hold' ? MUTE_KEYBOARD_HOLD_FLAG : 0)
    | (chordStarterEnabled ? MUTE_KEYBOARD_CHORD_STARTER_FLAG : 0);
}

function triggerTestModeValue(mode: TriggerTestMode): number {
  if (mode === 'weapon') return 1;
  if (mode === 'vibration') return 2;
  return 0;
}

function triggerTestTargetValue(target: TriggerTestTarget): number {
  if (target === 'l2') return 1;
  if (target === 'r2') return 2;
  return 0;
}

function audioReactiveHapticsModeValue(mode: AudioReactiveHapticsMode): number {
  return mode === 'replace' ? 1 : 0;
}

function audioReactiveHapticsBassFocusValue(focus: AudioReactiveHapticsBassFocus): number {
  switch (focus) {
    case 'deep':
      return 0;
    case 'punchy':
      return 2;
    case 'wide':
      return 3;
    case 'balanced':
    default:
      return 1;
  }
}

function audioReactiveHapticsResponseValue(response: AudioReactiveHapticsResponse): number {
  switch (response) {
    case 'subtle':
      return 0;
    case 'strong':
      return 2;
    case 'balanced':
    default:
      return 1;
  }
}

function audioReactiveHapticsAttackValue(attack: AudioReactiveHapticsAttack): number {
  switch (attack) {
    case 'soft':
      return 0;
    case 'fast':
      return 2;
    case 'sharp':
      return 3;
    case 'balanced':
    default:
      return 1;
  }
}

function audioReactiveHapticsReleaseValue(release: AudioReactiveHapticsRelease): number {
  switch (release) {
    case 'tight':
      return 0;
    case 'smooth':
      return 2;
    case 'long':
      return 3;
    case 'balanced':
    default:
      return 1;
  }
}

function normalizeTriggerTestMode(mode: unknown): TriggerTestMode {
  if (mode === 'weapon' || mode === 'vibration') {
    return mode;
  }
  return 'feedback';
}

function normalizeTriggerTestTarget(target: unknown): TriggerTestTarget {
  if (target === 'l2' || target === 'r2') {
    return target;
  }
  return 'both';
}

function normalizePercent(value: unknown): number {
  const numericValue = Number(value);
  return Number.isFinite(numericValue)
    ? Math.max(0, Math.min(100, Math.round(numericValue)))
    : 0;
}

function normalizeAdaptiveTriggerPreviewEffect(
  effect: Partial<AdaptiveTriggerPreviewEffect> | null | undefined
): AdaptiveTriggerPreviewEffect {
  const candidate = effect ?? {};
  return {
    mode: normalizeTriggerTestMode(candidate.mode),
    target: normalizeTriggerTestTarget(candidate.target),
    startPercent: normalizePercent(candidate.startPercent),
    wallPercent: normalizePercent(candidate.wallPercent),
    forcePercent: normalizePercent(candidate.forcePercent)
  };
}

function normalizePollingRateMode(mode: PollingRateMode): PollingRateMode {
  if (mode === '250' || mode === '500') {
    return mode;
  }
  return '1000';
}

function normalizeAudioReactiveHapticsMode(mode: unknown): AudioReactiveHapticsMode {
  return mode === 'replace' ? 'replace' : 'mix';
}

function normalizeAudioReactiveHapticsSource(source: unknown): AudioReactiveHapticsSource {
  if (source === 'controller-audio' || source === 'system-audio') {
    return source;
  }
  if (!source || typeof source !== 'object') {
    return 'system-audio';
  }
  const candidate = source as Partial<Extract<AudioReactiveHapticsSource, { kind: 'app-session' }>>;
  if (candidate.kind !== 'app-session') {
    return 'system-audio';
  }
  const processId = Number.isFinite(candidate.processId)
    ? Math.max(0, Math.round(candidate.processId!))
    : 0;
  const displayName = normalizeOptionalString(candidate.displayName);
  const executableName = normalizeOptionalString(candidate.executableName);
  const processPath = normalizeOptionalString(candidate.processPath);
  if (processId <= 0 && !processPath && !executableName) {
    return 'system-audio';
  }
  return {
    kind: 'app-session',
    processId,
    ...(displayName ? { displayName } : {}),
    ...(executableName ? { executableName } : {}),
    ...(processPath ? { processPath } : {}),
    ...(normalizeOptionalString(candidate.sessionIdentifier) ? { sessionIdentifier: normalizeOptionalString(candidate.sessionIdentifier) } : {}),
    ...(normalizeOptionalString(candidate.sessionInstanceIdentifier) ? { sessionInstanceIdentifier: normalizeOptionalString(candidate.sessionInstanceIdentifier) } : {})
  };
}

function normalizeOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function audioReactiveHapticsSourceKey(source: AudioReactiveHapticsSource): string {
  if (source === 'controller-audio' || source === 'system-audio') {
    return source;
  }
  if (source.processPath) {
    return `app-path:${source.processPath.toLowerCase()}`;
  }
  if (source.executableName) {
    return `app-exe:${source.executableName.toLowerCase()}`;
  }
  return `app-pid:${Math.max(0, Math.round(source.processId))}`;
}

function cloneAudioHapticsSessions(sessions: AudioHapticsSession[]): AudioHapticsSession[] {
  return sessions.map((session) => ({ ...session }));
}

function normalizeAudioReactiveHapticsBassFocus(focus: unknown): AudioReactiveHapticsBassFocus {
  if (focus === 'deep' || focus === 'punchy' || focus === 'wide') {
    return focus;
  }
  return 'balanced';
}

function normalizeAudioReactiveHapticsResponse(response: unknown): AudioReactiveHapticsResponse {
  if (response === 'subtle' || response === 'strong') {
    return response;
  }
  return 'balanced';
}

function normalizeAudioReactiveHapticsAttack(attack: unknown): AudioReactiveHapticsAttack {
  if (attack === 'soft' || attack === 'fast' || attack === 'sharp') {
    return attack;
  }
  return 'balanced';
}

function normalizeAudioReactiveHapticsRelease(release: unknown): AudioReactiveHapticsRelease {
  if (release === 'tight' || release === 'smooth' || release === 'long') {
    return release;
  }
  return 'balanced';
}

function normalizeAudioReactiveHapticsConfig(
  config: Partial<AudioReactiveHapticsConfig>,
  settings: CompanionSettings
): AudioReactiveHapticsConfig {
  return {
    enabled: typeof config.enabled === 'boolean' ? config.enabled : settings.audioReactiveHapticsEnabled,
    source: normalizeAudioReactiveHapticsSource(config.source ?? settings.audioReactiveHapticsSource),
    mode: normalizeAudioReactiveHapticsMode(config.mode ?? settings.audioReactiveHapticsMode),
    gainPercent: Number.isFinite(config.gainPercent ?? settings.audioReactiveHapticsGainPercent)
      ? Math.max(0, Math.min(200, Math.round(config.gainPercent ?? settings.audioReactiveHapticsGainPercent)))
      : AUDIO_REACTIVE_HAPTICS_FIXED_GAIN_PERCENT,
    bassFocus: normalizeAudioReactiveHapticsBassFocus(config.bassFocus ?? settings.audioReactiveHapticsBassFocus),
    response: normalizeAudioReactiveHapticsResponse(config.response ?? settings.audioReactiveHapticsResponse),
    attack: normalizeAudioReactiveHapticsAttack(config.attack ?? settings.audioReactiveHapticsAttack),
    release: normalizeAudioReactiveHapticsRelease(config.release ?? settings.audioReactiveHapticsRelease)
  };
}

function normalizeIdleDisconnectTimeoutMinutes(minutes: number): number {
  return Math.max(
    MIN_IDLE_DISCONNECT_TIMEOUT_MINUTES,
    Math.min(MAX_IDLE_DISCONNECT_TIMEOUT_MINUTES, Math.round(minutes))
  );
}

function customSettingUpdate(update: Partial<CompanionSettings>): Partial<CompanionSettings> {
  return { ...update, selectedPresetId: 'custom' };
}

function limitedByte(value: number, suffix = '+'): string {
  return value === 255 ? `${value}${suffix}` : String(value);
}

function hexByte(value: number): string {
  return `0x${value.toString(16).padStart(2, '0')}`;
}

function scaled100Us(value: number): string {
  return value === 255 ? '25500+us' : `${value * 100}us`;
}

function formatMicDebugEvent(prefix: string, args: number[]): string {
  const [type, arg1, arg2, arg3, arg4] = args;
  switch (type) {
    case 0:
      return `${prefix} [HostPico] MIC decode-fail code=${arg1} dropped=${arg2}`;
    case 1:
      return `${prefix} [HostPico] MIC usb-short written=${arg1} target=${arg2} dropped=${arg3}`;
    case 2:
      return `${prefix} [HostPico] MIC packet rx=${arg1} raw_fifo=${arg2}`;
    case 3:
      return `${prefix} [HostPico] MIC playout-underrun usb_fifo=${arg1} decoded_fifo=${arg2} dropped=${arg3}`;
    case 4:
      return `${prefix} [HostPico] MIC raw-fifo-overflow raw_fifo=${arg1} dropped=${arg2}`;
    case 5:
      return `${prefix} [HostPico] MIC raw-fifo-add-fail raw_fifo=${arg1} dropped=${arg2}`;
    case 6:
      return `${prefix} [HostPico] MIC short-packet len=${arg1} dropped=${arg2}`;
    case 7:
      return `${prefix} [HostPico] MIC decoded-fifo-overflow decoded_fifo=${arg1} dropped=${arg2}`;
    case 8:
      return `${prefix} [HostPico] MIC decoded-fifo-add-fail decoded_fifo=${arg1} dropped=${arg2}`;
    case 9:
      return `${prefix} [HostPico] MIC plc-fail code=${arg1} dropped=${arg2}`;
    case 10:
      return `${prefix} [HostPico] MIC plc decoded_fifo=${arg1} samples=${arg2}`;
    default:
      return `${prefix} [HostPico] MIC type=${type} arg1=${arg1} arg2=${arg2} arg3=${arg3} arg4=${arg4}`;
  }
}

type InputShortcutEvent =
  | { kind: 'shortcut'; event: ShortcutEvent }
  | { kind: 'chord-function'; slot: number };

function parseShortcutEvent(event: number): InputShortcutEvent | null {
  if (event >= CHORD_FUNCTION_EVENT_BASE && event < CHORD_FUNCTION_EVENT_BASE + MAX_CHORD_ASSIGNMENTS) {
    return {
      kind: 'chord-function',
      slot: event - CHORD_FUNCTION_EVENT_BASE
    };
  }
  switch (event) {
    case SHORTCUT_EVENT.CONTROLLER_VOLUME_DOWN:
    case SHORTCUT_EVENT.CONTROLLER_VOLUME_UP:
    case SHORTCUT_EVENT.SLEEP_CONTROLLER:
    case SHORTCUT_EVENT.MIC_MUTE_ON:
    case SHORTCUT_EVENT.MIC_MUTE_OFF:
      return { kind: 'shortcut', event };
    default:
      return null;
  }
}

const VIRTUAL_KEY_CODES: Record<string, number> = {
  BACKSPACE: 0x08,
  TAB: 0x09,
  ENTER: 0x0d,
  RETURN: 0x0d,
  SHIFT: 0x10,
  CTRL: 0x11,
  CONTROL: 0x11,
  ALT: 0x12,
  PAUSE: 0x13,
  CAPSLOCK: 0x14,
  ESC: 0x1b,
  ESCAPE: 0x1b,
  SPACE: 0x20,
  PAGEUP: 0x21,
  PAGEDOWN: 0x22,
  END: 0x23,
  HOME: 0x24,
  LEFT: 0x25,
  UP: 0x26,
  RIGHT: 0x27,
  DOWN: 0x28,
  PRINTSCREEN: 0x2c,
  PRTSC: 0x2c,
  PRTSCN: 0x2c,
  SNAPSHOT: 0x2c,
  INSERT: 0x2d,
  DELETE: 0x2e,
  WIN: 0x5b,
  WINDOWS: 0x5b,
  META: 0x5b,
  COMMAND: 0x5b,
  MENU: 0x5d,
  NUMLOCK: 0x90,
  SCROLLLOCK: 0x91,
  PLAYPAUSE: 0xb3,
  MEDIAPLAYPAUSE: 0xb3,
  NEXTTRACK: 0xb0,
  MEDIANEXTTRACK: 0xb0,
  PREVIOUSTRACK: 0xb1,
  MEDIAPREVIOUSTRACK: 0xb1,
  VOLUMEMUTE: 0xad,
  VOLUMEUP: 0xaf,
  VOLUMEDOWN: 0xae
};

for (let index = 0; index < 26; index += 1) {
  VIRTUAL_KEY_CODES[String.fromCharCode(65 + index)] = 0x41 + index;
}
for (let index = 0; index <= 9; index += 1) {
  VIRTUAL_KEY_CODES[String(index)] = 0x30 + index;
  VIRTUAL_KEY_CODES[`NUMPAD${index}`] = 0x60 + index;
}
for (let index = 1; index <= 24; index += 1) {
  VIRTUAL_KEY_CODES[`F${index}`] = 0x6f + index;
}

const MEDIA_ACTION_KEY_CODES: Record<Extract<ChordFunction, { type: 'media' }>['action'], number> = {
  'play-pause': 0xb3,
  'next-track': 0xb0,
  'previous-track': 0xb1,
  mute: 0xad,
  'volume-up': 0xaf,
  'volume-down': 0xae
};

function normalizeVirtualKeyName(key: string): string {
  return key.trim().replace(/\s+/g, '').replace(/-/g, '').toUpperCase();
}

function virtualKeyCodeFor(key: string): number | null {
  const normalized = normalizeVirtualKeyName(key);
  return VIRTUAL_KEY_CODES[normalized] ?? null;
}

function formatUsbDebugEvent(prefix: string, args: number[]): string {
  const [type, arg1, arg2, arg3, arg4] = args;
  switch (type) {
    case 1:
      return `${prefix} [USB] AUDIO_SET_INTERFACE itf=${arg1} alt=${arg2} speakerStreaming=${arg3 === 1 ? 'true' : 'false'} micStreaming=${arg4 === 1 ? 'true' : 'false'}`;
    case 2:
      return `${prefix} [USB] AUDIO_GET entity=${hexByte(arg1)} control=${hexByte(arg2)} request=${hexByte(arg3)} len=${arg4}`;
    case 3:
      return `${prefix} [USB] AUDIO_SET entity=${hexByte(arg1)} control=${hexByte(arg2)} request=${hexByte(arg3)} len=${arg4}`;
    case 4:
      return `${prefix} [USB] AUDIO_DISCARD reads=${arg1} maxReads=${arg2} runtime=${arg3} stillAvailable=${arg4 === 1 ? 'true' : 'false'}`;
    case 8:
      return `${prefix} [USB] BULK_PCM_PARTIAL headerWritten=${arg1} payloadWritten=${arg2} payloadBytes=${arg3}`;
    case 9:
      return `${prefix} [USB] BULK_PCM_DROP countLow=${arg1} available=${arg2} packetBytes=${arg3} sequenceLow=${arg4}`;
    case 10:
      return `${prefix} [USB] BULK_PCM_QUEUE_DROP countLow=${arg1} queue=${arg2}/${arg3} sequenceLow=${arg4}`;
    default:
      return `${prefix} [USB] type=${type} arg1=${arg1} arg2=${arg2} arg3=${arg3} arg4=${arg4}`;
  }
}

function normalizeHostPersonaMode(mode: HostPersonaMode): HostPersonaMode {
  if (mode === 'dualsense-edge' || mode === 'xbox' || mode === 'ds4') {
    return mode;
  }
  return 'dualsense';
}

// The USB IDs each persona attaches with (usb_descriptors.c). Without a
// controller the bridge attaches bridge-only (1209:DB08) in every persona.
const HOST_PERSONA_USB_IDS: Record<HostPersonaMode, string> = {
  dualsense: 'vid_054c&pid_0ce6',
  'dualsense-edge': 'vid_054c&pid_0df2',
  ds4: 'vid_054c&pid_09cc',
  xbox: 'vid_1209&pid_db05'
};

/** True when the path is a persona's attachment other than `mode`'s. */
function pathShowsOtherHostPersona(path: string | null, mode: HostPersonaMode): boolean {
  const lowered = path?.toLowerCase() ?? '';
  return Object.entries(HOST_PERSONA_USB_IDS)
    .some(([persona, usbIds]) => persona !== mode && lowered.includes(usbIds));
}

/** "80%", or "80% (charging)" while the controller charges. */
function controllerBatteryText(batteryPercent: number, rawPowerState: number): string {
  return rawPowerState === 0x01 ? `${batteryPercent}% (charging)` : `${batteryPercent}%`;
}

function hostPersonaModeLabel(mode: HostPersonaMode): string {
  if (mode === 'dualsense-edge') return 'DualSense Edge';
  if (mode === 'ds4') return 'DualShock 4';
  return mode === 'xbox' ? 'Xbox Controller' : 'DualSense';
}

function formatHidDebugEvent(prefix: string, args: number[]): string {
  const [type, reportId, reportType, len, firstByte] = args;
  switch (type) {
    case 1:
      return `${prefix} [HID] GET_REPORT report=${hexByte(reportId)} type=${reportType} len=${limitedByte(len)}`;
    case 2:
      return `${prefix} [HID] SET_REPORT report=${hexByte(reportId)} type=${reportType} len=${limitedByte(len)} first=${hexByte(firstByte)}`;
    case 3:
      return `${prefix} [HID] IN_REPORT report=${hexByte(reportId)} len=${limitedByte(len)} buttonByte=${hexByte(firstByte)}`;
    default:
      return `${prefix} [HID] type=${type} report=${hexByte(reportId)} reportType=${reportType} len=${limitedByte(len)} first=${hexByte(firstByte)}`;
  }
}

function formatBtDebugEvent(prefix: string, args: number[]): string {
  const [type, arg1, arg2, arg3, arg4] = args;
  switch (type) {
    case 1:
      return `${prefix} [BT] AUDIO_LATE age=${scaled100Us(arg1)} gap=${scaled100Us(arg2)} nonAudioBefore=${arg3} audioQueueAfter=${arg4}`;
    case 2:
      return `${prefix} [BT] NON_AUDIO_WITH_AUDIO_QUEUED reason=${arg1} queuedAudioAge=${scaled100Us(arg2)} criticalQ=${arg3} statePending=${arg4 === 1 ? 'true' : 'false'}`;
    case 3:
      return `${prefix} [BT] CONTROL_SEND op=${hexByte(arg1)} report=${hexByte(arg2)} age=${scaled100Us(arg3)} controlQ=${arg4}`;
    case 4:
      return `${prefix} [BT] CONTROL_SUPPRESSED op=${hexByte(arg1)} report=${hexByte(arg2)} cached=${arg3 === 1 ? 'true' : 'false'}`;
    default:
      return `${prefix} [BT] type=${type} arg1=${arg1} arg2=${arg2} arg3=${arg3} arg4=${arg4}`;
  }
}

function routeSourceLabel(source: number): string {
  switch (source) {
    case 0:
      return 'persistent';
    case 1:
      return 'headset-change';
    case 2:
      return 'route-primer';
    default:
      return String(source);
  }
}

function formatAudioDebugEvent(event: AudioDebugEventPayload): string {
  const [arg0, arg1, arg2, arg3, arg4] = event.args;
  const prefix = `#${event.sequence} t=${event.timeUs}us`;
  switch (event.eventCode) {
    case AUDIO_DEBUG_EVENT.AUDIO_START:
      return `${prefix} [Audio] START: local audio audio_fifo=${arg0} opus_ready=${arg1} frames=${arg2} packet=${arg3} reportSeq=${arg4}`;
    case AUDIO_DEBUG_EVENT.RESET_GAP:
      return `${prefix} [Audio] RESET: gap detected audio_fifo=${arg0} opus_ready=${arg1} gap_ms=${limitedByte(arg2)} packet=${arg3} skip=${arg4}`;
    case AUDIO_DEBUG_EVENT.CORE1_RESET:
      return `${prefix} [Audio] CORE1: reset encoder opus_fifo_before=${arg0} opus_fifo_after=${arg1} reset_ran=${arg2 === 1 ? 'true' : 'false'} audio_fifo=${arg3}`;
    case AUDIO_DEBUG_EVENT.SKIP_OPUS_PACKET:
      return `${prefix} [Audio] SKIP opus pkt skip_before=${arg0} skip_after=${arg1} opus_fifo=${arg2} packet=${arg3} reportSeq=${arg4}`;
    case AUDIO_DEBUG_EVENT.SEND_SPEAKER_PACKET:
      return `${prefix} [Audio] SEND: speaker opus included audio_fifo=${arg0} opus_ready=${arg1} packet=${arg2} reportSeq=${arg3} headset=${(arg4 & 0x01) !== 0 ? 'true' : 'false'} silence=${(arg4 & 0x02) !== 0 ? 'true' : 'false'}`;
    case AUDIO_DEBUG_EVENT.NO_OPUS_PACKET:
      return `${prefix} [Audio] SUPPRESS: no opus packet audio_fifo=${arg0} opus_ready=${arg1} packet=${arg2} reportSeq=${arg3}`;
    case AUDIO_DEBUG_EVENT.AUDIO_FIFO_DROP:
      return `${prefix} [Audio] DROP: audio_fifo full audio_fifo=${arg0} opus_ready=${arg1} packet=${arg2} reportSeq=${arg3}`;
    case AUDIO_DEBUG_EVENT.AUDIO_FIFO_ADD_FAIL:
      return `${prefix} [Audio] ERROR: audio_fifo add failed audio_fifo=${arg0} opus_ready=${arg1} packet=${arg2} reportSeq=${arg3}`;
    case AUDIO_DEBUG_EVENT.OPUS_FIFO_DROP:
      return `${prefix} [Audio] DROP: opus_fifo full audio_fifo=${arg0} opus_fifo=${arg1}`;
    case AUDIO_DEBUG_EVENT.OPUS_FIFO_ADD_FAIL:
      return `${prefix} [Audio] ERROR: opus_fifo add failed audio_fifo=${arg0} opus_fifo=${arg1}`;
    case AUDIO_DEBUG_EVENT.TEST_HAPTICS_START:
      return `${prefix} [Audio] TEST HAPTICS: start audio_fifo=${arg0} opus_ready=${arg1} haptics_gain=${arg2}%`;
    case AUDIO_DEBUG_EVENT.TEST_HAPTICS_STOP:
      return `${prefix} [Audio] TEST HAPTICS: stop reason=${arg0 === 1 ? 'complete' : 'disconnected'} audio_fifo=${arg1} opus_ready=${arg2}`;
    case AUDIO_DEBUG_EVENT.SPEAKER_ROUTE:
      return `${prefix} [Audio] ROUTE: speaker ${arg0 === 1 ? 'enabled' : 'disabled'} volume=${arg1}% quiet=${arg2 === 1 ? 'true' : 'false'} headset=${arg3 === 1 ? 'true' : 'false'} source=${routeSourceLabel(arg4)}`;
    case AUDIO_DEBUG_EVENT.QUIET_MODE:
      return `${prefix} [Audio] QUIET: ${arg0 === 1 ? 'enabled' : 'disabled'} audio_fifo=${arg1} opus_fifo=${arg2}`;
    case AUDIO_DEBUG_EVENT.SILENCE_PREROLL:
      return `${prefix} [Audio] PREROLL: encoded silence requested=${arg0} queued=${arg1} opus_fifo=${arg2} skip=${arg3}`;
    case AUDIO_DEBUG_EVENT.USB_SILENCE_TAIL:
      return `${prefix} [Audio] TAIL: forwarding USB silence frames=${arg0} audio_fifo=${arg1} opus_ready=${arg2} packet=${arg3} reportSeq=${arg4}`;
    case AUDIO_DEBUG_EVENT.MIC_PACKET:
      return formatMicDebugEvent(prefix, event.args);
    case AUDIO_DEBUG_EVENT.USB_EVENT:
      return formatUsbDebugEvent(prefix, event.args);
    case AUDIO_DEBUG_EVENT.HID_EVENT:
      return formatHidDebugEvent(prefix, event.args);
    case AUDIO_DEBUG_EVENT.BT_EVENT:
      return formatBtDebugEvent(prefix, event.args);
    case AUDIO_DEBUG_EVENT.CPU_LOAD:
      return `${prefix} [CPU] core1Busy=${arg0}% core1Speaker=${arg1}% core1Mic=${arg2}% audioLoopMax=${scaled100Us(arg3)} audioLoopGapMax=${scaled100Us(arg4)}`;
    default:
      return `${prefix} [Audio] UNKNOWN code=${event.eventCode} args=${event.args.join(',')}`;
  }
}

function formatAudioStats(stats: AudioDebugStatsPayload): string {
  return [
    '[AudioStats]',
    `version=${stats.statsVersion}`,
    `usbAudioGapMaxUs=${stats.usbAudioGapMaxUs}`,
    `usbAudioGapOver1500Count=${stats.usbAudioGapOver1500Count}`,
    `opusEncodeMaxUs=${stats.opusEncodeMaxUs}`,
    `opusEncodeOverBudgetCount=${stats.opusEncodeOverBudgetCount}`,
    `audio0x36EnqueueToSendMaxUs=${stats.audio0x36EnqueueToSendMaxUs}`,
    `audio0x36SendGapMaxUs=${stats.audio0x36SendGapMaxUs}`,
    `audio0x36LateCountOver12000Us=${stats.audio0x36LateCountOver12000Us}`,
    `audio0x36DropOldestCount=${stats.audio0x36DropOldestCount}`,
    `audioGenerationDropCount=${stats.audioGenerationDropCount}`,
    `nonAudioReportsBetweenAudioMax=${stats.nonAudioReportsBetweenAudioMax}`,
    `btAudioQueueDepthMax=${stats.btAudioQueueDepthMax}`,
    `audio0x36EnqueuedCount=${stats.audio0x36EnqueuedCount}`,
    `audio0x36SentCount=${stats.audio0x36SentCount}`,
    `criticalStarvingAudioCount=${stats.criticalStarvingAudioCount}`
  ].join(' ');
}

function triggerTraceStageLabel(stage: number): string {
  switch (stage) {
    case 1:
      return 'HOST';
    case 2:
      return 'BRIDGE-IN';
    case 3:
      return 'BRIDGE-OUT';
    case 4:
      return 'BT';
    case 5:
      return 'DROP';
    default:
      return `stage-${stage}`;
  }
}

function outputDecisionLabel(decision: number): string {
  switch (decision) {
    case 0:
      return 'raw';
    case 1:
      return 'critical-direct';
    case 2:
      return 'audio';
    case 3:
      return 'state-only';
    case 4:
      return 'critical-flags';
    case 5:
      return 'critical-payload';
    case 6:
      return 'noop';
    default:
      return String(decision);
  }
}

function hexBytes(values: number[]): string {
  return values.map(hexByte).join(' ');
}

function formatTriggerTraceEvent(event: TriggerTraceEventPayload): string {
  return [
    `#${event.sequence}`,
    `t=${event.timeMs}ms`,
    triggerTraceStageLabel(event.stage),
    `report=${hexByte(event.reportId)}`,
    `len=${limitedByte(event.length)}`,
    `seq=${hexByte(event.sequenceTag)}`,
    `flags=${hexByte(event.flag0)}/${hexByte(event.flag1)}/${hexByte(event.flag2)}`,
    `power=${hexByte(event.motorPower)}`,
    `decision=${outputDecisionLabel(event.decision)}`,
    `R=[${hexBytes(event.rightTrigger)}]`,
    `L=[${hexBytes(event.leftTrigger)}]`
  ].join(' ');
}

function feedbackTraceStageLabel(stage: number): string {
  switch (stage) {
    case 1:
      return 'HOST';
    case 2:
      return 'BRIDGE-IN';
    case 3:
      return 'BRIDGE-OUT';
    case 4:
      return 'BT';
    case 5:
      return 'DROP';
    case 6:
      return 'RESERVED-6';
    case 7:
      return 'RESERVED-7';
    case 8:
      return 'AUDIO-ENQUEUE';
    case 9:
      return 'AUDIO-DROP';
    case 10:
      return 'LOCAL-AUDIO';
    default:
      return `stage-${stage}`;
  }
}

function outputTraceRouteLabels(flags: number): string {
  const labels: string[] = [];
  if ((flags & 0x01) !== 0) {
    labels.push('state-pending');
  }
  if ((flags & 0x02) !== 0) {
    labels.push('protected');
  }
  if ((flags & 0x04) !== 0) {
    labels.push('audio-recent');
  }
  if ((flags & 0x08) !== 0) {
    labels.push('route-primed');
  }
  if ((flags & 0x10) !== 0) {
    labels.push('usb-speaker');
  }
  if ((flags & 0x20) !== 0) {
    labels.push('classic-active');
  }
  if ((flags & 0x40) !== 0) {
    labels.push('send-audio');
  }
  if ((flags & 0x80) !== 0) {
    labels.push('send-output');
  }
  return labels.length === 0 ? '-' : labels.join(',');
}

function outputTraceTransformLabels(flags: number): string {
  const labels: string[] = [];
  if ((flags & 0x01) !== 0) {
    labels.push('strip-zero-rumble');
  }
  if ((flags & 0x02) !== 0) {
    labels.push('split-state');
  }
  if ((flags & 0x04) !== 0) {
    labels.push('protected');
  }
  if ((flags & 0x08) !== 0) {
    labels.push('classic-rumble');
  }
  if ((flags & 0x10) !== 0) {
    labels.push('feedback-state');
  }
  if ((flags & 0x20) !== 0) {
    labels.push('state');
  }
  return labels.length === 0 ? '-' : labels.join(',');
}

function feedbackTraceDetailFields(event: FeedbackTraceEventPayload): string[] {
  const fields = [`detail=${event.detail0}/${event.detail1}/${event.detail2}/${event.detail3}`];
  if (![2, 3, 4, 5, 8, 9].includes(event.stage)) {
    return fields;
  }

  fields.push(`q=C${event.detail0}/A${event.detail1}`);
  fields.push(`route=${outputTraceRouteLabels(event.detail2)}`);
  if (event.stage === 3 || event.stage === 5) {
    fields.push(`xf=${outputTraceTransformLabels(event.detail3)}`);
  } else if (event.stage === 4 || event.stage === 9) {
    fields.push(`age=${event.detail3}ms`);
  }
  return fields;
}

function formatFeedbackTraceEvent(event: FeedbackTraceEventPayload): string {
  return [
    `#${event.sequence}`,
    `t=${event.timeMs}ms`,
    feedbackTraceStageLabel(event.stage),
    `report=${hexByte(event.reportId)}`,
    `len=${limitedByte(event.length)}`,
    `seq=${hexByte(event.sequenceTag)}`,
    `flags=${hexByte(event.flag0)}/${hexByte(event.flag1)}/${hexByte(event.flag2)}`,
    `motors=R${hexByte(event.motorRight)} L${hexByte(event.motorLeft)}`,
    `haptic=peak${event.hapticPeak} mean${event.hapticMean} nz${event.hapticNonZero}`,
    `decision=${outputDecisionLabel(event.decision)}`,
    ...feedbackTraceDetailFields(event)
  ].join(' ');
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

function quotePowerShellString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function quoteWindowsCommandArgument(value: string): string {
  if (!/[\s"]/.test(value)) {
    return value;
  }
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/g, '$&$&')}"`;
}

function createWindowsDeviceCleanupLogPath(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(tmpdir(), `ds5-bridge-device-cleanup-${process.pid}-${stamp}.log`);
}

function createWindowsDeviceCleanupRunnerPath(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(tmpdir(), `ds5-bridge-device-cleanup-runner-${process.pid}-${stamp}.ps1`);
}

function readCleanupLogExcerpt(logPath: string): string {
  try {
    if (!existsSync(logPath)) {
      return '';
    }
    const text = readFileSync(logPath, 'utf8').trim();
    if (text.length <= CLEANUP_LOG_EXCERPT_MAX_CHARS) {
      return text;
    }
    return text.slice(-CLEANUP_LOG_EXCERPT_MAX_CHARS);
  } catch {
    return '';
  }
}

function buildWindowsDeviceCleanupRunnerScript(scriptPath: string, logPath: string): string {
  const quotedScriptPath = quotePowerShellString(scriptPath);
  const quotedLogPath = quotePowerShellString(logPath);
  return [
    "$ErrorActionPreference = 'Stop'",
    `$logPath = ${quotedLogPath}`,
    `$scriptPath = ${quotedScriptPath}`,
    'try {',
    "  \"DS5 Bridge emergency cleanup started: $(Get-Date -Format o)\" | Out-File -LiteralPath $logPath -Encoding UTF8",
    '  & $scriptPath -Apply -IncludeBluetooth -RepeatUntilClean -Force -Confirm:$false *>&1 | Tee-Object -FilePath $logPath -Append',
    '  $exitCode = if ($null -eq $global:LASTEXITCODE) { 0 } else { $global:LASTEXITCODE }',
    "  \"DS5 Bridge emergency cleanup exited: $exitCode\" | Out-File -LiteralPath $logPath -Encoding UTF8 -Append",
    '  exit $exitCode',
    '} catch {',
    '  $message = if ($_.Exception) { $_.Exception.Message } else { $_ | Out-String }',
    "  \"ERROR: $message\" | Out-File -LiteralPath $logPath -Encoding UTF8 -Append",
    '  $_ | Out-String | Out-File -LiteralPath $logPath -Encoding UTF8 -Append',
    '  exit 1',
    '}'
  ].join('\r\n');
}

function resolveWindowsDeviceCleanupScriptPath(): string {
  const packagedCandidate = process.resourcesPath
    ? path.join(process.resourcesPath, WINDOWS_DEVICE_CLEANUP_RELATIVE_PATH)
    : null;
  const candidates = [
    packagedCandidate,
    path.resolve(process.cwd(), WINDOWS_DEVICE_CLEANUP_RELATIVE_PATH),
    path.resolve(process.cwd(), '..', WINDOWS_DEVICE_CLEANUP_RELATIVE_PATH),
    path.resolve(__dirname, '..', '..', '..', WINDOWS_DEVICE_CLEANUP_RELATIVE_PATH),
    path.resolve(__dirname, '..', '..', '..', '..', WINDOWS_DEVICE_CLEANUP_RELATIVE_PATH)
  ].filter((candidate): candidate is string => Boolean(candidate));

  const scriptPath = candidates.find((candidate) => existsSync(candidate));
  if (!scriptPath) {
    throw new Error('Windows device cleanup script is missing.');
  }
  return scriptPath;
}

async function runElevatedWindowsDeviceCleanup(scriptPath: string, logPath: string): Promise<void> {
  const runnerPath = createWindowsDeviceCleanupRunnerPath();
  writeFileSync(runnerPath, buildWindowsDeviceCleanupRunnerScript(scriptPath, logPath), 'utf8');
  const cleanupArguments = [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    runnerPath
  ].map(quoteWindowsCommandArgument).join(' ');
  const command = [
    "$ErrorActionPreference = 'Stop';",
    `$process = Start-Process -FilePath ${quotePowerShellString('powershell.exe')} -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList ${quotePowerShellString(cleanupArguments)};`,
    'exit $process.ExitCode'
  ].join(' ');

  await new Promise<void>((resolve, reject) => {
    const child = spawn('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      command
    ], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    const appendOutput = (chunk: Buffer) => {
      output += chunk.toString('utf8');
      if (output.length > POWERSHELL_ERROR_OUTPUT_MAX_CHARS) {
        output = output.slice(-POWERSHELL_ERROR_OUTPUT_MAX_CHARS);
      }
    };
    child.stdout.on('data', appendOutput);
    child.stderr.on('data', appendOutput);
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      const logExcerpt = readCleanupLogExcerpt(logPath);
      const details = logExcerpt || output.trim();
      const suffix = details ? `\n\n${details}` : ` See log: ${logPath}. Runner: ${runnerPath}`;
      reject(new Error(`Windows device cleanup failed.${suffix}`));
    });
  });
}

export class BridgeService extends EventEmitter {
  private device: WinUsbCompanionTransport | null = null;
  private readonly bridgeCensusSource: BridgeCensusPort = new BridgeCensusClient();
  private bridgeCensus: BridgeCensus | null = null;
  private lastBridgeCensusAt = 0;
  /** Set when the transport opens; the first status read then checks the census lists its path. */
  private openedDeviceCensusCheckPending = false;
  /** A bridge opened to find out whether it is the selected one. */
  private bridgeIdentityProbe: { path: string; expectedUniqueId: string } | null = null;
  /** Paths a probe could not match to the selected bridge, until the census, the selection or a refresh changes. */
  private readonly probedBridgePaths = new Set<string>();
  /** The census's paths, to forget probe results when a bridge attaches or leaves. */
  private bridgeCensusPathKey = '';
  /** When a census last listed the selected bridge (0: not this run); it is away only briefly while it reattaches. */
  private selectedBridgeSeenAt = 0;
  /** Counts transport opens, so a persona switch knows the bridge came back after it. */
  private deviceOpenGeneration = 0;
  private connectedBridgeUniqueId: string | null = null;
  private connectedControllerMac: string | null = null;
  private bindingAppliedForMac: string | null = null;
  private devicePath: string | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private hostPersonaTransitionPollTimer: NodeJS.Timeout | null = null;
  private pollInFlight = false;
  private pollAgainRequested = false;
  private shortcutPollTimer: NodeJS.Timeout | null = null;
  private shortcutPollInFlight = false;
  private stickInputPreviewLeaseUntil = 0;
  private stickInputPreview: StickInputPreviewPayload | null = null;
  private readonly systemAudioHapticsEngine = new SystemAudioHapticsEngine();
  private readonly audioHapticsSessionMonitor = new AudioHapticsSessionMonitor();
  private readonly micKeepaliveEngine = new MicKeepaliveEngine();
  private readonly hidDiscovery = new HidDiscoveryClient();
  private unavailableDiscoveryRequested = false;
  private unavailableDevices: HidDeviceSummary[] = [];
  private audioHapticsSessionCache: { key: string; expiresAt: number; sessions: AudioHapticsSession[] } | null = null;
  private audioHapticsSessionListInFlight: Promise<AudioHapticsSession[]> | null = null;
  private audioHapticsSessionListInFlightKey: string | null = null;
  private snapshot: BridgeSnapshot;
  private lastEmittedSnapshotSignature: string | null = null;
  private commandSequence = 0;
  private lastUptimeSeconds: number | null = null;
  private sessionKey: string | null = null;
  private sessionPath: string | null = null;
  private reappliedSessionKey: string | null = null;
  private controllerConnected = false;
  private controllerConnectedSince = 0;
  private reapplyAttempt = 0;
  private nextReapplyAt = 0;
  private reapplyGeneration = 0;
  private activeReapplyGeneration: number | null = null;
  /** The bridge already has the speaker settings in this session, sent ahead or by a full re-send. */
  private bridgeHasSpeakerSettings = false;
  private speakerSettingsAheadAttempts = 0;
  private pollPausedUntil = 0;
  private readonly audioDebugLogPath: string | null = null;
  private firmwareLogPath: string | null = null;
  private firmwareLogEnabled: boolean | null = null;
  private firmwareLogDroppedBytes = 0;
  private firmwareLogLastError: string | null = null;
  private audioDebugLogLines: string[] = [];
  private audioDebugDroppedCount = 0;
  private audioDebugStats: AudioDebugStatsPayload | null = null;
  private triggerTraceLines: string[] = [];
  private triggerTraceDroppedCount = 0;
  private triggerTraceSupported: boolean | null = null;
  private feedbackTraceLines: string[] = [];
  private feedbackTraceDroppedCount = 0;
  private feedbackTraceSupported: boolean | null = null;
  private audioStatus: AudioStatusPayload | null = null;
  private incompatibleCompanionProtocolVersion: ReportProtocolVersion | null = null;
  private lastAudioStatsSignature: string | null = null;
  private systemAudioHapticsRetryAt = 0;
  private systemAudioHapticsFailures = 0;
  private systemAudioHapticsRunningSince: number | null = null;
  private systemAudioHapticsWaitingForApp = false;
  private systemAudioHapticsExitedAppProcessId: number | null = null;
  private bootloaderConfirmation: BootloaderConfirmationPresentation | null = null;
  private bootloaderConfirmationCancelled = false;
  private hapticsTestInFlight: Promise<BridgeSnapshot> | null = null;
  private hapticsTestActive = false;
  private systemAudioHapticsPassthroughActive = false;
  private commandQueue: Promise<unknown> = Promise.resolve();
  private lastAudioStatusReadAt = 0;
  private lastAudioDebugReadAt = 0;
  private lastTriggerTraceReadAt = 0;
  private lastFeedbackTraceReadAt = 0;
  private hostPersonaTransition: HostPersonaTransitionState | null = null;
  private completedHostPersonaMode: HostPersonaMode | null = null;
  private hostPersonaDefaultRenderRestore: HostPersonaDefaultRenderRestore | null = null;
  private lastDefaultRenderEndpointStatus: DefaultRenderEndpointStatus | null = null;
  private lastDefaultRenderEndpointStatusAt = 0;
  private controllerPowerSavingActive: boolean | null = null;
  private previousControllerConnected: boolean | null = null;
  /** Set while the connect toast waits for the first battery level. */
  private connectToastDeadline: number | null = null;
  private lowBatteryToastActive = false;
  private shortcutFeaturePollRetryAt = 0;
  private resetEvidence: ResetEvidencePayload | null = null;
  private shortcutActionQueue: Promise<void> = Promise.resolve();
  private readonly shortcutActionHandlers: Record<ShortcutEvent, () => Promise<void>> = {
    [SHORTCUT_EVENT.CONTROLLER_VOLUME_DOWN]: () => this.applyControllerVolumeShortcut(-10),
    [SHORTCUT_EVENT.CONTROLLER_VOLUME_UP]: () => this.applyControllerVolumeShortcut(10),
    [SHORTCUT_EVENT.SLEEP_CONTROLLER]: () => this.applySleepShortcut(),
    [SHORTCUT_EVENT.MIC_MUTE_ON]: () => this.applyControllerMicMuteEvent(true),
    [SHORTCUT_EVENT.MIC_MUTE_OFF]: () => this.applyControllerMicMuteEvent(false)
  };

  private readonly wakeOnLan: WakeOnLanService;
  private readonly wakeOnLanReadiness = new WakeOnLanReadinessService();
  private readonly keyboardInput: KeyboardInputPort = new KeyboardInputHelper();

  constructor(
    private readonly settingsStore: SettingsStore,
    private readonly bootloaderAuthorizationStore?: BootloaderAuthorizationStorePort,
    wakeOnLanTargets: WakeOnLanTargetsPort = new WindowsWakeOnLanTargets()
  ) {
    super();
    this.wakeOnLan = new WakeOnLanService({
      session: () => this.wakeOnLanSession(),
      read: () => this.readWakeOnLanStatus(),
      send: (operation, payload) => this.sendWakeOnLanCommand(operation, payload),
      targets: wakeOnLanTargets,
      now: () => Date.now(),
      delay: (milliseconds) => new Promise<void>((resolve) => {
        setTimeout(resolve, milliseconds);
      })
    });
    this.snapshot = {
      state: 'no-bridge',
      message: 'No bridge detected',
      status: null,
      settings: this.settingsStore.get(),
      diagnostics: this.withAudioDebugDiagnostics(emptyDiagnostics([])),
      personaTransition: null,
      bridgeDevices: null
    };
    this.syncAudioHelperBridgeTarget();
    this.systemAudioHapticsEngine.on('error', (error: Error) => {
      this.appendAudioDebugLines([`[SystemHaptics] error: ${error.message}`]);
      this.emitSnapshot();
    });
    this.systemAudioHapticsEngine.on('status', (line: string) => {
      if (line) {
        this.appendAudioDebugLines([`[SystemHaptics] ${line}`]);
      }
      void this.handleSystemAudioHapticsStatus(line);
      this.emitSnapshot();
    });
    this.audioHapticsSessionMonitor.on('error', (error: Error) => {
      this.appendAudioDebugLines([`[AudioSessions] error: ${error.message}`]);
      this.emitSnapshot();
    });
    this.audioHapticsSessionMonitor.on('status', (line: string) => {
      if (line) {
        this.appendAudioDebugLines([`[AudioSessions] ${line}`]);
      }
      this.emitSnapshot();
    });
    this.audioHapticsSessionMonitor.on('sessions', () => {
      this.audioHapticsSessionCache = null;
    });
    this.micKeepaliveEngine.on('error', (error: Error) => {
      this.appendAudioDebugLines([`[MicKeepalive] error: ${error.message}`]);
      this.emitSnapshot();
    });
    this.micKeepaliveEngine.on('status', (line: string) => {
      if (line) {
        this.appendAudioDebugLines([`[MicKeepalive] ${line}`]);
      }
      this.emitSnapshot();
    });
  }

  private enqueueShortcutEvent(event: InputShortcutEvent): void {
    this.shortcutActionQueue = this.shortcutActionQueue
      .catch(() => {
        // Keep later shortcut events alive after a failed command.
      })
      .then(() => this.dispatchInputShortcutAction(event));
  }

  private async pollShortcutEvent(): Promise<void> {
    const now = Date.now();
    if (this.stickInputPreviewLeaseUntil > 0 && this.stickInputPreviewLeaseUntil <= now) {
      this.stickInputPreviewLeaseUntil = 0;
      if (this.stickInputPreview !== null) {
        this.stickInputPreview = null;
        this.emitSnapshot();
      }
    }

    const device = this.device;
    if (!device || now < this.shortcutFeaturePollRetryAt) {
      return;
    }
    try {
      const input = parseCompanionInputReport(
        await device.getFeatureReport(REPORT_ID.INPUT, REPORT_LENGTH)
      );
      this.shortcutFeaturePollRetryAt = 0;
      const event = parseShortcutEvent(input.shortcutEvent);
      if (event !== null) {
        this.enqueueShortcutEvent(event);
      }
      if (this.stickInputPreviewLeaseUntil > now) {
        const nextPreview = input.stickPreview;
        if (
          nextPreview?.sequence !== this.stickInputPreview?.sequence
          || nextPreview?.raw.lx !== this.stickInputPreview?.raw.lx
          || nextPreview?.raw.ly !== this.stickInputPreview?.raw.ly
          || nextPreview?.raw.rx !== this.stickInputPreview?.raw.rx
          || nextPreview?.raw.ry !== this.stickInputPreview?.raw.ry
        ) {
          this.stickInputPreview = nextPreview;
          this.emitSnapshot();
        }
      }
    } catch {
      // Shortcut polling is optional and should never make the bridge look
      // disconnected on its own. Keep retrying so one transient control
      // transfer failure does not leave controller shortcuts on the slow
      // status-poll path.
      this.shortcutFeaturePollRetryAt = Date.now() + SHORTCUT_POLL_ERROR_RETRY_MS;
    }
  }

  private async readResetEvidence(): Promise<ResetEvidencePayload | null> {
    if (!this.device) {
      return null;
    }
    try {
      return parseResetEvidenceReport(
        await this.device.getFeatureReport(REPORT_ID.RESET_EVIDENCE, REPORT_LENGTH)
      );
    } catch {
      // Supplementary, and absent from firmware before 2.0.
      return null;
    }
  }

  private async readDeviceIdentity(): Promise<CompanionDeviceIdentityPayload | null> {
    if (!this.device) {
      return null;
    }
    try {
      return parseDeviceIdentityReport(
        await this.device.getFeatureReport(REPORT_ID.DEVICE_IDENTITY, REPORT_LENGTH)
      );
    } catch {
      // Identity is supplementary. A transient feature-read failure must not
      // make an otherwise healthy bridge appear disconnected.
      return null;
    }
  }

  start(): void {
    this.runPoll();
    this.pollTimer = setInterval(() => {
      this.runPoll();
    }, POLL_INTERVAL_MS);
    this.runShortcutPoll();
    this.shortcutPollTimer = setInterval(() => {
      this.runShortcutPoll();
    }, SHORTCUT_POLL_INTERVAL_MS);
  }

  async stop(): Promise<void> {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.clearHostPersonaTransitionPollTimer();
    if (this.shortcutPollTimer) {
      clearInterval(this.shortcutPollTimer);
      this.shortcutPollTimer = null;
    }

    // A running Wake-on-LAN change stops at its next step; the firmware owns
    // the radio teardown and drops unsaved staging on its own deadline.
    this.wakeOnLan.stop();
    this.keyboardInput.stop();
    this.bridgeCensusSource.stop();
    await this.stopControllerAudioPolling();
    this.hidDiscovery.stop();
    this.closeDevice();
  }

  getSnapshot(): BridgeSnapshot {
    return structuredClone({
      ...this.snapshot,
      stickInputPreview: this.stickInputPreviewLeaseUntil > Date.now()
        ? this.stickInputPreview
        : null,
      bootloaderConfirmation: this.bootloaderConfirmation
    });
  }

  requestStickInputPreview(): BridgeSnapshot {
    this.stickInputPreviewLeaseUntil = Date.now() + STICK_INPUT_PREVIEW_LEASE_MS;
    return this.getSnapshot();
  }

  releaseStickInputPreview(): BridgeSnapshot {
    const hadPreview = this.stickInputPreview !== null;
    this.stickInputPreviewLeaseUntil = 0;
    this.stickInputPreview = null;
    if (hadPreview) {
      this.emitSnapshot();
    }
    return this.getSnapshot();
  }

  listDevices(): Promise<HidDeviceSummary[]> {
    return this.hidDiscovery.listDevices();
  }

  async setFirmwareLogDirectory(directory: string | null): Promise<BridgeSnapshot> {
    const normalizedDirectory = typeof directory === 'string' && directory.trim()
      ? path.resolve(directory.trim())
      : null;
    const settings = this.settingsStore.update({ firmwareLogDirectory: normalizedDirectory });
    this.firmwareLogPath = null;
    this.firmwareLogEnabled = null;
    this.firmwareLogDroppedBytes = 0;
    this.firmwareLogLastError = null;
    if (normalizedDirectory && this.device) {
      await this.readFirmwareLog();
    }
    this.snapshot = {
      ...this.snapshot,
      settings,
      diagnostics: this.withAudioDebugDiagnostics(this.snapshot.diagnostics)
    };
    this.emitSnapshot();
    return this.getSnapshot();
  }

  private controllerAudioReady(status = this.snapshot.status): boolean {
    return Boolean(status?.controllerConnected);
  }

  private currentHostPersonaMode(): HostPersonaMode {
    return normalizeHostPersonaMode(
      this.snapshot.status?.hostPersonaMode ?? this.settingsStore.get().hostPersonaMode
    );
  }

  private async stopAudioHapticsSessionPolling(): Promise<void> {
    this.audioHapticsSessionCache = null;
    this.audioHapticsSessionListInFlight = null;
    this.audioHapticsSessionListInFlightKey = null;
    await this.audioHapticsSessionMonitor.stop();
  }

  private async stopControllerAudioPolling(): Promise<void> {
    this.resetSystemAudioHapticsRecovery();
    this.systemAudioHapticsPassthroughActive = false;
    await this.systemAudioHapticsEngine.stop();
    await this.stopAudioHapticsSessionPolling();
    await this.micKeepaliveEngine.stop();
  }

  async listAudioHapticsSessions(): Promise<AudioHapticsSession[]> {
    if (!this.controllerAudioReady()) {
      await this.stopAudioHapticsSessionPolling();
      return [];
    }

    const source = this.settingsStore.get().audioReactiveHapticsSource;
    const key = audioReactiveHapticsSourceKey(source);
    const now = Date.now();
    if (this.audioHapticsSessionCache?.key === key && now < this.audioHapticsSessionCache.expiresAt) {
      return cloneAudioHapticsSessions(this.audioHapticsSessionCache.sessions);
    }
    if (this.audioHapticsSessionListInFlight && this.audioHapticsSessionListInFlightKey === key) {
      return cloneAudioHapticsSessions(await this.audioHapticsSessionListInFlight);
    }

    this.audioHapticsSessionListInFlightKey = key;
    this.audioHapticsSessionListInFlight = this.audioHapticsSessionMonitor.listSessions()
      .then((sessions) => {
        if (this.controllerAudioReady()) {
          this.audioHapticsSessionCache = {
            key,
            expiresAt: Date.now() + AUDIO_HAPTICS_SESSION_CACHE_MS,
            sessions: cloneAudioHapticsSessions(sessions)
          };
        }
        return sessions;
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        this.appendAudioDebugLines([`[AudioSessions] monitor unavailable error=${message}`]);
        return [];
      })
      .finally(() => {
        this.audioHapticsSessionListInFlight = null;
        this.audioHapticsSessionListInFlightKey = null;
      });

    const sessions = await this.audioHapticsSessionListInFlight;
    if (!this.controllerAudioReady()) {
      await this.stopAudioHapticsSessionPolling();
      return [];
    }
    return cloneAudioHapticsSessions(sessions);
  }

  async repairWindowsDeviceCache(): Promise<WindowsDeviceCleanupResult> {
    if (this.snapshot.status?.controllerConnected) {
      throw new Error('Disconnect the controller from the bridge before running emergency device repair.');
    }
    if (process.platform !== 'win32') {
      throw new Error('Windows device repair is only available on Windows.');
    }

    const scriptPath = resolveWindowsDeviceCleanupScriptPath();
    const logPath = createWindowsDeviceCleanupLogPath();
    await runElevatedWindowsDeviceCleanup(scriptPath, logPath);
    return {
      scriptPath,
      logPath,
      includedBluetooth: true,
      message: 'Emergency device repair completed. Reconnect the bridge after Windows settles; pair DualSense controllers to Windows again if you use them directly over Bluetooth.'
    };
  }

  pausePollingFor(milliseconds: number): void {
    this.pollPausedUntil = Math.max(this.pollPausedUntil, Date.now() + milliseconds);
  }

  private runPoll(): void {
    if (this.pollInFlight) {
      this.pollAgainRequested = true;
      return;
    }
    this.pollInFlight = true;
    this.poll()
      .catch((error) => this.publishError(error))
      .finally(() => {
        this.pollInFlight = false;
        if (this.pollAgainRequested && this.pollTimer) {
          this.pollAgainRequested = false;
          this.runPoll();
        } else {
          this.pollAgainRequested = false;
        }
      });
  }

  private runShortcutPoll(): void {
    if (this.shortcutPollInFlight) {
      return;
    }
    // Shortcut events and the stick preview come from the controller. With
    // none connected, every 500 ms status poll already reads the report, so
    // the 20 Hz timer would only repeat it.
    if (this.snapshot.status && !this.snapshot.status.controllerConnected) {
      return;
    }
    this.shortcutPollInFlight = true;
    this.pollShortcutEvent()
      .catch((error) => this.publishError(error))
      .finally(() => {
        this.shortcutPollInFlight = false;
      });
  }

  private scheduleHostPersonaTransitionPoll(): void {
    if (!this.pollTimer || !this.isHostPersonaTransitionActive() || this.hostPersonaTransitionPollTimer) {
      return;
    }
    this.hostPersonaTransitionPollTimer = setTimeout(() => {
      this.hostPersonaTransitionPollTimer = null;
      if (this.isHostPersonaTransitionActive()) {
        this.runPoll();
      }
    }, HOST_PERSONA_TRANSITION_REDISCOVERY_POLL_MS);
  }

  private clearHostPersonaTransitionPollTimer(): void {
    if (!this.hostPersonaTransitionPollTimer) {
      return;
    }
    clearTimeout(this.hostPersonaTransitionPollTimer);
    this.hostPersonaTransitionPollTimer = null;
  }

  private withAudioDebugDiagnostics(diagnostics: BridgeDiagnosticsWithoutAudioLog): BridgeDiagnostics {
    return {
      ...diagnostics,
      firmwareLogDirectory: this.settingsStore.get().firmwareLogDirectory,
      firmwareLogPath: this.firmwareLogPath,
      firmwareLogEnabled: this.firmwareLogEnabled,
      firmwareLogDroppedBytes: this.firmwareLogDroppedBytes,
      firmwareLogLastError: this.firmwareLogLastError,
      audioDebugLogPath: this.audioDebugLogPath,
      audioDebugLogLines: [...this.audioDebugLogLines],
      audioDebugDroppedCount: this.audioDebugDroppedCount,
      audioDebugStats: this.audioDebugStats ? { ...this.audioDebugStats } : null,
      triggerTraceLines: [...this.triggerTraceLines],
      triggerTraceDroppedCount: this.triggerTraceDroppedCount,
      feedbackTraceLines: [...this.feedbackTraceLines],
      feedbackTraceDroppedCount: this.feedbackTraceDroppedCount,
      audioStatus: this.audioStatus ? { ...this.audioStatus } : null
    };
  }

  private expireHostPersonaTransition(now = Date.now()): HostPersonaTransitionState | null {
    const transition = this.hostPersonaTransition;
    if (!transition) {
      return null;
    }
    if (now >= transition.reconnectingUntil) {
      this.hostPersonaTransition = null;
      this.clearHostPersonaTransitionPollTimer();
      return null;
    }
    return transition;
  }

  private hostPersonaTransitionSnapshot(now = Date.now()): HostPersonaTransition | null {
    const transition = this.expireHostPersonaTransition(now);
    if (!transition || transition.completedAt !== null) {
      return null;
    }
    if (transition.settlingUntil !== null && now >= transition.settlingUntil) {
      return null;
    }
    return this.hostPersonaTransitionPublicSnapshot(transition);
  }

  private hostPersonaTransitionMaskSnapshot(now = Date.now()): HostPersonaTransition | null {
    const transition = this.expireHostPersonaTransition(now);
    if (!transition) {
      return null;
    }
    return this.hostPersonaTransitionPublicSnapshot(transition);
  }

  private hostPersonaTransitionPublicSnapshot(transition: HostPersonaTransitionState): HostPersonaTransition {
    return {
      from: transition.from,
      to: transition.to,
      startedAt: transition.startedAt,
      deadlineAt: transition.deadlineAt
    };
  }

  private isHostPersonaTransitionActive(now = Date.now()): boolean {
    return this.expireHostPersonaTransition(now) !== null;
  }

  private hostPersonaTransitionMessage(transition: HostPersonaTransition, forceReconnecting = false): string {
    const activeTransition = this.hostPersonaTransition;
    if (
      forceReconnecting
      || (
        activeTransition
        && activeTransition.to === transition.to
        && activeTransition.settlingUntil === null
        && Date.now() >= activeTransition.deadlineAt
      )
    ) {
      return `Please wait, reconnecting to ${hostPersonaModeLabel(transition.to)} mode`;
    }
    return `Switching to ${hostPersonaModeLabel(transition.to)} mode`;
  }

  private beginHostPersonaTransition(to: HostPersonaMode, from: HostPersonaMode): void {
    const now = Date.now();
    this.hostPersonaTransition = {
      from,
      to,
      startedAt: now,
      deadlineAt: now + HOST_PERSONA_TRANSITION_TIMEOUT_MS,
      settlingUntil: null,
      reconnectingUntil: now + HOST_PERSONA_TRANSITION_TIMEOUT_MS + HOST_PERSONA_RECONNECT_GRACE_MS,
      completedAt: null,
      openGeneration: this.deviceOpenGeneration
    };
  }

  private async getDefaultRenderEndpointStatus(): Promise<DefaultRenderEndpointStatus> {
    return getDefaultRenderEndpointStatus();
  }

  private async setDefaultRenderBridgeEndpoint(mode: HostPersonaMode): Promise<void> {
    await setDefaultRenderBridgeEndpoint(mode);
  }

  private async defaultRenderIsBridgeEndpoint(): Promise<boolean> {
    const refresh = this.getDefaultRenderEndpointStatus()
      .then((status) => {
        this.lastDefaultRenderEndpointStatus = status;
        this.lastDefaultRenderEndpointStatusAt = Date.now();
        return status;
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        this.appendAudioDebugLines([`[HostBridge] default render check skipped: ${message}`]);
        return null;
      });
    const cached = Date.now() - this.lastDefaultRenderEndpointStatusAt
      <= HOST_PERSONA_DEFAULT_RENDER_CACHE_MAX_AGE_MS
      ? this.lastDefaultRenderEndpointStatus
      : null;

    if (cached) {
      // Give an already-resolved query one microtask to replace the sample.
      // A real helper query stays in the background and cannot delay the command.
      await Promise.resolve();
      const status = this.lastDefaultRenderEndpointStatus ?? cached;
      this.appendAudioDebugLines([
        `[HostBridge] default render before persona switch device='${status.deviceName}' bridge=${status.isBridgeEndpoint} source=cache`
      ]);
      return status.isBridgeEndpoint;
    }

    let timeout: ReturnType<typeof setTimeout> | null = null;
    const result = await Promise.race([
      refresh,
      new Promise<'timeout'>((resolve) => {
        timeout = setTimeout(() => resolve('timeout'), HOST_PERSONA_DEFAULT_RENDER_CAPTURE_BUDGET_MS);
      })
    ]);
    if (timeout) {
      clearTimeout(timeout);
    }
    if (result === 'timeout') {
      this.appendAudioDebugLines([
        `[HostBridge] default render check deferred beyond ${HOST_PERSONA_DEFAULT_RENDER_CAPTURE_BUDGET_MS}ms; persona switch continuing`
      ]);
      return false;
    }
    if (!result) {
      return false;
    }
    this.appendAudioDebugLines([
      `[HostBridge] default render before persona switch device='${result.deviceName}' bridge=${result.isBridgeEndpoint} source=live`
    ]);
    return result.isBridgeEndpoint;
  }

  private queueHostPersonaDefaultRenderRestore(to: HostPersonaMode): void {
    const now = Date.now();
    this.hostPersonaDefaultRenderRestore = {
      to,
      deadlineAt: now
        + HOST_PERSONA_TRANSITION_TIMEOUT_MS
        + HOST_PERSONA_RECONNECT_GRACE_MS
        + HOST_PERSONA_DEFAULT_RENDER_RESTORE_GRACE_MS,
      nextAttemptAt: 0,
      attempts: 0,
      inFlight: false
    };
  }

  private async restoreHostPersonaDefaultRenderIfReady(status: BridgeStatusPayload): Promise<void> {
    const restore = this.hostPersonaDefaultRenderRestore;
    if (!restore || restore.inFlight || status.hostPersonaMode !== restore.to) {
      return;
    }

    const now = Date.now();
    if (now < restore.nextAttemptAt) {
      return;
    }
    const transition = this.hostPersonaTransition;
    if (transition && transition.to === restore.to && transition.completedAt === null) {
      return;
    }
    if (now >= restore.deadlineAt) {
      this.hostPersonaDefaultRenderRestore = null;
      this.appendAudioDebugLines([
        `[HostBridge] default render restore expired persona=${restore.to} attempts=${restore.attempts}`
      ]);
      return;
    }

    restore.inFlight = true;
    restore.attempts += 1;
    try {
      await this.setDefaultRenderBridgeEndpoint(restore.to);
      this.hostPersonaDefaultRenderRestore = null;
      this.appendAudioDebugLines([
        `[HostBridge] default render restored for persona=${restore.to}`
      ]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      restore.nextAttemptAt = Date.now() + HOST_PERSONA_DEFAULT_RENDER_RESTORE_RETRY_MS;
      if (restore.attempts <= 3) {
        this.appendAudioDebugLines([
          `[HostBridge] default render restore retry persona=${restore.to} attempts=${restore.attempts} error=${message}`
        ]);
      }
    } finally {
      if (this.hostPersonaDefaultRenderRestore === restore) {
        restore.inFlight = false;
      }
    }
  }

  private advanceHostPersonaTransition(status: BridgeStatusPayload, now = Date.now()): HostPersonaTransition | null {
    const transition = this.expireHostPersonaTransition(now);
    if (!transition) {
      return null;
    }
    // The firmware reports the new persona as soon as it takes the command,
    // then reattaches USB a moment later. Only a status read on a transport
    // opened after the switch, on a path that is not another persona's,
    // means the bridge is back as the new persona.
    if (
      status.hostPersonaMode === transition.to
      && this.deviceOpenGeneration > transition.openGeneration
      && !pathShowsOtherHostPersona(this.devicePath, transition.to)
    ) {
      if (transition.settlingUntil === null) {
        transition.settlingUntil = now + HOST_PERSONA_TRANSITION_SETTLE_MS;
      }
      if (now >= transition.settlingUntil) {
        if (transition.completedAt === null) {
          transition.completedAt = now;
          transition.reconnectingUntil = now + HOST_PERSONA_RECONNECT_GRACE_MS;
          this.completedHostPersonaMode = transition.to;
          this.clearHostPersonaTransitionPollTimer();
        }
        return null;
      }
    }
    return this.hostPersonaTransitionSnapshot(now);
  }

  private transitionDiagnostics(rawDevices: HidDeviceSummary[]): BridgeDiagnostics {
    return this.withAudioDebugDiagnostics({
      ...this.snapshot.diagnostics,
      lastError: null,
      lastPollAt: Date.now(),
      rawDevices
    });
  }

  private applyHostPersonaTransitionSnapshot(rawDevices: HidDeviceSummary[]): boolean {
    const now = Date.now();
    const transition = this.hostPersonaTransitionMaskSnapshot(now);
    if (!transition) {
      return false;
    }
    const activeTransition = this.hostPersonaTransition;
    const forceReconnecting = Boolean(activeTransition?.completedAt !== null);
    this.snapshot = {
      ...this.snapshot,
      state: 'transitioning',
      message: this.hostPersonaTransitionMessage(transition, forceReconnecting),
      settings: this.settingsStore.get(),
      diagnostics: this.transitionDiagnostics(rawDevices),
      personaTransition: transition
    };
    this.scheduleHostPersonaTransitionPoll();
    return true;
  }

  private appendAudioDebugLines(lines: string[]): void {
    if (!AUDIO_DEBUG_DIAGNOSTICS_ENABLED) {
      return;
    }
    if (lines.length === 0) {
      return;
    }

    this.audioDebugLogLines.push(...lines);
    if (this.audioDebugLogLines.length > AUDIO_DEBUG_LOG_LINE_LIMIT) {
      this.audioDebugLogLines = this.audioDebugLogLines.slice(-AUDIO_DEBUG_LOG_LINE_LIMIT);
    }
    this.snapshot = {
      ...this.snapshot,
      diagnostics: this.withAudioDebugDiagnostics(this.snapshot.diagnostics)
    };
  }

  private consumeCompletedHostPersonaMode(): HostPersonaMode | null {
    const mode = this.completedHostPersonaMode;
    this.completedHostPersonaMode = null;
    return mode;
  }

  private async restartSystemAudioHapticsAfterPersonaTransition(mode: HostPersonaMode): Promise<void> {
    this.resetSystemAudioHapticsRecovery();
    await this.systemAudioHapticsEngine.stop();
    await this.updateSystemAudioHapticsEngine();
    this.appendAudioDebugLines([`[SystemHaptics] restarted after persona transition persona=${mode}`]);
  }

  private isBridgeRenderEndpointUnavailableError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes('Render endpoint matching') && message.includes('was not found');
  }

  /** The audio helper found the bridge's endpoint, but turned off in Windows Sound settings. */
  private isBridgeEndpointDisabledError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes('is disabled in Windows Sound settings');
  }

  private async readAudioDebugEvents(): Promise<void> {
    if (!AUDIO_DEBUG_DIAGNOSTICS_ENABLED) {
      return;
    }
    if (!this.device) {
      return;
    }

    try {
      const debug = parseAudioDebugReport(await this.device.getFeatureReport(REPORT_ID.AUDIO_DEBUG, REPORT_LENGTH));
      this.audioDebugDroppedCount = debug.droppedCount;
      this.appendAudioDebugLines(debug.events.map(formatAudioDebugEvent));
    } catch {
      // Keep diagnostics best-effort so normal status polling is not blocked.
    }
  }

  private async readAudioDebugStats(): Promise<void> {
    if (!AUDIO_DEBUG_DIAGNOSTICS_ENABLED) {
      return;
    }
    if (!this.device) {
      return;
    }

    try {
      const stats = parseAudioStatsReport(await this.device.getFeatureReport(REPORT_ID.AUDIO_STATS, REPORT_LENGTH));
      this.audioDebugStats = stats;
      const signature = JSON.stringify(stats);
      if (signature !== this.lastAudioStatsSignature) {
        this.lastAudioStatsSignature = signature;
        this.appendAudioDebugLines([formatAudioStats(stats)]);
      }
    } catch {
      // Keep diagnostics best-effort so normal status polling is not blocked.
    }
  }

  private async readAudioDebugThrottled(force = false): Promise<void> {
    if (!AUDIO_DEBUG_DIAGNOSTICS_ENABLED) {
      return;
    }
    const now = Date.now();
    if (!force && now - this.lastAudioDebugReadAt < AUDIO_DEBUG_READ_INTERVAL_MS) {
      return;
    }
    this.lastAudioDebugReadAt = now;
    await this.readAudioDebugEvents();
    await this.readAudioDebugStats();
  }

  private appendTriggerTraceLines(lines: string[]): void {
    if (lines.length === 0) {
      return;
    }

    this.triggerTraceLines.push(...lines);
    if (this.triggerTraceLines.length > TRIGGER_TRACE_LOG_LINE_LIMIT) {
      this.triggerTraceLines = this.triggerTraceLines.slice(-TRIGGER_TRACE_LOG_LINE_LIMIT);
    }
    this.snapshot = {
      ...this.snapshot,
      diagnostics: this.withAudioDebugDiagnostics(this.snapshot.diagnostics)
    };
  }

  private async readTriggerTraceThrottled(force = false): Promise<void> {
    if (!TRIGGER_TRACE_DIAGNOSTICS_ENABLED) {
      return;
    }
    if (!this.device) {
      return;
    }
    if (this.triggerTraceSupported === false) {
      return;
    }
    const now = Date.now();
    if (!force && now - this.lastTriggerTraceReadAt < TRIGGER_TRACE_READ_INTERVAL_MS) {
      return;
    }
    this.lastTriggerTraceReadAt = now;

    try {
      const lines: string[] = [];
      for (let readIndex = 0; readIndex < TRIGGER_TRACE_MAX_READS_PER_POLL; readIndex += 1) {
        const trace = parseTriggerTraceReport(await this.device.getFeatureReport(REPORT_ID.TRIGGER_TRACE, REPORT_LENGTH));
        this.triggerTraceSupported = true;
        this.triggerTraceDroppedCount = trace.droppedCount;
        if (trace.events.length === 0) {
          break;
        }
        lines.push(...trace.events.map(formatTriggerTraceEvent));
      }
      this.appendTriggerTraceLines(lines);
    } catch {
      this.triggerTraceSupported = false;
    }
  }

  private appendFeedbackTraceLines(lines: string[]): void {
    if (lines.length === 0) {
      return;
    }

    this.feedbackTraceLines.push(...lines);
    if (this.feedbackTraceLines.length > FEEDBACK_TRACE_LOG_LINE_LIMIT) {
      this.feedbackTraceLines = this.feedbackTraceLines.slice(-FEEDBACK_TRACE_LOG_LINE_LIMIT);
    }
    this.snapshot = {
      ...this.snapshot,
      diagnostics: this.withAudioDebugDiagnostics(this.snapshot.diagnostics)
    };
  }

  private async readFeedbackTraceThrottled(force = false): Promise<void> {
    if (!FEEDBACK_TRACE_DIAGNOSTICS_ENABLED) {
      return;
    }
    if (!this.device) {
      return;
    }
    if (this.feedbackTraceSupported === false) {
      return;
    }
    const now = Date.now();
    if (!force && now - this.lastFeedbackTraceReadAt < FEEDBACK_TRACE_READ_INTERVAL_MS) {
      return;
    }
    this.lastFeedbackTraceReadAt = now;

    try {
      const lines: string[] = [];
      for (let readIndex = 0; readIndex < FEEDBACK_TRACE_MAX_READS_PER_POLL; readIndex += 1) {
        const trace = parseFeedbackTraceReport(await this.device.getFeatureReport(REPORT_ID.FEEDBACK_TRACE, REPORT_LENGTH));
        this.feedbackTraceSupported = true;
        this.feedbackTraceDroppedCount = trace.droppedCount;
        if (trace.events.length === 0) {
          break;
        }
        lines.push(...trace.events.map(formatFeedbackTraceEvent));
      }
      this.appendFeedbackTraceLines(lines);
    } catch {
      this.feedbackTraceSupported = false;
    }
  }

  private async ensureFirmwareLogFile(directory: string): Promise<string> {
    if (this.firmwareLogPath) {
      return this.firmwareLogPath;
    }

    await fsPromises.mkdir(directory, { recursive: true });
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    for (let suffix = 0; suffix < 100; suffix += 1) {
      const suffixText = suffix === 0 ? '' : `-${suffix}`;
      const candidate = path.join(directory, `ds5-bridge-firmware-${timestamp}${suffixText}.log`);
      try {
        await fsPromises.writeFile(candidate, new Uint8Array(), { flag: 'wx' });
        this.firmwareLogPath = candidate;
        return candidate;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw error;
        }
      }
    }
    throw new Error('Could not create a unique firmware log file.');
  }

  private async readFirmwareLog(): Promise<void> {
    const directory = this.settingsStore.get().firmwareLogDirectory;
    if (!directory || !this.device || this.firmwareLogLastError || this.firmwareLogEnabled === false) {
      return;
    }

    for (let readIndex = 0; readIndex < FIRMWARE_LOG_MAX_READS_PER_POLL; readIndex += 1) {
      let log;
      try {
        log = parseFirmwareLogReport(
          await this.device.getFeatureReport(REPORT_ID.FIRMWARE_LOG, REPORT_LENGTH)
        );
      } catch {
        return;
      }

      this.firmwareLogEnabled = log.enabled;
      this.firmwareLogDroppedBytes = log.droppedBytes;
      if (!log.enabled) {
        return;
      }

      try {
        const logPath = await this.ensureFirmwareLogFile(directory);
        if (log.bytes.length > 0) {
          await fsPromises.appendFile(logPath, Buffer.from(log.bytes));
        }
      } catch (error) {
        this.firmwareLogLastError = error instanceof Error ? error.message : String(error);
        return;
      }

      if (log.bytes.length === 0) {
        return;
      }
    }
  }

  private async readAudioStatus(): Promise<void> {
    if (!this.device) {
      this.audioStatus = null;
      this.publishAudioDiagnosticsSnapshot();
      return;
    }

    try {
      const status = parseAudioStatusReport(
        await this.device.getFeatureReport(REPORT_ID.AUDIO_STATUS, REPORT_LENGTH)
      );
      this.audioStatus = status;
      this.lastAudioStatusReadAt = Date.now();
    } catch {
      this.audioStatus = null;
    }
    this.publishAudioDiagnosticsSnapshot();
  }

  private async readAudioStatusThrottled(force = false, intervalMs = AUDIO_STATUS_READ_INTERVAL_MS): Promise<void> {
    if (!force && Date.now() - this.lastAudioStatusReadAt < intervalMs) {
      return;
    }
    await this.readAudioStatus();
  }

  private publishAudioDiagnosticsSnapshot(): void {
    this.snapshot = {
      ...this.snapshot,
      diagnostics: this.withAudioDebugDiagnostics(this.snapshot.diagnostics)
    };
    if (this.snapshot.status) {
      this.emitSnapshot();
    }
  }

  private isControllerPowerSavingActive(settings: CompanionSettings): boolean {
    return settings.controllerPowerSavingEnabled && Boolean(this.audioStatus?.headsetPlugged);
  }

  private capForControllerPowerSaving(value: number, settings: CompanionSettings): number {
    return this.isControllerPowerSavingActive(settings)
      ? Math.min(value, CONTROLLER_POWER_SAVING_CAP_PERCENT)
      : value;
  }

  private feedbackGainMax(settings: CompanionSettings): number {
    return settings.feedbackBoostEnabled ? BOOSTED_FEEDBACK_GAIN_PERCENT : STANDARD_FEEDBACK_GAIN_PERCENT;
  }

  private capForFeedbackBoost(value: number, settings: CompanionSettings): number {
    return Math.min(value, this.feedbackGainMax(settings));
  }

  private effectiveHapticsGain(settings: CompanionSettings): number {
    return settings.hapticsEnabled
      ? this.capForControllerPowerSaving(this.capForFeedbackBoost(settings.hapticsGainPercent, settings), settings)
      : 0;
  }

  private effectiveClassicRumbleGain(settings: CompanionSettings): number {
    return settings.classicRumbleEnabled
      ? this.capForControllerPowerSaving(this.capForFeedbackBoost(settings.classicRumbleGainPercent, settings), settings)
      : 0;
  }

  private effectiveTriggerEffectIntensity(settings: CompanionSettings): number {
    return settings.adaptiveTriggersEnabled
      ? this.capForControllerPowerSaving(settings.triggerEffectIntensityPercent, settings)
      : 0;
  }

  private audioReactiveHapticsCommandEnabled(settings: CompanionSettings): boolean {
    return settings.hapticsEnabled
      && settings.audioReactiveHapticsEnabled
      && this.systemAudioHapticsPassthroughActive;
  }

  private audioReactiveHapticsSuppressesClassicRumble(settings: CompanionSettings): boolean {
    return settings.hapticsEnabled
      && settings.audioReactiveHapticsEnabled
      && settings.audioReactiveHapticsMode === 'replace';
  }

  private audioReactiveHapticsSupported(): boolean {
    return Boolean(this.snapshot.status?.firmwareFlags.audioReactiveHapticsControl);
  }

  private systemAudioHapticsSupported(): boolean {
    return this.audioReactiveHapticsSupported();
  }

  private systemAudioHapticsDesired(settings: CompanionSettings): boolean {
    return settings.hapticsEnabled
      && settings.audioReactiveHapticsEnabled;
  }

  private systemAudioHapticsConfig(settings: CompanionSettings): SystemAudioHapticsConfig {
    return {
      source: settings.audioReactiveHapticsSource,
      gainPercent: settings.audioReactiveHapticsGainPercent,
      bassFocus: settings.audioReactiveHapticsBassFocus,
      response: settings.audioReactiveHapticsResponse,
      attack: settings.audioReactiveHapticsAttack,
      release: settings.audioReactiveHapticsRelease
    };
  }

  private audioReactiveHapticsCommandPayload(settings: CompanionSettings): number[] {
    const gain = Math.max(0, Math.min(200, Math.round(settings.audioReactiveHapticsGainPercent)));
    const sessionActive = settings.hapticsEnabled && settings.audioReactiveHapticsEnabled;
    const mode = audioReactiveHapticsModeValue(settings.audioReactiveHapticsMode)
      | (this.audioReactiveHapticsSuppressesClassicRumble(settings)
        ? AUDIO_REACTIVE_HAPTICS_SUPPRESS_CLASSIC_RUMBLE_MODE_FLAG
        : 0);
    return [
      mode,
      gain & 0xff,
      (gain >> 8) & 0xff,
      audioReactiveHapticsBassFocusValue(settings.audioReactiveHapticsBassFocus),
      audioReactiveHapticsResponseValue(settings.audioReactiveHapticsResponse),
      audioReactiveHapticsAttackValue(settings.audioReactiveHapticsAttack),
      audioReactiveHapticsReleaseValue(settings.audioReactiveHapticsRelease),
      sessionActive ? 1 : 0
    ];
  }

  private async applyAudioReactiveHapticsSettings(
    settings: CompanionSettings,
    expectSettingsRevisionChange: boolean
  ): Promise<void> {
    if (!this.audioReactiveHapticsSupported()) {
      return;
    }
    await this.sendCommand(
      COMMAND_ID.SET_AUDIO_REACTIVE_HAPTICS,
      this.audioReactiveHapticsCommandEnabled(settings) ? 1 : 0,
      {
        expectSettingsRevisionChange,
        extraPayload: this.audioReactiveHapticsCommandPayload(settings)
      }
    );
  }

  private effectiveLightbarBrightness(settings: CompanionSettings): number {
    return settings.lightbarEnabled
      ? this.capForControllerPowerSaving(settings.lightbarBrightnessPercent, settings)
      : 0;
  }

  // Lighting off keeps the light bar dark, battery warning included.
  private effectiveLightbarBatteryMode(settings: CompanionSettings): number {
    return lightbarBatteryModeValue(settings.lightbarEnabled ? settings.lightbarBatteryMode : 'off');
  }

  private async applyControllerPowerSavingSensitiveSettings(
    settings: CompanionSettings,
    expectSettingsRevisionChange: boolean
  ): Promise<void> {
    await this.sendCommand(COMMAND_ID.SET_HAPTICS_GAIN, this.effectiveHapticsGain(settings), {
      expectSettingsRevisionChange
    });
    await this.sendCommand(COMMAND_ID.SET_CLASSIC_RUMBLE_GAIN, this.effectiveClassicRumbleGain(settings), {
      expectSettingsRevisionChange
    });
    await this.sendCommand(COMMAND_ID.SET_TRIGGER_EFFECT_INTENSITY, this.effectiveTriggerEffectIntensity(settings), {
      expectSettingsRevisionChange
    });
    await this.applyAudioReactiveHapticsSettings(settings, expectSettingsRevisionChange);
    await this.applyLightbarSettings(settings, expectSettingsRevisionChange);
  }

  private async syncControllerPowerSavingState(settings: CompanionSettings): Promise<void> {
    const active = this.isControllerPowerSavingActive(settings);
    if (this.controllerPowerSavingActive === active) {
      return;
    }
    const previousActive = this.controllerPowerSavingActive;
    this.controllerPowerSavingActive = active;
    if (previousActive === null || this.reapplyActive || this.snapshot.state !== 'connected') {
      return;
    }
    await this.applyControllerPowerSavingSensitiveSettings(settings, true);
    this.emitSnapshot();
  }

  async setHapticsGain(percent: number): Promise<BridgeSnapshot> {
    const currentSettings = this.settingsStore.get();
    const value = Math.max(0, Math.min(this.feedbackGainMax(currentSettings), Math.round(percent)));
    const enableFromPositiveGain = value > 0 && !currentSettings.hapticsEnabled;
    const nextSettings = {
      ...currentSettings,
      hapticsGainPercent: value,
      hapticsEnabled: enableFromPositiveGain ? true : currentSettings.hapticsEnabled
    };
    const effectiveValue = this.effectiveHapticsGain(nextSettings);
    await this.sendSettingCommand(COMMAND_ID.SET_HAPTICS_GAIN, effectiveValue, customSettingUpdate({
      hapticsGainPercent: value,
      ...(enableFromPositiveGain ? { hapticsEnabled: true } : {})
    }));
    return this.getSnapshot();
  }

  async setHapticsEnabled(enabled: boolean): Promise<BridgeSnapshot> {
    const currentSettings = this.settingsStore.get();
    const settings = {
      ...currentSettings,
      hapticsEnabled: enabled
    };
    await this.sendSettingCommand(COMMAND_ID.SET_HAPTICS_GAIN, this.effectiveHapticsGain(settings), customSettingUpdate({
      hapticsEnabled: enabled
    }));
    if (this.snapshot.state === 'connected') {
      await this.applyAudioReactiveHapticsSettings(this.snapshot.settings, true);
    }
    await this.updateSystemAudioHapticsEngine();
    return this.getSnapshot();
  }

  async setHapticsBufferLength(length: number): Promise<BridgeSnapshot> {
    const value = Math.max(16, Math.min(128, Math.round(length)));
    await this.sendSettingCommand(COMMAND_ID.SET_HAPTICS_BUFFER_LENGTH, value, { hapticsBufferLength: value });
    return this.getSnapshot();
  }

  async setClassicRumbleGain(percent: number): Promise<BridgeSnapshot> {
    const currentSettings = this.settingsStore.get();
    const value = Math.max(0, Math.min(this.feedbackGainMax(currentSettings), Math.round(percent)));
    const nextSettings = { ...currentSettings, classicRumbleGainPercent: value };
    const effectiveValue = this.effectiveClassicRumbleGain(nextSettings);
    await this.sendSettingCommand(COMMAND_ID.SET_CLASSIC_RUMBLE_GAIN, effectiveValue, customSettingUpdate({
      classicRumbleGainPercent: value
    }));
    return this.getSnapshot();
  }

  async setFeedbackBoostEnabled(enabled: boolean): Promise<BridgeSnapshot> {
    const currentSettings = this.settingsStore.get();
    const update: Partial<CompanionSettings> = { feedbackBoostEnabled: enabled };
    if (!enabled) {
      update.hapticsGainPercent = Math.min(currentSettings.hapticsGainPercent, STANDARD_FEEDBACK_GAIN_PERCENT);
      update.classicRumbleGainPercent = Math.min(
        currentSettings.classicRumbleGainPercent,
        STANDARD_FEEDBACK_GAIN_PERCENT
      );
    }
    this.snapshot.settings = this.settingsStore.update(update);
    if (this.snapshot.state === 'connected') {
      await this.sendCommand(COMMAND_ID.SET_HAPTICS_GAIN, this.effectiveHapticsGain(this.snapshot.settings), {
        expectSettingsRevisionChange: true
      });
      await this.sendCommand(
        COMMAND_ID.SET_CLASSIC_RUMBLE_GAIN,
        this.effectiveClassicRumbleGain(this.snapshot.settings),
        { expectSettingsRevisionChange: true }
      );
    }
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async setClassicRumbleEnabled(enabled: boolean): Promise<BridgeSnapshot> {
    const settings = { ...this.settingsStore.get(), classicRumbleEnabled: enabled };
    await this.sendSettingCommand(
      COMMAND_ID.SET_CLASSIC_RUMBLE_GAIN,
      this.effectiveClassicRumbleGain(settings),
      customSettingUpdate({ classicRumbleEnabled: enabled })
    );
    return this.getSnapshot();
  }

  async setClassicRumbleV1Enabled(enabled: boolean): Promise<BridgeSnapshot> {
    await this.sendSettingCommand(COMMAND_ID.SET_CLASSIC_RUMBLE_V1, enabled ? 1 : 0, customSettingUpdate({
      classicRumbleV1Enabled: enabled
    }));
    return this.getSnapshot();
  }

  async setTriggerEffectIntensity(percent: number): Promise<BridgeSnapshot> {
    const value = Math.max(0, Math.min(100, Math.round(percent)));
    const nextSettings = { ...this.settingsStore.get(), triggerEffectIntensityPercent: value };
    const effectiveValue = this.effectiveTriggerEffectIntensity(nextSettings);
    await this.sendSettingCommand(COMMAND_ID.SET_TRIGGER_EFFECT_INTENSITY, effectiveValue, customSettingUpdate({
      triggerEffectIntensityPercent: value
    }));
    return this.getSnapshot();
  }

  async setTriggerTestMode(mode: TriggerTestMode): Promise<BridgeSnapshot> {
    this.snapshot.settings = this.settingsStore.update(customSettingUpdate({ triggerTestMode: mode }));
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async setAdaptiveTriggersEnabled(enabled: boolean): Promise<BridgeSnapshot> {
    const settings = { ...this.settingsStore.get(), adaptiveTriggersEnabled: enabled };
    await this.sendSettingCommand(
      COMMAND_ID.SET_TRIGGER_EFFECT_INTENSITY,
      this.effectiveTriggerEffectIntensity(settings),
      customSettingUpdate({ adaptiveTriggersEnabled: enabled })
    );
    if (!enabled && this.snapshot.state === 'connected') {
      await this.sendCommand(COMMAND_ID.RESET_ADAPTIVE_TRIGGERS, 0, { throwOnCommandError: false });
    }
    return this.getSnapshot();
  }

  async setSpeakerVolume(percent: number): Promise<BridgeSnapshot> {
    const value = Math.max(0, Math.min(100, Math.round(percent)));
    const settings = this.settingsStore.get();
    if (settings.speakerEnabled) {
      await this.setFirmwareSpeakerVolume(value, true);
    }
    this.snapshot.settings = this.settingsStore.update(customSettingUpdate({
      speakerVolumePercent: value
    }));
    if (this.snapshot.status) {
      this.snapshot.status.speakerVolumePercent = value;
    }
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async setSpeakerGainLevel(level: number): Promise<BridgeSnapshot> {
    const value = Math.max(1, Math.min(7, Math.round(level)));
    await this.sendCommand(COMMAND_ID.SET_SPEAKER_GAIN, value, {
      expectSettingsRevisionChange: true
    });
    this.snapshot.settings = this.settingsStore.update({
      speakerGainLevel: value
    });
    if (this.snapshot.status) {
      this.snapshot.status.speakerGainLevel = value;
    }
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async setSpeakerGainAutoEnabled(enabled: boolean): Promise<BridgeSnapshot> {
    await this.sendSettingCommand(COMMAND_ID.SET_SPEAKER_GAIN_AUTO, enabled ? 1 : 0, {
      speakerGainAutoEnabled: enabled
    });
    return this.getSnapshot();
  }

  async setHeadphonesOnlyEnabled(enabled: boolean): Promise<BridgeSnapshot> {
    await this.sendSettingCommand(COMMAND_ID.SET_HEADPHONES_ONLY, enabled ? 1 : 0, {
      headphonesOnlyEnabled: enabled
    });
    return this.getSnapshot();
  }

  async setSpeakerEnabled(enabled: boolean): Promise<BridgeSnapshot> {
    const settings = this.settingsStore.get();
    await this.setFirmwareSpeakerVolume(enabled ? settings.speakerVolumePercent : 0, true);
    this.snapshot.settings = this.settingsStore.update(customSettingUpdate({
      speakerEnabled: enabled
    }));
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async setMicVolume(percent: number): Promise<BridgeSnapshot> {
    const value = Math.max(0, Math.min(100, Math.round(percent)));
    await this.sendCommand(COMMAND_ID.SET_MIC_VOLUME, value, {
      expectSettingsRevisionChange: true
    });
    this.snapshot.settings = this.settingsStore.update(customSettingUpdate({
      micVolumePercent: value
    }));
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async setMicMute(enabled: boolean): Promise<BridgeSnapshot> {
    await this.sendCommand(COMMAND_ID.SET_MIC_MUTE, enabled ? 1 : 0, {
      expectSettingsRevisionChange: true
    });
    this.snapshot.settings = this.settingsStore.update(customSettingUpdate({
      micMuted: enabled
    }));
    this.emitSnapshot();
    await this.updateMicKeepaliveEngine(Boolean(this.snapshot.status?.controllerConnected));
    return this.getSnapshot();
  }

  async setAudioReactiveHapticsConfig(config: Partial<AudioReactiveHapticsConfig>): Promise<BridgeSnapshot> {
    const currentSettings = this.settingsStore.get();
    const normalized = normalizeAudioReactiveHapticsConfig(config, currentSettings);
    const nextSettings: CompanionSettings = {
      ...currentSettings,
      audioReactiveHapticsEnabled: normalized.enabled,
      audioReactiveHapticsSource: normalized.source,
      audioReactiveHapticsMode: normalized.mode,
      audioReactiveHapticsGainPercent: normalized.gainPercent,
      audioReactiveHapticsBassFocus: normalized.bassFocus,
      audioReactiveHapticsResponse: normalized.response,
      audioReactiveHapticsAttack: normalized.attack,
      audioReactiveHapticsRelease: normalized.release
    };
    if (!this.audioReactiveHapticsSupported()) {
      throw new Error('Audio reactive haptics require updated bridge firmware.');
    }
    const ack = await this.sendCommand(
      COMMAND_ID.SET_AUDIO_REACTIVE_HAPTICS,
      this.audioReactiveHapticsCommandEnabled(nextSettings) ? 1 : 0,
      {
        expectSettingsRevisionChange: true,
        extraPayload: this.audioReactiveHapticsCommandPayload(nextSettings)
      }
    );
    if (ack.resultCode === ACK_RESULT.OK) {
      this.snapshot.settings = this.settingsStore.update(customSettingUpdate({
        audioReactiveHapticsEnabled: normalized.enabled,
        audioReactiveHapticsSource: normalized.source,
        audioReactiveHapticsMode: normalized.mode,
        audioReactiveHapticsGainPercent: normalized.gainPercent,
        audioReactiveHapticsBassFocus: normalized.bassFocus,
        audioReactiveHapticsResponse: normalized.response,
        audioReactiveHapticsAttack: normalized.attack,
        audioReactiveHapticsRelease: normalized.release
      }));
      await this.updateSystemAudioHapticsEngine();
      this.emitSnapshot();
    }
    return this.getSnapshot();
  }

  async setDuplexMicEnabled(enabled: boolean): Promise<BridgeSnapshot> {
    const nextEnabled = enabled;
    // The controller lights its mute LED while the mic is enabled and muted.
    // Unmute before enabling and disable before muting so a toggle never
    // passes through that state and flashes the LED.
    const options = { expectSettingsRevisionChange: true };
    const sendMute = () => this.sendCommand(COMMAND_ID.SET_MIC_MUTE, nextEnabled ? 0 : 1, options);
    if (nextEnabled) {
      await sendMute();
    }
    await this.sendCommand(COMMAND_ID.SET_DUPLEX_ENABLED, nextEnabled ? 1 : 0, options);
    if (!nextEnabled) {
      await sendMute();
    }
    this.snapshot.settings = this.settingsStore.update(customSettingUpdate({
      duplexMicEnabled: nextEnabled,
      micMuted: !nextEnabled
    }));
    if (nextEnabled) {
      await this.updateMicKeepaliveEngine(Boolean(this.snapshot.status?.controllerConnected));
    } else {
      await this.micKeepaliveEngine.stop();
    }
    await this.readAudioStatus();
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async setLightbarColor(color: string, brightnessPercent: number): Promise<BridgeSnapshot> {
    const parsed = parseHexColor(color);
    const brightness = Math.max(0, Math.min(100, Math.round(brightnessPercent)));
    const nextSettings = {
      ...this.settingsStore.get(),
      lightbarColor: parsed.hex,
      lightbarBrightnessPercent: brightness
    };
    const effectiveBrightness = this.effectiveLightbarBrightness(nextSettings);
    const ack = await this.sendCommand(COMMAND_ID.SET_LIGHTBAR_COLOR, effectiveBrightness, {
      expectSettingsRevisionChange: true,
      extraPayload: [parsed.red, parsed.green, parsed.blue]
    });
    if (ack.resultCode === ACK_RESULT.OK) {
      this.snapshot.settings = this.settingsStore.update(customSettingUpdate({
        lightbarColor: parsed.hex,
        lightbarBrightnessPercent: brightness
      }));
      if (this.snapshot.status) {
        this.snapshot.status.lightbarColor = {
          red: parsed.red,
          green: parsed.green,
          blue: parsed.blue,
          brightnessPercent: effectiveBrightness
        };
      }
      this.emitSnapshot();
    }
    return this.getSnapshot();
  }

  async setLightbarOverrideEnabled(enabled: boolean): Promise<BridgeSnapshot> {
    const ack = await this.sendCommand(COMMAND_ID.SET_LIGHTBAR_OVERRIDE, enabled ? 1 : 0, {
      expectSettingsRevisionChange: true
    });
    if (ack.resultCode === ACK_RESULT.OK) {
      this.snapshot.settings = this.settingsStore.update(customSettingUpdate({ lightbarOverrideEnabled: enabled }));
      if (this.snapshot.status) {
        this.snapshot.status.lightbarOverrideEnabled = enabled;
      }
      this.emitSnapshot();
    }
    return this.getSnapshot();
  }

  async setLightbarEnabled(enabled: boolean): Promise<BridgeSnapshot> {
    this.snapshot.settings = this.settingsStore.update(customSettingUpdate({ lightbarEnabled: enabled }));
    if (this.snapshot.state === 'connected') {
      await this.applyLightbarSettings(this.snapshot.settings, true, false);
      await this.applyLightbarBatteryMode(this.snapshot.settings, true);
    }
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async setMuteButtonAction(
    mode: MuteButtonMode,
    usage: number,
    modifiers: number,
    behavior: MuteKeyboardBehavior,
    chordStarterEnabled = false
  ): Promise<BridgeSnapshot> {
    const keyUsage = Math.max(1, Math.min(0x73, Math.round(usage)));
    const keyModifiers = Math.max(0, Math.min(MUTE_KEYBOARD_MODIFIER_MASK, Math.round(modifiers)));
    const keyChordStarterEnabled = mode === 'keyboard' && chordStarterEnabled;
    const keyOptions = encodeMuteKeyboardOptions(keyModifiers, behavior, keyChordStarterEnabled);
    const ack = await this.sendCommand(COMMAND_ID.SET_MUTE_BUTTON_ACTION, muteButtonModeValue(mode), {
      expectSettingsRevisionChange: true,
      extraPayload: [keyUsage, keyOptions]
    });
    if (ack.resultCode === ACK_RESULT.OK) {
      this.snapshot.settings = this.settingsStore.update(customSettingUpdate({
        muteButtonMode: mode,
        muteKeyboardUsage: keyUsage,
        muteKeyboardModifiers: keyModifiers,
        muteKeyboardBehavior: behavior,
        muteKeyboardChordStarterEnabled: keyChordStarterEnabled
      }));
      if (this.snapshot.status) {
        this.snapshot.status.muteButtonMode = mode;
        this.snapshot.status.muteKeyboardUsage = keyUsage;
        this.snapshot.status.muteKeyboardModifiers = keyModifiers;
        this.snapshot.status.muteKeyboardBehavior = behavior;
        this.snapshot.status.muteKeyboardChordStarterEnabled = keyChordStarterEnabled;
      }
      this.emitSnapshot();
    }
    return this.getSnapshot();
  }

  async setLedEnabled(enabled: boolean): Promise<BridgeSnapshot> {
    await this.sendSettingCommand(COMMAND_ID.SET_LED_ENABLED, enabled ? 1 : 0, { ledEnabled: enabled });
    return this.getSnapshot();
  }

  async setPlayerLedEnabled(enabled: boolean): Promise<BridgeSnapshot> {
    await this.sendSettingCommand(COMMAND_ID.SET_PLAYER_LED_ENABLED, enabled ? 1 : 0, {
      playerLedEnabled: enabled
    });
    return this.getSnapshot();
  }

  async setRadialDeadzones(leftPercent: number, rightPercent: number): Promise<BridgeSnapshot> {
    const [leftStickRadialDeadzonePercent, rightStickRadialDeadzonePercent] = buildRadialDeadzonePayload(
      leftPercent,
      rightPercent
    );
    await this.sendSettingCommand(
      COMMAND_ID.SET_RADIAL_DEADZONES,
      0,
      customSettingUpdate({
        leftStickRadialDeadzonePercent,
        rightStickRadialDeadzonePercent
      }),
      [leftStickRadialDeadzonePercent, rightStickRadialDeadzonePercent]
    );
    return this.getSnapshot();
  }

  async setAudioInterleave(
    maxConsecutiveAudioSends: number,
    stateMaxAgeUs: number
  ): Promise<BridgeSnapshot> {
    const clamped = clampAudioInterleaveValues(maxConsecutiveAudioSends, stateMaxAgeUs);
    await this.sendSettingCommand(
      COMMAND_ID.SET_AUDIO_INTERLEAVE,
      clamped.maxConsecutiveAudioSends,
      {
        audioInterleaveMaxConsecutiveAudioSends: clamped.maxConsecutiveAudioSends,
        audioInterleaveStateMaxAgeUs: clamped.stateMaxAgeUs
      },
      [clamped.stateMaxAgeUs & 0xff, (clamped.stateMaxAgeUs >> 8) & 0xff]
    );
    return this.getSnapshot();
  }

  async setLightbarRestoreEnabled(enabled: boolean): Promise<BridgeSnapshot> {
    await this.sendSettingCommand(COMMAND_ID.SET_LIGHTBAR_RESTORE_ENABLED, enabled ? 1 : 0, {
      lightbarRestoreEnabled: enabled
    });
    return this.getSnapshot();
  }

  async setLightbarBatteryMode(mode: LightbarBatteryMode): Promise<BridgeSnapshot> {
    const nextSettings = { ...this.settingsStore.get(), lightbarBatteryMode: mode };
    await this.sendSettingCommand(
      COMMAND_ID.SET_LIGHTBAR_BATTERY_MODE,
      this.effectiveLightbarBatteryMode(nextSettings),
      { lightbarBatteryMode: mode }
    );
    return this.getSnapshot();
  }

  async setIdleDisconnectEnabled(enabled: boolean): Promise<BridgeSnapshot> {
    await this.sendSettingCommand(COMMAND_ID.SET_IDLE_DISCONNECT_ENABLED, enabled ? 1 : 0, {
      idleDisconnectEnabled: enabled
    });
    return this.getSnapshot();
  }

  private async dispatchInputShortcutAction(event: InputShortcutEvent): Promise<void> {
    if (event.kind === 'chord-function') {
      await this.dispatchChordFunctionSlot(event.slot);
      return;
    }
    await this.dispatchShortcutAction(event.event);
  }

  private async dispatchShortcutAction(event: ShortcutEvent): Promise<void> {
    await this.shortcutActionHandlers[event]();
  }

  private async dispatchChordFunctionSlot(slot: number): Promise<void> {
    const settings = this.settingsStore.get();
    const assignment = settings.chordAssignments[slot];
    if (!assignment) {
      return;
    }
    const func = settings.chordFunctions.find((candidate) => candidate.id === assignment.functionId);
    if (!func) {
      return;
    }
    await this.executeChordFunction(func);
  }

  private async executeChordFunction(func: ChordFunction): Promise<void> {
    switch (func.type) {
      case 'keyboard': {
        const codes = func.keys.map(virtualKeyCodeFor).filter((code): code is number => code !== null);
        if (codes.length !== func.keys.length || codes.length === 0) {
          this.appendAudioDebugLines([`[Chords] keyboard function id=${func.id} has unmapped keys: ${func.keys.join('+')}`]);
          return;
        }
        await this.typeChordKeys(func.id, codes);
        return;
      }
      case 'media':
        await this.typeChordKeys(func.id, [MEDIA_ACTION_KEY_CODES[func.action]]);
        return;
      case 'controller-setting':
        await this.executeChordControllerSettingAction(func.action, func.stepPercent);
        return;
    }
  }

  /** Types through the resident keyboard helper; a key press that could not be sent is logged, never thrown. */
  private async typeChordKeys(functionId: string, codes: number[]): Promise<void> {
    try {
      await this.keyboardInput.tap(codes);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.appendAudioDebugLines([`[Chords] function id=${functionId} not sent: ${message}`]);
    }
  }

  private async executeChordControllerSettingAction(
    action: Extract<ChordFunction, { type: 'controller-setting' }>['action'],
    stepPercent: number
  ): Promise<void> {
    const settings = this.settingsStore.get();
    const step = normalizeChordControllerSettingStepPercent(stepPercent);
    switch (action) {
      case 'toggle-audio-haptics':
        await this.setAudioReactiveHapticsConfig({ enabled: !settings.audioReactiveHapticsEnabled });
        return;
      case 'toggle-lightbar-override':
        await this.setLightbarOverrideEnabled(!settings.lightbarOverrideEnabled);
        return;
      case 'toggle-mic-mute':
        if (!settings.duplexMicEnabled) {
          return;
        }
        await this.setMicMute(!settings.micMuted);
        this.emitMicMuteToast(this.settingsStore.get().micMuted);
        return;
      case 'sleep-controller':
        await this.sleepController();
        return;
      case 'show-battery':
        this.emitBatteryLevelToast();
        return;
      case 'persona-dualsense':
        await this.setHostPersonaMode('dualsense');
        return;
      case 'persona-dualsense-edge':
        await this.setHostPersonaMode('dualsense-edge');
        return;
      case 'persona-ds4':
        await this.setHostPersonaMode('ds4');
        return;
      case 'persona-xbox':
        await this.setHostPersonaMode('xbox');
        return;
      case 'speaker-down':
        await this.stepSpeakerVolume(-step);
        return;
      case 'speaker-up':
        await this.stepSpeakerVolume(step);
        return;
      case 'mic-down':
        await this.stepMicVolume(-step);
        return;
      case 'mic-up':
        await this.stepMicVolume(step);
        return;
      case 'haptics-down':
        await this.stepHapticsGain(-step);
        return;
      case 'haptics-up':
        await this.stepHapticsGain(step);
        return;
      case 'rumble-down':
        await this.stepClassicRumbleGain(-step);
        return;
      case 'rumble-up':
        await this.stepClassicRumbleGain(step);
        return;
      case 'triggers-down':
        await this.stepTriggerEffectIntensity(-step);
        return;
      case 'triggers-up':
        await this.stepTriggerEffectIntensity(step);
        return;
      case 'lighting-down':
        await this.stepLightbarBrightness(-step);
        return;
      case 'lighting-up':
        await this.stepLightbarBrightness(step);
        return;
    }
  }

  private clampChordPercent(value: number, max: number): number {
    return Math.max(0, Math.min(max, Math.round(value)));
  }

  private async stepSpeakerVolume(deltaPercent: number): Promise<void> {
    const settings = this.settingsStore.get();
    if (!settings.speakerEnabled) {
      return;
    }
    const nextValue = this.clampChordPercent(settings.speakerVolumePercent + deltaPercent, 100);
    if (nextValue !== settings.speakerVolumePercent) {
      await this.setSpeakerVolume(nextValue);
    }
  }

  private async stepMicVolume(deltaPercent: number): Promise<void> {
    const settings = this.settingsStore.get();
    if (!settings.duplexMicEnabled) {
      return;
    }
    const nextValue = this.clampChordPercent(settings.micVolumePercent + deltaPercent, 100);
    if (nextValue !== settings.micVolumePercent) {
      await this.setMicVolume(nextValue);
    }
  }

  private async stepHapticsGain(deltaPercent: number): Promise<void> {
    const settings = this.settingsStore.get();
    if (!settings.hapticsEnabled) {
      return;
    }
    const nextValue = this.clampChordPercent(settings.hapticsGainPercent + deltaPercent, this.feedbackGainMax(settings));
    if (nextValue !== settings.hapticsGainPercent) {
      await this.setHapticsGain(nextValue);
    }
  }

  private async stepClassicRumbleGain(deltaPercent: number): Promise<void> {
    const settings = this.settingsStore.get();
    if (!settings.classicRumbleEnabled) {
      return;
    }
    const nextValue = this.clampChordPercent(settings.classicRumbleGainPercent + deltaPercent, this.feedbackGainMax(settings));
    if (nextValue !== settings.classicRumbleGainPercent) {
      await this.setClassicRumbleGain(nextValue);
    }
  }

  private async stepTriggerEffectIntensity(deltaPercent: number): Promise<void> {
    const settings = this.settingsStore.get();
    if (!settings.adaptiveTriggersEnabled) {
      return;
    }
    const nextValue = this.clampChordPercent(settings.triggerEffectIntensityPercent + deltaPercent, 100);
    if (nextValue !== settings.triggerEffectIntensityPercent) {
      await this.setTriggerEffectIntensity(nextValue);
    }
  }

  private async stepLightbarBrightness(deltaPercent: number): Promise<void> {
    const settings = this.settingsStore.get();
    if (!settings.lightbarEnabled) {
      return;
    }
    const nextValue = this.clampChordPercent(settings.lightbarBrightnessPercent + deltaPercent, 100);
    if (nextValue !== settings.lightbarBrightnessPercent) {
      await this.setLightbarColor(settings.lightbarColor, nextValue);
    }
  }

  /** Asked for with a chord, so it shows whatever the notification settings say. */
  private emitBatteryLevelToast(): void {
    const status = this.snapshot.status;
    if (!status?.controllerConnected) {
      return;
    }
    this.emit('toast', {
      title: 'DS5 Bridge',
      body: status.batteryPercent === null
        ? 'Controller battery level is not available yet'
        : `Controller battery: ${controllerBatteryText(status.batteryPercent, status.rawPowerState)}`
    } satisfies BridgeToast);
  }

  private async applyControllerVolumeShortcut(deltaPercent: number): Promise<void> {
    const settings = this.settingsStore.get();
    if (!settings.speakerVolumeShortcutEnabled || !settings.speakerEnabled) {
      return;
    }

    const nextVolume = Math.max(0, Math.min(100, settings.speakerVolumePercent + deltaPercent));
    if (nextVolume === settings.speakerVolumePercent) {
      return;
    }

    await this.setSpeakerVolume(nextVolume);
  }

  private async applySleepShortcut(): Promise<void> {
    if (!this.settingsStore.get().sleepKeybindEnabled) {
      return;
    }
    await this.sleepController();
  }

  private async applyControllerMicMuteEvent(micMuted: boolean): Promise<void> {
    const settings = this.settingsStore.get();
    if (!settings.duplexMicEnabled || settings.muteButtonMode !== 'normal') {
      return;
    }
    this.snapshot.settings = this.settingsStore.update(customSettingUpdate({ micMuted }));
    if (this.snapshot.status) {
      this.snapshot.status.micMuted = micMuted;
    }
    this.emitSnapshot();
    this.emitMicMuteToast(micMuted);
    void this.updateMicKeepaliveEngine(Boolean(this.snapshot.status?.controllerConnected));
  }

  async setIdleDisconnectTimeoutMinutes(minutes: number): Promise<BridgeSnapshot> {
    const value = normalizeIdleDisconnectTimeoutMinutes(minutes);
    await this.sendSettingCommand(COMMAND_ID.SET_IDLE_DISCONNECT_TIMEOUT, value, {
      idleDisconnectTimeoutMinutes: value
    });
    return this.getSnapshot();
  }

  async setUsbSuspendDisconnectEnabled(enabled: boolean): Promise<BridgeSnapshot> {
    await this.sendSettingCommand(COMMAND_ID.SET_USB_SUSPEND_DISCONNECT_ENABLED, enabled ? 1 : 0, {
      usbSuspendDisconnectEnabled: enabled
    });
    if (this.snapshot.status) {
      this.snapshot.status.usbSuspendDisconnectEnabled = enabled;
      this.emitSnapshot();
    }
    return this.getSnapshot();
  }

  async setDockPowerOffEnabled(enabled: boolean): Promise<BridgeSnapshot> {
    await this.sendSettingCommand(COMMAND_ID.SET_DOCK_POWER_OFF_ENABLED, enabled ? 1 : 0, {
      dockPowerOffEnabled: enabled
    });
    return this.getSnapshot();
  }

  async setWakeOnConnectEnabled(enabled: boolean): Promise<BridgeSnapshot> {
    await this.sendSettingCommand(COMMAND_ID.SET_WAKE_ON_CONNECT, enabled ? 1 : 0, {
      wakeOnConnectEnabled: enabled
    });
    if (this.snapshot.status) {
      this.snapshot.status.wakeOnConnectEnabled = enabled;
      this.emitSnapshot();
    }
    return this.getSnapshot();
  }

  async setSleepKeybindEnabled(enabled: boolean): Promise<BridgeSnapshot> {
    await this.sendSettingCommand(COMMAND_ID.SET_SLEEP_KEYBIND_ENABLED, enabled ? 1 : 0, {
      sleepKeybindEnabled: enabled
    });
    if (this.snapshot.status) {
      this.snapshot.status.sleepKeybindEnabled = enabled;
      this.emitSnapshot();
    }
    return this.getSnapshot();
  }

  async setSpeakerVolumeShortcutEnabled(enabled: boolean): Promise<BridgeSnapshot> {
    await this.sendSettingCommand(COMMAND_ID.SET_SPEAKER_VOLUME_SHORTCUT_ENABLED, enabled ? 1 : 0, {
      speakerVolumeShortcutEnabled: enabled
    });
    return this.getSnapshot();
  }

  async setControllerPowerSavingEnabled(enabled: boolean): Promise<BridgeSnapshot> {
    this.snapshot.settings = this.settingsStore.update({ controllerPowerSavingEnabled: enabled });
    if (this.snapshot.state === 'connected') {
      const wasActive = this.controllerPowerSavingActive;
      this.controllerPowerSavingActive = this.isControllerPowerSavingActive(this.snapshot.settings);
      if (wasActive !== this.controllerPowerSavingActive) {
        await this.applyControllerPowerSavingSensitiveSettings(this.snapshot.settings, true);
      }
    }
    this.emitSnapshot();
    return this.getSnapshot();
  }

  setUiScalePercent(value: UiScalePercent): BridgeSnapshot {
    this.snapshot.settings = this.settingsStore.update({
      uiScalePercent: normalizeUiScalePercent(value)
    });
    this.emitSnapshot();
    return this.getSnapshot();
  }

  setUiTextScalePercent(value: UiTextScalePercent): BridgeSnapshot {
    this.snapshot.settings = this.settingsStore.update({
      uiTextScalePercent: normalizeUiTextScalePercent(value)
    });
    this.emitSnapshot();
    return this.getSnapshot();
  }

  setUiLocale(value: UiLocalePreference): BridgeSnapshot {
    this.snapshot.settings = this.settingsStore.update({
      uiLocale: normalizeUiLocalePreference(value)
    });
    this.emitSnapshot();
    return this.getSnapshot();
  }

  setUiThemePreset(value: UiThemePreset): BridgeSnapshot {
    this.snapshot.settings = this.settingsStore.update({
      uiThemePreset: normalizeUiThemePreset(value)
    });
    this.emitSnapshot();
    return this.getSnapshot();
  }

  setLaunchAtStartupEnabled(enabled: boolean): BridgeSnapshot {
    this.snapshot.settings = this.settingsStore.update({
      launchAtStartupEnabled: enabled
    });
    this.emitSnapshot();
    return this.getSnapshot();
  }

  setStartHiddenEnabled(enabled: boolean): BridgeSnapshot {
    this.snapshot.settings = this.settingsStore.update({
      startHiddenEnabled: enabled
    });
    this.emitSnapshot();
    return this.getSnapshot();
  }

  setShowBatteryPercentTrayIcon(enabled: boolean): BridgeSnapshot {
    this.snapshot.settings = this.settingsStore.update({
      showBatteryPercentTrayIcon: enabled
    });
    this.emitSnapshot();
    return this.getSnapshot();
  }

  setCloseButtonQuits(enabled: boolean): BridgeSnapshot {
    this.snapshot.settings = this.settingsStore.update({
      closeButtonQuits: enabled
    });
    this.emitSnapshot();
    return this.getSnapshot();
  }

  /** Records that the one-time Kitsune Input offer was shown; there is no way to clear it. */
  markKitsuneInputLaunchOfferShown(): BridgeSnapshot {
    this.snapshot.settings = this.settingsStore.update({
      kitsuneInputLaunchOfferShown: true
    });
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async setPollingRateMode(mode: PollingRateMode): Promise<BridgeSnapshot> {
    const normalizedMode = normalizePollingRateMode(mode);
    await this.sendSettingCommand(
      COMMAND_ID.SET_POLLING_RATE_MODE,
      pollingRateModeValue(normalizedMode),
      { pollingRateMode: normalizedMode }
    );
    return this.getSnapshot();
  }

  async sleepController(): Promise<BridgeSnapshot> {
    await this.sendCommand(COMMAND_ID.SLEEP_CONTROLLER, 0, {
      throwOnCommandError: false
    });
    return this.getSnapshot();
  }

  async requestControllerScan(): Promise<BridgeSnapshot> {
    await this.sendCommand(COMMAND_ID.REQUEST_CONTROLLER_SCAN, 0);
    return this.getSnapshot();
  }

  async forgetControllerPairings(): Promise<BridgeSnapshot> {
    await this.sendCommand(COMMAND_ID.FORGET_CONTROLLER_PAIRINGS, 0);
    return this.getSnapshot();
  }

  async forgetControllerPairing(bluetoothAddress: string): Promise<BridgeSnapshot> {
    await this.sendCommand(COMMAND_ID.FORGET_CONTROLLER_PAIRING, 0, {
      extraPayload: bluetoothAddressPayload(bluetoothAddress)
    });
    return this.getSnapshot();
  }

  // UF2 mode from the app needs this computer's enrolled key and a face-button
  // sequence entered on the controller; see the coordinator for the flow.
  async mountPicoBootloader(): Promise<void> {
    this.bootloaderConfirmationCancelled = false;
    const readFeatureReport = async (reportId: number, length: number): Promise<number[]> => {
      await this.ensureCompanionDevice({ allowProtocolMismatch: true });
      if (!this.device) {
        throw new Error('No companion bridge is connected.');
      }
      return this.device.getFeatureReport(reportId, length);
    };
    const coordinator = new PicoBootloaderAuthorizationCoordinator({
      store: this.bootloaderAuthorizationStore,
      // Every firmware answers the ACK report, so its header gives the
      // protocol even when the status report is incompatible.
      firmwareProtocolVersion: async () => readReportProtocolVersion(
        await readFeatureReport(REPORT_ID.ACK, REPORT_LENGTH),
        REPORT_ID.ACK
      ),
      readFeatureReport: (reportId, length) => readFeatureReport(reportId, length),
      sendCommand: (commandId, value, options = {}) => this.sendCommand(commandId, value, {
        ...options,
        allowProtocolMismatch: true
      }),
      showConfirmation: (presentation) => {
        this.bootloaderConfirmation = presentation;
        this.emitSnapshot();
      },
      hideConfirmation: () => {
        this.bootloaderConfirmation = null;
        this.emitSnapshot();
      },
      confirmationCancelled: () => this.bootloaderConfirmationCancelled,
      delay: (milliseconds) => new Promise<void>((resolve) => {
        setTimeout(resolve, milliseconds);
      }),
      now: () => Date.now()
    });
    await coordinator.enter();
  }

  cancelBootloaderConfirmation(): BridgeSnapshot {
    this.bootloaderConfirmationCancelled = true;
    return this.getSnapshot();
  }

  getWakeOnLan(): Promise<WakeOnLanMetadata> {
    return this.wakeOnLan.get();
  }

  getWakeOnLanTargets(refresh = false): Promise<WakeOnLanTarget[]> {
    return this.wakeOnLan.listTargets(refresh);
  }

  /** Read-only Windows checks for the adapter being set up; never needs the bridge. */
  getWakeOnLanReadiness(targetMac: unknown, refresh = false): Promise<WakeOnLanReadiness> {
    return this.wakeOnLanReadiness.get(targetMac, refresh);
  }

  configureWakeOnLan(input: WakeOnLanConfigurationInput): Promise<WakeOnLanMetadata> {
    return this.wakeOnLan.configure(input);
  }

  setWakeOnLanEnabled(enabled: boolean): Promise<WakeOnLanMetadata> {
    return this.wakeOnLan.setEnabled(enabled);
  }

  forgetWakeOnLan(): Promise<WakeOnLanMetadata> {
    return this.wakeOnLan.forget();
  }

  cancelWakeOnLan(): Promise<void> {
    return this.wakeOnLan.cancel();
  }

  private wakeOnLanSession(): WakeOnLanBridgeSession | null {
    const bridgeId = this.snapshot.diagnostics.deviceIdentity?.bridgeId;
    if (!this.device || this.snapshot.state !== 'connected' || !bridgeId) {
      return null;
    }
    return {
      bridgeId,
      protocolVersion: this.snapshot.diagnostics.protocolVersion,
      controllerConnected: Boolean(this.snapshot.status?.controllerConnected)
    };
  }

  private readWakeOnLanStatus(): Promise<number[]> {
    return this.enqueueCommand(async () => {
      if (!this.device) {
        throw new Error('No companion bridge is connected.');
      }
      return this.device.getFeatureReport(REPORT_ID.WAKE_ON_LAN, REPORT_LENGTH);
    });
  }

  private async sendWakeOnLanCommand(operation: number, payload: Uint8Array): Promise<void> {
    const ack = await this.sendCommand(COMMAND_ID.WAKE_ON_LAN, operation, {
      extraPayload: payload,
      deferredAckTimeoutMs: WAKE_ON_LAN_ACK_TIMEOUT_MS,
      throwOnCommandError: false
    });
    if (ack.resultCode !== ACK_RESULT.OK) {
      throw wakeOnLanAckError(ack.resultCode);
    }
  }

  async setNotifyControllerConnection(enabled: boolean): Promise<BridgeSnapshot> {
    this.snapshot.settings = this.settingsStore.update({ notifyControllerConnection: enabled });
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async setNotifyLowBattery(enabled: boolean): Promise<BridgeSnapshot> {
    this.snapshot.settings = this.settingsStore.update({ notifyLowBattery: enabled });
    this.lowBatteryToastActive = false;
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async setNotifyPersonaChange(enabled: boolean): Promise<BridgeSnapshot> {
    this.snapshot.settings = this.settingsStore.update({ notifyPersonaChange: enabled });
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async setNotifyMicMute(enabled: boolean): Promise<BridgeSnapshot> {
    this.snapshot.settings = this.settingsStore.update({ notifyMicMute: enabled });
    this.emitSnapshot();
    return this.getSnapshot();
  }

  /** For a mute change made on the controller, by its button or a chord. */
  private emitMicMuteToast(micMuted: boolean): void {
    if (!this.settingsStore.get().notifyMicMute) {
      return;
    }
    this.emit('toast', {
      title: 'DS5 Bridge',
      body: micMuted ? 'Controller mic muted' : 'Controller mic unmuted'
    } satisfies BridgeToast);
  }

  async testNotification(): Promise<BridgeSnapshot> {
    this.emit('toast', {
      title: 'DS5 Bridge',
      body: 'Notifications are working.'
    } satisfies BridgeToast);
    return this.getSnapshot();
  }

  async testHaptics(): Promise<BridgeSnapshot> {
    if (this.hapticsTestInFlight) {
      return this.hapticsTestInFlight;
    }
    const test = this.runHapticsTest().finally(() => {
      this.hapticsTestInFlight = null;
    });
    this.hapticsTestInFlight = test;
    return test;
  }

  // Failures reject with guidance the app shows next to the test button.
  private async runHapticsTest(): Promise<BridgeSnapshot> {
    const transition = this.hostPersonaTransitionSnapshot();
    if (transition) {
      this.appendAudioDebugLines([`[HostBridge] test haptics skipped: switching to ${transition.to}`]);
      throw new Error(TEST_HAPTICS_SWITCHING_MESSAGE);
    }

    const settings = this.settingsStore.get();
    const hostPersonaMode = this.currentHostPersonaMode();
    // System Audio Haptics writes the same bridge frames, so pause it while
    // the pattern plays rather than interleave the two.
    this.hapticsTestActive = true;
    try {
      await this.systemAudioHapticsEngine.stop();
      await this.playHapticsTestWhenEndpointReady(settings.hapticsGainPercent, hostPersonaMode);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.appendAudioDebugLines([
        `[HostBridge] test haptics failed persona=${hostPersonaMode} error=${message}`
      ]);
      throw new Error(
        this.isBridgeEndpointDisabledError(error)
          ? TEST_HAPTICS_ENDPOINT_DISABLED_MESSAGE
          : this.isBridgeRenderEndpointUnavailableError(error)
            ? TEST_HAPTICS_ENDPOINT_UNAVAILABLE_MESSAGE
            : TEST_HAPTICS_FAILED_MESSAGE,
        { cause: error }
      );
    } finally {
      this.hapticsTestActive = false;
      try {
        await this.updateSystemAudioHapticsEngine();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.appendAudioDebugLines([`[SystemHaptics] resume after test haptics failed: ${message}`]);
      }
    }
    return this.getSnapshot();
  }

  // Right after a persona switch the bridge's audio endpoint can appear a
  // moment after its HID interface, so a missing endpoint gets a short wait.
  private async playHapticsTestWhenEndpointReady(
    gainPercent: number,
    hostPersonaMode: HostPersonaMode
  ): Promise<void> {
    const deadline = Date.now() + TEST_HAPTICS_ENDPOINT_WAIT_MS;
    for (;;) {
      try {
        await playBridgeHapticsTestPattern(gainPercent, hostPersonaMode);
        return;
      } catch (error) {
        if (!this.isBridgeRenderEndpointUnavailableError(error) || Date.now() >= deadline) {
          throw error;
        }
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, TEST_HAPTICS_ENDPOINT_RETRY_MS);
      });
    }
  }

  async testSpeaker(): Promise<BridgeSnapshot> {
    const settings = this.settingsStore.get();
    await playBridgeSpeakerTestTone(settings.speakerVolumePercent, this.currentHostPersonaMode());
    return this.getSnapshot();
  }

  async testClassicRumble(): Promise<BridgeSnapshot> {
    await this.sendCommand(COMMAND_ID.TEST_CLASSIC_RUMBLE, 0, { throwOnCommandError: false });
    return this.getSnapshot();
  }

  async testAdaptiveTriggers(
    mode = this.settingsStore.get().triggerTestMode,
    target: TriggerTestTarget = 'both'
  ): Promise<BridgeSnapshot> {
    const value = triggerTestModeValue(mode) | (triggerTestTargetValue(target) << 8);
    await this.sendCommand(COMMAND_ID.TEST_ADAPTIVE_TRIGGERS, value, {
      throwOnCommandError: false
    });
    return this.getSnapshot();
  }

  async setHostPersonaMode(mode: HostPersonaMode): Promise<BridgeSnapshot> {
    const normalizedMode = normalizeHostPersonaMode(mode);
    const previousMode = this.snapshot.status?.hostPersonaMode ?? this.snapshot.settings.hostPersonaMode;
    const shouldRestoreDefaultRender = previousMode !== normalizedMode
      ? await this.defaultRenderIsBridgeEndpoint()
      : false;
    const ack = await this.sendCommand(COMMAND_ID.SET_HOST_PERSONA, hostPersonaModeValue(normalizedMode), {
      expectSettingsRevisionChange: true
    });
    if (ack.resultCode === ACK_RESULT.OK) {
      this.snapshot.settings = this.settingsStore.update({ hostPersonaMode: normalizedMode });
      if (previousMode !== normalizedMode) {
        if (shouldRestoreDefaultRender) {
          this.queueHostPersonaDefaultRenderRestore(normalizedMode);
        } else {
          this.hostPersonaDefaultRenderRestore = null;
        }
        this.beginHostPersonaTransition(normalizedMode, previousMode);
        this.resetSystemAudioHapticsRecovery();
        void this.systemAudioHapticsEngine.stop().catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          this.appendAudioDebugLines([`[SystemHaptics] persona switch stop failed: ${message}`]);
        });
        this.applyHostPersonaTransitionSnapshot(this.snapshot.diagnostics.rawDevices);
      }
      this.emitSnapshot();
    }
    return this.getSnapshot();
  }

  async previewAdaptiveTriggerEffect(effect: AdaptiveTriggerPreviewEffect): Promise<BridgeSnapshot> {
    const normalized = normalizeAdaptiveTriggerPreviewEffect(effect);
    const value = triggerTestModeValue(normalized.mode) | (triggerTestTargetValue(normalized.target) << 8);
    await this.sendCommand(COMMAND_ID.PREVIEW_ADAPTIVE_TRIGGER_EFFECT, value, {
      extraPayload: [normalized.startPercent, normalized.wallPercent, normalized.forcePercent],
      throwOnCommandError: false
    });
    return this.getSnapshot();
  }

  async applyAdaptiveTriggerEffect(effect: AdaptiveTriggerPreviewEffect): Promise<BridgeSnapshot> {
    const normalized = normalizeAdaptiveTriggerPreviewEffect(effect);
    const value = triggerTestModeValue(normalized.mode) | (triggerTestTargetValue(normalized.target) << 8);
    await this.sendCommand(COMMAND_ID.APPLY_ADAPTIVE_TRIGGER_EFFECT, value, {
      extraPayload: [normalized.startPercent, normalized.wallPercent, normalized.forcePercent],
      throwOnCommandError: false
    });
    return this.getSnapshot();
  }

  async resetAdaptiveTriggers(): Promise<BridgeSnapshot> {
    await this.sendCommand(COMMAND_ID.RESET_ADAPTIVE_TRIGGERS, 0, { throwOnCommandError: false });
    return this.getSnapshot();
  }

  async restoreDefaults(): Promise<BridgeSnapshot> {
    const ack = await this.sendCommand(COMMAND_ID.RESTORE_DEFAULTS, 0, { expectSettingsRevisionChange: true });
    if (ack.resultCode === ACK_RESULT.OK) {
      this.snapshot.settings = this.settingsStore.restoreDefaults();
      await this.updateSystemAudioHapticsEngine();
      this.emitSnapshot();
    }
    return this.getSnapshot();
  }

  async applyPreset(presetId: BridgePresetId): Promise<BridgeSnapshot> {
    const normalizedPresetId = normalizeBridgePresetId(presetId);
    this.snapshot.settings = this.settingsStore.applyPreset(
      normalizedPresetId,
      normalizedPresetId === 'custom' ? undefined : PRESET_SETTINGS[normalizedPresetId]
    );
    if (this.snapshot.state === 'connected') {
      await this.applyCurrentSettings(this.snapshot.settings, false);
    }
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async selectControllerProfile(
    profileId: string,
    options: { recordBinding?: boolean } = {}
  ): Promise<BridgeSnapshot> {
    this.snapshot.settings = this.settingsStore.selectControllerProfile(profileId);
    if (options.recordBinding !== false && this.connectedControllerMac) {
      const selectedProfileId = this.snapshot.settings.selectedControllerProfileId;
      this.snapshot.settings = this.settingsStore.update({
        controllerBindings: {
          ...this.snapshot.settings.controllerBindings,
          [this.connectedControllerMac]: selectedProfileId
        }
      });
      this.bindingAppliedForMac = this.connectedControllerMac;
    }
    if (this.snapshot.state === 'connected') {
      await this.applyCurrentSettings(this.snapshot.settings, false);
    }
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async saveControllerProfile(name?: string): Promise<BridgeSnapshot> {
    this.snapshot.settings = this.settingsStore.saveControllerProfile(name);
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async updateControllerProfile(profileId: string): Promise<BridgeSnapshot> {
    this.snapshot.settings = this.settingsStore.updateControllerProfile(profileId);
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async renameControllerProfile(profileId: string, name: string): Promise<BridgeSnapshot> {
    this.snapshot.settings = this.settingsStore.renameControllerProfile(profileId, name);
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async deleteControllerProfile(profileId: string): Promise<BridgeSnapshot> {
    this.snapshot.settings = this.settingsStore.deleteControllerProfile(profileId);
    if (this.snapshot.state === 'connected') {
      await this.applyCurrentSettings(this.snapshot.settings, false);
    }
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async setButtonRemap(buttonId: RemapButtonId, targetId: RemapButtonId): Promise<BridgeSnapshot> {
    this.snapshot.settings = this.settingsStore.setButtonRemap(buttonId, targetId);
    if (this.snapshot.state === 'connected') {
      await this.applyButtonRemapping(this.snapshot.settings, true);
    }
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async selectButtonRemappingProfile(profileId: string): Promise<BridgeSnapshot> {
    this.snapshot.settings = this.settingsStore.selectButtonRemappingProfile(profileId);
    if (this.snapshot.state === 'connected') {
      await this.applyButtonRemapping(this.snapshot.settings, true);
    }
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async saveButtonRemappingProfile(name?: string): Promise<BridgeSnapshot> {
    this.snapshot.settings = this.settingsStore.saveButtonRemappingProfile(name);
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async updateButtonRemappingProfile(profileId: string): Promise<BridgeSnapshot> {
    this.snapshot.settings = this.settingsStore.updateButtonRemappingProfile(profileId);
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async renameButtonRemappingProfile(profileId: string, name: string): Promise<BridgeSnapshot> {
    this.snapshot.settings = this.settingsStore.renameButtonRemappingProfile(profileId, name);
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async deleteButtonRemappingProfile(profileId: string): Promise<BridgeSnapshot> {
    this.snapshot.settings = this.settingsStore.deleteButtonRemappingProfile(profileId);
    if (this.snapshot.state === 'connected') {
      await this.applyButtonRemapping(this.snapshot.settings, true);
    }
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async restoreButtonRemappingDefaults(): Promise<BridgeSnapshot> {
    this.snapshot.settings = this.settingsStore.restoreButtonRemappingDefaults();
    if (this.snapshot.state === 'connected') {
      await this.applyButtonRemapping(this.snapshot.settings, true);
    }
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async setEdgeProfileSwitchingBlocked(enabled: boolean): Promise<BridgeSnapshot> {
    const connected = this.snapshot.state === 'connected';
    if (connected && !enabled) {
      await this.applyChordBindings({
        ...this.snapshot.settings,
        edgeProfileSwitchingBlocked: false
      });
    }
    await this.sendSettingCommand(
      COMMAND_ID.SET_EDGE_PROFILE_SWITCHING_BLOCKED,
      enabled ? 1 : 0,
      { edgeProfileSwitchingBlocked: enabled }
    );
    if (connected) {
      await this.applyChordBindings(this.snapshot.settings);
    }
    return this.getSnapshot();
  }

  async setChordConfiguration(functions: ChordFunction[], assignments: ChordAssignment[]): Promise<BridgeSnapshot> {
    this.snapshot.settings = this.settingsStore.setChordConfiguration(functions, assignments);
    if (this.snapshot.state === 'connected') {
      await this.applyChordBindings(this.snapshot.settings);
    }
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async setChordFunctions(functions: ChordFunction[]): Promise<BridgeSnapshot> {
    this.snapshot.settings = this.settingsStore.setChordFunctions(functions);
    if (this.snapshot.state === 'connected') {
      await this.applyChordBindings(this.snapshot.settings);
    }
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async setChordAssignments(assignments: ChordAssignment[]): Promise<BridgeSnapshot> {
    this.snapshot.settings = this.settingsStore.setChordAssignments(assignments);
    if (this.snapshot.state === 'connected') {
      await this.applyChordBindings(this.snapshot.settings);
    }
    this.emitSnapshot();
    return this.getSnapshot();
  }

  private async applyButtonRemapping(
    settings: CompanionSettings,
    expectSettingsRevisionChange: boolean
  ): Promise<void> {
    await this.sendCommand(COMMAND_ID.SET_BUTTON_REMAP, 0, {
      expectSettingsRevisionChange,
      extraPayload: buildButtonRemapPayload(settings.buttonRemappingDraft)
    });
  }

  private async applyChordBindings(settings: CompanionSettings): Promise<void> {
    const activeAssignments = settings.chordAssignments.filter((assignment) => (
      isChordBindingAllowed(
        assignment.starter,
        assignment.button,
        settings.edgeProfileSwitchingBlocked
      )
    ));
    await this.sendCommand(COMMAND_ID.SET_CHORD_BINDINGS, activeAssignments.length, {
      throwOnCommandError: false,
      extraPayload: buildChordBindingsPayload(activeAssignments)
    });
  }

  private async sendSettingCommand(
    commandId: number,
    value: number,
    settingUpdate: Partial<CompanionSettings>,
    extraPayload?: ArrayLike<number>
  ): Promise<void> {
    const ack = await this.sendCommand(commandId, value, {
      expectSettingsRevisionChange: true,
      ...(extraPayload ? { extraPayload } : {})
    });
    if (ack.resultCode === ACK_RESULT.OK) {
      this.snapshot.settings = this.settingsStore.update(settingUpdate);
      this.emitSnapshot();
    }
  }

  private enqueueCommand<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.commandQueue.then(operation, operation);
    this.commandQueue = run.catch(() => undefined);
    return run;
  }

  private acceptCommandTransportLoss(
    commandId: number,
    sequence: number,
    previousSettingsRevision: number | null
  ): BridgeAckPayload {
    const ack = {
      commandId: commandId & 0xff,
      commandSequence: sequence,
      resultCode: ACK_RESULT.OK,
      detailCode: 0,
      settingsRevision: previousSettingsRevision ?? 0,
      uptimeSeconds: this.snapshot.diagnostics.uptimeSeconds ?? 0,
      protocolVersion: this.snapshot.diagnostics.protocolVersion ?? 'unknown'
    };
    this.snapshot.diagnostics.lastAck = ack;
    this.snapshot.diagnostics.lastError = null;
    this.emitSnapshot();
    this.closeDevice();
    return ack;
  }

  private async sendCommand(commandId: number, value: number, options: CommandOptions = {}) {
    return this.enqueueCommand(async () => {
      await this.ensureCompanionDevice(options.allowProtocolMismatch ? { allowProtocolMismatch: true } : undefined);
      if (!this.device) {
        throw new Error('No companion bridge is connected.');
      }

      const sequence = this.nextSequence();
      const protocolMinor = this.commandProtocolMinorFor(options);
      const previousSettingsRevision = this.snapshot.diagnostics.settingsRevision;
      try {
        const commandReport = protocolMinor === undefined
          ? buildCommandReport(commandId, sequence, value, options.extraPayload)
          : buildCommandReport(commandId, sequence, value, options.extraPayload, { protocolMinor });
        await this.device.sendFeatureReport(commandReport);
      } catch (error) {
        if (!options.allowAckTransportLoss || !isBridgeTransportError(error)) {
          throw error;
        }
        return this.acceptCommandTransportLoss(commandId, sequence, previousSettingsRevision);
      }
      let ack: BridgeAckPayload;
      try {
        const readAck = async () => {
          const rawAckReport = await this.device!.getFeatureReport(REPORT_ID.ACK, REPORT_LENGTH);
          return options.allowProtocolMismatch
            ? parseAckReport(rawAckReport, { allowProtocolMismatch: true })
            : parseAckReport(rawAckReport);
        };
        ack = await readAck();
        if (options.deferredAckTimeoutMs !== undefined) {
          const deadline = Date.now() + options.deferredAckTimeoutMs;
          while (
            (ack.commandId !== (commandId & 0xff) || ack.commandSequence !== sequence)
            && Date.now() < deadline
            && this.device
          ) {
            await new Promise<void>((resolve) => { setTimeout(resolve, DEFERRED_ACK_POLL_MS); });
            ack = await readAck();
          }
        }
      } catch (error) {
        if (!options.allowAckTransportLoss || !isBridgeTransportError(error)) {
          throw error;
        }
        return this.acceptCommandTransportLoss(commandId, sequence, previousSettingsRevision);
      }
      this.snapshot.diagnostics.lastAck = ack;
      if (ack.commandId !== (commandId & 0xff) || ack.commandSequence !== sequence) {
        const message = `Stale companion ACK: expected command 0x${(commandId & 0xff).toString(16).padStart(2, '0')} sequence ${sequence}, received command 0x${ack.commandId.toString(16).padStart(2, '0')} sequence ${ack.commandSequence}.`;
        this.snapshot.diagnostics.lastError = message;
        this.emitSnapshot();
        throw new Error(message);
      }
      this.snapshot.diagnostics.settingsRevision = ack.settingsRevision;
      this.snapshot.diagnostics.lastError = ack.resultCode === ACK_RESULT.OK ? null : ackUserMessage(ack.resultCode);
      this.emitSnapshot();

      if (ack.resultCode !== ACK_RESULT.OK) {
        if (options.throwOnCommandError === false) {
          return ack;
        }
        throw new Error(ackUserMessage(ack.resultCode));
      }
      if (
        options.expectSettingsRevisionChange
        && previousSettingsRevision !== null
        && ack.settingsRevision === previousSettingsRevision
      ) {
        const message = 'Firmware accepted the setting but did not advance settings_revision.';
        this.snapshot.diagnostics.lastError = message;
        this.emitSnapshot();
        throw new Error(message);
      }
      return ack;
    });
  }

  private async updateSystemAudioHapticsEngine(): Promise<void> {
    if (this.hapticsTestActive) {
      // Test Haptics owns the bridge frames and resumes this when it ends.
      await this.systemAudioHapticsEngine.stop();
      return;
    }
    const settings = this.settingsStore.get();
    if (
      !this.systemAudioHapticsDesired(settings)
      || !this.device
      || !this.controllerAudioReady()
      || !this.systemAudioHapticsSupported()
    ) {
      const wasPassthroughActive = this.systemAudioHapticsPassthroughActive;
      this.systemAudioHapticsPassthroughActive = false;
      this.resetSystemAudioHapticsRecovery();
      await this.systemAudioHapticsEngine.stop();
      if (wasPassthroughActive && this.device && this.audioReactiveHapticsSupported()) {
        await this.applyAudioReactiveHapticsSettings(settings, false);
      }
      return;
    }

    if (Date.now() < this.systemAudioHapticsRetryAt) {
      await this.systemAudioHapticsEngine.stop();
      return;
    }

    try {
      const wasRunning = this.systemAudioHapticsEngine.isActive();
      await this.systemAudioHapticsEngine.start(this.systemAudioHapticsConfig(settings), this.currentHostPersonaMode());
      if (this.systemAudioHapticsPassthroughActive) {
        this.systemAudioHapticsPassthroughActive = false;
        await this.applyAudioReactiveHapticsSettings(settings, false);
      }
      this.systemAudioHapticsRetryAt = 0;
      this.systemAudioHapticsWaitingForApp = false;
      this.systemAudioHapticsExitedAppProcessId = null;
      if (!wasRunning) {
        this.systemAudioHapticsRunningSince = Date.now();
      }
    } catch (error) {
      await this.systemAudioHapticsEngine.stop();
      if ((error as { reason?: unknown } | null)?.reason === 'app-session-unavailable') {
        // A closed game returns under a new process. Watch the session list for
        // it every second rather than relaunching the helper on a backoff.
        if (!this.systemAudioHapticsWaitingForApp) {
          this.appendAudioDebugLines(['[SystemHaptics] waiting for the selected app to play audio']);
        }
        this.systemAudioHapticsWaitingForApp = true;
        this.systemAudioHapticsRunningSince = null;
        this.systemAudioHapticsRetryAt = Date.now() + SYSTEM_AUDIO_HAPTICS_APP_CHECK_MS;
        return;
      }
      if (this.systemAudioHapticsPassthroughActive) {
        this.systemAudioHapticsRetryAt = Date.now() + SYSTEM_AUDIO_HAPTICS_BYPASS_RETRY_MS;
        await this.applyAudioReactiveHapticsSettings(settings, false);
        this.appendAudioDebugLines([
          `[SystemHaptics] mirror bypassed because Windows output is already DS5 Bridge; firmware passthrough active retryInMs=${SYSTEM_AUDIO_HAPTICS_BYPASS_RETRY_MS}`
        ]);
        return;
      }
      const retryInMs = this.scheduleSystemAudioHapticsRetry();
      const message = error instanceof Error ? error.message : String(error);
      this.appendAudioDebugLines([
        `[SystemHaptics] capture unavailable retryInMs=${retryInMs} error=${message}`
      ]);
    }
  }

  // A helper that starts and then exits shortly afterwards (for example a
  // device that keeps failing) used to be relaunched on every status poll,
  // recreating the Windows audio session and flashing the volume mixer.
  // Back off exponentially up to 30 s; a stable run resets the backoff.
  private scheduleSystemAudioHapticsRetry(): number {
    this.systemAudioHapticsRunningSince = null;
    const delay = Math.min(
      SYSTEM_AUDIO_HAPTICS_MAX_RETRY_MS,
      SYSTEM_AUDIO_HAPTICS_RETRY_MS * 2 ** Math.min(this.systemAudioHapticsFailures, 6)
    );
    this.systemAudioHapticsFailures += 1;
    this.systemAudioHapticsRetryAt = Date.now() + delay;
    return delay;
  }

  private noteSystemAudioHapticsHelperExited(): void {
    const runningSince = this.systemAudioHapticsRunningSince;
    this.systemAudioHapticsRunningSince = null;
    if (runningSince === null) {
      // The helper never finished starting; the failed start already backed off.
      return;
    }
    if (Date.now() - runningSince >= SYSTEM_AUDIO_HAPTICS_STABLE_MS) {
      this.systemAudioHapticsFailures = 0;
      return;
    }
    const retryInMs = this.scheduleSystemAudioHapticsRetry();
    this.appendAudioDebugLines([
      `[SystemHaptics] helper exited soon after starting retryInMs=${retryInMs}`
    ]);
  }

  // Route, persona, settings and connection changes start a fresh recovery.
  private resetSystemAudioHapticsRecovery(): void {
    this.systemAudioHapticsRetryAt = 0;
    this.systemAudioHapticsFailures = 0;
    this.systemAudioHapticsRunningSince = null;
    this.systemAudioHapticsWaitingForApp = false;
    this.systemAudioHapticsExitedAppProcessId = null;
  }

  // Matches the way the helper resolves the app: a saved path is
  // authoritative, then the executable name, then the saved process id. The
  // process that just exited may linger in the list and never counts.
  private async selectedAudioHapticsAppAvailable(): Promise<boolean> {
    const source = this.settingsStore.get().audioReactiveHapticsSource;
    if (typeof source !== 'object' || source === null || source.kind !== 'app-session') {
      return true;
    }
    const normalize = (value: string | null | undefined) => value?.trim().toLowerCase() || null;
    const path = normalize(source.processPath);
    const executable = normalize(source.executableName);
    const sessions = await this.listAudioHapticsSessions();
    return sessions.some((session) => {
      if (
        session.processId <= 0
        || session.state === 'expired'
        || session.processId === this.systemAudioHapticsExitedAppProcessId
      ) {
        return false;
      }
      if (path) {
        return normalize(session.processPath) === path;
      }
      if (executable) {
        return normalize(session.executableName) === executable;
      }
      return session.processId === source.processId;
    });
  }

  private async handleSystemAudioHapticsStatus(line: string): Promise<void> {
    if (!line) {
      return;
    }

    try {
      const settings = this.settingsStore.get();
      if (line.startsWith('system audio haptics helper exited')) {
        this.noteSystemAudioHapticsHelperExited();
        return;
      }
      if (
        line.includes('route-changed')
        && this.systemAudioHapticsDesired(settings)
      ) {
        this.resetSystemAudioHapticsRecovery();
        const exitedApp = /reason=app-session-exited processId=(\d+)/.exec(line);
        if (exitedApp) {
          this.systemAudioHapticsExitedAppProcessId = Number(exitedApp[1]);
        }
        await this.systemAudioHapticsEngine.stop();
        await this.updateSystemAudioHapticsEngine();
        return;
      }

      if (
        line.includes('system-haptics-bypassed')
        && line.includes('reason=source-is-bridge')
        && this.systemAudioHapticsDesired(settings)
      ) {
        if (!this.systemAudioHapticsPassthroughActive) {
          this.systemAudioHapticsPassthroughActive = true;
          if (this.device && this.audioReactiveHapticsSupported()) {
            await this.applyAudioReactiveHapticsSettings(settings, false);
          }
          this.emitSnapshot();
        }
        return;
      }

      if (
        this.systemAudioHapticsPassthroughActive
        && (
          line.includes('source=system-haptics-mirror')
          || line.includes('status: recording-started')
        )
      ) {
        this.systemAudioHapticsPassthroughActive = false;
        if (this.device && this.audioReactiveHapticsSupported()) {
          await this.applyAudioReactiveHapticsSettings(settings, false);
        }
        this.emitSnapshot();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.appendAudioDebugLines([`[SystemHaptics] status handling failed: ${message}`]);
    }
  }

  private async updateMicKeepaliveEngine(controllerConnected: boolean): Promise<void> {
    try {
      const settings = this.settingsStore.get();
      if (
        !MIC_KEEPALIVE_ENABLED
        || !controllerConnected
        || !settings.duplexMicEnabled
        || settings.micMuted
      ) {
        await this.micKeepaliveEngine.stop();
        return;
      }
      await this.micKeepaliveEngine.start();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.appendAudioDebugLines([`[MicKeepalive] error: ${message}`]);
    }
  }

  // Relaunches a helper that exited or failed to start once its backoff has
  // elapsed. Settings reapply starts it for a new connection, and a persona
  // switch in progress restarts it when the switch completes.
  private async recoverSystemAudioHapticsIfDue(): Promise<void> {
    if (
      this.systemAudioHapticsEngine.isActive()
      || this.reapplyActive
      || this.reappliedSessionKey === null
      || this.reappliedSessionKey !== this.sessionKey
      || Date.now() < this.systemAudioHapticsRetryAt
      || (this.hostPersonaTransition !== null && this.hostPersonaTransition.completedAt === null)
      || !this.device
      || !this.controllerAudioReady()
      || !this.systemAudioHapticsDesired(this.settingsStore.get())
    ) {
      return;
    }
    if (this.systemAudioHapticsWaitingForApp && !await this.selectedAudioHapticsAppAvailable()) {
      this.systemAudioHapticsRetryAt = Date.now() + SYSTEM_AUDIO_HAPTICS_APP_CHECK_MS;
      return;
    }
    await this.updateSystemAudioHapticsEngine();
  }

  private async poll(): Promise<void> {
    const now = Date.now();
    if (now < this.pollPausedUntil) {
      return;
    }
    await this.refreshBridgeCensusIfDue();

    const rawDevices = await this.refreshUnavailableDevices();
    let status: BridgeStatusPayload | null;
    try {
      status = await this.openAndReadStatus();
    } catch (error) {
      if (!(error instanceof ProtocolError)) {
        throw error;
      }
      this.noteControllerUnavailableForToasts();
      this.snapshot = {
        state: 'incompatible',
        message: FIRMWARE_UPDATE_REQUIRED_MESSAGE,
        status: null,
        settings: this.settingsStore.get(),
        diagnostics: this.withAudioDebugDiagnostics({
          ...emptyDiagnostics(rawDevices),
          hidPath: this.devicePath,
          lastError: error.message,
          lastPollAt: Date.now()
        })
      };
      this.emitSnapshot();
      return;
    }
    if (!status) {
      this.closeDevice();
      this.markBridgeUnavailableAfterDisconnect(rawDevices, this.normalFirmwarePresent(rawDevices));
      this.emitSnapshot();
      return;
    }
    if (!await this.verifyBridgeIdentityProbe(rawDevices)) {
      return;
    }
    if (this.openedDeviceCensusCheckPending) {
      this.openedDeviceCensusCheckPending = false;
      // A bridge that just attached, or came back on a new path, is listed
      // with its name and rank as it connects, not at the next census.
      if (this.devicePath && !this.bridgeCensusHasPath(this.devicePath)) {
        await this.refreshBridgeCensus();
      }
    }

    if (!isSupportedFirmwareVersion(status.firmwareVersion)) {
      this.noteControllerUnavailableForToasts();
      this.snapshot = {
        state: 'incompatible',
        message: FIRMWARE_UPDATE_REQUIRED_MESSAGE,
        status,
        settings: this.settingsStore.get(),
        diagnostics: this.withAudioDebugDiagnostics({
          hidPath: this.devicePath,
          protocolVersion: status.protocolVersion,
          uptimeSeconds: status.uptimeSeconds,
          settingsRevision: status.settingsRevision,
          lastAck: this.snapshot.diagnostics.lastAck,
          lastError: `Firmware ${status.firmwareVersion} is too old for this companion app. Update the bridge firmware to ${MIN_SUPPORTED_FIRMWARE_VERSION} or newer.`,
          firmwareUpdateAvailable: null,
          lastPollAt: Date.now(),
          rawDevices,
          deviceIdentity: null
        })
      };
      this.emitSnapshot();
      return;
    }

    const transition = this.advanceHostPersonaTransition(status, now);
    const completedHostPersonaMode = this.consumeCompletedHostPersonaMode();
    if (completedHostPersonaMode && this.settingsStore.get().notifyPersonaChange) {
      this.emit('toast', {
        title: 'DS5 Bridge',
        body: `Switched to ${hostPersonaModeLabel(completedHostPersonaMode)} mode`
      } satisfies BridgeToast);
    }
    const controllerAudioReady = this.controllerAudioReady(status);

    if (!controllerAudioReady) {
      await this.stopControllerAudioPolling();
    }
    await this.readTriggerTraceThrottled();
    await this.readFeedbackTraceThrottled();
    await this.readFirmwareLog();
    await this.readAudioDebugThrottled(true);
    await this.readAudioStatus();
    const deviceIdentity = await this.readDeviceIdentity();
    this.updateConnectedDeviceIdentity(deviceIdentity, status.controllerConnected);
    this.maybeEmitStatusToasts(status);

    const previousUptime = this.lastUptimeSeconds;
    const isNewSession = this.sessionKey === null
      || this.sessionPath !== this.devicePath
      || (previousUptime !== null && status.uptimeSeconds < previousUptime)
      || previousUptime === null;

    if (isNewSession) {
      this.sessionKey = `${this.devicePath ?? 'unknown'}:${Date.now()}`;
      this.sessionPath = this.devicePath;
      this.resetStartupReapplyState();
      this.bridgeHasSpeakerSettings = false;
      this.speakerSettingsAheadAttempts = 0;
      // Captured once per bridge boot, so read it once per session.
      this.resetEvidence = await this.readResetEvidence();
    }
    this.lastUptimeSeconds = status.uptimeSeconds;

    let settings = this.applyBoundControllerProfile();
    if (
      this.reappliedSessionKey === this.sessionKey
      && settings.duplexMicEnabled
      && settings.micMuted !== status.micMuted
    ) {
      settings = this.settingsStore.update(customSettingUpdate({ micMuted: status.micMuted }));
    }
    const state = transition ? 'transitioning' : 'connected';

    this.snapshot = {
      state,
      message: transition ? this.hostPersonaTransitionMessage(transition) : 'Companion firmware connected',
      status,
      settings: {
        ...settings,
        idleDisconnectTimeoutMinutes: status.idleDisconnectTimeoutMinutes
      },
      diagnostics: this.withAudioDebugDiagnostics({
        hidPath: this.devicePath,
        protocolVersion: status.protocolVersion,
        uptimeSeconds: status.uptimeSeconds,
        settingsRevision: status.settingsRevision,
        lastAck: this.snapshot.diagnostics.lastAck,
        lastError: null,
        firmwareUpdateAvailable: firmwareUpdateAvailable(status.firmwareVersion),
        lastPollAt: Date.now(),
        rawDevices,
        deviceIdentity,
        resetEvidence: this.resetEvidence
      }),
      personaTransition: transition
    };
    this.emitSnapshot();
    if (transition) {
      this.scheduleHostPersonaTransitionPoll();
    }
    await this.restoreHostPersonaDefaultRenderIfReady(status);
    if (completedHostPersonaMode) {
      await this.restartSystemAudioHapticsAfterPersonaTransition(completedHostPersonaMode);
    } else {
      await this.recoverSystemAudioHapticsIfDue();
    }
    await this.updateMicKeepaliveEngine(status.controllerConnected);
    await this.syncControllerPowerSavingState(settings);

    if (status.controllerConnected) {
      this.controllerConnected = true;
      if (this.controllerConnectedSince === 0) {
        this.controllerConnectedSince = Date.now();
      }
      void this.reapplySettingsUntilSettled();
    } else {
      if (this.controllerConnected) {
        this.resetStartupReapplyState();
      }
      this.controllerConnected = false;
      this.controllerConnectedSince = 0;
      this.reapplyAttempt = 0;
      this.nextReapplyAt = 0;
      if (!transition) {
        await this.sendSpeakerSettingsAhead(settings);
      }
    }
    await this.pollShortcutEvent();
  }

  private commandProtocolMinorFor(options: CommandOptions): number | undefined {
    if (!options.allowProtocolMismatch) {
      return undefined;
    }
    const version = this.incompatibleCompanionProtocolVersion;
    return version?.major === PROTOCOL_MAJOR && version.minor <= PROTOCOL_MINOR
      ? version.minor
      : undefined;
  }

  private rememberIncompatibleProtocolVersion(report: ArrayLike<number>): void {
    try {
      this.incompatibleCompanionProtocolVersion = readReportProtocolVersion(report, REPORT_ID.STATUS);
    } catch {
      this.incompatibleCompanionProtocolVersion = null;
    }
  }

  private async ensureCompanionDevice(options: { allowProtocolMismatch?: boolean } = {}): Promise<void> {
    if (this.device) {
      return;
    }
    try {
      await this.openAndReadStatus();
    } catch (error) {
      if (options.allowProtocolMismatch && isProtocolMismatch(error) && this.device) {
        return;
      }
      throw error;
    }
  }

  private async openAndReadStatus() {
    try {
      if (!this.device) {
        const transitionActive = this.isHostPersonaTransitionActive();
        if (
          transitionActive
          && this.bridgeCensusSource.isResident()
          && Date.now() - this.lastBridgeCensusAt >= HOST_PERSONA_TRANSITION_OPEN_RETRY_MS
        ) {
          // The bridge is reattaching as its new persona; look for its new path
          // now, as Kitsune Input does, not at the next scheduled census.
          await this.refreshBridgeCensus();
        }
        const devicePath = this.preferredBridgePathForOpen();
        if (devicePath === null) {
          return null;
        }
        this.device = await WinUsbCompanionTransport.open({
          retryTimeoutMs: transitionActive ? HOST_PERSONA_TRANSITION_OPEN_RETRY_MS : 0,
          devicePath
        });
        this.deviceOpenGeneration += 1;
        const openedDevice = this.device;
        this.device.on('error', (error: Error) => this.publishError(error));
        this.device.on('close', () => {
          void this.handleCompanionTransportClose(openedDevice);
        });
        this.devicePath = this.device.path;
        this.openedDeviceCensusCheckPending = true;
        this.syncAudioHelperBridgeTarget();
        this.shortcutFeaturePollRetryAt = 0;
        this.lastUptimeSeconds = null;
        this.sessionKey = null;
        this.sessionPath = null;
        this.resetStartupReapplyState();
      }
      const rawStatusReport = await this.device.getFeatureReport(REPORT_ID.STATUS, REPORT_LENGTH);
      let status: BridgeStatusPayload;
      try {
        status = parseStatusReport(rawStatusReport);
        this.incompatibleCompanionProtocolVersion = null;
      } catch (error) {
        if (isProtocolMismatch(error)) {
          this.rememberIncompatibleProtocolVersion(rawStatusReport);
        }
        throw error;
      }
      return status;
    } catch (error) {
      if (error instanceof ProtocolError) {
        throw error;
      }
      this.closeDevice();
    }
    return null;
  }

  private async handleCompanionTransportClose(closedDevice: WinUsbCompanionTransport): Promise<void> {
    if (this.device !== closedDevice) {
      return;
    }
    this.closeDevice();
    let rawDevices: HidDeviceSummary[] = [];
    try {
      rawDevices = await this.refreshUnavailableDevices(true);
    } catch (error) {
      this.publishError(error);
    }
    this.markBridgeUnavailableAfterDisconnect(rawDevices, this.normalFirmwarePresent(rawDevices));
    this.emitSnapshot();
  }

  private maybeEmitStatusToasts(status: BridgeStatusPayload): void {
    const settings = this.settingsStore.get();
    const controllerConnected = status.controllerConnected;
    // The bridge keeps the last controller report across a disconnect, so the
    // poll that first sees a reconnect can still carry the old battery level.
    let connectedThisPoll = false;

    if (
      settings.notifyControllerConnection
      && this.previousControllerConnected !== null
      && this.previousControllerConnected !== controllerConnected
    ) {
      if (controllerConnected) {
        this.connectToastDeadline = Date.now() + CONNECT_TOAST_BATTERY_WAIT_MS;
        connectedThisPoll = true;
      } else {
        this.connectToastDeadline = null;
        this.emit('toast', {
          title: 'DS5 Bridge',
          body: 'Controller disconnected'
        } satisfies BridgeToast);
      }
    }
    this.previousControllerConnected = controllerConnected;

    if (
      this.connectToastDeadline !== null
      && !connectedThisPoll
      && (status.batteryPercent !== null || Date.now() >= this.connectToastDeadline)
    ) {
      this.connectToastDeadline = null;
      if (settings.notifyControllerConnection && controllerConnected) {
        this.emit('toast', {
          title: 'DS5 Bridge',
          body: status.batteryPercent === null
            ? 'Controller connected'
            : `Controller connected — battery ${controllerBatteryText(status.batteryPercent, status.rawPowerState)}`
        } satisfies BridgeToast);
      }
    }

    const lowBattery = controllerConnected
      && status.batteryPercent !== null
      && status.batteryPercent <= LOW_BATTERY_PERCENT;
    if (settings.notifyLowBattery && lowBattery && !this.lowBatteryToastActive) {
      this.emit('toast', {
        title: 'DS5 Bridge',
        body: `Controller battery low: ${status.batteryPercent}%`
      } satisfies BridgeToast);
    }
    this.lowBatteryToastActive = lowBattery;
  }

  private noteControllerUnavailableForToasts(): void {
    const settings = this.settingsStore.get();
    if (settings.notifyControllerConnection && this.previousControllerConnected === true) {
      this.emit('toast', {
        title: 'DS5 Bridge',
        body: 'Controller disconnected'
      } satisfies BridgeToast);
    }
    this.previousControllerConnected = false;
    this.connectToastDeadline = null;
    this.lowBatteryToastActive = false;
  }

  private resetStartupReapplyState(): void {
    this.reapplyGeneration += 1;
    this.reappliedSessionKey = null;
    this.controllerConnected = false;
    this.controllerConnectedSince = 0;
    this.reapplyAttempt = 0;
    this.nextReapplyAt = 0;
  }

  private async reapplySettingsUntilSettled(): Promise<void> {
    if (!this.sessionKey || this.activeReapplyGeneration !== null || this.reappliedSessionKey === this.sessionKey) {
      return;
    }
    const now = Date.now();
    if (now < this.nextReapplyAt) {
      return;
    }
    if (this.controllerConnectedSince && now - this.controllerConnectedSince < STARTUP_REAPPLY_MIN_SETTLE_MS) {
      this.nextReapplyAt = this.controllerConnectedSince + STARTUP_REAPPLY_MIN_SETTLE_MS;
      return;
    }

    const generation = this.reapplyGeneration;
    this.activeReapplyGeneration = generation;
    let reapplied = false;
    try {
      const settings = this.settingsStore.get();
      await this.applyCurrentSettings(settings, this.reapplyAttempt === 0);
      if (generation !== this.reapplyGeneration) {
        return;
      }
      this.reappliedSessionKey = this.sessionKey;
      this.bridgeHasSpeakerSettings = true;
      reapplied = true;
    } catch (error) {
      if (generation !== this.reapplyGeneration) {
        return;
      }
      const retryDelay = STARTUP_REAPPLY_RETRY_DELAYS_MS[
        Math.min(this.reapplyAttempt, STARTUP_REAPPLY_RETRY_DELAYS_MS.length - 1)
      ] ?? 0;
      this.reapplyAttempt += 1;
      this.nextReapplyAt = Date.now() + retryDelay;
      this.publishError(error);
    } finally {
      if (this.activeReapplyGeneration === generation) {
        this.activeReapplyGeneration = null;
      }
    }
    if (reapplied && generation === this.reapplyGeneration) {
      await this.updateSystemAudioHapticsEngine();
    }
  }

  private get reapplyActive(): boolean {
    return this.activeReapplyGeneration !== null;
  }

  // A bridge that has just started plays its speaker at the firmware defaults,
  // and the full re-send waits for a controller. A speaker the user silenced
  // (Headphones Only, or Speaker off) was then heard for about half a second
  // on the first connect. The bridge keeps its settings across the USB
  // re-attach a controller connection causes, so the speaker settings go out
  // while it is still waiting for one.
  private async sendSpeakerSettingsAhead(settings: CompanionSettings): Promise<void> {
    if (this.bridgeHasSpeakerSettings || this.speakerSettingsAheadAttempts >= SPEAKER_SETTINGS_AHEAD_MAX_ATTEMPTS) {
      return;
    }
    this.speakerSettingsAheadAttempts += 1;
    try {
      await this.applySpeakerSettings(settings, false);
      this.bridgeHasSpeakerSettings = true;
    } catch {
      // The next status poll tries again, and the full re-send follows once a
      // controller connects either way.
    }
  }

  private async applyCurrentSettings(settings: CompanionSettings, expectSettingsRevisionChange: boolean): Promise<void> {
    await this.sendCommand(
      COMMAND_ID.SET_LIGHTBAR_RESTORE_ENABLED,
      settings.lightbarRestoreEnabled ? 1 : 0,
      { expectSettingsRevisionChange }
    );
    await this.applyLightbarSettings(settings, expectSettingsRevisionChange);
    await this.applyLightbarBatteryMode(settings, expectSettingsRevisionChange);
    await this.sendCommand(COMMAND_ID.SET_MUTE_BUTTON_ACTION, muteButtonModeValue(settings.muteButtonMode), {
      expectSettingsRevisionChange,
      extraPayload: [
        settings.muteKeyboardUsage,
        encodeMuteKeyboardOptions(
          settings.muteKeyboardModifiers,
          settings.muteKeyboardBehavior,
          settings.muteButtonMode === 'keyboard' && settings.muteKeyboardChordStarterEnabled
        )
      ]
    });
    await this.sendCommand(COMMAND_ID.SET_RADIAL_DEADZONES, 0, {
      expectSettingsRevisionChange,
      extraPayload: buildRadialDeadzonePayload(
        settings.leftStickRadialDeadzonePercent,
        settings.rightStickRadialDeadzonePercent
      )
    });
    await this.sendCommand(COMMAND_ID.SET_HAPTICS_GAIN, this.effectiveHapticsGain(settings), {
      expectSettingsRevisionChange
    });
    await this.sendCommand(COMMAND_ID.SET_HAPTICS_BUFFER_LENGTH, settings.hapticsBufferLength, {
      expectSettingsRevisionChange
    });
    {
      const interleave = clampAudioInterleaveValues(
        settings.audioInterleaveMaxConsecutiveAudioSends,
        settings.audioInterleaveStateMaxAgeUs
      );
      await this.sendCommand(COMMAND_ID.SET_AUDIO_INTERLEAVE, interleave.maxConsecutiveAudioSends, {
        expectSettingsRevisionChange,
        throwOnCommandError: false,
        extraPayload: [interleave.stateMaxAgeUs & 0xff, (interleave.stateMaxAgeUs >> 8) & 0xff]
      });
    }
    await this.applyAudioReactiveHapticsSettings(settings, expectSettingsRevisionChange);
    if (!this.reapplyActive) {
      await this.updateSystemAudioHapticsEngine();
    }
    await this.sendCommand(
      COMMAND_ID.SET_CLASSIC_RUMBLE_GAIN,
      this.effectiveClassicRumbleGain(settings),
      { expectSettingsRevisionChange }
    );
    await this.sendCommand(COMMAND_ID.SET_CLASSIC_RUMBLE_V1, settings.classicRumbleV1Enabled ? 1 : 0, {
      expectSettingsRevisionChange
    });
    await this.sendCommand(
      COMMAND_ID.SET_TRIGGER_EFFECT_INTENSITY,
      this.effectiveTriggerEffectIntensity(settings),
      { expectSettingsRevisionChange }
    );
    if (!settings.adaptiveTriggersEnabled) {
      await this.sendCommand(COMMAND_ID.RESET_ADAPTIVE_TRIGGERS, 0, { throwOnCommandError: false });
    }
    await this.applySpeakerSettings(settings, expectSettingsRevisionChange);
    await this.applyMicSettings(settings, expectSettingsRevisionChange);
    await this.sendCommand(COMMAND_ID.SET_LED_ENABLED, settings.ledEnabled ? 1 : 0, {
      expectSettingsRevisionChange
    });
    await this.sendCommand(COMMAND_ID.SET_PLAYER_LED_ENABLED, settings.playerLedEnabled ? 1 : 0, {
      expectSettingsRevisionChange
    });
    await this.sendCommand(COMMAND_ID.SET_IDLE_DISCONNECT_ENABLED, settings.idleDisconnectEnabled ? 1 : 0, {
      expectSettingsRevisionChange
    });
    await this.sendCommand(COMMAND_ID.SET_IDLE_DISCONNECT_TIMEOUT, settings.idleDisconnectTimeoutMinutes, {
      expectSettingsRevisionChange
    });
    await this.sendCommand(
      COMMAND_ID.SET_USB_SUSPEND_DISCONNECT_ENABLED,
      settings.usbSuspendDisconnectEnabled ? 1 : 0,
      { expectSettingsRevisionChange }
    );
    await this.sendCommand(
      COMMAND_ID.SET_DOCK_POWER_OFF_ENABLED,
      settings.dockPowerOffEnabled ? 1 : 0,
      { expectSettingsRevisionChange }
    );
    await this.sendCommand(
      COMMAND_ID.SET_WAKE_ON_CONNECT,
      settings.wakeOnConnectEnabled ? 1 : 0,
      { expectSettingsRevisionChange }
    );
    await this.sendCommand(
      COMMAND_ID.SET_SLEEP_KEYBIND_ENABLED,
      settings.sleepKeybindEnabled ? 1 : 0,
      { expectSettingsRevisionChange }
    );
    await this.sendCommand(
      COMMAND_ID.SET_SPEAKER_VOLUME_SHORTCUT_ENABLED,
      settings.speakerVolumeShortcutEnabled ? 1 : 0,
      { expectSettingsRevisionChange }
    );
    await this.applyButtonRemapping(settings, expectSettingsRevisionChange);
    if (settings.edgeProfileSwitchingBlocked) {
      await this.sendCommand(
        COMMAND_ID.SET_EDGE_PROFILE_SWITCHING_BLOCKED,
        1,
        { expectSettingsRevisionChange }
      );
    }
    await this.applyChordBindings(settings);
    if (!settings.edgeProfileSwitchingBlocked) {
      await this.sendCommand(
        COMMAND_ID.SET_EDGE_PROFILE_SWITCHING_BLOCKED,
        0,
        { expectSettingsRevisionChange }
      );
    }
    await this.sendCommand(
      COMMAND_ID.SET_POLLING_RATE_MODE,
      pollingRateModeValue(settings.pollingRateMode),
      { expectSettingsRevisionChange }
    );
    await this.sendCommand(
      COMMAND_ID.SET_HOST_PERSONA,
      hostPersonaModeValue(settings.hostPersonaMode),
      { expectSettingsRevisionChange }
    );
  }

  // A refresh (reconnect reapply, power-saving change) must not replace a
  // color a game is showing, so firmware only saves it while a game owns the
  // lightbar. An explicit change from the app always shows at once.
  private async applyLightbarSettings(
    settings: CompanionSettings,
    expectSettingsRevisionChange: boolean,
    refresh = true
  ): Promise<void> {
    const color = settings.lightbarEnabled ? parseHexColor(settings.lightbarColor) : { red: 0, green: 0, blue: 0 };
    await this.sendCommand(
      COMMAND_ID.SET_LIGHTBAR_COLOR,
      this.effectiveLightbarBrightness(settings),
      {
        expectSettingsRevisionChange,
        extraPayload: [color.red, color.green, color.blue, refresh ? LIGHTBAR_COLOR_REFRESH_FLAG : 0]
      }
    );
    await this.sendCommand(COMMAND_ID.SET_LIGHTBAR_OVERRIDE, (!settings.lightbarEnabled || settings.lightbarOverrideEnabled) ? 1 : 0, {
      expectSettingsRevisionChange
    });
  }

  private async applyLightbarBatteryMode(
    settings: CompanionSettings,
    expectSettingsRevisionChange: boolean
  ): Promise<void> {
    await this.sendCommand(COMMAND_ID.SET_LIGHTBAR_BATTERY_MODE, this.effectiveLightbarBatteryMode(settings), {
      expectSettingsRevisionChange
    });
  }

  private async applySpeakerSettings(settings: CompanionSettings, expectSettingsRevisionChange: boolean): Promise<void> {
    // Auto goes first: a Speaker Gain change refreshes the speaker route, and
    // with Auto on that route must already carry the game's gain, not the app's.
    await this.sendCommand(COMMAND_ID.SET_SPEAKER_GAIN_AUTO, settings.speakerGainAutoEnabled ? 1 : 0, {
      expectSettingsRevisionChange
    });
    await this.sendCommand(COMMAND_ID.SET_SPEAKER_GAIN, settings.speakerGainLevel, {
      expectSettingsRevisionChange
    });
    await this.sendCommand(COMMAND_ID.SET_HEADPHONES_ONLY, settings.headphonesOnlyEnabled ? 1 : 0, {
      expectSettingsRevisionChange
    });
    await this.setFirmwareSpeakerVolume(settings.speakerEnabled ? settings.speakerVolumePercent : 0, expectSettingsRevisionChange);
  }

  private async applyMicSettings(settings: CompanionSettings, expectSettingsRevisionChange: boolean): Promise<void> {
    const options = { expectSettingsRevisionChange };
    const sendEnabled = () => this.sendCommand(
      COMMAND_ID.SET_DUPLEX_ENABLED,
      settings.duplexMicEnabled ? 1 : 0,
      options
    );
    // An enabled, muted mic lights the controller's mute LED. Disable before
    // muting and set the mute state before enabling so a reapply that changes
    // Mic Enabled does not flash the LED.
    if (!settings.duplexMicEnabled) {
      await sendEnabled();
    }
    await this.sendCommand(COMMAND_ID.SET_MIC_VOLUME, settings.micVolumePercent, options);
    await this.sendCommand(COMMAND_ID.SET_MIC_MUTE, settings.micMuted ? 1 : 0, options);
    if (settings.duplexMicEnabled) {
      await sendEnabled();
    }
  }

  private async setFirmwareSpeakerVolume(percent: number, expectSettingsRevisionChange: boolean): Promise<void> {
    const value = Math.max(0, Math.min(100, Math.round(percent)));
    await this.sendCommand(COMMAND_ID.SET_SPEAKER_VOLUME, value, {
      expectSettingsRevisionChange
    });
    if (this.snapshot.status) {
      this.snapshot.status.speakerVolumePercent = value;
    }
  }

  private nextSequence(): number {
    this.commandSequence = (this.commandSequence + 1) & 0xff;
    return this.commandSequence;
  }

  private publishError(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (this.applyHostPersonaTransitionSnapshot(this.snapshot.diagnostics.rawDevices)) {
      this.appendAudioDebugLines([`[HostBridge] masked persona transition error: ${message}`]);
      this.emitSnapshot();
      return;
    }

    const isIncompatible = error instanceof ProtocolError && error.code === 'bad-version';
    this.snapshot = {
      ...this.snapshot,
      state: isIncompatible ? 'incompatible' : this.snapshot.state === 'no-bridge' ? 'no-bridge' : 'error',
      message: isIncompatible ? FIRMWARE_UPDATE_REQUIRED_MESSAGE : message,
      diagnostics: {
        ...this.snapshot.diagnostics,
        lastError: message,
        firmwareUpdateAvailable: null,
        lastPollAt: Date.now()
      }
    };
    this.emitSnapshot();
  }

  private static bridgePathsEqual(a: string | null | undefined, b: string | null | undefined): boolean {
    return Boolean(a && b && a.toLowerCase() === b.toLowerCase());
  }

  private async refreshBridgeCensusIfDue(): Promise<void> {
    const intervalMs = this.bridgeCensusSource.isResident()
      ? BRIDGE_CENSUS_INTERVAL_MS
      : ONE_SHOT_BRIDGE_CENSUS_INTERVAL_MS;
    if (Date.now() - this.lastBridgeCensusAt >= intervalMs) {
      await this.refreshBridgeCensus();
    }
  }

  private async refreshBridgeCensus(): Promise<void> {
    this.lastBridgeCensusAt = Date.now();
    try {
      this.bridgeCensus = await this.bridgeCensusSource.list();
      // A bridge that attaches or leaves can change what an unnamed path is,
      // so earlier probe results no longer hold.
      const pathKey = this.bridgeCensus.bridges.map((bridge) => bridge.path.toLowerCase()).sort().join('\n');
      if (pathKey !== this.bridgeCensusPathKey) {
        this.bridgeCensusPathKey = pathKey;
        this.probedBridgePaths.clear();
      }
      this.followSelectedBridge();
    } catch {
      // Enumeration is supplementary; retain the last successful census.
    }
    this.recordBridgeIdentityAssociation();
    this.syncAudioHelperBridgeTarget();
  }

  private bridgeCensusHasPath(path: string): boolean {
    return Boolean(this.bridgeCensus?.bridges.some((bridge) => BridgeService.bridgePathsEqual(bridge.path, path)));
  }

  /**
   * Keeps the selection on its bridge, by ID, when the bridge comes back on a
   * new path, as Kitsune Input's bridge registry does. A bridge-only path is
   * not saved for it, since the bridge moves again when a controller
   * connects; the transport still opens it.
   *
   * The bridge leaves USB for a moment whenever it changes persona or a
   * controller connects, disconnects or is swapped, and may come back on a
   * path no identity records yet. So the selection stays on it through a mode
   * switch and for SELECTED_BRIDGE_REATTACH_GRACE_MS after it was last listed,
   * and while any unnamed bridge has not been checked (see
   * verifyBridgeIdentityProbe). Only then, if one other known bridge is left,
   * is that bridge selected with its own workspace.
   */
  private followSelectedBridge(): void {
    const settings = this.settingsStore.get();
    const selectedPath = settings.selectedBridgePath;
    if (!selectedPath) {
      return;
    }
    const moved = this.selectedIdentityBridge(settings);
    if (moved) {
      this.selectedBridgeSeenAt = Date.now();
      if (!isBridgeOnlyPath(moved.path) && !BridgeService.bridgePathsEqual(moved.path, selectedPath)) {
        this.snapshot.settings = this.settingsStore.update({ selectedBridgePath: moved.path });
      }
      return;
    }
    if (this.selectedPathStillNamesSelectedBridge(settings)) {
      this.selectedBridgeSeenAt = Date.now();
      return;
    }
    if (
      this.isHostPersonaTransitionActive()
      || Date.now() - this.selectedBridgeSeenAt < SELECTED_BRIDGE_REATTACH_GRACE_MS
      // Probes look for a known ID; without one there is nothing to wait for.
      || (settings.selectedBridgeUniqueId && this.uncheckedUnnamedBridge(settings))
    ) {
      return;
    }
    const onlyBridge = this.bridgeCensus?.bridges.length === 1 ? this.bridgeCensus.bridges[0] : null;
    if (!onlyBridge) {
      return;
    }
    const onlyUniqueId = this.uniqueIdForCensusBridge(onlyBridge, settings);
    if (onlyUniqueId) {
      this.snapshot.settings = this.settingsStore.update({
        selectedBridgePath: onlyBridge.path,
        selectedBridgeUniqueId: onlyUniqueId
      });
    } else if (!settings.selectedBridgeUniqueId && !isBridgeOnlyPath(onlyBridge.path)) {
      // Nothing says which bridge was selected; most likely this one, on a new path.
      this.snapshot.settings = this.settingsStore.update({ selectedBridgePath: onlyBridge.path });
    }
  }

  /** The saved path is listed and nothing names another bridge on it. */
  private selectedPathStillNamesSelectedBridge(settings: CompanionSettings): boolean {
    const selectedPath = settings.selectedBridgePath;
    const row = selectedPath
      ? this.bridgeCensus?.bridges.find((bridge) => BridgeService.bridgePathsEqual(bridge.path, selectedPath))
      : undefined;
    if (!row) {
      return false;
    }
    const rowUniqueId = this.uniqueIdForCensusBridge(row, settings);
    return !rowUniqueId || !settings.selectedBridgeUniqueId || rowUniqueId === settings.selectedBridgeUniqueId;
  }

  /** Listed bridges no identity names and no probe has checked: any may be the selected one on a new path. */
  private uncheckedUnnamedBridges(settings: CompanionSettings): BridgeCensusEntry[] {
    return this.bridgeCensus?.bridges.filter((bridge) => (
      !this.uniqueIdForCensusBridge(bridge, settings)
      && !this.probedBridgePaths.has(bridge.path.toLowerCase())
    )) ?? [];
  }

  private uncheckedUnnamedBridge(settings: CompanionSettings): boolean {
    return this.uncheckedUnnamedBridges(settings).length > 0;
  }

  /** Where the selected bridge's identity appears in the census, preferring the connected path. */
  private selectedIdentityBridge(settings: CompanionSettings): BridgeCensusEntry | null {
    const uniqueId = settings.selectedBridgeUniqueId;
    if (!uniqueId) {
      return null;
    }
    const candidates = this.bridgeCensus?.bridges.filter((bridge) => (
      this.uniqueIdForCensusBridge(bridge, settings) === uniqueId
    )) ?? [];
    return candidates.find((bridge) => BridgeService.bridgePathsEqual(bridge.path, this.device?.path ?? null))
      ?? candidates[0]
      ?? null;
  }

  private activeBridgePath(): string | null {
    return this.device?.path ?? this.settingsStore.get().selectedBridgePath ?? null;
  }

  /**
   * The path to open: the selected bridge's, found by its ID wherever the
   * census now lists it. A persona or controller the bridge has not had
   * before attaches it on a container no identity records, so when no listed
   * path carries the selected ID, each bridge the census cannot name is
   * opened in turn to read its ID, as Kitsune Input's remount identity probe
   * does, the saved path first. Null when the selected bridge is not plugged
   * in: a path the census no longer lists is not retried, and no other bridge
   * is opened in its place. Without a census (or with an empty one) the saved
   * path is tried as before.
   */
  private preferredBridgePathForOpen(): string | null | undefined {
    this.bridgeIdentityProbe = null;
    const settings = this.settingsStore.get();
    const selectedPath = settings.selectedBridgePath;
    const selectedUniqueId = settings.selectedBridgeUniqueId;
    const bridges = this.bridgeCensus?.bridges ?? [];
    if (bridges.length === 0 || (!selectedPath && !selectedUniqueId)) {
      return selectedPath ?? undefined;
    }
    // While a persona switch is in flight, a path with another persona's USB
    // IDs is the attachment the bridge is leaving; opening it again only
    // holds a handle Windows waits on.
    const switchingTo = this.hostPersonaTransition && this.hostPersonaTransition.completedAt === null
      ? this.hostPersonaTransition.to
      : null;
    const leaving = (path: string) => switchingTo !== null && pathShowsOtherHostPersona(path, switchingTo);
    const moved = this.selectedIdentityBridge(settings);
    if (moved) {
      return leaving(moved.path) ? null : moved.path;
    }
    if (!selectedUniqueId) {
      if (selectedPath && this.bridgeCensusHasPath(selectedPath)) {
        return selectedPath;
      }
      return bridges.length === 1 ? bridges[0].path : null;
    }
    const candidates = this.uncheckedUnnamedBridges(settings).filter((bridge) => !leaving(bridge.path));
    const candidate = candidates.find((bridge) => BridgeService.bridgePathsEqual(bridge.path, selectedPath))
      ?? candidates[0];
    if (!candidate) {
      return null;
    }
    this.bridgeIdentityProbe = { path: candidate.path, expectedUniqueId: selectedUniqueId };
    return candidate.path;
  }

  /**
   * Checks that a bridge opened to look for the selected one is it, before
   * anything else is read from or sent to it. When it is, its path becomes the
   * selection's (unless bridge-only). Another bridge is recorded under its own
   * ID, so the list names it, and closed. The selection only moves to it once
   * the selected bridge has stayed away; see followSelectedBridge.
   */
  private async verifyBridgeIdentityProbe(rawDevices: HidDeviceSummary[]): Promise<boolean> {
    const probe = this.bridgeIdentityProbe;
    this.bridgeIdentityProbe = null;
    const devicePath = this.device?.path ?? null;
    if (!probe || !devicePath || !BridgeService.bridgePathsEqual(probe.path, devicePath)) {
      return true;
    }
    const reportedUniqueId = (await this.readDeviceIdentity())?.bridgeId?.toLowerCase() ?? null;
    if (reportedUniqueId === probe.expectedUniqueId) {
      this.selectedBridgeSeenAt = Date.now();
      if (!isBridgeOnlyPath(devicePath)) {
        this.snapshot.settings = this.settingsStore.update({ selectedBridgePath: devicePath });
      }
      return true;
    }
    if (reportedUniqueId) {
      this.recordBridgeContainer(reportedUniqueId, devicePath);
    }
    this.probedBridgePaths.add(devicePath.toLowerCase());
    this.closeDevice();
    this.markBridgeUnavailableAfterDisconnect(rawDevices, this.normalFirmwarePresent(rawDevices));
    this.emitSnapshot();
    return false;
  }

  /** A bridge's controller persona looks like a DualSense, so a listed bridge is never normal firmware. */
  private normalFirmwarePresent(rawDevices: HidDeviceSummary[]): boolean {
    return rawDevices.some(isDualSenseDevice) && !this.bridgeCensus?.bridges.length;
  }

  private syncAudioHelperBridgeTarget(): void {
    const devicePath = this.activeBridgePath();
    const containerId = devicePath
      ? this.bridgeCensus?.bridges.find((bridge) => (
          BridgeService.bridgePathsEqual(bridge.path, devicePath)
        ))?.containerId ?? undefined
      : undefined;
    setAudioHelperBridgeTarget({
      devicePath: devicePath ?? undefined,
      containerId: containerId ?? undefined
    });
  }

  private updateConnectedDeviceIdentity(
    identity: CompanionDeviceIdentityPayload | null,
    controllerConnected: boolean
  ): void {
    if (identity?.bridgeId) {
      this.connectedBridgeUniqueId = identity.bridgeId.toLowerCase();
      this.noteSelectedBridgeIdentity(this.connectedBridgeUniqueId);
    }
    if (!controllerConnected) {
      this.connectedControllerMac = null;
      this.bindingAppliedForMac = null;
    } else if (identity) {
      const nextControllerMac = identity.bluetoothAddress
        ? identity.bluetoothAddress.replaceAll(':', '').toLowerCase()
        : null;
      if (nextControllerMac !== this.connectedControllerMac) {
        this.connectedControllerMac = nextControllerMac;
        this.bindingAppliedForMac = null;
      }
    }
    this.recordBridgeIdentityAssociation();
  }

  /**
   * The connected bridge's firmware ID is authoritative for whose workspace
   * the live settings are. Runs before the profile binding and the settings
   * reapply, so a bridge is only ever sent its own settings. With no bridge
   * selected yet, the connected one becomes the selection.
   */
  private noteSelectedBridgeIdentity(uniqueId: string): void {
    const devicePath = this.device?.path;
    if (!devicePath || isBridgeOnlyPath(devicePath)) {
      return;
    }
    const settings = this.settingsStore.get();
    const selectedPath = settings.selectedBridgePath;
    if (selectedPath && !BridgeService.bridgePathsEqual(selectedPath, devicePath)) {
      return;
    }
    if (selectedPath && settings.selectedBridgeUniqueId === uniqueId) {
      return;
    }
    this.snapshot.settings = this.settingsStore.update({
      selectedBridgePath: selectedPath ?? devicePath,
      selectedBridgeUniqueId: uniqueId
    });
  }

  private applyBoundControllerProfile(): CompanionSettings {
    const settings = this.settingsStore.get();
    const mac = this.connectedControllerMac;
    if (!mac || this.bindingAppliedForMac === mac) {
      return settings;
    }
    this.bindingAppliedForMac = mac;
    const profileId = settings.controllerBindings[mac];
    if (!profileId || profileId === settings.selectedControllerProfileId) {
      return settings;
    }
    if (!settings.controllerProfiles.some((profile) => profile.id === profileId)) {
      return settings;
    }
    return this.settingsStore.selectControllerProfile(profileId);
  }

  /**
   * Records the container the connected bridge is on, so it is recognized,
   * named and ranked there after it disconnects. A bridge-only container is
   * remembered without replacing the bridge's controller-persona one.
   */
  private recordBridgeIdentityAssociation(): void {
    const uniqueId = this.connectedBridgeUniqueId;
    const devicePath = this.device?.path;
    if (uniqueId && devicePath) {
      this.recordBridgeContainer(uniqueId, devicePath);
    }
  }

  private recordBridgeContainer(uniqueId: string, devicePath: string): void {
    const containerId = this.bridgeCensus?.bridges.find((bridge) => (
      BridgeService.bridgePathsEqual(bridge.path, devicePath)
    ))?.containerId ?? null;
    if (!containerId) {
      return;
    }
    const bridgeIdentities = claimBridgeContainer(
      this.settingsStore.get().bridgeIdentities,
      uniqueId,
      containerId,
      isBridgeOnlyPath(devicePath)
    );
    if (bridgeIdentities) {
      this.snapshot.settings = this.settingsStore.update({ bridgeIdentities });
    }
  }

  async setBridgeLabel(uniqueId: string, label: string | null): Promise<BridgeSnapshot> {
    const normalizedUniqueId = uniqueId.toLowerCase();
    if (!/^[0-9a-f]{16}$/.test(normalizedUniqueId)) {
      throw new Error('Invalid bridge identity.');
    }
    const settings = this.settingsStore.get();
    if (normalizedUniqueId !== this.connectedBridgeUniqueId && !settings.bridgeIdentities[normalizedUniqueId]) {
      throw new Error('Bridge identity is not known to this app.');
    }
    const normalizedLabel = typeof label === 'string' ? label.trim().slice(0, 32) : '';
    this.snapshot.settings = this.settingsStore.update({
      bridgeIdentities: {
        ...settings.bridgeIdentities,
        [normalizedUniqueId]: {
          ...(settings.bridgeIdentities[normalizedUniqueId] ?? { containerId: null }),
          label: normalizedLabel || null
        }
      }
    });
    this.emitSnapshot();
    return this.getSnapshot();
  }

  private uniqueIdForCensusBridge(bridge: BridgeCensusEntry, settings: CompanionSettings): string | null {
    return uniqueIdForCensusRow(
      bridge,
      settings.bridgeIdentities,
      this.device?.path ?? null,
      this.connectedBridgeUniqueId
    );
  }

  private bridgeDevicesSnapshot(): BridgeDeviceCensus | null {
    if (!this.bridgeCensus) {
      return null;
    }
    const settings = this.settingsStore.get();
    const selectedPath = settings.selectedBridgePath;
    return {
      bridges: projectBridgeDevices({
        census: this.bridgeCensus.bridges,
        identities: settings.bridgeIdentities,
        selectedPath,
        selectedUniqueId: settings.selectedBridgeUniqueId,
        activePath: this.device?.path ?? null,
        activeUniqueId: this.connectedBridgeUniqueId
      }),
      directControllers: this.bridgeCensus.hidDevices
        .filter((device) => !device.isBridge)
        .map((device) => ({
          path: device.path,
          product: device.product,
          productId: device.productId
        })),
      selectedBridgePath: selectedPath
    };
  }

  async selectBridge(devicePath: string | null): Promise<BridgeSnapshot> {
    this.probedBridgePaths.clear();
    // A bridge from the list switches at once; only one the last census has
    // not seen waits for a new one, as in Kitsune Input.
    if (devicePath !== null && !this.bridgeCensusHasPath(devicePath)) {
      await this.refreshBridgeCensus();
    }
    let selectedPath: string | null = null;
    let selectedUniqueId: string | null = null;
    if (devicePath !== null) {
      const selected = this.bridgeCensus?.bridges.find((bridge) => (
        BridgeService.bridgePathsEqual(bridge.path, devicePath)
      ));
      if (!selected) {
        throw new Error('The selected bridge is no longer connected.');
      }
      selectedPath = selected.path;
      selectedUniqueId = this.uniqueIdForCensusBridge(selected, this.settingsStore.get());
    }
    const switchingDevices = Boolean(
      this.device
      && selectedPath
      && !BridgeService.bridgePathsEqual(this.device.path, selectedPath)
    );
    if (switchingDevices) {
      await this.stopControllerAudioPolling();
    }
    // Selecting a bridge stores the outgoing bridge's workspace and loads the
    // incoming one's; its controller is sent those settings on reconnect.
    this.snapshot.settings = this.settingsStore.update({
      selectedBridgePath: selectedPath,
      selectedBridgeUniqueId: selectedUniqueId
    });
    if (switchingDevices) {
      this.closeDevice();
    } else {
      this.syncAudioHelperBridgeTarget();
    }
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async refreshBridgeDevices(): Promise<BridgeSnapshot> {
    this.probedBridgePaths.clear();
    const [, rawDevices] = await Promise.all([
      this.refreshBridgeCensus(),
      this.refreshUnavailableDevices(true)
    ]);
    if (!this.device) {
      this.markBridgeUnavailableAfterDisconnect(rawDevices, this.normalFirmwarePresent(rawDevices));
    }
    this.emitSnapshot();
    return this.getSnapshot();
  }

  private async refreshUnavailableDevices(force = false): Promise<HidDeviceSummary[]> {
    if (this.device) {
      return this.unavailableDevices;
    }
    if (this.unavailableDiscoveryRequested && !force) {
      return this.unavailableDevices;
    }
    // node-hid performs a full system-wide HID enumeration here. Keep the
    // initial scan used to classify normal controller firmware, but never
    // repeat it from the 500 ms poll. Explicit user refreshes and actual
    // transport-loss events may force another scan.
    this.unavailableDiscoveryRequested = true;
    this.unavailableDevices = await this.hidDiscovery.listDevices();
    return this.unavailableDevices;
  }

  private closeDevice(): void {
    const device = this.device;
    this.device = null;
    this.resetEvidence = null;
    this.connectedBridgeUniqueId = null;
    this.connectedControllerMac = null;
    this.bindingAppliedForMac = null;
    this.stickInputPreview = null;
    if (device) {
      try {
        device.removeAllListeners();
        device.close();
      } catch {
        // Ignore close races while Windows removes the WinUSB path.
      }
    }
    this.devicePath = null;
    this.audioStatus = null;
    this.incompatibleCompanionProtocolVersion = null;
    this.triggerTraceSupported = null;
    this.feedbackTraceSupported = null;
    this.firmwareLogEnabled = null;
    this.controllerPowerSavingActive = null;
    this.resetSystemAudioHapticsRecovery();
    this.systemAudioHapticsPassthroughActive = false;
    this.syncAudioHelperBridgeTarget();
    void this.stopControllerAudioPolling();
  }

  private markBridgeUnavailableAfterDisconnect(rawDevices: HidDeviceSummary[], normalFirmwarePresent = false): void {
    if (this.applyHostPersonaTransitionSnapshot(rawDevices)) {
      return;
    }

    this.lastUptimeSeconds = null;
    this.sessionKey = null;
    this.sessionPath = null;
    this.activeReapplyGeneration = null;
    this.noteControllerUnavailableForToasts();
    this.lowBatteryToastActive = false;
    this.resetStartupReapplyState();
    this.snapshot = {
      state: normalFirmwarePresent ? 'normal-firmware' : 'no-bridge',
      message: normalFirmwarePresent
        ? 'Companion firmware required'
        : 'No bridge detected',
      status: null,
      settings: this.settingsStore.get(),
      diagnostics: this.withAudioDebugDiagnostics(emptyDiagnostics(rawDevices))
    };
  }

  private emitSnapshot(): void {
    const personaTransition = this.snapshot.state === 'transitioning'
      ? this.hostPersonaTransitionMaskSnapshot()
      : this.hostPersonaTransitionSnapshot();
    this.snapshot = {
      ...this.snapshot,
      personaTransition,
      bridgeDevices: this.bridgeDevicesSnapshot()
    };
    // Most calls change nothing the renderer shows. Compare first and deep-clone
    // only the snapshot that is actually delivered.
    const stickInputPreview = this.stickInputPreviewLeaseUntil > Date.now()
      ? this.stickInputPreview
      : null;
    const signature = JSON.stringify({
      state: this.snapshot.state,
      message: this.snapshot.message,
      status: this.snapshot.status
        ? {
            ...this.snapshot.status,
            uptimeSeconds: 0
          }
        : null,
      settings: this.snapshot.settings,
      personaTransition: this.snapshot.personaTransition,
      bridgeDevices: this.snapshot.bridgeDevices,
      stickInputPreview,
      bootloaderConfirmation: this.bootloaderConfirmation,
      diagnostics: {
        hidPath: this.snapshot.diagnostics.hidPath,
        protocolVersion: this.snapshot.diagnostics.protocolVersion,
        settingsRevision: this.snapshot.diagnostics.settingsRevision,
        lastAck: this.snapshot.diagnostics.lastAck,
        lastError: this.snapshot.diagnostics.lastError,
        firmwareUpdateAvailable: this.snapshot.diagnostics.firmwareUpdateAvailable,
        deviceIdentity: this.snapshot.diagnostics.deviceIdentity,
        resetEvidence: this.snapshot.diagnostics.resetEvidence ?? null,
        firmwareLogDirectory: this.snapshot.diagnostics.firmwareLogDirectory,
        firmwareLogPath: this.snapshot.diagnostics.firmwareLogPath,
        firmwareLogEnabled: this.snapshot.diagnostics.firmwareLogEnabled,
        firmwareLogDroppedBytes: this.snapshot.diagnostics.firmwareLogDroppedBytes,
        firmwareLogLastError: this.snapshot.diagnostics.firmwareLogLastError,
        audioDebugLogPath: this.snapshot.diagnostics.audioDebugLogPath,
        audioDebugLogLineCount: this.snapshot.diagnostics.audioDebugLogLines.length,
        audioDebugLogTail: this.snapshot.diagnostics.audioDebugLogLines.at(-1) ?? null,
        audioDebugDroppedCount: this.snapshot.diagnostics.audioDebugDroppedCount,
        triggerTraceLineCount: this.snapshot.diagnostics.triggerTraceLines.length,
        triggerTraceTail: this.snapshot.diagnostics.triggerTraceLines.at(-1) ?? null,
        triggerTraceDroppedCount: this.snapshot.diagnostics.triggerTraceDroppedCount,
        feedbackTraceLineCount: this.snapshot.diagnostics.feedbackTraceLines.length,
        feedbackTraceTail: this.snapshot.diagnostics.feedbackTraceLines.at(-1) ?? null,
        feedbackTraceDroppedCount: this.snapshot.diagnostics.feedbackTraceDroppedCount,
        audioStatus: this.snapshot.diagnostics.audioStatus
      }
    });
    if (signature === this.lastEmittedSnapshotSignature) {
      return;
    }
    this.lastEmittedSnapshotSignature = signature;
    this.emit('snapshot', this.getSnapshot());
  }
}
