import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type ChordFunction,
  DEFAULT_BUTTON_REMAP_PROFILE_ID,
  DEFAULT_CONTROLLER_PROFILE_ID,
  MAX_CHORD_FUNCTION_NAME_LENGTH
} from '../shared/protocol';
import type { ChordAssignment } from '../shared/protocol';
import {
  CURRENT_SETTINGS_SCHEMA_VERSION,
  DEFAULT_SETTINGS,
  SettingsStore,
  normalizeUiLocalePreference,
  normalizeUiScalePercent,
  normalizeUiTextScalePercent
} from './settings-store';

describe('SettingsStore', () => {
  const tempDirs: string[] = [];

  function tempUserDataPath(): string {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'ds5-settings-store-'));
    tempDirs.push(tempDir);
    return tempDir;
  }

  function persistedSettings(userDataPath: string): Record<string, unknown> {
    return JSON.parse(readFileSync(path.join(userDataPath, 'settings.json'), 'utf8')) as Record<string, unknown>;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      const tempDir = tempDirs.pop();
      if (tempDir) {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }
  });

  it('writes settings atomically and skips rewriting unchanged settings', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);
    const filePath = path.join(userDataPath, 'settings.json');
    store.update({ hapticsGainPercent: 80 });
    expect(persistedSettings(userDataPath).hapticsGainPercent).toBe(80);
    expect(existsSync(`${filePath}.tmp`)).toBe(false);

    // A marker survives an update that changes nothing.
    writeFileSync(filePath, readFileSync(filePath, 'utf8').replace('"hapticsGainPercent": 80', '"hapticsGainPercent": 79'));
    store.update({ hapticsGainPercent: 80 });
    expect(persistedSettings(userDataPath).hapticsGainPercent).toBe(79);
    store.update({ hapticsGainPercent: 70 });
    expect(persistedSettings(userDataPath).hapticsGainPercent).toBe(70);
  });

  it('starts with the protected default controller profile and base settings', () => {
    const store = new SettingsStore(tempUserDataPath());
    const settings = store.get();

    expect(settings.selectedControllerProfileId).toBe(DEFAULT_CONTROLLER_PROFILE_ID);
    expect(settings.controllerProfiles).toHaveLength(1);
    expect(settings.controllerProfiles[0]).toMatchObject({
      id: DEFAULT_CONTROLLER_PROFILE_ID,
      name: 'Default',
      settings: {
        speakerVolumePercent: 100,
        micVolumePercent: 100,
        micMuted: false,
        duplexMicEnabled: true,
        feedbackBoostEnabled: false,
        lightbarColor: '#0000ff'
      }
    });
    expect(settings.duplexMicEnabled).toBe(true);
    expect(settings.uiThemePreset).toBe('dark');
    expect(settings.micVolumePercent).toBe(100);
    expect(settings.micMuted).toBe(false);
    expect(settings.lightbarColor).toBe('#0000ff');
    expect(settings.showBatteryPercentTrayIcon).toBe(false);
    expect(settings.kitsuneInputPromotionDismissed).toBe(false);
    expect(settings.wakeOnConnectEnabled).toBe(true);
  });

  it('persists the app-wide Kitsune Input promotion dismissal across controller resets', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);

    expect(store.update({ kitsuneInputPromotionDismissed: true }).kitsuneInputPromotionDismissed).toBe(true);
    expect(persistedSettings(userDataPath).kitsuneInputPromotionDismissed).toBe(true);
    expect(new SettingsStore(userDataPath).get().kitsuneInputPromotionDismissed).toBe(true);
    expect(store.restoreDefaults().kitsuneInputPromotionDismissed).toBe(true);
  });

  it('keeps an earlier promotion dismissal and starts existing users with the offer unshown', () => {
    const userDataPath = tempUserDataPath();
    writeFileSync(path.join(userDataPath, 'settings.json'), JSON.stringify({
      settingsSchemaVersion: 5,
      kitsuneInputPromotionDismissed: true
    }), 'utf8');

    const store = new SettingsStore(userDataPath);
    expect(store.get().kitsuneInputPromotionDismissed).toBe(true);
    expect(store.get().kitsuneInputLaunchOfferShown).toBe(false);
    expect(new SettingsStore(tempUserDataPath()).get().kitsuneInputLaunchOfferShown).toBe(false);
  });

  it('keeps the one-time Kitsune Input offer shown through restarts, resets, and presets', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);
    store.applyPreset('custom');

    expect(store.update({ kitsuneInputLaunchOfferShown: true }).kitsuneInputLaunchOfferShown).toBe(true);
    expect(persistedSettings(userDataPath).kitsuneInputLaunchOfferShown).toBe(true);
    expect(new SettingsStore(userDataPath).get().kitsuneInputLaunchOfferShown).toBe(true);
    expect(store.restoreDefaults().kitsuneInputLaunchOfferShown).toBe(true);
    expect(store.applyPreset('balanced').kitsuneInputLaunchOfferShown).toBe(true);
    expect(store.applyPreset('custom').kitsuneInputLaunchOfferShown).toBe(true);
  });

  it('persists the wake-on-connect preference', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);

    const updated = store.update({ wakeOnConnectEnabled: false });

    expect(updated.wakeOnConnectEnabled).toBe(false);
    expect(persistedSettings(userDataPath).wakeOnConnectEnabled).toBe(false);
    expect(new SettingsStore(userDataPath).get().wakeOnConnectEnabled).toBe(false);
  });

  it('persists the DualSense Edge persona', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);

    expect(store.update({ hostPersonaMode: 'dualsense-edge' }).hostPersonaMode)
      .toBe('dualsense-edge');
    expect(new SettingsStore(userDataPath).get().hostPersonaMode).toBe('dualsense-edge');
  });

  it('persists per-stick radial deadzones in the selected controller profile', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);

    const updated = store.update({
      leftStickRadialDeadzonePercent: 12.4,
      rightStickRadialDeadzonePercent: 99
    });

    expect(updated.leftStickRadialDeadzonePercent).toBe(12);
    expect(updated.rightStickRadialDeadzonePercent).toBe(50);
    expect(updated.selectedControllerProfileId).toBe('custom');
    expect(updated.controllerProfiles.find((profile) => profile.id === 'custom')?.settings).toMatchObject({
      leftStickRadialDeadzonePercent: 12,
      rightStickRadialDeadzonePercent: 50
    });
    expect(new SettingsStore(userDataPath).get()).toMatchObject({
      leftStickRadialDeadzonePercent: 12,
      rightStickRadialDeadzonePercent: 50
    });
  });

  it('migrates legacy custom-only profile data without stealing selection', () => {
    const userDataPath = tempUserDataPath();
    writeFileSync(path.join(userDataPath, 'settings.json'), JSON.stringify({
      selectedControllerProfileId: 'profile-personalized',
      duplexMicEnabled: true,
      micMuted: false,
      controllerProfiles: [{
        id: 'profile-personalized',
        name: 'Personalized',
        settings: {
          speakerVolumePercent: 30,
          micMuted: false,
          duplexMicEnabled: true
        }
      }]
    }), 'utf8');

    const settings = new SettingsStore(userDataPath).get();

    expect(settings.controllerProfiles.map((profile) => profile.name)).toEqual(['Default', 'Personalized']);
    expect(settings.selectedControllerProfileId).toBe('profile-personalized');
    expect(settings.controllerProfiles.find((profile) => profile.id === 'profile-personalized')?.settings).toMatchObject({
      speakerVolumePercent: 30,
      micMuted: false,
      duplexMicEnabled: true
    });
    expect(settings.micMuted).toBe(false);
    expect(settings.duplexMicEnabled).toBe(true);
    expect(settings.controllerProfiles.find((profile) => profile.id === DEFAULT_CONTROLLER_PROFILE_ID)?.settings.speakerVolumePercent).toBe(100);
  });

  it('auto-forks default controller changes into a saved custom profile', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);

    const updated = store.update({
      speakerVolumePercent: 35,
      hapticsGainPercent: 70,
      lightbarBrightnessPercent: 60
    });

    expect(updated.selectedControllerProfileId).toBe('custom');
    expect(updated.controllerProfiles.map((profile) => profile.name)).toEqual(['Default', 'Custom']);
    expect(updated.controllerProfiles.find((profile) => profile.id === DEFAULT_CONTROLLER_PROFILE_ID)?.settings).toMatchObject({
      speakerVolumePercent: 100,
      hapticsGainPercent: 100,
      lightbarBrightnessPercent: 100
    });
    expect(updated.controllerProfiles.find((profile) => profile.id === 'custom')?.settings).toMatchObject({
      speakerVolumePercent: 35,
      hapticsGainPercent: 70,
      lightbarBrightnessPercent: 60
    });

    const restartedSettings = new SettingsStore(userDataPath).get();
    expect(restartedSettings.selectedControllerProfileId).toBe('custom');
    expect(restartedSettings.speakerVolumePercent).toBe(35);
  });

  it('persists boosted feedback gains in controller profiles', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);

    const updated = store.update({
      feedbackBoostEnabled: true,
      hapticsGainPercent: 500,
      classicRumbleGainPercent: 480
    });

    expect(updated.feedbackBoostEnabled).toBe(true);
    expect(updated.hapticsGainPercent).toBe(500);
    expect(updated.classicRumbleGainPercent).toBe(480);
    expect(updated.controllerProfiles.find((profile) => profile.id === 'custom')?.settings).toMatchObject({
      feedbackBoostEnabled: true,
      hapticsGainPercent: 500,
      classicRumbleGainPercent: 480
    });

    const restartedSettings = new SettingsStore(userDataPath).get();
    expect(restartedSettings.feedbackBoostEnabled).toBe(true);
    expect(restartedSettings.hapticsGainPercent).toBe(500);
    expect(restartedSettings.classicRumbleGainPercent).toBe(480);
  });

  it('saves, renames, updates, and deletes custom controller profiles while protecting default', () => {
    vi.spyOn(Date, 'now')
      .mockReturnValueOnce(0x12345)
      .mockReturnValueOnce(0x12346);
    const store = new SettingsStore(tempUserDataPath());

    const saved = store.saveControllerProfile('Couch');
    const profileId = saved.selectedControllerProfileId;
    expect(profileId).toMatch(/^profile-/);
    expect(saved.controllerProfiles.find((profile) => profile.id === profileId)?.name).toBe('Couch');

    const renamedDefault = store.renameControllerProfile(DEFAULT_CONTROLLER_PROFILE_ID, 'Base');
    expect(renamedDefault.controllerProfiles.find((profile) => profile.id === DEFAULT_CONTROLLER_PROFILE_ID)?.name).toBe('Default');

    const renamed = store.renameControllerProfile(profileId, 'Desk');
    expect(renamed.controllerProfiles.find((profile) => profile.id === profileId)?.name).toBe('Desk');

    store.update({ speakerVolumePercent: 42 });
    const savedProfile = store.updateControllerProfile(profileId);
    expect(savedProfile.controllerProfiles.find((profile) => profile.id === profileId)?.settings.speakerVolumePercent).toBe(42);

    const deletedDefault = store.deleteControllerProfile(DEFAULT_CONTROLLER_PROFILE_ID);
    expect(deletedDefault.controllerProfiles.some((profile) => profile.id === DEFAULT_CONTROLLER_PROFILE_ID)).toBe(true);

    const deleted = store.deleteControllerProfile(profileId);
    expect(deleted.selectedControllerProfileId).toBe(DEFAULT_CONTROLLER_PROFILE_ID);
    expect(deleted.controllerProfiles.map((profile) => profile.id)).toEqual([DEFAULT_CONTROLLER_PROFILE_ID]);
  });

  it('restores the default profile to base settings without discarding custom profiles', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);
    store.saveControllerProfile('Personalized');
    store.update({ speakerVolumePercent: 25 });
    store.updateControllerProfile(store.get().selectedControllerProfileId);

    const restored = store.restoreDefaults();

    expect(restored.selectedControllerProfileId).toBe(DEFAULT_CONTROLLER_PROFILE_ID);
    expect(restored.controllerProfiles.map((profile) => profile.name)).toEqual(['Default', 'Personalized']);
    expect(restored.controllerProfiles[0]?.settings).toMatchObject({
      speakerVolumePercent: 100,
      lightbarColor: '#0000ff'
    });
    expect(restored.speakerVolumePercent).toBe(100);
    expect(persistedSettings(userDataPath).selectedControllerProfileId).toBe(DEFAULT_CONTROLLER_PROFILE_ID);
  });

  it('returns defensive copies so callers cannot mutate in-memory settings', () => {
    const store = new SettingsStore(tempUserDataPath());

    const firstRead = store.get();
    firstRead.controllerProfiles[0]!.settings.speakerVolumePercent = 1;
    firstRead.buttonRemappingProfiles[0]!.mappings.cross = 'circle';
    firstRead.buttonRemappingDraft.cross = 'circle';

    const secondRead = store.get();
    expect(secondRead.controllerProfiles[0]!.settings.speakerVolumePercent).toBe(100);
    expect(secondRead.buttonRemappingProfiles[0]!.mappings.cross).toBe('cross');
    expect(secondRead.buttonRemappingDraft.cross).toBe('cross');

    const updated = store.update({ speakerVolumePercent: 35 });
    updated.controllerProfiles.find((profile) => profile.id === 'custom')!.settings.speakerVolumePercent = 2;
    updated.buttonRemappingDraft.square = 'triangle';

    const afterMutation = store.get();
    expect(afterMutation.speakerVolumePercent).toBe(35);
    expect(afterMutation.controllerProfiles.find((profile) => profile.id === 'custom')?.settings.speakerVolumePercent).toBe(35);
    expect(afterMutation.buttonRemappingDraft.square).toBe('square');
  });

  it('persists the battery tray icon preference', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);

    const updated = store.update({ showBatteryPercentTrayIcon: true });

    expect(updated.showBatteryPercentTrayIcon).toBe(true);
    expect(persistedSettings(userDataPath).showBatteryPercentTrayIcon).toBe(true);
    expect(new SettingsStore(userDataPath).get().showBatteryPercentTrayIcon).toBe(true);
  });

  it('keeps the window in the tray on close unless quitting there is persisted', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);
    expect(store.get().closeButtonQuits).toBe(false);

    expect(store.update({ closeButtonQuits: true }).closeButtonQuits).toBe(true);
    expect(persistedSettings(userDataPath).closeButtonQuits).toBe(true);
    expect(new SettingsStore(userDataPath).get().closeButtonQuits).toBe(true);
  });

  it('defaults Start Hidden off, including for settings saved before it existed', () => {
    expect(DEFAULT_SETTINGS.startHiddenEnabled).toBe(false);
    expect(new SettingsStore(tempUserDataPath()).get().startHiddenEnabled).toBe(false);

    const legacyPath = tempUserDataPath();
    writeFileSync(path.join(legacyPath, 'settings.json'), JSON.stringify({
      settingsSchemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION,
      launchAtStartupEnabled: true,
      closeButtonQuits: true
    }), 'utf8');
    const legacy = new SettingsStore(legacyPath).get();
    expect(legacy.startHiddenEnabled).toBe(false);
    expect(legacy.launchAtStartupEnabled).toBe(true);

    const invalidPath = tempUserDataPath();
    writeFileSync(path.join(invalidPath, 'settings.json'), JSON.stringify({ startHiddenEnabled: 'yes' }), 'utf8');
    expect(new SettingsStore(invalidPath).get().startHiddenEnabled).toBe(false);
  });

  it('persists Start Hidden', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);

    expect(store.update({ startHiddenEnabled: true }).startHiddenEnabled).toBe(true);
    expect(persistedSettings(userDataPath).startHiddenEnabled).toBe(true);
    expect(new SettingsStore(userDataPath).get().startHiddenEnabled).toBe(true);
    expect(store.update({ startHiddenEnabled: false }).startHiddenEnabled).toBe(false);
    expect(new SettingsStore(userDataPath).get().startHiddenEnabled).toBe(false);
  });

  it('normalizes and persists audio interleave settings', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);

    store.update({
      audioInterleaveMaxConsecutiveAudioSends: 1000,
      audioInterleaveStateMaxAgeUs: 10
    });

    const reloaded = new SettingsStore(userDataPath).get();
    expect(reloaded.audioInterleaveMaxConsecutiveAudioSends).toBe(64);
    expect(reloaded.audioInterleaveStateMaxAgeUs).toBe(250);
  });

  it('persists the firmware log folder across restarts and controller default restores', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);
    const firmwareLogDirectory = path.join(userDataPath, 'firmware logs');

    store.update({ firmwareLogDirectory });
    expect(new SettingsStore(userDataPath).get().firmwareLogDirectory).toBe(firmwareLogDirectory);

    const restored = store.restoreDefaults();
    expect(restored.firmwareLogDirectory).toBe(firmwareLogDirectory);
    expect(persistedSettings(userDataPath).firmwareLogDirectory).toBe(firmwareLogDirectory);
  });

  it('normalizes and persists chord functions and assignments', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);

    const updated = store.setChordConfiguration([{
      id: 'open-task-manager',
      name: 'Open Task Manager',
      type: 'keyboard',
      keys: ['Ctrl', 'Shift', 'Esc', 'Extra', 'Ignored']
    }, {
      id: 'media-play',
      name: 'Play Pause',
      type: 'media',
      action: 'play-pause'
    }], ([{
      id: 'ps-triangle',
      kind: 'chord',
      starter: 'ps',
      button: 'triangle',
      functionId: 'open-task-manager'
    }, {
      id: 'duplicate-ps-triangle',
      kind: 'chord',
      starter: 'ps',
      button: 'triangle',
      functionId: 'media-play'
    }, {
      id: 'reserved-lfn-square',
      kind: 'chord',
      starter: 'lfn',
      button: 'square',
      functionId: 'media-play'
    }, {
      id: 'missing-function',
      kind: 'button',
      button: 'create',
      functionId: 'missing'
    }] as unknown as ChordAssignment[]));

    expect(updated.chordFunctions[0]).toMatchObject({
      id: 'open-task-manager',
      name: 'Open Task Manager'.slice(0, MAX_CHORD_FUNCTION_NAME_LENGTH),
      keys: ['Ctrl', 'Shift', 'Esc', 'Extra']
    });
    expect(updated.chordAssignments).toEqual([{
      id: 'ps-triangle',
      kind: 'chord',
      starter: 'ps',
      button: 'triangle',
      functionId: 'open-task-manager'
    }, {
      id: 'duplicate-ps-triangle',
      kind: 'chord',
      starter: 'ps',
      button: 'triangle',
      functionId: 'media-play'
    }, {
      id: 'reserved-lfn-square',
      kind: 'chord',
      starter: 'lfn',
      button: 'square',
      functionId: 'media-play'
    }]);
    expect(new SettingsStore(userDataPath).get().chordAssignments).toEqual(updated.chordAssignments);
  });

  it('persists the Edge profile blocker with reserved chord assignments', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);
    const functions: ChordFunction[] = [{
      id: 'edge-action',
      name: 'Edge Action',
      type: 'keyboard',
      keys: ['F13']
    }];
    const assignments: ChordAssignment[] = [{
      id: 'lfn-triangle',
      kind: 'chord',
      starter: 'lfn',
      button: 'triangle',
      functionId: 'edge-action'
    }];

    store.update({ edgeProfileSwitchingBlocked: true });
    const updated = store.setChordConfiguration(functions, assignments);

    expect(updated.edgeProfileSwitchingBlocked).toBe(true);
    expect(updated.chordAssignments).toEqual(assignments);
    expect(new SettingsStore(userDataPath).get()).toMatchObject({
      edgeProfileSwitchingBlocked: true,
      chordAssignments: assignments
    });
  });

  it('preserves notch controller-setting chord functions', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);
    const functions: ChordFunction[] = [{
      id: 'speaker-up',
      name: 'Speaker Up',
      type: 'controller-setting',
      action: 'speaker-up',
      stepPercent: 3
    }, {
      id: 'triggers-down',
      name: 'Triggers Down',
      type: 'controller-setting',
      action: 'triggers-down',
      stepPercent: 25
    }, {
      id: 'persona-xbox',
      name: 'Xbox Persona',
      type: 'controller-setting',
      action: 'persona-xbox',
      stepPercent: 10
    }];

    const updated = store.setChordFunctions(functions);

    expect(updated.chordFunctions).toEqual(functions);
    expect(new SettingsStore(userDataPath).get().chordFunctions).toEqual(functions);
  });

  it('normalizes controller-setting chord step percent', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);

    const updated = store.setChordFunctions([{
      id: 'haptics-up',
      name: 'Haptics Up',
      type: 'controller-setting',
      action: 'haptics-up'
    }, {
      id: 'speaker-up',
      name: 'Speaker Up',
      type: 'controller-setting',
      action: 'speaker-up',
      stepPercent: 500
    }] as unknown as ChordFunction[]);

    expect(updated.chordFunctions).toEqual([{
      id: 'haptics-up',
      name: 'Haptics Up',
      type: 'controller-setting',
      action: 'haptics-up',
      stepPercent: 20
    }, {
      id: 'speaker-up',
      name: 'Speaker Up',
      type: 'controller-setting',
      action: 'speaker-up',
      stepPercent: 100
    }]);
  });

  it('deduplicates persisted custom profiles while preserving the selected winner', () => {
    const userDataPath = tempUserDataPath();
    writeFileSync(path.join(userDataPath, 'settings.json'), JSON.stringify({
      selectedControllerProfileId: 'profile-dupe',
      controllerProfiles: [{
        id: 'profile-dupe',
        name: 'First',
        settings: {
          speakerVolumePercent: 25
        }
      }, {
        id: 'profile-dupe',
        name: 'Second',
        settings: {
          speakerVolumePercent: 55,
          micVolumePercent: 40
        }
      }],
      selectedButtonRemappingProfileId: 'remap-dupe',
      buttonRemappingProfiles: [{
        id: 'remap-dupe',
        name: 'Arcade',
        mappings: {
          cross: 'circle'
        }
      }, {
        id: 'remap-dupe',
        name: 'Southpaw',
        mappings: {
          cross: 'square',
          circle: 'cross'
        }
      }]
    }), 'utf8');

    const settings = new SettingsStore(userDataPath).get();

    expect(settings.controllerProfiles.map((profile) => profile.name)).toEqual(['Default', 'Second']);
    expect(settings.selectedControllerProfileId).toBe('profile-dupe');
    expect(settings.controllerProfiles.find((profile) => profile.id === 'profile-dupe')?.settings).toMatchObject({
      speakerVolumePercent: 55,
      micVolumePercent: 40
    });
    expect(settings.buttonRemappingProfiles.map((profile) => profile.name)).toEqual(['Default', 'Southpaw']);
    expect(settings.selectedButtonRemappingProfileId).toBe('remap-dupe');
    expect(settings.buttonRemappingProfiles.find((profile) => profile.id === 'remap-dupe')?.mappings).toMatchObject({
      cross: 'square',
      circle: 'cross'
    });
  });

  it('recovers from corrupt settings files and can persist fresh settings afterward', () => {
    const userDataPath = tempUserDataPath();
    writeFileSync(path.join(userDataPath, 'settings.json'), '{ not json', 'utf8');

    const store = new SettingsStore(userDataPath);
    expect(store.get().selectedControllerProfileId).toBe(DEFAULT_CONTROLLER_PROFILE_ID);

    store.update({ speakerVolumePercent: 45 });
    expect(persistedSettings(userDataPath).speakerVolumePercent).toBe(45);
  });

  it('keeps speaker gain global instead of storing it in controller profiles', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);

    const updated = store.update({ speakerGainLevel: 6 });

    expect(updated.speakerGainLevel).toBe(6);
    expect(updated.controllerProfiles[0]?.settings).not.toHaveProperty('speakerGainLevel');
    expect(persistedSettings(userDataPath).speakerGainLevel).toBe(6);
  });

  it('keeps the speaker options off by default and out of controller profiles', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);
    expect(store.get()).toMatchObject({ speakerGainAutoEnabled: false, headphonesOnlyEnabled: false });

    const updated = store.update({ speakerGainAutoEnabled: true, headphonesOnlyEnabled: true });

    expect(updated).toMatchObject({ speakerGainAutoEnabled: true, headphonesOnlyEnabled: true });
    expect(updated.controllerProfiles[0]?.settings).not.toHaveProperty('speakerGainAutoEnabled');
    expect(updated.controllerProfiles[0]?.settings).not.toHaveProperty('headphonesOnlyEnabled');
    expect(new SettingsStore(userDataPath).get()).toMatchObject({ speakerGainAutoEnabled: true, headphonesOnlyEnabled: true });
    expect(store.restoreDefaults()).toMatchObject({ speakerGainAutoEnabled: false, headphonesOnlyEnabled: false });
  });

  it('persists automatic lightbar restore as a global setting', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);

    const updated = store.update({ lightbarRestoreEnabled: false });

    expect(updated.lightbarRestoreEnabled).toBe(false);
    expect(updated.controllerProfiles[0]?.settings).not.toHaveProperty('lightbarRestoreEnabled');
    expect(persistedSettings(userDataPath).lightbarRestoreEnabled).toBe(false);
    expect(new SettingsStore(userDataPath).get().lightbarRestoreEnabled).toBe(false);
  });

  it('defaults charging dock power-off on and persists turning it off', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);
    expect(store.get().dockPowerOffEnabled).toBe(true);

    const updated = store.update({ dockPowerOffEnabled: false });

    expect(updated.dockPowerOffEnabled).toBe(false);
    expect(updated.controllerProfiles[0]?.settings).not.toHaveProperty('dockPowerOffEnabled');
    expect(persistedSettings(userDataPath).dockPowerOffEnabled).toBe(false);
    expect(new SettingsStore(userDataPath).get().dockPowerOffEnabled).toBe(false);
  });

  it('turns charging dock power-off on for settings saved without it', () => {
    const userDataPath = tempUserDataPath();
    writeFileSync(path.join(userDataPath, 'settings.json'), JSON.stringify({
      idleDisconnectEnabled: false,
      dockPowerOffEnabled: 'no'
    }), 'utf8');

    const settings = new SettingsStore(userDataPath).get();

    expect(settings.idleDisconnectEnabled).toBe(false);
    expect(settings.dockPowerOffEnabled).toBe(true);
  });

  it('defaults the light bar battery mode off and persists valid modes only', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);
    expect(store.get().lightbarBatteryMode).toBe('off');

    const updated = store.update({ lightbarBatteryMode: 'battery-color' });
    expect(updated.lightbarBatteryMode).toBe('battery-color');
    expect(updated.controllerProfiles[0]?.settings).not.toHaveProperty('lightbarBatteryMode');
    expect(persistedSettings(userDataPath).lightbarBatteryMode).toBe('battery-color');
    expect(new SettingsStore(userDataPath).get().lightbarBatteryMode).toBe('battery-color');

    const rejected = store.update({ lightbarBatteryMode: 'rainbow' as never });
    expect(rejected.lightbarBatteryMode).toBe('off');
  });

  it('clamps haptics buffer length to the firmware-safe range', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);

    expect(store.update({ hapticsBufferLength: 2 }).hapticsBufferLength).toBe(16);
    expect(store.update({ hapticsBufferLength: 44.4 }).hapticsBufferLength).toBe(44);
    expect(store.update({ hapticsBufferLength: 255 }).hapticsBufferLength).toBe(128);
    expect(persistedSettings(userDataPath).hapticsBufferLength).toBe(128);
  });

  it('persists audio haptics app-session sources', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);

    const updated = store.update({
      audioReactiveHapticsSource: {
        kind: 'app-session',
        processId: 1234.6,
        displayName: ' Battlefront II ',
        executableName: 'starwarsbattlefrontii.exe',
        processPath: 'C:\\Games\\Battlefront\\starwarsbattlefrontii.exe',
        sessionIdentifier: 'session',
        sessionInstanceIdentifier: 'instance'
      }
    });

    expect(updated.audioReactiveHapticsSource).toEqual({
      kind: 'app-session',
      processId: 1235,
      displayName: 'Battlefront II',
      executableName: 'starwarsbattlefrontii.exe',
      processPath: 'C:\\Games\\Battlefront\\starwarsbattlefrontii.exe',
      sessionIdentifier: 'session',
      sessionInstanceIdentifier: 'instance'
    });
    expect(new SettingsStore(userDataPath).get().audioReactiveHapticsSource).toEqual(updated.audioReactiveHapticsSource);
  });

  it('auto-forks default button remapping changes into a saved custom profile', () => {
    vi.spyOn(Date, 'now').mockReturnValue(0x23456);
    const store = new SettingsStore(tempUserDataPath());

    const changedDraft = store.setButtonRemap('cross', 'circle');
    expect(changedDraft.selectedButtonRemappingProfileId).toBe('custom');
    expect(changedDraft.buttonRemappingProfiles.map((profile) => profile.name)).toEqual(['Default', 'Custom']);
    expect(changedDraft.buttonRemappingDraft.cross).toBe('circle');
    expect(changedDraft.buttonRemappingProfiles[0]?.mappings.cross).toBe('cross');
    expect(changedDraft.buttonRemappingProfiles.find((profile) => profile.id === 'custom')?.mappings.cross).toBe('circle');

    const blockedDefaultUpdate = store.updateButtonRemappingProfile(DEFAULT_BUTTON_REMAP_PROFILE_ID);
    expect(blockedDefaultUpdate.buttonRemappingProfiles[0]?.mappings.cross).toBe('cross');

    const updatedCustom = store.setButtonRemap('square', 'triangle');
    expect(updatedCustom.buttonRemappingProfiles.find((profile) => profile.id === 'custom')?.mappings.square).toBe('triangle');

    const saved = store.saveButtonRemappingProfile('FPS');
    const profileId = saved.selectedButtonRemappingProfileId;
    expect(saved.buttonRemappingProfiles.find((profile) => profile.id === profileId)?.mappings.cross).toBe('circle');

    const updated = store.setButtonRemap('square', 'options');
    expect(updated.buttonRemappingProfiles.find((profile) => profile.id === profileId)?.mappings.square).toBe('options');

    const renamedDefault = store.renameButtonRemappingProfile(DEFAULT_BUTTON_REMAP_PROFILE_ID, 'Base');
    expect(renamedDefault.buttonRemappingProfiles[0]?.name).toBe('Default');

    const deleted = store.deleteButtonRemappingProfile(profileId);
    expect(deleted.selectedButtonRemappingProfileId).toBe(DEFAULT_BUTTON_REMAP_PROFILE_ID);
    expect(deleted.buttonRemappingProfiles.map((profile) => profile.id)).toEqual([DEFAULT_BUTTON_REMAP_PROFILE_ID, 'custom']);
  });

  it('normalizes invalid persisted values back to safe defaults', () => {
    const userDataPath = tempUserDataPath();
    writeFileSync(path.join(userDataPath, 'settings.json'), JSON.stringify({
      uiScalePercent: 110,
      uiThemePreset: 'laserwave',
      lightbarColor: '#golden',
      speakerVolumePercent: 999,
      speakerGainLevel: 99,
      speakerGainAutoEnabled: 'yes',
      headphonesOnlyEnabled: 1,
      idleDisconnectTimeoutMinutes: -10,
      controllerProfiles: [{
        id: DEFAULT_CONTROLLER_PROFILE_ID,
        name: 'Modified Default',
        settings: {
          speakerVolumePercent: 1
        }
      }, {
        id: 'profile-personalized',
        name: 'Personalized',
        settings: {
          pollingRateMode: 'garbage',
          lightbarColor: '#123456'
        }
      }]
    }), 'utf8');

    const settings = new SettingsStore(userDataPath).get();

    // Unrecognized legacy scales keep the legacy default window size.
    expect(settings.uiScalePercent).toBe(80);
    expect(settings.uiTextScalePercent).toBe(DEFAULT_SETTINGS.uiTextScalePercent);
    expect(settings.uiThemePreset).toBe(DEFAULT_SETTINGS.uiThemePreset);
    expect(settings.lightbarColor).toBe(DEFAULT_SETTINGS.lightbarColor);
    expect(settings.speakerVolumePercent).toBe(100);
    expect(settings.speakerGainLevel).toBe(7);
    expect(settings.speakerGainAutoEnabled).toBe(false);
    expect(settings.headphonesOnlyEnabled).toBe(false);
    expect(settings.idleDisconnectTimeoutMinutes).toBe(1);
    expect(settings.controllerProfiles[0]?.name).toBe('Default');
    expect(settings.controllerProfiles[0]?.settings.speakerVolumePercent).toBe(100);
    expect(settings.controllerProfiles[1]?.settings.pollingRateMode).toBe(DEFAULT_SETTINGS.pollingRateMode);
    expect(settings.controllerProfiles[1]?.settings.lightbarColor).toBe('#123456');
  });

  it.each([
    [75, 60],
    [100, 80],
    [125, 100],
    [150, 120]
  ])('migrates the legacy %i%% UI scale to %i%% so the window keeps its size', (legacy, migrated) => {
    const userDataPath = tempUserDataPath();
    writeFileSync(path.join(userDataPath, 'settings.json'), JSON.stringify({
      settingsSchemaVersion: 4,
      uiScalePercent: legacy,
      customProfile: { uiScalePercent: legacy }
    }), 'utf8');

    const store = new SettingsStore(userDataPath);

    expect(store.get().uiScalePercent).toBe(migrated);
    store.update({ uiThemePreset: 'light' });
    expect(persistedSettings(userDataPath)).toMatchObject({
      settingsSchemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION,
      uiScalePercent: migrated
    });
    expect(new SettingsStore(userDataPath).get().uiScalePercent).toBe(migrated);
  });

  it('keeps the legacy default size when an old settings file has no UI scale', () => {
    const userDataPath = tempUserDataPath();
    writeFileSync(path.join(userDataPath, 'settings.json'), JSON.stringify({ uiThemePreset: 'kiwi' }), 'utf8');

    expect(new SettingsStore(userDataPath).get().uiScalePercent).toBe(80);
  });

  it('does not migrate UI scales saved by the current schema', () => {
    const userDataPath = tempUserDataPath();
    writeFileSync(path.join(userDataPath, 'settings.json'), JSON.stringify({
      settingsSchemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION,
      uiScalePercent: 100
    }), 'utf8');

    expect(new SettingsStore(userDataPath).get().uiScalePercent).toBe(100);
  });

  it('defaults new installs to the 100% scale and text size', () => {
    const settings = new SettingsStore(tempUserDataPath()).get();

    expect(settings.uiScalePercent).toBe(100);
    expect(settings.uiTextScalePercent).toBe(100);
  });

  it('normalizes and persists the text size', () => {
    expect(normalizeUiTextScalePercent(110)).toBe(110);
    expect(normalizeUiTextScalePercent(95)).toBe(100);
    expect(normalizeUiTextScalePercent('120')).toBe(100);
    expect(normalizeUiScalePercent(75)).toBe(DEFAULT_SETTINGS.uiScalePercent);
    expect(normalizeUiScalePercent(60)).toBe(60);

    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);
    store.update({ uiTextScalePercent: 120 });
    expect(persistedSettings(userDataPath).uiTextScalePercent).toBe(120);
    expect(new SettingsStore(userDataPath).get().uiTextScalePercent).toBe(120);
  });

  it('persists the selected UI theme preset', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);

    const updated = store.update({ uiThemePreset: 'kiwi' });

    expect(updated.uiThemePreset).toBe('kiwi');
    expect(persistedSettings(userDataPath).uiThemePreset).toBe('kiwi');
    expect(new SettingsStore(userDataPath).get().uiThemePreset).toBe('kiwi');
  });

  it('defaults the UI language to the system language and persists bundled choices', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);
    expect(store.get().uiLocale).toBe('system');

    store.update({ uiLocale: 'pt-BR' });
    expect(persistedSettings(userDataPath).uiLocale).toBe('pt-BR');
    expect(new SettingsStore(userDataPath).get().uiLocale).toBe('pt-BR');
  });

  it('normalizes saved UI languages to bundled catalogs or the system language', () => {
    expect(normalizeUiLocalePreference('system')).toBe('system');
    expect(normalizeUiLocalePreference('zh-CN')).toBe('zh-Hans');
    expect(normalizeUiLocalePreference('es-MX')).toBe('es-419');
    expect(normalizeUiLocalePreference('ru-RU')).toBe('ru');
    expect(normalizeUiLocalePreference('uk-UA')).toBe('uk');
    expect(normalizeUiLocalePreference('zh-TW')).toBe('system');
    expect(normalizeUiLocalePreference('klingon')).toBe('system');
    expect(normalizeUiLocalePreference(null)).toBe('system');

    const userDataPath = tempUserDataPath();
    writeFileSync(path.join(userDataPath, 'settings.json'), JSON.stringify({
      settingsSchemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION,
      uiLocale: 'tlh'
    }), 'utf8');
    expect(new SettingsStore(userDataPath).get().uiLocale).toBe('system');
  });

  it.each(['bubble-gum', 'pomegranate', 'kiwi'] as const)('accepts the %s theme preset', (preset) => {
    const userDataPath = tempUserDataPath();
    new SettingsStore(userDataPath).update({ uiThemePreset: preset });
    expect(new SettingsStore(userDataPath).get().uiThemePreset).toBe(preset);
  });

  it('normalizes and clones persisted bridge metadata and controller bindings', () => {
    const userDataPath = tempUserDataPath();
    const store = new SettingsStore(userDataPath);
    const savedProfile = store.saveControllerProfile('David');
    const profileId = savedProfile.selectedControllerProfileId;

    const updated = store.update({
      selectedBridgePath: 'winusb://bridge-a',
      bridgeIdentities: {
        AABBCCDDEEFF0011: {
          label: '  Living Room  ',
          containerId: '11111111-2222-3333-4444-555555555555'
        },
        invalid: { label: 'ignored', containerId: null }
      },
      controllerBindings: {
        AABBCCDDEEFF: profileId,
        '001122334455': 'missing-profile'
      }
    });

    expect(updated.selectedBridgePath).toBe('winusb://bridge-a');
    expect(updated.bridgeIdentities).toEqual({
      aabbccddeeff0011: {
        label: 'Living Room',
        containerId: '11111111-2222-3333-4444-555555555555'
      }
    });
    expect(updated.controllerBindings).toEqual({ aabbccddeeff: profileId });

    updated.bridgeIdentities.aabbccddeeff0011!.label = 'mutated';
    updated.controllerBindings.aabbccddeeff = DEFAULT_CONTROLLER_PROFILE_ID;
    expect(store.get().bridgeIdentities.aabbccddeeff0011?.label).toBe('Living Room');
    expect(store.get().controllerBindings.aabbccddeeff).toBe(profileId);
  });
});
