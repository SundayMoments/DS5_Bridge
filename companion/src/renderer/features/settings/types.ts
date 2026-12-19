import type { CompanionSettings, UiScalePercent, UiTextScalePercent, UiThemePreset } from '@shared/types';
import type { WakeOnLanApi } from '@shared/wake-on-lan-types';
import type { ResetEvidencePayload } from '@shared/protocol';
import type { SettingsFocusTarget } from './settings-navigation';

/** Everything the Settings page reads. Values come straight from the bridge snapshot. */
export interface SettingsPageModel {
  readonly settings: Pick<CompanionSettings,
    | 'uiScalePercent'
    | 'uiTextScalePercent'
    | 'uiThemePreset'
    | 'launchAtStartupEnabled'
    | 'startHiddenEnabled'
    | 'showBatteryPercentTrayIcon'
    | 'closeButtonQuits'
    | 'ledEnabled'
    | 'playerLedEnabled'
    | 'idleDisconnectEnabled'
    | 'idleDisconnectTimeoutMinutes'
    | 'usbSuspendDisconnectEnabled'
    | 'dockPowerOffEnabled'
    | 'wakeOnConnectEnabled'
    | 'controllerPowerSavingEnabled'
    | 'edgeProfileSwitchingBlocked'
    | 'sleepKeybindEnabled'
    | 'speakerVolumeShortcutEnabled'
    | 'speakerGainAutoEnabled'
    | 'headphonesOnlyEnabled'
    | 'lightbarRestoreEnabled'
    | 'notifyControllerConnection'
    | 'notifyLowBattery'
    | 'notifyPersonaChange'
    | 'notifyMicMute'
  >;
  /** The selected bridge is connected and can store settings. */
  readonly connected: boolean;
  /** Another app-wide action is running. */
  readonly busy: boolean;
  /** The running action, so firmware buttons can show their own progress. */
  readonly pendingAction: string | null;
  readonly support: {
    readonly usbSuspendDisconnect: boolean;
    readonly wakeOnConnect: boolean;
    readonly sleepController: boolean;
  };
  readonly focusTarget: SettingsFocusTarget | null;
  readonly picoFirmware: {
    readonly message: string | null;
    readonly error: string | null;
  };
  readonly wakeOnLan: {
    /** Changes when the bridge connects, disconnects or reconnects; the controller is tracked separately. */
    readonly connectionKey: string;
    readonly controllerConnected: boolean;
    /** A bridge is attached but its firmware is too old for the app. */
    readonly firmwareUpdateRequired: boolean;
  };
  /** The companion app's own version; null until the main process answers. */
  readonly appVersion: string | null;
  readonly bridgeHealth: {
    readonly firmwareVersion: string | null;
    /** A bridge is attached but its firmware is too old to report a version to this app. */
    readonly firmwareUpdateRequired?: boolean;
    /** Why the bridge last reset; null or missing when its firmware does not report it. */
    readonly resetEvidence: ResetEvidencePayload | null | undefined;
  };
}

export interface SettingsPageActions {
  setTheme(value: UiThemePreset): void;
  setUiScale(value: UiScalePercent): void;
  setTextScale(value: UiTextScalePercent): void;
  /** Accepts a catalog option; settings normalize it to a bundled language or the system language. */
  setLocale(value: string): void;
  toggleLaunchAtStartup(): void;
  toggleStartHidden(): void;
  toggleBatteryTrayIcon(): void;
  toggleCloseButtonQuits(): void;
  toggleControllerNotifications(): void;
  toggleLowBatteryNotifications(): void;
  togglePersonaNotifications(): void;
  toggleMicMuteNotifications(): void;
  setIdleDisconnectTimeout(minutes: number): void;
  toggleIdleDisconnect(): void;
  toggleUsbSuspendDisconnect(): void;
  toggleDockPowerOff(): void;
  toggleControllerPowerSaving(): void;
  toggleSpeakerGainAuto(): void;
  toggleHeadphonesOnly(): void;
  toggleLed(): void;
  togglePlayerLed(): void;
  toggleLightbarRestore(): void;
  toggleEdgeProfileSwitching(): void;
  toggleSleepShortcut(): void;
  toggleVolumeShortcut(): void;
  toggleWakeOnConnect(): void;
  mountPicoBootloader(): void;
  flashPicoFirmware(): void;
  nukePicoFlash(): void;
  openExternal(url: string): void;
  /** The bridge's Wake-on-LAN calls; each rejects with a message ready to show. */
  readonly wakeOnLan: WakeOnLanApi;
}
