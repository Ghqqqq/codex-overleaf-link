(function initCodexOverleafTheme(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CodexOverleafTheme = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function themeFactory() {
  'use strict';

  // The user-selectable theme preferences. 'dark' is the historical default and
  // the CSS baseline (no [data-theme="light"] override applies to it); 'auto'
  // follows the operating system via prefers-color-scheme; 'overleaf' follows
  // the Overleaf editor beside the panel.
  const THEMES = ['dark', 'light', 'auto', 'overleaf'];
  const DEFAULT_THEME = 'dark';
  const RESOLVED_DARK = 'dark';
  const RESOLVED_LIGHT = 'light';
  // Editor mounts and in-editor theme switches do not touch <html>/<body>.
  const OVERLEAF_THEME_POLL_MS = 2000;
  const OVERLEAF_THEME_SETTLE_MS = 150;

  // Coerce an arbitrary stored value (possibly undefined or stale) to a valid
  // preference, falling back to the dark default.
  function normalizeThemePreference(value) {
    return THEMES.indexOf(value) !== -1 ? value : DEFAULT_THEME;
  }

  // The matchMedia list for "OS prefers light", or null when matchMedia is
  // unavailable (e.g. the Node test environment).
  function prefersLightMedia() {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return null;
    }
    return window.matchMedia('(prefers-color-scheme: light)');
  }

  // Perceived brightness (0..1) of an element's own background, or null when it
  // is missing or mostly transparent so the caller looks further out.
  function backgroundBrightness(view, node) {
    if (!node || node.nodeType !== 1) {
      return null;
    }
    let color = '';
    try {
      color = String(view.getComputedStyle(node)?.backgroundColor || '').trim();
    } catch (_error) {
      return null;
    }
    const match = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,/]\s*([\d.]+)(%?))?\s*\)$/i.exec(color);
    if (!match) {
      return null;
    }
    const alpha = match[4] === undefined ? 1 : Number(match[4]) / (match[5] ? 100 : 1);
    if (!(alpha >= 0.5)) {
      return null;
    }
    const [red, green, blue] = [match[1], match[2], match[3]].map(Number);
    return (0.2126 * red + 0.7152 * green + 0.0722 * blue) / 255;
  }

  // Read Overleaf's look from the editor background (the panel sits beside it),
  // then from the page. Returns 'dark' | 'light', or null when nothing opaque
  // can be read (callers then fall back to the operating system).
  function detectOverleafTheme(doc) {
    const view = doc?.defaultView;
    if (!doc || typeof view?.getComputedStyle !== 'function') {
      return null;
    }
    const editor = Array.from(doc.querySelectorAll?.('.cm-editor') || [])
      .find(node => !node.closest?.('#codex-overleaf-panel'));
    const candidates = [];
    if (editor) {
      candidates.push(editor.querySelector?.('.cm-scroller'), editor);
      for (let node = editor.parentElement; node && node !== doc.body; node = node.parentElement) {
        candidates.push(node);
      }
    }
    candidates.push(doc.body, doc.documentElement);
    for (const node of candidates) {
      const brightness = backgroundBrightness(view, node);
      if (brightness !== null) {
        return brightness < 0.5 ? RESOLVED_DARK : RESOLVED_LIGHT;
      }
    }
    return null;
  }

  function resolveSystemTheme(mediaQueryList) {
    const mql = mediaQueryList !== undefined ? mediaQueryList : prefersLightMedia();
    return mql && mql.matches ? RESOLVED_LIGHT : RESOLVED_DARK;
  }

  // Resolve a preference to a concrete applied theme ('dark' | 'light'). 'auto'
  // consults the OS; the optional mediaQueryList lets tests inject a result
  // without a real matchMedia. When the OS preference can't be read, auto falls
  // back to dark (the safe default that needs no override block). 'overleaf'
  // reads the page (the optional document) and falls back to the OS.
  function resolveTheme(preference, mediaQueryList, doc) {
    const pref = normalizeThemePreference(preference);
    if (pref === 'overleaf') {
      const pageDocument = doc !== undefined ? doc : (typeof document !== 'undefined' ? document : null);
      return detectOverleafTheme(pageDocument) || resolveSystemTheme(mediaQueryList);
    }
    if (pref !== 'auto') {
      return pref;
    }
    return resolveSystemTheme(mediaQueryList);
  }

  // Write the resolved theme onto the panel root's data-theme attribute. Dark is
  // the CSS baseline, but we always set the resolved value explicitly so the
  // attribute is a faithful mirror of what is showing (and so auto can flip it
  // live). Returns the resolved theme.
  function applyTheme(preference, panelRoot, mediaQueryList) {
    const resolved = resolveTheme(preference, mediaQueryList, panelRoot?.ownerDocument);
    if (panelRoot && typeof panelRoot.setAttribute === 'function') {
      panelRoot.setAttribute('data-theme', resolved);
      for (const target of panelRoot.ownerDocument?.querySelectorAll?.('.codex-provider-dialog-root, #codex-overleaf-launcher') || []) {
        target.setAttribute('data-theme', resolved);
      }
    }
    return resolved;
  }

  // Follow Overleaf while the preference is 'overleaf': page attribute changes
  // settle briefly, and a slow poll catches editor mounts and editor themes.
  function watchOverleaf(panelRoot, onChange) {
    const doc = panelRoot?.ownerDocument;
    const view = doc?.defaultView;
    if (!doc || typeof view?.setInterval !== 'function') {
      return function noopDisposer() {};
    }
    let timer = null;
    const check = () => {
      timer = null;
      if (doc.hidden) return;
      const resolved = resolveTheme('overleaf', undefined, doc);
      if (resolved === panelRoot.getAttribute?.('data-theme')) return;
      applyTheme('overleaf', panelRoot);
      if (typeof onChange === 'function') {
        onChange(resolved);
      }
    };
    const schedule = () => {
      if (timer === null) timer = view.setTimeout(check, OVERLEAF_THEME_SETTLE_MS);
    };
    let observer = null;
    if (typeof view.MutationObserver === 'function') {
      observer = new view.MutationObserver(schedule);
      for (const target of [doc.documentElement, doc.body]) {
        if (target) observer.observe(target, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
      }
    }
    const interval = view.setInterval(check, OVERLEAF_THEME_POLL_MS);
    const mql = prefersLightMedia();
    mql?.addEventListener?.('change', schedule);
    return function disposeOverleafWatcher() {
      observer?.disconnect();
      view.clearInterval(interval);
      if (timer !== null) view.clearTimeout(timer);
      mql?.removeEventListener?.('change', schedule);
    };
  }

  // While the preference is 'auto', re-apply whenever the OS light/dark setting
  // changes; while it is 'overleaf', follow the page. Returns a disposer that
  // detaches the listener. For other preferences (or when matchMedia is
  // unavailable) it attaches nothing and returns a no-op disposer, so callers
  // can unconditionally dispose+rewatch on every preference change.
  function watchAuto(preference, panelRoot, onChange) {
    const normalized = normalizeThemePreference(preference);
    if (normalized === 'overleaf') {
      return watchOverleaf(panelRoot, onChange);
    }
    if (normalized !== 'auto') {
      return function noopDisposer() {};
    }
    const mql = prefersLightMedia();
    if (!mql || typeof mql.addEventListener !== 'function') {
      return function noopDisposer() {};
    }
    const handler = function handleSchemeChange() {
      const resolved = applyTheme('auto', panelRoot, mql);
      if (typeof onChange === 'function') {
        onChange(resolved);
      }
    };
    mql.addEventListener('change', handler);
    return function disposeWatcher() {
      mql.removeEventListener('change', handler);
    };
  }

  // Add "Match Overleaf" to the theme select and, when mounted, to the settings
  // workbench's theme choices. Idempotent: existing options are left untouched.
  function ensureOverleafThemeChoice(container, translate) {
    const select = container?.querySelector?.('[data-theme-select]');
    if (!select) {
      return;
    }
    const doc = select.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const label = () => (typeof translate === 'function' ? translate('themeOverleaf') : '') || 'Match Overleaf';
    const options = Array.from(select.options || select.querySelectorAll?.('option') || []);
    if (!options.some(option => option.value === 'overleaf')) {
      const option = doc.createElement('option');
      option.value = 'overleaf';
      option.dataset.i18n = 'themeOverleaf';
      option.textContent = label();
      select.append(option);
    }
    const group = container.querySelector('.codex-wb-themes');
    if (!group || group.querySelector('[data-theme-choice="overleaf"]')) {
      return;
    }
    const template = group.querySelector('[data-theme-choice="auto"]') || group.querySelector('[data-theme-choice]');
    if (!template?.cloneNode) {
      return;
    }
    const choice = template.cloneNode(true);
    choice.dataset.themeChoice = 'overleaf';
    choice.setAttribute('aria-checked', String(select.value === 'overleaf'));
    choice.tabIndex = select.value === 'overleaf' ? 0 : -1;
    const preview = choice.querySelector('[data-preview-theme]');
    if (preview) {
      preview.dataset.previewTheme = resolveTheme('overleaf', undefined, doc);
    }
    const caption = choice.querySelector('.codex-wb-theme-caption');
    if (caption) {
      caption.dataset.i18n = 'themeOverleaf';
      caption.textContent = label();
    }
    choice.addEventListener('click', () => {
      const EventCtor = doc?.defaultView?.Event || (typeof Event === 'function' ? Event : null);
      select.value = 'overleaf';
      if (EventCtor) {
        select.dispatchEvent(new EventCtor('input', { bubbles: true }));
        select.dispatchEvent(new EventCtor('change', { bubbles: true }));
      }
      for (const button of group.querySelectorAll('[data-theme-choice]')) {
        const selected = button.dataset.themeChoice === select.value;
        button.setAttribute('aria-checked', String(selected));
        button.tabIndex = selected ? 0 : -1;
      }
    });
    group.append(choice);
  }

  const api = {
    THEMES,
    DEFAULT_THEME,
    normalizeThemePreference,
    resolveTheme,
    detectOverleafTheme,
    applyTheme,
    watchAuto,
    ensureOverleafThemeChoice
  };

  // Global preferences own the theme. Session normalizers that predate
  // 'overleaf' may coerce the runtime copy, so a readable global value wins.
  function withPreferenceSource(readPreference) {
    return Object.freeze({
      ...api,
      normalizeThemePreference(value) {
        let preferred;
        try {
          preferred = typeof readPreference === 'function' ? readPreference() : undefined;
        } catch (_error) {
          preferred = undefined;
        }
        return normalizeThemePreference(THEMES.indexOf(preferred) !== -1 ? preferred : value);
      }
    });
  }

  return { ...api, withPreferenceSource };
});
