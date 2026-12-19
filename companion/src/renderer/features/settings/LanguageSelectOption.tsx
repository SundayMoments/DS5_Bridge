import { IconAi } from '@tabler/icons-react';
import type { ReactNode } from 'react';
import { isAiTranslatedUiLocale } from '../../common/localization';

type AiAbbreviation = 'AI' | 'IA' | 'ИИ' | 'ШІ';

// Each language's option shows the abbreviation for artificial intelligence the
// way that language writes it, matching its own "AI-translated" text. Languages
// not listed here write "AI".
const AI_ABBREVIATION_BY_LOCALE: Readonly<Record<string, AiAbbreviation>> = {
  'es-419': 'IA',
  'es-ES': 'IA',
  fr: 'IA',
  it: 'IA',
  'pt-BR': 'IA',
  ru: 'ИИ',
  uk: 'ШІ',
};

function aiAbbreviation(locale: string): AiAbbreviation {
  return AI_ABBREVIATION_BY_LOCALE[locale] ?? 'AI';
}

/** A two-letter mark drawn like Tabler's "AI" icon: same box, same strokes. */
function AbbreviationIcon({ children }: { children: ReactNode }) {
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
      {children}
    </svg>
  );
}

/** Tabler's "AI" icon with its letters swapped: I then A. */
function IconIa() {
  return (
    <AbbreviationIcon>
      <path d="M8 8v8" />
      <path d="M12 16v-6a2 2 0 1 1 4 0v6" />
      <path d="M12 13h4" />
    </AbbreviationIcon>
  );
}

/** The Russian abbreviation: the Cyrillic letter И twice, as tall as "AI". */
function IconRuAi() {
  return (
    <AbbreviationIcon>
      <path d="M6 8v8l4 -8v8" />
      <path d="M14 8v8l4 -8v8" />
    </AbbreviationIcon>
  );
}

/** The Ukrainian abbreviation: the Cyrillic letters Ш and І, as tall as "AI". */
function IconUkAi() {
  return (
    <AbbreviationIcon>
      <path d="M6 8v8h8v-8" />
      <path d="M10 8v8" />
      <path d="M18 8v8" />
    </AbbreviationIcon>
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
      {abbreviation === 'ИИ' && <IconRuAi />}
      {abbreviation === 'ШІ' && <IconUkAi />}
    </span>
  );
}

export function createLanguageOptionAriaLabel(aiTranslatedLabel: string) {
  return (label: string, locale: string): string => (
    isAiTranslatedUiLocale(locale) ? `${label}, ${aiTranslatedLabel}` : label
  );
}
