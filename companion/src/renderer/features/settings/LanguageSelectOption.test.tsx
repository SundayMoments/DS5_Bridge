import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AI_TRANSLATED_UI_LOCALES } from '../../common/localization';
import { renderLanguageOption } from './LanguageSelectOption';

const AI_ICON_PATH = 'M8 16v-6a2 2 0 1 1 4 0v6';
const IA_ICON_PATH = 'M12 16v-6a2 2 0 1 1 4 0v6';
const RU_ICON_PATH = 'M6 8v8l4 -8v8';
const UK_ICON_PATH = 'M6 8v8h8v-8';

const ICON_PATH_BY_ABBREVIATION: Record<string, string> = {
  AI: AI_ICON_PATH,
  IA: IA_ICON_PATH,
  ИИ: RU_ICON_PATH,
  ШІ: UK_ICON_PATH,
};

function markup(label: string, locale: string): string {
  return renderToStaticMarkup(<>{renderLanguageOption(label, locale)}</>);
}

function expectOnlyMark(html: string, abbreviation: string): void {
  expect(html).toContain(`data-ai-abbreviation="${abbreviation}"`);
  for (const [name, path] of Object.entries(ICON_PATH_BY_ABBREVIATION)) {
    if (name === abbreviation) {
      expect(html).toContain(path);
    } else {
      expect(html).not.toContain(path);
    }
  }
  // Every mark carries the same tooltip text, so it is translated the same way.
  expect(html).toContain('<title>AI-translated</title>');
}

describe('Language option', () => {
  it('marks the languages that write IA with the letters IA', () => {
    for (const [label, locale] of [
      ['Español (Latinoamérica)', 'es-419'],
      ['Español (España)', 'es-ES'],
      ['Français', 'fr'],
      ['Italiano', 'it'],
      ['Português (Brasil)', 'pt-BR'],
    ]) {
      expectOnlyMark(markup(label, locale), 'IA');
    }
  });

  it('marks Russian with the letters ИИ', () => {
    expectOnlyMark(markup('Русский', 'ru'), 'ИИ');
  });

  it('marks Ukrainian with the letters ШІ', () => {
    expectOnlyMark(markup('Українська', 'uk'), 'ШІ');
  });

  it('keeps the letters AI for the languages that write AI', () => {
    for (const [label, locale] of [['Polski', 'pl'], ['한국어', 'ko'], ['简体中文', 'zh-Hans']]) {
      expectOnlyMark(markup(label, locale), 'AI');
    }
  });

  it('gives every AI-translated language a mark', () => {
    for (const locale of AI_TRANSLATED_UI_LOCALES) {
      const html = markup(locale, locale);
      expect(html).toContain('data-ai-translated="true"');
      expect(html).toContain('<svg');
    }
  });

  it('shows no mark for English or the system language', () => {
    for (const [label, locale] of [['English', 'en'], ['Use system language', 'system']]) {
      const html = markup(label, locale);
      expect(html).not.toContain('<svg');
      expect(html).not.toContain('data-ai-translated');
      expect(html).not.toContain('data-ai-abbreviation');
    }
  });
});
