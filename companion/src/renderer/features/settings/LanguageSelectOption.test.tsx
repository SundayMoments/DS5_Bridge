import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { renderLanguageOption } from './LanguageSelectOption';

const AI_ICON_PATH = 'M8 16v-6a2 2 0 1 1 4 0v6';
const IA_ICON_PATH = 'M12 16v-6a2 2 0 1 1 4 0v6';

function markup(label: string, locale: string): string {
  return renderToStaticMarkup(<>{renderLanguageOption(label, locale)}</>);
}

describe('Language option', () => {
  it('marks Spanish as AI-translated with the letters IA', () => {
    for (const [label, locale] of [['Español (Latinoamérica)', 'es-419'], ['Español (España)', 'es-ES']]) {
      const html = markup(label, locale);
      expect(html).toContain('data-ai-abbreviation="IA"');
      expect(html).toContain(IA_ICON_PATH);
      expect(html).not.toContain(AI_ICON_PATH);
      // The same tooltip text as the AI icon, so it is translated the same way.
      expect(html).toContain('<title>AI-translated</title>');
    }
  });

  it('keeps the letters AI for the other AI-translated languages', () => {
    for (const [label, locale] of [['Français', 'fr'], ['Polski', 'pl'], ['한국어', 'ko'], ['Русский', 'ru']]) {
      const html = markup(label, locale);
      expect(html).toContain('data-ai-abbreviation="AI"');
      expect(html).toContain(AI_ICON_PATH);
      expect(html).not.toContain(IA_ICON_PATH);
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
