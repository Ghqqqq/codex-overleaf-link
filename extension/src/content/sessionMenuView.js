(function initCodexOverleafSessionMenuView() {
  'use strict';

  // More rows than this get a title filter at the top of the switcher.
  const FILTER_THRESHOLD = 7;
  // The dashboard's needs-attention statuses (recentProjects.js), minus
  // pending and its settled form `stale`: changes waiting for Accept/Undo are
  // not a problem to flag.
  const ATTENTION_STATUSES = new Set([
    'failed', 'needs_review', 'interrupted', 'needs_review_after_navigation', 'abandoned_after_navigation'
  ]);

  function create(deps = {}) {
    const {
      commitSessionRename,
      deleteSessionWithConfirm,
      document,
      formatSessionTime,
      getActiveSession,
      getPanel,
      getSessionActivityTime = session => Date.parse(session?.updatedAt || session?.createdAt || '') || 0,
      getSessionDisplayTitle,
      getSessionStatus = () => '',
      getState,
      icons = null,
      isDisplayableSession,
      isSessionRunning,
      startNewSession,
      switchSession,
      tr
    } = deps;
    const Observer = deps.MutationObserver
      || (typeof MutationObserver === 'function' ? MutationObserver : null);
    let forkDividerObserver = null;

    function applySessionLabel() {
      const trigger = getPanel().querySelector('[data-session-menu-trigger]');
      const textNode = getPanel().querySelector('[data-session-label-text]');
      const renameInput = getPanel().querySelector('[data-session-rename-input]');
      const active = getActiveSession(getState());
      const label = active && isDisplayableSession(active)
        ? getSessionDisplayTitle(active)
        : tr('newSessionFallback');
      if (textNode) {
        textNode.textContent = label;
      }
      if (trigger) {
        trigger.title = `${label} · ${tr('sessionMenuOpen')}`;
        trigger.setAttribute('aria-label', `${tr('sessionMenuOpen')}: ${label}`);
      }
      renameInput?.setAttribute('aria-label', tr('renameSession'));
    }

    function bindActiveSessionHeader() {
      const trigger = getPanel().querySelector('[data-session-menu-trigger]');
      const menu = getPanel().querySelector('[data-session-menu]');
      trigger?.addEventListener('click', event => {
        event.stopPropagation();
        toggleSessionMenu();
      });
      menu?.addEventListener('keydown', onMenuKeydown);
      // Tabbing out of the open menu closes it, like a click outside.
      menu?.addEventListener('focusout', event => {
        const next = event.relatedTarget;
        if (!next || menu.contains(next) || trigger?.contains(next)) return;
        closeSessionMenu();
      });
      document.addEventListener('click', event => {
        const menu = getPanel()?.querySelector('[data-session-menu]');
        if (!menu || menu.hidden) {
          return;
        }
        const trigger = getPanel()?.querySelector('[data-session-menu-trigger]');
        if (menu.contains(event.target) || trigger?.contains(event.target)) {
          return;
        }
        closeSessionMenu();
      }, true);
      document.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
          closeSessionMenu({ restoreFocus: true });
        }
      }, true);
      bindForkDivider();
    }

    function toggleSessionMenu() {
      const menu = getPanel()?.querySelector('[data-session-menu]');
      if (!menu) {
        return;
      }
      if (menu.hidden) {
        openSessionMenu();
      } else {
        closeSessionMenu();
      }
    }

    // Opening moves focus to the active row so the arrow keys work at once.
    function openSessionMenu() {
      const menu = getPanel()?.querySelector('[data-session-menu]');
      if (!menu) {
        return;
      }
      renderSessionMenu(menu);
      menu.hidden = false;
      getPanel()?.querySelector('[data-session-menu-trigger]')?.setAttribute('aria-expanded', 'true');
      const target = menu.querySelector('.codex-session-menu-item[data-active="true"] .codex-session-menu-switch')
        || menuRows(menu)[0]
        || menu.querySelector('.codex-session-menu-new');
      target?.focus();
    }

    function closeSessionMenu(options = {}) {
      const menu = getPanel()?.querySelector('[data-session-menu]');
      if (!menu || menu.hidden) {
        return;
      }
      menu.hidden = true;
      const trigger = getPanel()?.querySelector('[data-session-menu-trigger]');
      trigger?.setAttribute('aria-expanded', 'false');
      if (options.restoreFocus === true && trigger && !trigger.hidden) {
        trigger.focus();
      }
    }

    // A popover dialog: the title filter and the footer actions sit beside a
    // role="menu" list of sessions, never inside it.
    function renderSessionMenu(menu) {
      menu.replaceChildren();
      menu.setAttribute('role', 'dialog');
      menu.setAttribute('aria-label', tr('sessionMenuOpen'));
      const state = getState();
      // Latest run time, not updatedAt: renames and draft keystrokes bump it.
      const sessions = (state?.sessions || [])
        .filter(isDisplayableSession)
        .map((session, index) => ({ session, index, time: getSessionActivityTime(session) }))
        .sort((a, b) => b.time - a.time || b.index - a.index)
        .map(entry => entry.session);
      const filter = sessions.length > FILTER_THRESHOLD ? renderFilter(menu) : null;
      const list = document.createElement('div');
      list.className = 'codex-session-menu-list';
      list.id = 'codex-session-menu-list';
      list.setAttribute('role', 'menu');
      list.setAttribute('aria-label', tr('sessionsHead'));
      list.hidden = sessions.length === 0;
      for (const session of sessions) {
        list.append(renderSessionRow(session, state));
      }
      menu.append(list);
      if (filter) {
        filter.setAttribute('aria-controls', list.id);
        const empty = document.createElement('div');
        empty.className = 'codex-session-menu-empty';
        empty.setAttribute('role', 'status');
        empty.textContent = tr('sessionMenuFilterEmpty');
        empty.hidden = true;
        menu.append(empty);
        filter.addEventListener('input', () => applyFilter(menu, filter.value, empty));
      }
      const footer = document.createElement('div');
      footer.className = 'codex-session-menu-footer';
      const active = getActiveSession(state);
      const running = active ? isSessionRunning(active) : false;
      const soleEmpty = Boolean(active) && !isDisplayableSession(active) && (state?.sessions || []).length <= 1;
      const createButton = menuAction('codex-session-menu-new', 'plus', tr('sessionMenuNewShort'), tr('newSession'), () => startNewSession());
      const renameButton = menuAction('codex-session-menu-rename', 'pencil', tr('sessionMenuRenameShort'), tr('renameSession'), () => beginActiveSessionRename());
      renameButton.disabled = !active;
      const deleteButton = menuAction('codex-session-menu-delete', 'close', tr('sessionMenuDeleteShort'),
        running ? tr('deleteRunningSession') : tr('deleteSession'), () => {
          if (getState()?.activeSessionId) deleteSessionWithConfirm(getState().activeSessionId);
        });
      deleteButton.disabled = !active || running || soleEmpty;
      footer.append(createButton, renameButton, deleteButton);
      menu.append(footer);
    }

    function renderFilter(menu) {
      const wrap = document.createElement('div');
      wrap.className = 'codex-session-menu-filter';
      const input = document.createElement('input');
      input.type = 'search';
      input.dataset.sessionMenuFilter = 'true';
      input.placeholder = tr('sessionMenuFilterLabel');
      input.setAttribute('aria-label', tr('sessionMenuFilterLabel'));
      input.setAttribute('autocomplete', 'off');
      input.spellcheck = false;
      wrap.append(input);
      menu.append(wrap);
      return input;
    }

    function applyFilter(menu, query, empty) {
      const needle = String(query || '').trim().toLocaleLowerCase();
      let visible = 0;
      for (const row of menu.querySelectorAll('.codex-session-menu-item')) {
        const match = !needle || String(row.dataset.title || '').toLocaleLowerCase().includes(needle);
        row.hidden = !match;
        if (match) visible += 1;
      }
      empty.hidden = visible > 0;
    }

    function renderSessionRow(session, state) {
      const row = document.createElement('div');
      row.className = 'codex-session-menu-item';
      row.setAttribute('role', 'none');
      const isActive = session.id === state?.activeSessionId;
      const running = isSessionRunning(session);
      const displayTitle = getSessionDisplayTitle(session);
      row.dataset.active = isActive ? 'true' : 'false';
      row.dataset.running = running ? 'true' : 'false';
      row.dataset.title = displayTitle;
      const switchButton = document.createElement('button');
      switchButton.type = 'button';
      switchButton.className = 'codex-session-menu-switch';
      switchButton.setAttribute('role', 'menuitem');
      if (isActive) switchButton.setAttribute('aria-current', 'true');
      const title = document.createElement('span');
      title.className = 'codex-session-menu-item-title';
      title.textContent = displayTitle;
      title.title = displayTitle;
      switchButton.append(title);
      // The running spinner covers a live run; the dot flags a run to look at.
      const status = running ? '' : String(getSessionStatus(session) || '');
      if (ATTENTION_STATUSES.has(status)) {
        row.dataset.attention = status;
        const dot = document.createElement('span');
        dot.className = 'codex-session-menu-item-attention';
        dot.setAttribute('role', 'img');
        const label = `${tr('recentProjects_attention')}: ${tr(`recentProjects_badge_${status}`)}`;
        dot.setAttribute('aria-label', label);
        dot.title = label;
        switchButton.append(dot);
      }
      const time = document.createElement('time');
      time.className = 'codex-session-menu-item-time';
      const activity = getSessionActivityTime(session);
      if (activity > 0) {
        const iso = new Date(activity).toISOString();
        time.textContent = formatSessionTime(iso);
        time.dateTime = iso;
        time.title = new Date(activity).toLocaleString();
      }
      switchButton.append(time);
      switchButton.addEventListener('click', event => {
        event.stopPropagation();
        closeSessionMenu({ restoreFocus: true });
        if (session.id !== getState()?.activeSessionId) {
          switchSession(session.id);
        }
      });
      const deleteButton = menuAction('codex-session-menu-item-delete', 'close', '',
        running ? tr('deleteRunningSession') : tr('deleteSession'),
        () => deleteSessionWithConfirm(session.id));
      deleteButton.setAttribute('role', 'menuitem');
      deleteButton.disabled = running;
      row.append(switchButton, deleteButton);
      return row;
    }

    function menuRows(menu) {
      return Array.from(menu.querySelectorAll('.codex-session-menu-switch'))
        .filter(button => !button.closest('.codex-session-menu-item')?.hidden);
    }

    // Arrow keys, Home and End move between visible rows (ArrowUp from the
    // first row reaches the filter); Enter opens. Footer buttons keep the
    // native Tab order. Escape is handled at the document level.
    function onMenuKeydown(event) {
      const menu = event.currentTarget;
      const filter = menu?.querySelector('[data-session-menu-filter]') || null;
      const inFilter = Boolean(filter) && event.target === filter;
      const row = inFilter ? null : event.target?.closest?.('.codex-session-menu-item');
      if (!inFilter && !row) return;
      const rows = menuRows(menu);
      const index = row ? rows.indexOf(row.querySelector('.codex-session-menu-switch')) : -1;
      let next = null;
      switch (event.key) {
        case 'ArrowDown':
          next = inFilter ? rows[0] : rows[Math.min(index + 1, rows.length - 1)];
          break;
        case 'ArrowUp':
          next = inFilter ? null : (index > 0 ? rows[index - 1] : filter || rows[0]);
          break;
        case 'Home':
          next = inFilter ? null : rows[0];
          break;
        case 'End':
          next = inFilter ? null : rows[rows.length - 1];
          break;
        case 'Enter':
          // A focused row's own button handles Enter; the filter opens the first match.
          if (!inFilter || !rows.length) return;
          event.preventDefault();
          rows[0].click();
          return;
        default:
          // Typing on a row starts filtering.
          if (filter && !inFilter && event.key?.length === 1 && event.key !== ' '
            && !event.ctrlKey && !event.metaKey && !event.altKey) filter.focus();
          return;
      }
      if (!next) return;
      event.preventDefault();
      next.focus();
    }

    function menuAction(className, iconName, label, description, onSelect) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = className;
      button.title = description;
      button.setAttribute('aria-label', description);
      const glyph = icons?.svg?.(iconName);
      if (glyph) button.insertAdjacentHTML('beforeend', glyph);
      const text = document.createElement('span');
      text.textContent = label;
      button.append(text);
      button.addEventListener('click', event => {
        event.stopPropagation();
        closeSessionMenu();
        onSelect();
      });
      return button;
    }

    // A forked session shows where it came from, after its copied runs. The
    // timeline re-renders the log from several places, so follow its children.
    function bindForkDivider() {
      const log = getPanel()?.querySelector('[data-log]');
      if (!log) return;
      forkDividerObserver?.disconnect();
      if (Observer) {
        forkDividerObserver = new Observer(() => syncForkDivider());
        forkDividerObserver.observe(log, { childList: true });
      }
      syncForkDivider();
    }

    function syncForkDivider() {
      const log = getPanel()?.querySelector('[data-log]');
      if (!log) return;
      const children = Array.from(log.children || []);
      const existing = children.find(child => child.dataset?.forkDivider === 'true') || null;
      const active = getActiveSession(getState());
      const cards = children.filter(child => child.dataset?.runId);
      if (!active?.forkedFromSessionId || !cards.length) {
        existing?.remove();
        return;
      }
      const copied = new Set((active.runs || []).filter(run => run?.forkSnapshot).map(run => run.id));
      // Copied runs may have been trimmed; then the divider leads the thread.
      const anchor = cards.filter(card => copied.has(card.dataset.runId)).pop() || null;
      const source = (getState()?.sessions || []).find(session => session.id === active.forkedFromSessionId);
      const label = source
        ? tr('forkDividerLabel', { title: getSessionDisplayTitle(source) })
        : tr('forkDividerUnknownSource');
      const divider = existing || createForkDivider();
      const text = divider.querySelector('[data-fork-divider-label]');
      if (text && text.textContent !== label) text.textContent = label;
      const inPlace = existing && (anchor
        ? anchor.nextElementSibling === divider
        : cards[0].previousElementSibling === divider);
      if (inPlace) return;
      log.insertBefore(divider, anchor ? anchor.nextSibling : cards[0]);
    }

    function createForkDivider() {
      const divider = document.createElement('div');
      divider.className = 'codex-fork-divider';
      divider.dataset.forkDivider = 'true';
      const text = document.createElement('span');
      text.dataset.forkDividerLabel = 'true';
      divider.append(text);
      return divider;
    }

    function beginActiveSessionRename() {
      const active = getActiveSession(getState());
      const wrap = getPanel().querySelector('[data-session-label]');
      const trigger = getPanel().querySelector('[data-session-menu-trigger]');
      const textNode = getPanel().querySelector('[data-session-label-text]');
      const input = getPanel().querySelector('[data-session-rename-input]');
      if (!active || !wrap || !textNode || !input) {
        return;
      }
      closeSessionMenu();
      let settled = false;
      wrap.dataset.editing = 'true';
      const seed = isDisplayableSession(active) ? getSessionDisplayTitle(active) : '';
      input.value = seed;
      input.hidden = false;
      textNode.hidden = true;
      if (trigger) {
        trigger.hidden = true;
      }
      input.focus();
      input.select();
      const cleanup = () => {
        input.removeEventListener('keydown', onKeydown);
        input.removeEventListener('blur', onBlur);
      };
      const finish = commit => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        input.hidden = true;
        textNode.hidden = false;
        if (trigger) {
          trigger.hidden = false;
        }
        delete wrap.dataset.editing;
        if (commit && input.value.trim() !== seed.trim()) {
          commitSessionRename(active.id, input.value);
        }
      };
      const onKeydown = event => {
        if (event.key === 'Enter') {
          event.preventDefault();
          finish(true);
        } else if (event.key === 'Escape') {
          event.preventDefault();
          finish(false);
        }
      };
      const onBlur = () => finish(true);
      input.addEventListener('keydown', onKeydown);
      input.addEventListener('blur', onBlur);
    }

    return {
      applySessionLabel,
      beginActiveSessionRename,
      bindActiveSessionHeader,
      closeSessionMenu,
      openSessionMenu,
      renderSessionMenu,
      syncForkDivider,
      toggleSessionMenu
    };
  }

  window.CodexOverleafSessionMenuView = { create };
})();
