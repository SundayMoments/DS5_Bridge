// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import type { TriggerTestMode } from '@shared/protocol';
import {
  TRIGGER_LAB_CUSTOM_PROFILES_STORAGE_KEY,
  loadTriggerLabCustomProfiles,
  normalizeTriggerLabEffect,
  triggerLabSliderRange,
  triggerLabVibrationHz
} from './model';

const MODES: TriggerTestMode[] = ['feedback', 'weapon', 'vibration'];

// src/bt.cpp trigger_position_from_percent.
function firmwareZone(percent: number): number {
  return Math.min(9, Math.floor((Math.min(100, percent) + 5) / 10));
}

// The zones src/bt.cpp set_custom_trigger_effect really sends for a mode.
function firmwareZones(mode: TriggerTestMode, startPercent: number, wallPercent: number) {
  let start = firmwareZone(startPercent);
  let wall = firmwareZone(wallPercent);
  if (mode === 'weapon') {
    start = Math.min(Math.max(start, 2), 7);
    wall = Math.min(Math.max(wall, start + 1), 8);
  }
  return { start, wall };
}

afterEach(() => {
  window.localStorage.clear();
});

describe('Trigger Lab ranges', () => {
  it('limits the weapon start to zones 2-7 and its wall to start + 1 zone up to zone 8', () => {
    expect(triggerLabSliderRange('weapon', 'startPercent')).toMatchObject({ kind: 'zone', min: 20, max: 70, step: 10 });
    expect(triggerLabSliderRange('weapon', 'wallPercent', 20)).toMatchObject({ kind: 'zone', min: 30, max: 80, step: 10 });
    expect(triggerLabSliderRange('weapon', 'wallPercent', 50)).toMatchObject({ min: 60, max: 80 });
    expect(triggerLabSliderRange('weapon', 'wallPercent', 70)).toMatchObject({ min: 80, max: 80 });
    // A start the weapon effect can't use is read as the start it really gets.
    expect(triggerLabSliderRange('weapon', 'wallPercent', 0)).toMatchObject({ min: 30, max: 80 });
  });

  it('lets feedback and vibration start anywhere from zone 0 to zone 9', () => {
    for (const mode of ['feedback', 'vibration'] as const) {
      expect(triggerLabSliderRange(mode, 'startPercent')).toMatchObject({ kind: 'zone', min: 0, max: 90, step: 10 });
    }
  });

  it('has no wall in feedback and a frequency in its place in vibration', () => {
    expect(triggerLabSliderRange('feedback', 'wallPercent')).toBeNull();
    expect(triggerLabSliderRange('vibration', 'wallPercent')).toMatchObject({ kind: 'level', min: 0, max: 100, step: 5 });
    for (const mode of MODES) {
      expect(triggerLabSliderRange(mode, 'forcePercent')).toMatchObject({ kind: 'level', min: 0, max: 100, step: 5 });
    }
  });
});

describe('normalizeTriggerLabEffect', () => {
  it('moves a weapon set to start at 0% to the 20% it really starts at', () => {
    expect(normalizeTriggerLabEffect({ mode: 'weapon', startPercent: 0, wallPercent: 60, forcePercent: 20 }))
      .toEqual({ mode: 'weapon', startPercent: 20, wallPercent: 60, forcePercent: 20 });
  });

  it('snaps pull positions to whole zones the way the firmware rounds them', () => {
    expect(normalizeTriggerLabEffect({ mode: 'feedback', startPercent: 15, wallPercent: 0, forcePercent: 50 }).startPercent).toBe(20);
    expect(normalizeTriggerLabEffect({ mode: 'feedback', startPercent: 14, wallPercent: 0, forcePercent: 50 }).startPercent).toBe(10);
    expect(normalizeTriggerLabEffect({ mode: 'vibration', startPercent: 100, wallPercent: 50, forcePercent: 50 }).startPercent).toBe(90);
    expect(normalizeTriggerLabEffect({ mode: 'weapon', startPercent: 35, wallPercent: 65, forcePercent: 50 }))
      .toMatchObject({ startPercent: 40, wallPercent: 70 });
  });

  it('pushes the weapon wall past a start that reaches it, and caps it at 80%', () => {
    expect(normalizeTriggerLabEffect({ mode: 'weapon', startPercent: 70, wallPercent: 60, forcePercent: 50 }))
      .toMatchObject({ startPercent: 70, wallPercent: 80 });
    expect(normalizeTriggerLabEffect({ mode: 'weapon', startPercent: 40, wallPercent: 100, forcePercent: 50 }))
      .toMatchObject({ startPercent: 40, wallPercent: 80 });
  });

  it('keeps an unused feedback wall and level values in 5% steps', () => {
    expect(normalizeTriggerLabEffect({ mode: 'feedback', startPercent: 0, wallPercent: 95, forcePercent: 33 }))
      .toEqual({ mode: 'feedback', startPercent: 0, wallPercent: 95, forcePercent: 35 });
    expect(normalizeTriggerLabEffect({ mode: 'vibration', startPercent: 0, wallPercent: 42, forcePercent: 120 }))
      .toMatchObject({ wallPercent: 40, forcePercent: 100 });
  });

  it('replaces values that are not numbers with the lowest reachable one', () => {
    expect(normalizeTriggerLabEffect({ mode: 'weapon', startPercent: Number.NaN, wallPercent: Number.NaN, forcePercent: Number.NaN }))
      .toEqual({ mode: 'weapon', startPercent: 20, wallPercent: 30, forcePercent: 0 });
  });

  it('only ever shows positions the firmware applies unchanged', () => {
    for (const mode of MODES) {
      for (let start = 0; start <= 100; start += 1) {
        for (let wall = 0; wall <= 100; wall += 1) {
          const effect = normalizeTriggerLabEffect({ mode, startPercent: start, wallPercent: wall, forcePercent: 50 });
          const zones = firmwareZones(mode, effect.startPercent, effect.wallPercent);
          expect(zones.start * 10).toBe(effect.startPercent);
          if (mode === 'weapon') {
            expect(zones.wall * 10).toBe(effect.wallPercent);
          }
        }
      }
    }
  });
});

describe('triggerLabVibrationHz', () => {
  it('matches the firmware frequency for the wall value', () => {
    expect(triggerLabVibrationHz(0)).toBe(1);
    expect(triggerLabVibrationHz(5)).toBe(1);
    expect(triggerLabVibrationHz(10)).toBe(3);
    expect(triggerLabVibrationHz(50)).toBe(14);
    expect(triggerLabVibrationHz(65)).toBe(18);
    expect(triggerLabVibrationHz(100)).toBe(28);
  });
});

describe('loadTriggerLabCustomProfiles', () => {
  it('migrates saved values the firmware never applied', () => {
    window.localStorage.setItem(TRIGGER_LAB_CUSTOM_PROFILES_STORAGE_KEY, JSON.stringify([
      { id: 'custom', name: 'Custom', mode: 'weapon', startPercent: 0, wallPercent: 60, forcePercent: 20, active: true },
      { id: 'custom-a', name: 'Late', mode: 'weapon', startPercent: 95, wallPercent: 15, forcePercent: 85, active: false },
      { id: 'custom-b', name: 'Buzz', mode: 'vibration', startPercent: 95, wallPercent: 65, forcePercent: 'x', active: false }
    ]));

    expect(loadTriggerLabCustomProfiles().map(({ mode, startPercent, wallPercent, forcePercent }) => (
      { mode, startPercent, wallPercent, forcePercent }
    ))).toEqual([
      { mode: 'weapon', startPercent: 20, wallPercent: 60, forcePercent: 20 },
      { mode: 'weapon', startPercent: 70, wallPercent: 80, forcePercent: 85 },
      { mode: 'vibration', startPercent: 90, wallPercent: 65, forcePercent: 0 }
    ]);
  });
});
