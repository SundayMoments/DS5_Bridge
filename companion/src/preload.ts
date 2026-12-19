import { contextBridge, ipcRenderer } from 'electron';
import type {
  AdaptiveTriggerPreviewEffect,
  AudioReactiveHapticsConfig,
  BridgePresetId,
  ChordAssignment,
  ChordFunction,
  HostPersonaMode,
  LightbarBatteryMode,
  MuteButtonMode,
  MuteKeyboardBehavior,
  PollingRateMode,
  RemapButtonId,
  TriggerTestMode,
  TriggerTestTarget
} from './shared/protocol';
import type {
  AudioHapticsSession,
  BridgeDiagnostics,
  BridgeSnapshot,
  PicoFirmwareActionResult,
  UiLocalePreference,
  UiScalePercent,
  UiTextScalePercent,
  UiThemePreset,
  WindowsDeviceCleanupResult
} from './shared/types';
import type {
  WakeOnLanConfigurationInput,
  WakeOnLanMetadata,
  WakeOnLanReadiness,
  WakeOnLanTarget
} from './shared/wake-on-lan-types';
import type { WakeOnLanResult } from './shared/wake-on-lan-result';

// The sandboxed preload can only require electron, so this mirrors
// unwrapWakeOnLanResult in shared/wake-on-lan-result.ts.
function unwrapWakeOnLanResult<T>(result: WakeOnLanResult<T>): T {
  if (result.ok) return result.value;
  throw new Error(result.error);
}

const api = {
  getStatus: (): Promise<BridgeSnapshot> => ipcRenderer.invoke('bridge:getStatus'),
  listDevices: () => ipcRenderer.invoke('bridge:listDevices'),
  listAudioHapticsSessions: (): Promise<AudioHapticsSession[]> => (
    ipcRenderer.invoke('bridge:listAudioHapticsSessions')
  ),
  applyPreset: (value: BridgePresetId): Promise<BridgeSnapshot> => ipcRenderer.invoke('bridge:applyPreset', value),
  selectControllerProfile: (profileId: string): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:selectControllerProfile', profileId)
  ),
  saveControllerProfile: (name?: string): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:saveControllerProfile', name)
  ),
  updateControllerProfile: (profileId: string): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:updateControllerProfile', profileId)
  ),
  renameControllerProfile: (profileId: string, name: string): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:renameControllerProfile', profileId, name)
  ),
  deleteControllerProfile: (profileId: string): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:deleteControllerProfile', profileId)
  ),
  setHapticsGain: (value: number): Promise<BridgeSnapshot> => ipcRenderer.invoke('bridge:setHapticsGain', value),
  setRadialDeadzones: (leftPercent: number, rightPercent: number): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setRadialDeadzones', leftPercent, rightPercent)
  ),
  requestStickInputPreview: (): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:requestStickInputPreview')
  ),
  releaseStickInputPreview: (): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:releaseStickInputPreview')
  ),
  setHapticsEnabled: (value: boolean): Promise<BridgeSnapshot> => ipcRenderer.invoke('bridge:setHapticsEnabled', value),
  setFeedbackBoostEnabled: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setFeedbackBoostEnabled', value)
  ),
  setHapticsBufferLength: (value: number): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setHapticsBufferLength', value)
  ),
  setAudioInterleave: (
    maxConsecutiveAudioSends: number,
    stateMaxAgeUs: number
  ): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setAudioInterleave', maxConsecutiveAudioSends, stateMaxAgeUs)
  ),
  setClassicRumbleGain: (value: number): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setClassicRumbleGain', value)
  ),
  setClassicRumbleEnabled: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setClassicRumbleEnabled', value)
  ),
  setClassicRumbleV1Enabled: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setClassicRumbleV1Enabled', value)
  ),
  setTriggerEffectIntensity: (value: number): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setTriggerEffectIntensity', value)
  ),
  setTriggerTestMode: (value: TriggerTestMode): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setTriggerTestMode', value)
  ),
  setAdaptiveTriggersEnabled: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setAdaptiveTriggersEnabled', value)
  ),
  setSpeakerVolume: (value: number): Promise<BridgeSnapshot> => ipcRenderer.invoke('bridge:setSpeakerVolume', value),
  setSpeakerGainLevel: (value: number): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setSpeakerGainLevel', value)
  ),
  setSpeakerGainAutoEnabled: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setSpeakerGainAutoEnabled', value)
  ),
  setHeadphonesOnlyEnabled: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setHeadphonesOnlyEnabled', value)
  ),
  selectBridge: (devicePath: string | null): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:selectBridge', devicePath)
  ),
  refreshBridgeDevices: (): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:refreshBridgeDevices')
  ),
  setBridgeLabel: (uniqueId: string, label: string | null): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setBridgeLabel', uniqueId, label)
  ),
  setSpeakerEnabled: (value: boolean): Promise<BridgeSnapshot> => ipcRenderer.invoke('bridge:setSpeakerEnabled', value),
  setMicVolume: (value: number): Promise<BridgeSnapshot> => ipcRenderer.invoke('bridge:setMicVolume', value),
  setMicMute: (value: boolean): Promise<BridgeSnapshot> => ipcRenderer.invoke('bridge:setMicMute', value),
  setAudioReactiveHapticsConfig: (value: Partial<AudioReactiveHapticsConfig>): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setAudioReactiveHapticsConfig', value)
  ),
  setDuplexMicEnabled: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setDuplexMicEnabled', value)
  ),
  setLightbarColor: (color: string, brightness: number): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setLightbarColor', color, brightness)
  ),
  setLightbarEnabled: (value: boolean): Promise<BridgeSnapshot> => ipcRenderer.invoke('bridge:setLightbarEnabled', value),
  setLightbarOverrideEnabled: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setLightbarOverrideEnabled', value)
  ),
  setMuteButtonAction: (
    mode: MuteButtonMode,
    usage: number,
    modifiers: number,
    behavior: MuteKeyboardBehavior,
    chordStarterEnabled?: boolean
  ): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setMuteButtonAction', mode, usage, modifiers, behavior, chordStarterEnabled)
  ),
  setLedEnabled: (value: boolean): Promise<BridgeSnapshot> => ipcRenderer.invoke('bridge:setLedEnabled', value),
  setPlayerLedEnabled: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setPlayerLedEnabled', value)
  ),
  setLightbarRestoreEnabled: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setLightbarRestoreEnabled', value)
  ),
  setLightbarBatteryMode: (value: LightbarBatteryMode): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setLightbarBatteryMode', value)
  ),
  setIdleDisconnectEnabled: (value: boolean): Promise<BridgeSnapshot> => ipcRenderer.invoke('bridge:setIdleDisconnectEnabled', value),
  setIdleDisconnectTimeoutMinutes: (value: number): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setIdleDisconnectTimeoutMinutes', value)
  ),
  setUsbSuspendDisconnectEnabled: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setUsbSuspendDisconnectEnabled', value)
  ),
  setDockPowerOffEnabled: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setDockPowerOffEnabled', value)
  ),
  setWakeOnConnectEnabled: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setWakeOnConnectEnabled', value)
  ),
  setSleepKeybindEnabled: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setSleepKeybindEnabled', value)
  ),
  setSpeakerVolumeShortcutEnabled: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setSpeakerVolumeShortcutEnabled', value)
  ),
  setControllerPowerSavingEnabled: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setControllerPowerSavingEnabled', value)
  ),
  setLaunchAtStartupEnabled: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setLaunchAtStartupEnabled', value)
  ),
  setStartHiddenEnabled: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setStartHiddenEnabled', value)
  ),
  setShowBatteryPercentTrayIcon: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setShowBatteryPercentTrayIcon', value)
  ),
  setCloseButtonQuits: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setCloseButtonQuits', value)
  ),
  markKitsuneInputLaunchOfferShown: (): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:markKitsuneInputLaunchOfferShown')
  ),
  setUiScalePercent: (value: UiScalePercent): Promise<BridgeSnapshot> => ipcRenderer.invoke('bridge:setUiScalePercent', value),
  setUiTextScalePercent: (value: UiTextScalePercent): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setUiTextScalePercent', value)
  ),
  setUiLocale: (value: UiLocalePreference): Promise<BridgeSnapshot> => ipcRenderer.invoke('bridge:setUiLocale', value),
  setUiThemePreset: (value: UiThemePreset): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setUiThemePreset', value)
  ),
  setPollingRateMode: (value: PollingRateMode): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setPollingRateMode', value)
  ),
  setHostPersonaMode: (value: HostPersonaMode): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setHostPersonaMode', value)
  ),
  sleepController: (): Promise<BridgeSnapshot> => ipcRenderer.invoke('bridge:sleepController'),
  requestControllerScan: (): Promise<BridgeSnapshot> => ipcRenderer.invoke('bridge:requestControllerScan'),
  forgetControllerPairings: (): Promise<BridgeSnapshot> => ipcRenderer.invoke('bridge:forgetControllerPairings'),
  forgetControllerPairing: (bluetoothAddress: string): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:forgetControllerPairing', bluetoothAddress)
  ),
  mountPicoBootloader: (): Promise<PicoFirmwareActionResult> => (
    ipcRenderer.invoke('bridge:mountPicoBootloader')
  ),
  cancelBootloaderConfirmation: (): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:cancelBootloaderConfirmation')
  ),
  getWakeOnLan: async (): Promise<WakeOnLanMetadata> => unwrapWakeOnLanResult(
    await ipcRenderer.invoke('bridge:getWakeOnLan')
  ),
  getWakeOnLanTargets: async (refresh = false): Promise<WakeOnLanTarget[]> => unwrapWakeOnLanResult(
    await ipcRenderer.invoke('bridge:getWakeOnLanTargets', refresh)
  ),
  getWakeOnLanReadiness: async (targetMac: string, refresh = false): Promise<WakeOnLanReadiness> => unwrapWakeOnLanResult(
    await ipcRenderer.invoke('bridge:getWakeOnLanReadiness', targetMac, refresh)
  ),
  configureWakeOnLan: async (input: WakeOnLanConfigurationInput): Promise<WakeOnLanMetadata> => unwrapWakeOnLanResult(
    await ipcRenderer.invoke('bridge:configureWakeOnLan', input)
  ),
  setWakeOnLanEnabled: async (enabled: boolean): Promise<WakeOnLanMetadata> => unwrapWakeOnLanResult(
    await ipcRenderer.invoke('bridge:setWakeOnLanEnabled', enabled)
  ),
  forgetWakeOnLan: async (): Promise<WakeOnLanMetadata> => unwrapWakeOnLanResult(
    await ipcRenderer.invoke('bridge:forgetWakeOnLan')
  ),
  cancelWakeOnLan: async (): Promise<void> => unwrapWakeOnLanResult(
    await ipcRenderer.invoke('bridge:cancelWakeOnLan')
  ),
  flashPicoFirmware: (): Promise<PicoFirmwareActionResult> => (
    ipcRenderer.invoke('bridge:flashPicoFirmware')
  ),
  nukePicoFlash: (): Promise<PicoFirmwareActionResult> => (
    ipcRenderer.invoke('bridge:nukePicoFlash')
  ),
  setNotifyControllerConnection: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setNotifyControllerConnection', value)
  ),
  setNotifyLowBattery: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setNotifyLowBattery', value)
  ),
  setNotifyPersonaChange: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setNotifyPersonaChange', value)
  ),
  setNotifyMicMute: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setNotifyMicMute', value)
  ),
  testNotification: (): Promise<BridgeSnapshot> => ipcRenderer.invoke('bridge:testNotification'),
  testHaptics: (): Promise<BridgeSnapshot> => ipcRenderer.invoke('bridge:testHaptics'),
  testSpeaker: (): Promise<BridgeSnapshot> => ipcRenderer.invoke('bridge:testSpeaker'),
  testClassicRumble: (): Promise<BridgeSnapshot> => ipcRenderer.invoke('bridge:testClassicRumble'),
  testAdaptiveTriggers: (mode?: TriggerTestMode, target?: TriggerTestTarget): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:testAdaptiveTriggers', mode, target)
  ),
  previewAdaptiveTriggerEffect: (effect: AdaptiveTriggerPreviewEffect): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:previewAdaptiveTriggerEffect', effect)
  ),
  applyAdaptiveTriggerEffect: (effect: AdaptiveTriggerPreviewEffect): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:applyAdaptiveTriggerEffect', effect)
  ),
  resetAdaptiveTriggers: (): Promise<BridgeSnapshot> => ipcRenderer.invoke('bridge:resetAdaptiveTriggers'),
  restoreDefaults: (): Promise<BridgeSnapshot> => ipcRenderer.invoke('bridge:restoreDefaults'),
  setButtonRemap: (buttonId: RemapButtonId, targetId: RemapButtonId): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setButtonRemap', buttonId, targetId)
  ),
  selectButtonRemappingProfile: (profileId: string): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:selectButtonRemappingProfile', profileId)
  ),
  saveButtonRemappingProfile: (name?: string): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:saveButtonRemappingProfile', name)
  ),
  updateButtonRemappingProfile: (profileId: string): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:updateButtonRemappingProfile', profileId)
  ),
  renameButtonRemappingProfile: (profileId: string, name: string): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:renameButtonRemappingProfile', profileId, name)
  ),
  deleteButtonRemappingProfile: (profileId: string): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:deleteButtonRemappingProfile', profileId)
  ),
  restoreButtonRemappingDefaults: (): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:restoreButtonRemappingDefaults')
  ),
  setChordConfiguration: (functions: ChordFunction[], assignments: ChordAssignment[]): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setChordConfiguration', functions, assignments)
  ),
  setEdgeProfileSwitchingBlocked: (value: boolean): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setEdgeProfileSwitchingBlocked', value)
  ),
  setChordFunctions: (functions: ChordFunction[]): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setChordFunctions', functions)
  ),
  setChordAssignments: (assignments: ChordAssignment[]): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:setChordAssignments', assignments)
  ),
  repairWindowsDeviceCache: (): Promise<WindowsDeviceCleanupResult> => (
    ipcRenderer.invoke('bridge:repairWindowsDeviceCache')
  ),
  selectFirmwareLogDirectory: (): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:selectFirmwareLogDirectory')
  ),
  clearFirmwareLogDirectory: (): Promise<BridgeSnapshot> => (
    ipcRenderer.invoke('bridge:clearFirmwareLogDirectory')
  ),
  getDiagnostics: (): Promise<BridgeDiagnostics> => ipcRenderer.invoke('bridge:getDiagnostics'),
  getAppVersion: (): Promise<string> => ipcRenderer.invoke('app:getVersion'),
  minimizeWindow: (): Promise<void> => ipcRenderer.invoke('window:minimize'),
  toggleMaximizeWindow: (): Promise<void> => ipcRenderer.invoke('window:toggleMaximize'),
  isWindowMaximized: (): Promise<boolean> => ipcRenderer.invoke('window:isMaximized'),
  hideWindow: (): Promise<void> => ipcRenderer.invoke('window:hide'),
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke('window:openExternal', url),
  onWindowMaximizedChange: (callback: (maximized: boolean) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, maximized: boolean) => callback(maximized);
    ipcRenderer.on('window:maximizedChanged', listener);
    return () => ipcRenderer.removeListener('window:maximizedChanged', listener);
  },
  onSnapshot: (callback: (snapshot: BridgeSnapshot) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, snapshot: BridgeSnapshot) => callback(snapshot);
    ipcRenderer.on('bridge:snapshot', listener);
    return () => ipcRenderer.removeListener('bridge:snapshot', listener);
  }
};

contextBridge.exposeInMainWorld('bridge', api);

export type BridgeApi = typeof api;
