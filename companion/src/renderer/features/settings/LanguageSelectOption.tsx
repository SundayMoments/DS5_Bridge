import { IconAi } from '@tabler/icons-react';
import type { ReactNode } from 'react';
import { isAiTranslatedUiLocale } from '../../common/localization';

// Spanish abbreviates artificial intelligence as "IA", so its options show the
// two letters in that order.
const IA_ABBREVIATION_LOCALES: ReadonlySet<string> = new Set(['es-419', 'es-ES']);

function aiAbbreviation(locale: string): 'AI' | 'IA' {
  return IA_ABBREVIATION_LOCALES.has(locale) ? 'IA' : 'AI';
}

/** Tabler's "AI" icon with its letters swapped: the same strokes, I then A. */
function IconIa() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <title>AI-translated</title>
      <path d="M8 8v8" />
      <path d="M12 16v-6a2 2 0 1 1 4 0v6" />
      <path d="M12 13h4" />
    </svg>
  );
}

export function renderLanguageOption(label: string, locale: string): ReactNode {
  const aiTranslated = isAiTranslatedUiLocale(locale);
  const abbreviation = aiTranslated ? aiAbbreviation(locale) : undefined;
  return (
    <span
      className="settings-language-option"
      data-ai-translated={aiTranslated ? 'true' : undefined}
      data-ai-abbreviation={abbreviation}
    >
      <span>{label}</span>
      {abbreviation === 'AI' && (
        <IconAi aria-hidden="true" focusable="false" title="AI-translated" />
      )}
      {abbreviation === 'IA' && <IconIa />}
    </span>
  );
}

export function createLanguageOptionAriaLabel(aiTranslatedLabel: string) {
  return (label: string, locale: string): string => (
    isAiTranslatedUiLocale(locale) ? `${label}, ${aiTranslatedLabel}` : label
  );
}
