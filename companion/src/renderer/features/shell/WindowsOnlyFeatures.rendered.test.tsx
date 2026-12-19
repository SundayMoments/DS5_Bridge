// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ChordAssignment, ChordFunction } from '@shared/protocol';
import {
  click,
  fixtureSnapshot,
  installBridgeMock,
  installDomStubs,
  openPage,
  renderApp,
  unmountApp
} from '../../test-support/app-harness';

beforeAll(installDomStubs);
afterEach(unmountApp);

const WINDOWS_ONLY = 'Available on Windows only for now';
const taskManager: ChordFunction = { id: 'task-manager', name: 'Task Manager', type: 'keyboard', keys: ['Ctrl', 'Shift', 'Esc'] };

function sidebarTabIds(host: HTMLElement): string[] {
  return [...host.querySelectorAll('[id^="control-tab-"]')].map((tab) => tab.id.replace('control-tab-', ''));
}

function listboxOptions(selectLabel: string): HTMLButtonElement[] {
  return [...document.querySelectorAll<HTMLButtonElement>(`[role="listbox"][aria-label="${selectLabel}"] [role="option"]`)];
}

function disabledOptionLabels(selectLabel: string): string[] {
  return listboxOptions(selectLabel).filter((option) => option.disabled).map((option) => option.getAttribute('aria-label') ?? '');
}

describe('Windows-only features on macOS and Linux', () => {
  it('keeps every feature on Windows', async () => {
    installBridgeMock(fixtureSnapshot());
    const host = await renderApp();
    expect(sidebarTabIds(host)).toContain('audio-haptics');
    const page = await openPage(host, 'system');
    expect(page.querySelector('button[aria-label="Emergency device repair"]')).not.toBeNull();
  });

  it('leaves Audio Haptics out of the sidebar and Emergency Device Repair off the System page', async () => {
    installBridgeMock(fixtureSnapshot(), { platform: 'darwin' });
    const host = await renderApp();

    expect(sidebarTabIds(host)).not.toContain('audio-haptics');
    expect(sidebarTabIds(host)).toEqual(expect.arrayContaining(['trigger-lab', 'system', 'chords']));
    const page = await openPage(host, 'system');
    expect(page.querySelector('button[aria-label="Emergency device repair"]')).toBeNull();
  });

  it('shows the Xbox persona as Windows-only on the Overview and leaves it out of the System page', async () => {
    const bridge = installBridgeMock(fixtureSnapshot(), { platform: 'linux' });
    const host = await renderApp();

    const personas = [...host.querySelectorAll<HTMLButtonElement>('.overview-persona-grid .overview-persona-button')];
    expect(personas.map((button) => button.disabled)).toEqual([false, false, false, true]);
    expect(personas[3]?.title).toBe(WINDOWS_ONLY);
    await click(personas[3]);
    expect(bridge.fn('setHostPersonaMode')).not.toHaveBeenCalled();

    const page = await openPage(host, 'system');
    await click(page.querySelector('button.custom-select-button[aria-label="Host controller persona"]'));
    expect(listboxOptions('Host controller persona').map((option) => option.getAttribute('aria-label')))
      .toEqual(['DualSense', 'DualSense Edge', 'DualShock 4']);
  });

  it('keeps keyboard and media chords and Windows-only chord actions unavailable', async () => {
    const bridge = installBridgeMock(
      fixtureSnapshot({ settings: { chordFunctions: [taskManager], chordAssignments: [] } }),
      { platform: 'darwin' }
    );
    const host = await renderApp();
    const page = await openPage(host, 'chords');

    // A keyboard chord kept from Windows says why it does nothing here.
    expect(page.querySelector('.chords-unavailable-note')?.textContent).toBe(WINDOWS_ONLY);
    await click(page.querySelector('button.custom-select-button[aria-label="Chord function type"]'));
    expect(disabledOptionLabels('Chord function type')).toEqual(['Keyboard Shortcut', 'Media Action']);

    // A new function starts as a controller setting, which works everywhere.
    await click(page.querySelector('[aria-label="New Function"]'));
    const [functions] = bridge.fn('setChordConfiguration').mock.lastCall as [ChordFunction[], ChordAssignment[]];
    expect(functions.at(-1)?.type).toBe('controller-setting');
    expect(page.querySelector('.chords-unavailable-note')).toBeNull();
    await click(page.querySelector('button.custom-select-button[aria-label="Chord controller setting action"]'));
    expect(disabledOptionLabels('Chord controller setting action')).toEqual(['Audio Haptics', 'Xbox']);
  });
});
