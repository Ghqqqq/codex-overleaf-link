(function initCodexOverleafLocalSkillsPanel(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../shared/skillCatalog'));
  } else {
    root.CodexOverleafLocalSkillsPanel = factory(root.CodexOverleafSkillCatalog);
  }
})(typeof window !== 'undefined' ? window : globalThis, function localSkillsPanelFactory(SkillCatalog) {
  'use strict';

  // Destructuring defaults handle the "dep omitted" case. Production callers
  // pass real functions; tests that exercise partial wiring rely on the
  // undefined-only defaults to land on the noop. Passing `null` or a non-
  // function value is no longer silently coerced — that was an antipattern
  // (the typeof guards used to hide a missing wire-up by swapping in a noop).
  function createLocalSkillsPanelController({
    root = (typeof window !== 'undefined' ? window : globalThis),
    document: documentDep = null,
    getPanel = () => null,
    getState = () => null,
    getScope = () => '',
    setState = () => {},
    saveState = null,
    sendBackgroundNative = () => Promise.resolve({ ok: false }),
    getSkillLoadingSettings = () => ({ loadCodexOverleafSkills: true }),
    isCodexOverleafSkillEnabled = id => (SkillCatalog ? SkillCatalog.isEnabledByDefault(id) : true),
    isCodexLocalSkillEnabled = (id, skill) => skill?.enabled !== false,
    setCodexLocalSkillEnabled = () => {},
    getCodexLocalSkills = () => [],
    getCodexLocalSkillWarnings = () => [],
    refreshCodexLocalSkills = async () => [],
    setCodexOverleafSkillEnabled = () => {},
    setProjectSettingsStatus = () => {},
    tr = (key) => key,
    tx = (english) => english,
    getComposerSkillInvocation = () => null,
    normalizeComposerSkillInvocation = (value) => value,
    clearComposerSkillInvocation = () => {},
    setSlashCodexOverleafSkills = () => {},
    clearSlashCodexOverleafSkills = () => {},
    isAntigravityActive = () => false
  } = {}) {
    const document = documentDep
      || root.document
      || (typeof globalThis !== 'undefined' ? globalThis.document : null);

    let localSkillsListError = false;
    let overleafSkillsListError = false;
    let overleafSkillsLoading = false;
    let refreshGeneration = 0;
    // Cached rows stay on screen while both catalogs refresh; only a list with
    // nothing cached shows "Loading skills…". Each list renders as soon as its
    // own catalog answers, and a failed refresh keeps the cached rows.
    async function refreshLocalSkills() {
      const generation = ++refreshGeneration;
      const scope = getScope();
      const isCurrent = () => generation === refreshGeneration && scope === getScope();
      localSkillsListError = false;
      overleafSkillsListError = false;
      overleafSkillsLoading = true;
      renderLocalSkillList();
      const localList = getPanel()?.querySelector('[data-codex-local-skill-list]');
      const localRefresh = localList ? refreshCodexLocalSkills({ force: true }) : Promise.resolve([]);
      const localOutcome = localRefresh.then(() => {
        if (isCurrent()) renderCodexLocalSkillList();
        return null;
      }, error => {
        if (isCurrent()) { localSkillsListError = true; renderCodexLocalSkillList(); }
        return error;
      });
      try {
        const codexOverleafResponse = await sendBackgroundNative({
          method: 'skills.list',
          params: { scope: 'codex-overleaf' }
        });
        if (!codexOverleafResponse?.ok) {
          throw new Error(tx('Could not load Codex Overleaf skills. Try again.', '无法加载 Codex Overleaf 技能，请重试。'));
        }
        const codexOverleafSkills = Array.isArray(codexOverleafResponse.result?.skills)
          ? codexOverleafResponse.result.skills
          : [];
        if (!isCurrent()) return;
        const state = getState() || {};
        setState({
          ...state,
          codexOverleafSkills
        });
        setSlashCodexOverleafSkills(codexOverleafSkills);
        overleafSkillsLoading = false;
        renderOverleafSkillList();
      } catch (err) {
        if (!isCurrent()) return;
        overleafSkillsLoading = false;
        overleafSkillsListError = true;
        renderOverleafSkillList();
        throw err;
      }
      const localError = await localOutcome;
      if (!isCurrent()) return;
      if (localError) throw localError;
    }

    // Tracks which row is currently in "confirming remove" state.
    // Only one row may be in this state at a time.
    let confirmingRowId = null;

    function getCodexOverleafSkillsForSettings() {
      const state = getState() || {};
      return Array.isArray(state.codexOverleafSkills) ? state.codexOverleafSkills : [];
    }

    function renderLocalSkillList() {
      renderCodexLocalSkillList();
      renderOverleafSkillList();
    }

    function renderOverleafSkillList() {
      const list = getPanel()?.querySelector('[data-local-skill-list]');
      if (!list) {
        return;
      }
      confirmingRowId = null;
      const antigravity = Boolean(isAntigravityActive());
      const overleafToggle = getPanel()?.querySelector('[data-load-codex-overleaf-skills]');
      if (overleafToggle) {
        overleafToggle.disabled = antigravity;
        overleafToggle.title = antigravity ? tr('skillsUnavailableAntigravity') : '';
      }
      const codexOverleafSkills = getCodexOverleafSkillsForSettings();
      const codexOverleafEnabled = getSkillLoadingSettings().loadCodexOverleafSkills !== false;
      list.textContent = '';
      if (antigravity) {
        appendLocalSkillEmpty(list, 'skillsUnavailableAntigravity', 'antigravity-skills-notice');
      } else if (!codexOverleafEnabled) {
        appendLocalSkillEmpty(list, 'codexOverleafSkillsDisabled');
      }
      if (overleafSkillsListError) {
        appendLocalSkillEmpty(list, codexOverleafSkills.length ? 'codexOverleafSkillsRefreshFailed' : 'codexOverleafSkillsLoadFailed', 'skills-list-error');
      }
      if (!codexOverleafSkills.length) {
        if (!overleafSkillsListError) {
          appendLocalSkillEmpty(list, overleafSkillsLoading ? 'codexOverleafSkillsLoading' : 'codexOverleafSkillsEmpty');
        }
        refreshSkillsChrome();
        return;
      }
      for (const skill of codexOverleafSkills) {
        renderCodexOverleafSkillRow(list, skill, codexOverleafEnabled && !antigravity, { antigravity });
      }
      refreshSkillsChrome();
    }

    function renderCodexLocalSkillList() {
      const list = getPanel()?.querySelector('[data-codex-local-skill-list]');
      if (!list) return;
      list.textContent = '';
      const antigravity = Boolean(isAntigravityActive());
      const enabled = getSkillLoadingSettings().loadCodexLocalSkills !== false;
      const localToggle = getPanel()?.querySelector('[data-load-codex-local-skills]');
      if (localToggle) {
        localToggle.disabled = antigravity;
        localToggle.title = antigravity ? tr('skillsUnavailableAntigravity') : '';
      }
      if (antigravity) {
        appendLocalSkillEmpty(list, 'skillsUnavailableAntigravity', 'antigravity-skills-notice');
      } else if (!enabled) {
        appendLocalSkillEmpty(list, 'codexLocalSkillsDisabled');
      }
      const skills = getCodexLocalSkills();
      const cached = Array.isArray(skills);
      if (localSkillsListError) {
        appendLocalSkillEmpty(list, cached ? 'codexLocalSkillsRefreshFailed' : 'codexLocalSkillsLoadFailed', 'skills-list-error');
      }
      if (!cached) {
        if (!localSkillsListError) appendLocalSkillEmpty(list, 'codexOverleafSkillsLoading');
        refreshSkillsChrome();
        return;
      }
      if (!skills.length) appendLocalSkillEmpty(list, 'codexLocalSkillsEmpty');
      const skippedCount = getCodexLocalSkillWarnings().reduce((sum, warning) => sum + (warning?.code === 'codex_local_skills_skipped' ? warning.count : 0), 0);
      if (skippedCount > 0) {
        const warning = document.createElement('div');
        warning.className = 'codex-project-settings-empty';
        warning._refreshLocale = () => { warning.textContent = tr('codexLocalSkillsSkipped', { count: skippedCount }); };
        warning._refreshLocale();
        list.append(warning);
      }
      for (const skill of skills) {
        const title = String(skill.title || skill.name || skill.id).trim();
        const duplicateTitle = skills.filter(other => String(other.title || other.name || other.id).trim() === title).length > 1;
        renderCodexOverleafSkillRow(list, { ...skill, title, duplicateTitle, scope: 'codex-local', removable: false }, enabled && !antigravity, { antigravity });
      }
      refreshSkillsChrome();
    }

    const LIST_SELECTORS = Object.freeze(['[data-local-skill-list]', '[data-codex-local-skill-list]']);
    let boundSearch = null;
    const boundBulkButtons = typeof WeakSet === 'function' ? new WeakSet() : new Set();

    function readSearchQuery() {
      const input = getPanel()?.querySelector('[data-skills-search]');
      return String(input?.value || '').replace(/\s+/g, ' ').trim().toLowerCase();
    }

    // The search box and bulk buttons are static markup; bind them once per element.
    function bindSkillsScreenControls() {
      const panel = getPanel();
      const search = panel?.querySelector('[data-skills-search]');
      if (search && search !== boundSearch) {
        boundSearch = search;
        search.addEventListener('input', () => applySkillFilter());
        refreshSearchLocale();
      }
      for (const button of panel?.querySelectorAll?.('[data-skills-bulk]') || []) {
        if (boundBulkButtons.has(button)) continue;
        boundBulkButtons.add(button);
        button.addEventListener('click', event => {
          event?.preventDefault?.();
          bulkSetLocalSkills(button.dataset.skillsBulk === 'enable');
        });
      }
    }

    function refreshSkillsChrome() {
      bindSkillsScreenControls();
      applySkillFilter();
      renderCatalogCounts();
    }

    // Hides rows that do not match the search text. Matching uses the shown
    // (localized) name, the id, the description and the source label.
    function applySkillFilter() {
      const query = readSearchQuery();
      const panel = getPanel();
      for (const selector of LIST_SELECTORS) {
        const list = panel?.querySelector(selector);
        if (!list) continue;
        let rows = 0;
        let visible = 0;
        for (const child of Array.from(list.children || [])) {
          if (!child?.dataset?.skillId) continue;
          rows += 1;
          const match = !query || String(child._searchText || '').includes(query);
          child.hidden = !match;
          if (match) visible += 1;
        }
        const noMatch = Array.from(list.children || []).find(child => child?.dataset?.skillsNoMatch === 'true');
        if (rows && !visible) {
          if (!noMatch) appendLocalSkillEmpty(list, 'skillsSearchNoResults', 'skills-no-match');
        } else {
          noMatch?.remove();
        }
      }
      updateBulkControls(query);
    }

    function catalogCountText(kind) {
      if (isAntigravityActive()) return tr('skillsSummaryUnavailableAntigravity');
      const settings = getSkillLoadingSettings();
      if (kind === 'codex-overleaf') {
        if (settings.loadCodexOverleafSkills === false) return tr('codexOverleafSkillsSummaryOff');
        const skills = getCodexOverleafSkillsForSettings().filter(skill => String(skill?.id || '').trim());
        if (!skills.length) return '';
        const enabled = skills.filter(skill => isCodexOverleafSkillEnabled(String(skill.id).trim())).length;
        return tr('skillsCatalogCount', { enabled, total: skills.length });
      }
      if (settings.loadCodexLocalSkills === false) return tr('codexOverleafSkillsSummaryOff');
      const skills = getCodexLocalSkills();
      if (!Array.isArray(skills) || !skills.length) return '';
      const enabled = skills.filter(skill => isCodexLocalSkillEnabled(skill.id, skill)).length;
      return tr('skillsCatalogCount', { enabled, total: skills.length });
    }

    function renderCatalogCounts() {
      for (const kind of ['codex-overleaf', 'codex-local']) {
        const element = getPanel()?.querySelector(`[data-skills-count="${kind}"]`);
        if (!element) continue;
        const text = catalogCountText(kind);
        element.textContent = text;
        element.hidden = !text;
      }
    }

    function matchingLocalSkills(query = readSearchQuery()) {
      const skills = getCodexLocalSkills();
      if (!Array.isArray(skills)) return [];
      const rows = Array.from(getPanel()?.querySelector('[data-codex-local-skill-list]')?.children || [])
        .filter(child => child?.dataset?.skillId);
      const shown = new Set(rows.filter(row => !query || String(row._searchText || '').includes(query))
        .map(row => row.dataset.skillId));
      return skills.filter(skill => shown.has(String(skill?.id || '')));
    }

    function updateBulkControls(query = readSearchQuery()) {
      const buttons = Array.from(getPanel()?.querySelectorAll?.('[data-skills-bulk]') || []);
      if (!buttons.length) return;
      const available = !isAntigravityActive() && getSkillLoadingSettings().loadCodexLocalSkills !== false;
      const skills = available ? matchingLocalSkills(query) : [];
      for (const button of buttons) {
        const enable = button.dataset.skillsBulk === 'enable';
        button.textContent = tr(enable
          ? (query ? 'skillsBulkEnableMatches' : 'skillsBulkEnable')
          : (query ? 'skillsBulkDisableMatches' : 'skillsBulkDisable'));
        button.disabled = !skills.some(skill => isCodexLocalSkillEnabled(skill.id, skill) !== enable);
      }
    }

    // One patch for every matching local skill; the coordinator keeps the
    // stored choices within the global preference cap.
    function bulkSetLocalSkills(enabled) {
      if (isAntigravityActive() || getSkillLoadingSettings().loadCodexLocalSkills === false) return null;
      const changes = {};
      for (const skill of matchingLocalSkills()) {
        if (isCodexLocalSkillEnabled(skill.id, skill) !== enabled) changes[skill.id] = enabled;
      }
      if (!Object.keys(changes).length) return null;
      return setCodexLocalSkillEnabled(changes);
    }

    function createSkillMark(id) {
      const mark = document.createElement('span');
      mark.className = 'codex-local-skill-icon';
      mark.setAttribute('aria-hidden', 'true');
      // Static, locally owned glyphs only; skill metadata never supplies SVG.
      const glyph = id === 'annotated-rewrite'
        ? '<path d="M3.2 12.8 4 9.7l6.6-6.6a1.4 1.4 0 0 1 2 2L6 11.7z"/><path d="m9.6 4.1 2.3 2.3"/>'
        : id === 'parallel-subagents'
          ? '<circle cx="4" cy="3.5" r="1.75"/><circle cx="12" cy="3.5" r="1.75"/><circle cx="8" cy="12.5" r="1.75"/><path d="M4 5.25v1.5A1.75 1.75 0 0 0 5.75 8.5h4.5A1.75 1.75 0 0 0 12 6.75v-1.5M8 8.5v2.25"/>'
          : '<rect x="3" y="2.5" width="10" height="11" rx="2"/><path d="M6 6h4M6 9h4"/>';
      mark.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" focusable="false">' + glyph + '</svg>';
      return mark;
    }

    function renderCodexOverleafSkillRow(list, skill, masterEnabled, options = {}) {
      const antigravity = options.antigravity === true;
      const id = String(skill?.id || '').trim();
      if (!id) {
        return;
      }
      const local = skill.scope === 'codex-local';
      const compact = Boolean(list.closest?.('.codex-settings-workbench'));
      const row = document.createElement('div');
      row.className = 'codex-local-skill-row';
      row.dataset.scope = local ? 'codex-local' : 'codex-overleaf';
      row.dataset.skillId = id;
      if (!masterEnabled) {
        row.dataset.disabled = 'true';
      }

      // Skill display name on the left — a single human-readable label
      // (title when available, else the id). Avoids redundant "Title (id)"
      // form per user feedback: one canonical name. The id remains as the
      // accessible `title` tooltip so the underlying identifier is still
      // discoverable on hover for advanced users.
      const text = document.createElement('span');
      const trimmedTitle = typeof skill.title === 'string' ? skill.title.trim() : '';
      // Bundled skills read their name and description from the shared table
      // that the slash menu also uses; other skills keep their own metadata.
      const localize = () => {
        const copyText = !local && SkillCatalog ? SkillCatalog.localizeSkill(skill, tx) : null;
        return {
          title: copyText?.title || trimmedTitle || id,
          description: copyText ? copyText.description
            : (typeof skill.description === 'string' ? skill.description.replace(/\s+/g, ' ').trim() : ''),
          note: copyText?.note || ''
        };
      };
      let shown = localize();
      text.textContent = shown.title;
      text.title = id;
      text.className = 'codex-local-skill-name';
      const copy = document.createElement('div');
      copy.className = 'codex-local-skill-copy';
      copy.append(text);
      let help = null;
      if (shown.description) {
        help = document.createElement('span');
        help.className = 'codex-local-skill-description';
        help.textContent = shown.description;
        help.title = shown.description;
        copy.append(help);
      }
      let note = null;
      if (shown.note) {
        note = document.createElement('span');
        note.className = 'codex-local-skill-description codex-local-skill-note';
        note.dataset.skillNote = id;
        note.textContent = shown.note;
        copy.append(note);
      }
      const sourceText = () => (skill.sourceKind === 'system' ? tx('Codex built-in', 'Codex 内置')
        : skill.sourceKind === 'plugin' && skill.sourceLabel ? String(skill.sourceLabel) : tx('Local Codex', 'Codex 本地'))
        + (skill.duplicateTitle ? ' · ' + (skill.sourceHint || id.slice(-8)) : '');
      let sourceLabel = null;
      if (local) {
        sourceLabel = document.createElement('span');
        sourceLabel.className = 'codex-local-skill-description';
        sourceLabel.textContent = sourceText();
        copy.append(sourceLabel);
      }
      let antigravityHint = null;
      if (antigravity && !local && id === 'parallel-subagents') {
        antigravityHint = document.createElement('span');
        antigravityHint.className = 'codex-local-skill-description';
        antigravityHint.dataset.skillUnavailableHint = 'parallel-subagents';
        antigravityHint.textContent = tr('parallelSubagentsUnavailableAntigravity');
        copy.append(antigravityHint);
      }
      if (compact) row.append(createSkillMark(local ? '' : id));
      row.append(copy);
      const controls = compact ? document.createElement('div') : row;
      if (compact) controls.className = 'codex-local-skill-controls';

      // Keep the same native input and callbacks; only its visual grouping changes.
      const toggle = document.createElement('input');
      toggle.type = 'checkbox';
      toggle.className = 'codex-switch';
      toggle.checked = local ? isCodexLocalSkillEnabled(id, skill) : isCodexOverleafSkillEnabled(id);
      const accessibleSkillName = () => shown.title
        + (local && skill.duplicateTitle ? ': ' + (skill.sourceHint || id.slice(-8)) : '');
      toggle.setAttribute('aria-label', accessibleSkillName() + ': ' + tr('codexOverleafSkillEnableToggle'));
      const updateSearchText = () => {
        row._searchText = [shown.title, id, skill.name, shown.description, local ? sourceText() : '']
          .map(value => String(value || '')).join(' ').replace(/\s+/g, ' ').toLowerCase();
      };
      updateSearchText();
      if (!masterEnabled) {
        toggle.disabled = true;
      }
      if (antigravity) {
        toggle.title = tr(!local && id === 'parallel-subagents'
          ? 'parallelSubagentsUnavailableAntigravity'
          : 'skillsUnavailableAntigravity');
      }
      toggle.addEventListener('change', event => {
        if (local) setCodexLocalSkillEnabled(id, event.target.checked);
        else setCodexOverleafSkillEnabled(id, event.target.checked);
      });
      row._refreshLocale = () => {
        shown = localize();
        text.textContent = shown.title;
        if (help) { help.textContent = shown.description; help.title = shown.description; }
        if (note) note.textContent = shown.note;
        if (sourceLabel) sourceLabel.textContent = sourceText();
        if (antigravityHint) antigravityHint.textContent = tr('parallelSubagentsUnavailableAntigravity');
        if (antigravity) {
          toggle.title = tr(!local && id === 'parallel-subagents'
            ? 'parallelSubagentsUnavailableAntigravity'
            : 'skillsUnavailableAntigravity');
        }
        toggle.setAttribute('aria-label', accessibleSkillName() + ': ' + tr('codexOverleafSkillEnableToggle'));
        updateSearchText();
      };

      if (skill.removable !== false) {
        // The Remove / Confirm / Cancel controls share an actions container so
        // the per-skill switch always stays rightmost in the row, regardless of
        // the inline confirmation state.
        const actions = document.createElement('div');
        actions.className = 'codex-local-skill-actions';

        // Remove button — clicking it enters the inline confirmation state.
        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'codex-set-btn codex-set-btn--subtle';
        removeBtn.textContent = tr('localSkillRemove');

        // Confirm and Cancel buttons — only in the DOM while confirming.
        const confirmBtn = document.createElement('button');
        confirmBtn.type = 'button';
        confirmBtn.className = 'codex-set-btn codex-set-btn--danger';
        confirmBtn.textContent = tr('localSkillRemoveConfirm');

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'codex-set-btn';
        cancelBtn.textContent = tr('localSkillRemoveCancel');
        const refreshRow = row._refreshLocale;
        row._refreshLocale = () => {
          refreshRow(); removeBtn.textContent = tr('localSkillRemove'); cancelBtn.textContent = tr('localSkillRemoveCancel');
          confirmBtn.textContent = tr(confirmBtn.disabled ? 'localSkillRemoving' : 'localSkillRemoveConfirm');
        };

        function enterConfirming() {
          // Reset any previously confirming row back to its Remove button state.
          if (confirmingRowId !== null && confirmingRowId !== id) {
            resetConfirmingRow();
          }
          confirmingRowId = id;
          removeBtn.remove();
          row.dataset.confirming = 'true';
          actions.append(confirmBtn, cancelBtn);
        }

        function exitConfirming() {
          confirmingRowId = null;
          confirmBtn.remove();
          cancelBtn.remove();
          delete row.dataset.confirming;
          actions.append(removeBtn);
        }

        removeBtn.addEventListener('click', event => {
          event.preventDefault();
          enterConfirming();
        });

        cancelBtn.addEventListener('click', event => {
          event.preventDefault();
          exitConfirming();
        });

        confirmBtn.addEventListener('click', event => {
          event.preventDefault();
          // In-progress: disable Confirm, Cancel, and the enable toggle; update text.
          confirmBtn.disabled = true;
          cancelBtn.disabled = true;
          toggle.disabled = true;
          confirmBtn.textContent = tr('localSkillRemoving');
          removeCodexOverleafSkill(id).catch(error => {
            setProjectSettingsStatus(tx(`Failed to remove Codex Overleaf skill: ${error.message}`, `删除 Codex Overleaf 技能失败：${error.message}`), 'failed', { page: 'context' });
            // Restore row on failure so the user can retry.
            confirmBtn.disabled = false;
            cancelBtn.disabled = false;
            toggle.disabled = !masterEnabled;
            confirmBtn.textContent = tr('localSkillRemoveConfirm');
          });
        });

        actions.append(removeBtn);
        controls.append(actions);

        // Store references so resetConfirmingRow can find and reset this row.
        row._exitConfirming = exitConfirming;
        row._skillId = id;
      }

      // The switch remains rightmost, including during removal confirmation.
      controls.append(toggle);
      if (compact) row.append(controls);

      list.append(row);
    }

    function resetConfirmingRow() {
      // Walk the skill list to find the row whose id matches confirmingRowId.
      const list = getPanel()?.querySelector('[data-local-skill-list]');
      if (!list) {
        return;
      }
      for (const child of Array.from(list.children || [])) {
        if (child._skillId === confirmingRowId && child._exitConfirming) {
          child._exitConfirming();
          break;
        }
      }
    }

    function appendLocalSkillEmpty(list, key, marker = '') {
      const empty = document.createElement('div');
      empty.className = 'codex-project-settings-empty';
      empty.textContent = tr(key);
      empty.dataset.i18n = key;
      if (marker) empty.dataset[marker.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = 'true';
      if (marker === 'skills-list-error') empty.dataset.tone = 'failed';
      list.append(empty);
    }

    async function removeCodexOverleafSkill(id) {
      const response = await sendBackgroundNative({
        method: 'skills.remove',
        params: {
          scope: 'codex-overleaf',
          id
        }
      });
      if (!response?.ok) {
        throw new Error(response?.error?.message || 'native host did not remove Codex Overleaf skill');
      }
      const activeSkill = normalizeComposerSkillInvocation(getComposerSkillInvocation());
      if (activeSkill?.scope === 'codex-overleaf' && activeSkill.id === id) {
        clearComposerSkillInvocation();
      }
      setProjectSettingsStatus(tr('codexOverleafSkillRemoveDone'), 'completed', { page: 'context' });
      clearSlashCodexOverleafSkills();
      await refreshLocalSkills();
      await saveState?.();
    }

    function refreshSearchLocale() {
      const search = getPanel()?.querySelector('[data-skills-search]');
      if (!search) return;
      search.placeholder = tr('skillsSearchPlaceholder');
      search.setAttribute('aria-label', tr('skillsSearchPlaceholder'));
    }

    return {
      refreshLocalSkills,
      refreshLocale: () => {
        for (const selector of LIST_SELECTORS) {
          for (const row of getPanel()?.querySelector(selector)?.children || []) row._refreshLocale?.();
        }
        refreshSearchLocale();
        refreshSkillsChrome();
      },
      renderLocalSkillList,
      removeCodexOverleafSkill,
      bulkSetLocalSkills
    };
  }

  return {
    createLocalSkillsPanelController
  };
});
