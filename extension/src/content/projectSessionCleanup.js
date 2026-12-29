(function initCodexOverleafProjectSessionCleanup() {
  'use strict';

  const FRESH_RUNNING_WINDOW_MS = 30 * 60 * 1000;

  function create(deps = {}) {
    const {
      tr,
      tx = en => en,
      getAccountScopeId,
      showPluginConfirm,
      showPluginToast,
      sendBackgroundNative,
      mutateProjectPanelState,
      renderRecentProjectsVariant
    } = deps;

    function isFreshRunningRecord(StorageDb, record) {
      if (StorageDb.derivePrimaryStatusBadge(record) !== 'running') {
        return false;
      }
      const touched = Date.parse(record.updatedAt || record.lastActivityAt || record.createdAt || '');
      return !Number.isFinite(touched) || (Date.now() - touched) <= FRESH_RUNNING_WINDOW_MS;
    }

    async function clearProjectSessions(projectId, projectName, options = {}) {
      const StorageDb = deps.StorageDb;
      const SessionState = deps.SessionState;
      if (!StorageDb || !SessionState) {
        return;
      }
      const scope = options.accountScopeId ?? getAccountScopeId();
      const scopeChanged = error => error?.code === 'history_cleanup_scope_changed'
        || error?.code === 'account_scope_unavailable';
      const assertCurrent = () => {
        if (!scope || getAccountScopeId() !== scope || options.isCurrent?.() === false
          || options.generation !== undefined && deps.getViewGeneration?.() !== options.generation) {
          throw Object.assign(new Error('History cleanup identity changed.'), { code: 'history_cleanup_scope_changed' });
        }
      };
      const readRecords = async () => {
        assertCurrent();
        const records = await StorageDb.getAllByIndex('sessions', 'projectId', projectId);
        assertCurrent();
        return records.filter(record => record && record.accountScopeId === scope);
      };
      try {
        const records = await readRecords();
        if (!records.length) {
          await renderRecentProjectsVariant();
          return;
        }
        if (records.some(record => isFreshRunningRecord(StorageDb, record))) {
          showPluginToast(tr('recentProjects_clearProject_running'), { status: 'warning', sticky: true });
          return;
        }
        const approvedRecords = new Map(records.map(record => [record.id, {
          revision: record.sharedRevision, updatedAt: record.updatedAt, threadId: record.codexThreadId || ''
        }]));
        const approved = await showPluginConfirm({
          title: tr('recentProjects_clearProject_title', { project: projectName }),
          message: tr('recentProjects_clearProject_message', { count: String(records.length), project: projectName }),
          confirmLabel: tr('recentProjects_clearProject_confirm'),
          cancelLabel: tr('confirmDefaultCancel'),
          destructive: true
        });
        if (!approved) {
          return;
        }
        // Re-read after the destructive dialog: another tab can have started a
        // run or added a conversation while the original count was displayed.
        const latest = await readRecords();
        if (latest.some(record => isFreshRunningRecord(StorageDb, record))) {
          showPluginToast(tr('recentProjects_clearProject_running'), { status: 'warning', sticky: true });
          return;
        }
        const deleted = [];
        for (const record of latest) {
          const original = approvedRecords.get(record.id);
          if (!original || !Number.isSafeInteger(original.revision) || original.revision !== record.sharedRevision
            || original.updatedAt !== record.updatedAt || original.threadId !== (record.codexThreadId || '')) continue;
          try {
            assertCurrent();
            const committed = await StorageDb.deleteRecord('sessions', record.id, { accountScopeId: scope, projectId,
              expectedRevision: original.revision, assertCurrent });
            if (committed === true) deps.onSessionDeleted?.({ accountScopeId: scope, projectId, sessionId: record.id });
            assertCurrent();
            deleted.push({ id: record.id, threadId: original.threadId });
          } catch (error) {
            if (scopeChanged(error)) throw error;
            assertCurrent();
          }
        }
        const removed = deleted.length;
        const Migration = deps.StorageMigration;
        if (removed && Migration?.addSessionTombstones) {
          assertCurrent();
          await Migration.addSessionTombstones(projectId, deleted.map(record => record.id));
          assertCurrent();
        }
        try {
          assertCurrent();
          if (removed) await mutateProjectPanelState(projectId, state => deleted.reduce(
            (nextState, record) => SessionState.deleteSession(nextState, record.id),
            state
          ), { assertCurrent });
          assertCurrent();
        } catch (error) {
          if (scopeChanged(error)) throw error;
          assertCurrent(); // Other legacy-blob failures do not replace shared deletion.
        }

        let historyFailures = 0;
        for (const record of deleted) {
          try {
            assertCurrent();
            const response = await sendBackgroundNative({
              method: 'codex.history.clearPlugin',
              params: { sessionId: record.id, threadId: record.threadId }
            }, { assertCurrent });
            assertCurrent();
            if (!response || !response.ok) {
              historyFailures++;
            }
          } catch (error) {
            if (scopeChanged(error)) throw error;
            assertCurrent();
            historyFailures++;
          }
        }
        if (removed < records.length) {
          showPluginToast(tr('recentProjects_clearProject_partial', {
            removed: String(removed),
            count: String(records.length)
          }), { status: 'warning', sticky: true });
        } else if (historyFailures) {
          showPluginToast(tr('recentProjects_clearProject_historyPartial', {
            count: String(historyFailures)
          }), { status: 'warning', sticky: true });
        } else {
          showPluginToast(tr('recentProjects_clearProject_done', {
            count: String(removed),
            project: projectName
          }), { status: 'completed' });
        }
        await renderRecentProjectsVariant();
      } catch (error) {
        if (!scopeChanged(error)) throw error;
        showPluginToast(tx('History view or account changed. Reopen the history list before deleting sessions.',
          '历史视图或账号已变化，请重新打开历史列表后再清理会话。'), { status: 'warning', sticky: true });
        return false;
      }
    }

    return { clearProjectSessions };
  }

  window.CodexOverleafProjectSessionCleanup = { create };
})();
