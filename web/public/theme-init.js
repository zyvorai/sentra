// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
//
// Applies the theme before first paint. Kept as an external file so the
// daemon's Content-Security-Policy can forbid inline scripts. The rules match
// src/lib/theme.ts: a saved "light" or "dark" always wins, a saved "system"
// follows the operating system, and no saved choice (first visit) is dark.
/* global localStorage, document, window */
(function () {
  try {
    var stored = null;
    try {
      stored = localStorage.getItem('sentrad-theme');
    } catch (_e) {
      /* storage unavailable: use the dark default */
    }
    var dark = true;
    if (stored === 'light') dark = false;
    else if (stored === 'system') dark = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    if (dark) document.documentElement.setAttribute('data-theme', 'dark');
  } catch (_e) {
    document.documentElement.setAttribute('data-theme', 'dark');
  }
})();
