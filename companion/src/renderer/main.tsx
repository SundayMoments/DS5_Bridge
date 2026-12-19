import React from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter/standard.css';
// Montserrat sets the DS5 Bridge wordmark in the window bar and sidebar.
import '@fontsource/montserrat/latin-500.css';
import '@fontsource/montserrat/latin-600.css';
// The base stylesheet loads first so feature stylesheets imported by components cascade after it.
import './styles.css';
import { App } from './App';
import { RendererFailureBoundary } from './common/RendererFailureBoundary';
import { RendererLocalization } from './composition/RendererLocalization';
import { applyStoredUiThemePreset } from './ui-theme-preferences';
import { applyStoredUiTextScalePercent } from './ui-text-scale-preferences';

// Paint the cached theme and text size before React mounts to avoid a flash.
// RendererLocalization likewise mounts in the cached language.
applyStoredUiThemePreset();
applyStoredUiTextScalePercent();
// macOS draws its own window buttons; app-shell.css makes room for them.
document.documentElement.dataset.platform = window.bridge.platform;

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <RendererLocalization>
      <RendererFailureBoundary>
        <App />
      </RendererFailureBoundary>
    </RendererLocalization>
  </React.StrictMode>
);
