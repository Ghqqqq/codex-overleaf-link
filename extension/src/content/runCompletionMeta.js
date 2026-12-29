(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('../shared/failureReasons'), require('../shared/i18n'), require('../shared/agentTranscript'), require('../shared/agentBrand'));
  else root.CodexOverleafModuleRegistry.define('RunCompletionMeta', ['FailureReasons', 'I18n', 'AgentTranscript', 'AgentBrand'], factory);
})(typeof window !== 'undefined' ? window : globalThis, function (FailureReasons, I18n, AgentTranscript, AgentBrand) {
  'use strict';

  function brandForRun(run) {
    if (AgentTranscript?.brandIdForRun) return AgentTranscript.brandIdForRun(run);
    const providerId = run?.executionSnapshot?.providerId || run?.providerId;
    if (providerId) return AgentBrand?.brandIdForProvider?.(providerId) || (String(providerId).trim() === 'antigravity' ? 'antigravity' : 'codex');
    return String(run?.codexThreadId || '').trim().startsWith('agy:') ? 'antigravity' : 'codex';
  }
  function brandCopy(text, brand) {
    return brand === 'antigravity' && AgentBrand?.brandText ? AgentBrand.brandText(text, brand) : text;
  }
  function trForRun(locale, brand, key, values) {
    const template = I18n.t(locale, key);
    const branded = brandCopy(template, brand);
    if (!values || typeof values !== 'object') return branded;
    let out = branded;
    for (const name of Object.keys(values)) {
      const escaped = String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`\\{${escaped}\\}`, 'g'), () => String(values[name]));
    }
    return out;
  }

  // The run card's labelled recovery actions (runRecoveryActions.js) and the
  // Next text share these availability rules, so the text names only buttons
  // that are rendered.
  function canRetrySync(run) {
    return Boolean(run) && !run.forkSnapshot && run.retryWriteback?.operations?.length > 0
      && run.undoStatus !== 'applied' && run.trackedChangeStatus !== 'rejected';
  }
  function canCheckSave(run) {
    return Boolean(run) && !run.forkSnapshot && !(run.retryWriteback?.operations?.length > 0)
      && run.saveCheck?.files?.length > 0 && run.undoStatus !== 'applied' && run.trackedChangeStatus !== 'rejected';
  }
  // The label of an actionable Undo button, or '' when none is rendered. Mirrors
  // runTimelineView.configureUndoButton: Track runs show "Undo changes"; only an
  // untracked partial write shows "Undo written parts". Suggestions handled in
  // Overleaf's Review panel (`reviewed`, a transient page-local projection)
  // hide Undo, so the Next text never names it then.
  function undoActionLabel(run, t, projectRunSettlement, reviewed = false) {
    if (!run || reviewed === true || run.forkSnapshot === true || typeof projectRunSettlement !== 'function') return '';
    const tracked = (typeof run.trackedChangeStatus === 'string' && run.trackedChangeStatus)
      || (Array.isArray(run.undoTrackedChanges) && run.undoTrackedChanges.length > 0);
    if (tracked) {
      return ['pending', 'needs_review'].includes(run.trackedChangeStatus) && projectRunSettlement(run)?.canUndo
        ? t('undoRun') : '';
    }
    const payload = run.recoveryPayload && typeof run.recoveryPayload === 'object' ? run.recoveryPayload : run;
    const reversible = Array.isArray(payload.appliedOperations) ? payload.appliedOperations.filter(operation =>
      !['create', 'binary-create', 'overwrite-binary'].includes(operation?.type)) : null;
    const projection = reversible && reversible.length !== payload.appliedOperations.length
      ? projectRunSettlement({ ...run, recoveryPayload: { ...payload, appliedOperations: reversible } })
      : projectRunSettlement(run);
    if (!projection?.canUndo || run.undoStatus === 'applied'
      || (run.undoStatus === 'running' && !run.undoRecoveryCheckRequired)) return '';
    return t(run.partialWriteback ? 'undoPartialRun' : 'undoRun');
  }
  function joinSentences(locale, ...parts) {
    return parts.filter(Boolean).join(locale === 'zh' ? '' : ' ');
  }

  // Read only persisted product evidence; never infer a launch outcome from
  // arbitrary answer text or change the run's archived status.
  function projectNotStartedRun(run, locale = 'en') {
    const event = (Array.isArray(run?.events) ? run.events : []).filter(item => item?.kind === 'report').at(-1);
    const source = event?.detailStructured?.conclusionSource;
    const brand = brandForRun(run);
    const brands = brand === 'antigravity' ? ['codex', 'antigravity'] : ['codex'];
    if (source?.origin !== 'product' || source.key !== 'launch_not_started'
      || !['en', 'zh'].some(language => brands.some(candidateBrand =>
        AgentTranscript.projectProductConclusion(source, language, undefined, '', { brand: candidateBrand })
          === event.detailStructured.conclusion))) return null;
    const meta = Array.isArray(event.detailStructured.meta) ? event.detailStructured.meta : [];
    const savedNext = meta.find(row => row?.key === 'nextStep')?.value || '';
    const declinedChoice = event.failure?.evidence?.declinedChoice;
    const cancelled = declinedChoice === true || run.status === 'cancelled'
      // Legacy reports predate the structured marker; only those need the copy fallback.
      || (declinedChoice === undefined && ['en', 'zh'].some(language => brands.some(candidateBrand =>
        savedNext === trForRun(language, candidateBrand, 'failureReason_reviewing_unavailable_cancelled_next'))));
    const unavailable = event.failure?.code === 'reviewing_unavailable' || cancelled;
    const tx = (en, zh) => brandCopy(locale === 'zh' ? zh : en, brand);
    const tr = (key, values) => trForRun(locale, brand, key, values);
    const next = localizeMetaRow({ key: 'nextStep', value: savedNext }, {
      tx, getLocale: () => locale, tr, brand
    });
    return {
      cancelled,
      status: tr(cancelled ? 'runNotStartedCancelled' : 'runNotStarted'),
      title: tr(unavailable ? 'runNotStartedTrackTitle' : 'runNotStartedModeTitle'),
      body: tr(unavailable ? 'runNotStartedTrackBody' : 'runNotStartedModeBody'),
      nextStep: cancelled ? tr('runNotStartedCancelledNext')
        : next.value || tr('runNotStartedNext')
    };
  }

  function projectCompletionConclusion(event, run, locale = 'en', options = {}) {
    const structured = event?.detailStructured;
    const raw = options.flat ? options.text : String(structured?.conclusion || '');
    const brand = brandForRun(run);
    const brands = brand === 'antigravity' ? ['codex', 'antigravity'] : ['codex'];
    if (structured?.conclusionSource) {
      if (structured.conclusionSource.key !== 'writeback'
        && !['en', 'zh'].some(language => brands.some(candidateBrand =>
          AgentTranscript.projectProductConclusion(structured.conclusionSource, language, undefined, '', { brand: candidateBrand }) === raw))
        && !AgentTranscript.isLegacyProductConclusion?.(structured.conclusionSource, raw, { brands })) return raw;
      return AgentTranscript.projectProductConclusion(structured.conclusionSource, locale, options.localizeCompileReason, raw, { brand }) ?? raw;
    }
    // Reload recovery predates structured conclusions but retains an explicit
    // product source. Translate only its intact flat report, never lookalikes.
    if (options.flat && !structured && event?.kind === 'report' && event.status === 'failed'
      && !event.streamRole && !event.guidanceId && !event.subagent
      && event.failure?.code === 'native_request_failed' && event.failure.source === 'panel_reload'
      && raw === event.detail && ['en', 'zh'].some(language => brands.some(candidateBrand =>
        event.title === trForRun(language, candidateBrand, 'restoredRunStoppedTitle')
        && (raw === trForRun(language, candidateBrand, 'restoredRunStoppedDetail')
          || AgentTranscript.isLegacyProductConclusion?.({ origin: 'product', key: 'reload_interrupted' }, raw, { brands: [candidateBrand] }))))) {
      return trForRun(locale, brand, 'restoredRunStoppedDetail');
    }
    // Legacy cancellation has a unique adjacent producer-owned lifecycle event.
    // Text alone, status alone, and a user's/model's matching answer confer no identity.
    const events = Array.isArray(run?.events) ? run.events : [];
    const matches = events.map((item, index) => ({ item, index })).filter(({ item }) => item.kind === 'report'
      && (structured ? item.detailStructured === structured : item.detail === event.detail));
    const previous = matches.length === 1 ? events[matches[0].index - 1] : null;
    if (run?.status !== 'cancelled' || event.kind !== 'report' || event.status !== 'completed'
      || !['Task report', '本轮完成报告'].includes(event.title)
      || previous?.activity?.kind !== 'lifecycle' || previous.activity.state !== 'cancelled'
      || previous.activity.target !== 'cancelled' || previous.streamRole || previous.guidanceId
      || !['Current Codex task was cancelled.', '已中断当前 Codex 任务。',
        'Current Antigravity task was cancelled.', '已中断当前 Antigravity 任务。'].includes(previous.title)) return raw;
    const source = { origin: 'product', key: 'cancelled' };
    const known = brands.flatMap(candidateBrand => {
      const en = AgentTranscript.projectProductConclusion(source, 'en', undefined, '', { brand: candidateBrand });
      const zh = AgentTranscript.projectProductConclusion(source, 'zh', undefined, '', { brand: candidateBrand });
      return options.flat ? [`Conclusion: ${en}`, `结论：${zh}`] : [en, zh];
    });
    if (!known.includes(raw)) return raw;
    const projected = AgentTranscript.projectProductConclusion(source, locale, undefined, '', { brand });
    return options.flat ? (locale === 'zh' ? `结论：${projected}` : `Conclusion: ${projected}`) : projected;
  }

  // Like projectNotStartedRun, this is a view of intact product reports, never
  // a new terminal state. Counts remain in storage (retry replacement reads them).
  function projectFinishedRun(run, locale = 'en', { projectRunSettlement, reviewedInOverleaf = false } = {}) {
    if (!run || run.status === 'running' || run.retryingWriteback || projectNotStartedRun(run, locale)) return null;
    const event = (Array.isArray(run.events) ? run.events : []).filter(item => item?.kind === 'report').at(-1);
    const structured = event?.detailStructured, source = structured?.conclusionSource;
    const brand = brandForRun(run);
    const brands = brand === 'antigravity' ? ['codex', 'antigravity'] : ['codex'];
    if (typeof structured?.conclusion !== 'string' || source?.origin !== 'product' || (!['en', 'zh'].some(language =>
      brands.some(candidateBrand => AgentTranscript.projectProductConclusion(source, language, undefined, structured.conclusion, { brand: candidateBrand }) === structured.conclusion))
      && !AgentTranscript.isLegacyProductConclusion?.(source, structured.conclusion, { brands }))) return null;
    const t = (key, values) => trForRun(locale, brand, key, values);
    const tx = (en, zh) => brandCopy(locale === 'zh' ? zh : en, brand);
    const meta = Array.isArray(structured.meta) ? structured.meta : [];
    const value = key => meta.find(row => row?.key === key)?.value || '';
    const counts = /^(?:wrote (\d+) items?, skipped (\d+) items?|已写入 (\d+) 项，跳过 (\d+) 项)$/.exec(value('writeResult'));
    const wrote = counts ? Number(counts[1] ?? counts[3]) : null;
    const skipped = counts ? Number(counts[2] ?? counts[4]) : null;
    const projection = projectRunSettlement?.(run) || {};
    const facts = run.settlement || run.settlementFacts || {};
    const failure = projection.primaryFailure || event.failure;
    const files = Array.isArray(facts.fileSettlements) ? facts.fileSettlements.filter(item => item && typeof item.path === 'string') : [];
    const reloadInterrupted = source.key === 'reload_interrupted';
    const payload = run.recoveryPayload || run;
    const hasWriteEvidence = wrote > 0 || files.length > 0 || Boolean(run.saveCheck)
      || ['appliedOperations', 'undoOperations', 'undoTrackedChanges'].some(key => payload[key]?.length)
      || (reloadInterrupted && run.recoveryRetention?.state === 'omitted')
      || ![undefined, 'none'].includes(facts.evidence?.applied)
      || ![undefined, 'not-attempted'].includes(facts.evidence?.readBack)
      || projection.changedDocument === true || ['changed', 'possibly-changed'].includes(facts.documentEffect);
    const unconfirmed = projection.requiresWriteReview === true
      || FailureReasons.isUnconfirmedWriteFailure(failure)
      || facts.documentEffect === 'possibly-changed' || facts.evidence?.readBack === 'mismatch'
      || (reloadInterrupted && hasWriteEvidence);
    const noWrites = wrote === 0 && skipped === 0 && !unconfirmed && !hasWriteEvidence;
    const display = FailureReasons.formatFailureReasonForDisplay(failure, locale, key => {
      const translated = t(key);
      return translated !== key ? translated : undefined;
    });
    const file = typeof failure?.file === 'string' ? failure.file : '';
    const retryStale = cause => cause?.code === 'stale_source_changed' && cause.operationType === 'retry-edit';
    const shortKey = `runOutcomeCause_${failure?.source === 'panel_reload' ? 'panel_reload_interrupted' : failure?.code}`;
    const detectorIds = Array.isArray(failure?.evidence?.detectorIds) ? [...new Set(failure.evidence.detectorIds)] : [];
    const detectorId = detectorIds.length === 1 ? detectorIds[0] : '';
    const findingKey = typeof detectorId === 'string' && /^[a-z]+(?:-[a-z]+)+$/.test(detectorId)
      ? `sensitiveFinding_${detectorId.replace(/-/g, '_')}` : '';
    const label = t(I18n.MESSAGES.en[findingKey] ? findingKey : 'sensitiveFinding_mixed');
    // Chinese copy separates a Latin term from the preceding Han text with a space.
    const finding = locale === 'zh' && /^[A-Za-z]/.test(label) ? ` ${label}` : label;
    const zipBlock = ['full_project_unread', 'warm_mirror_stale'].includes(source.key) && failure?.code === 'project_snapshot_unavailable'
      && failure.evidence?.zipFailure;
    const shortTitle = zipBlock ? display.userMessage
      : I18n.MESSAGES[locale]?.[shortKey] ? t(shortKey, { file, finding }) : '';
    const savedNext = localizeMetaRow({ key: 'nextStep', value: value('nextStep') }, {
      tx, getLocale: () => locale, tr: t, brand
    }).value;
    // Content-free identity evidence for the Details disclosure; the report
    // event's own failure serves when the settlement failure has none.
    const identityOf = candidate => AgentTranscript?.formatIdentityEvidence?.(candidate, locale) || '';
    const identityCheck = identityOf(failure) || (event.failure !== failure && event.failure?.code === failure?.code
      && event.failure?.file === failure?.file ? identityOf(event.failure) : '');
    const base = { failure, file, wrote, skipped, noWrites, unconfirmed, identityCheck,
      nextStep: display?.nextAction || savedNext || t('runOutcomeNext'), files: [] };
    if (unconfirmed) return { ...base, kind: 'check-overleaf', tone: 'error',
      status: t('runOutcomeCheck'), title: ['undo', 'accept'].includes(failure?.stage)
        ? shortTitle || t('runOutcomeCheck') : t(file ? 'runOutcomeUnconfirmedFile' : 'runOutcomeUnconfirmed', { file }),
      body: ['undo', 'accept'].includes(failure?.stage) ? display?.userMessage || t('runOutcomeUnconfirmedBody') : t('runOutcomeUnconfirmedBody'),
      nextStep: file && !['undo', 'accept'].includes(failure?.stage) ? t('runOutcomeCheckNext', { file }) : base.nextStep };
    if (reloadInterrupted) return { ...base, kind: 'didnt-finish', tone: 'warning',
      status: t('runOutcomeIncomplete'), title: t('runOutcomeCause_panel_reload_interrupted'),
      body: t(run.mode === 'ask' ? 'runOutcomeNoWrites' : 'runOutcomeReloadUnknownBody') };
    // Declining an upload or a deletion is the user's choice: a neutral outcome,
    // never a partial failure that asks to send again.
    const settledFailures = Array.isArray(facts.failures) ? facts.failures : [];
    if (skipped > 0 && settledFailures.length && !facts.compaction?.omittedFailures
      && settledFailures.every(item => FailureReasons.isUserDeclinedFailure?.(item))) {
      const entries = files.flatMap(item => {
        const result = [];
        if (['complete', 'partial'].includes(item.applied) && item.documentEffect !== 'unchanged') result.push({ file: item.path, written: true });
        if (['failed', 'partial'].includes(item.applied)) {
          const cause = settledFailures.find(candidate => candidate?.file === item.path) || {};
          const code = cause.code === 'unknown_legacy_failure'
            ? cause.evidence?.originalCode || cause.diagnostic?.originalCode : cause.code;
          const deletion = cause.operationType === 'delete' || code === 'delete_confirmation_rejected';
          result.push({ file: item.path, written: false, declined: true,
            reason: t(deletion ? 'runOutcomeDeclinedDelete' : 'runOutcomeDeclinedUpload') });
        }
        return result;
      });
      return { ...base, kind: 'declined', tone: 'neutral', status: t('runOutcomeDeclined'),
        title: wrote > 0 ? t('runOutcomeDeclinedTitle', { wrote, total: wrote + skipped }) : t('runOutcomeDeclinedNoneTitle'),
        body: '', files: entries.sort((a, b) => Number(b.written) - Number(a.written)), nextStep: t('runOutcomeDeclinedNext') };
    }
    if (wrote > 0 && skipped > 0) {
      const failures = Array.isArray(facts.failures) ? facts.failures : [];
      const entries = files.flatMap(item => {
        const result = [];
        if (['complete', 'partial'].includes(item.applied) && item.documentEffect !== 'unchanged') result.push({ file: item.path, written: true });
        if (['failed', 'partial'].includes(item.applied)) {
          const cause = failures.find(candidate => candidate?.file === item.path)
            || { code: item.failureCodes?.[0], file: item.path };
          const reason = retryStale(cause) ? t('retrySourceChanged', { file: item.path })
            : cause.code === 'stale_source_changed' ? t('runOutcomeStaleReason')
            : FailureReasons.formatFailureReasonForDisplay(cause, locale, t)?.userMessage || t('runOutcomeSkipped');
          result.push({ file: item.path, written: false, reason });
        }
        return result;
      });
      // The card renders a labelled Retry sync exactly when canRetrySync holds,
      // and names Undo only by the label its button actually shows.
      const undoLabel = undoActionLabel(run, t, projectRunSettlement, reviewedInOverleaf);
      return { ...base, kind: 'partly-written', tone: 'warning', status: t('runOutcomePartial'),
        title: t('runOutcomePartialTitle', { wrote, total: wrote + skipped }), body: '',
        files: entries.sort((a, b) => Number(b.written) - Number(a.written)),
        nextStep: retryStale(failure) || failure?.code === 'ambiguous_retry_history' ? base.nextStep
          : joinSentences(locale, t(canRetrySync(run) ? 'runOutcomePartialRetryNext' : 'runOutcomePartialNext'),
            undoLabel ? t('runOutcomePartialUndoNext', { undo: undoLabel }) : '',
            canCheckSave(run) ? t('runOutcomeSaveCheckNext') : '') };
    }
    if (wrote === 0 && skipped > 0 && retryStale(failure)) return { ...base, kind: 'not-written', tone: 'warning',
      status: t('runOutcomeIncomplete'), title: t('retrySourceChanged', { file }), body: '' };
    if (wrote === 0 && skipped > 0 && facts.documentEffect === 'unchanged' && failure) {
      return { ...base, kind: 'not-written', tone: 'warning', status: t('runOutcomeNotWritten'),
        title: shortTitle || t('runOutcomeNotWritten'),
        body: shortTitle ? t('runOutcomeNotWrittenBody') : display?.userMessage || t('runOutcomeNotWrittenBody'),
        // A retryable skip is replayed by Retry sync, not by waiting and sending again.
        nextStep: failure.code === 'stale_source_changed' ? t('runOutcomeStaleNext')
          : canRetrySync(run) ? t('runOutcomePartialRetryNext') : base.nextStep };
    }
    if (noWrites && ['cancelled', 'rejected'].includes(run.status)) return { ...base, kind: 'cancelled', tone: 'neutral' };
    if (noWrites && (event.status === 'failed' || run.status === 'failed') && failure) {
      const locked = failure.code === 'codex_project_locked';
      const body = zipBlock && source.key === 'warm_mirror_stale' ? projectCompletionConclusion(event, run, locale)
        : shortTitle ? t('runOutcomeNoWrites') : display?.userMessage || t('runOutcomeNoWrites');
      return { ...base, kind: 'didnt-finish', tone: 'warning', status: t('runOutcomeIncomplete'),
        title: shortTitle || t('runOutcomeIncomplete'),
        // The blocked send records whether the shared session store already showed another tab running.
        body: locked && failure.evidence?.runningElsewhere === true ? joinSentences(locale, t('runOutcomeLockedOtherTab'), body) : body,
        nextStep: failure.code === 'codex_context_limit' ? t('runOutcomeContextNext')
          : failure.code === 'native_request_failed' && failure.source !== 'panel_reload' ? t('runOutcomeNativeNext')
            : locked ? t('runOutcomeLockedNext') : base.nextStep };
    }
    if (source.key === 'writeback' && source.outcome === 'synced' && source.hasCompile && source.errorCount > 0
      && !['failed', 'cancelled', 'rejected'].includes(run.status)) {
      // Verify the whole original suffix above before projecting just the prefix
      // and sync result. Never strip a model sentence by matching its wording.
      const prefix = structured.conclusion.slice(0, source.prefixLength);
      const raw = prefix || AgentTranscript.projectProductConclusion({ origin: 'product', key: 'synced' }, locale, undefined, '', { brand });
      const conclusion = prefix ? (source.prefixKey
        ? AgentTranscript.projectProductConclusion({ origin: 'product', key: source.prefixKey }, locale, undefined, '', { brand }) : prefix) : raw;
      return { ...base, kind: 'compile-errors', tone: 'warning', conclusion,
        compileCount: source.errorCount, compileErrors: (Array.isArray(source.errors) ? source.errors : []).slice(0, 3),
        compileChip: t('runOutcomeCompileChip', { count: source.errorCount, plural: source.errorCount === 1 ? '' : 's' }),
        title: t('runOutcomeCompileTitle', { count: source.errorCount, plural: source.errorCount === 1 ? '' : 's' }) };
    }
    return null;
  }

  const FLAT_REPORT_STATUS_SECTIONS = [
    { key: 'alreadyPresent', prefixes: [I18n.t('en', 'writeAlreadyPresent') + ':', I18n.t('zh', 'writeAlreadyPresent') + '：'],
      en: I18n.t('en', 'writeAlreadyPresent'), zh: I18n.t('zh', 'writeAlreadyPresent') },
    { key: 'saveState', prefixes: ['Save:', '保存：'], en: 'Save', zh: '保存' },
    { key: 'unchangedReason', prefixes: ['Why nothing changed:', '未修改原因：'], en: 'Why nothing changed', zh: '未修改原因' },
    { key: 'writeResult', prefixes: ['Write result:', '写入结果：'], en: 'Write result', zh: '写入结果' },
    { key: 'undo', prefixes: ['Undo:', '可撤销：'], en: 'Undo', zh: '可撤销' },
    { key: 'nextStep', prefixes: ['Next:', '下一步：'], en: 'Next', zh: '下一步' }
  ];

  // Reports persist the language used when the run finished. Re-project only
  // product-owned metadata; model conclusions and custom reasons stay intact.
  const META_COPY = {
    unchangedReason: [
      ['This run was Ask mode.', '这轮是只问不改。'],
      ['You cancelled this change.', '你取消了这轮修改。'],
      ['No file changes need to sync back to Overleaf.', '没有产生需要同步回 Overleaf 的文件改动。'],
      ['No approved file changes remain to sync back to Overleaf.', '没有剩余已确认的文件改动需要同步回 Overleaf。'],
      ['Sensitive content was found before sending.', '发送前发现了敏感内容。']
    ],
    undo: [['this run has no reversible writes', '本轮没有可撤销的写入']],
    saveState: [['Saved', '已确认保存'],
      ['Pending confirmation; check save status', '待确认，可检查保存状态']],
    nextStep: [
      ['Review the skipped items in this report, then retry after resolving them.', '请查看本轮报告中的跳过项，处理后可以重试。'],
      ['Nothing was written in this run. Review the skipped reasons, fix them, and retry.', '这轮没有任何内容写入。请查看跳过原因，处理后重试。'],
      ['Review the skipped reasons. You can use "Undo written parts" to roll back what already reached Overleaf, then fix conflicts and retry.', '请查看跳过原因。已写入的部分可以点击“撤销已写入部分”回退，处理冲突后再重试。'],
      ['Resolve the issue above, then retry.', '请处理上面的原因后重试。'],
      ['You can continue asking, or add more @context and run another check.', '可以继续追问，或加入更多 @context 后再检查。'],
      ['Review these tracked changes in Overleaf.', '请在 Overleaf 中查看这些文件的留痕修改。'],
      ['You can continue the session, or adjust @context and run again.', '可以继续追问，或调整 @context 后重新运行。'],
      ['The first queued follow-up will start next.', '接下来会自动启动队首的后续任务。'],
      ['Edit the task and run again.', '可以修改任务后重新运行。'],
      ['Continue the session, or switch to Auto to let Codex edit files.', '可以继续追问，或切换到自动写入后让 Codex 修改文件。'],
      ['Switch to Auto only when you want Codex to edit files.', '只有希望 Codex 修改文件时，才需要切换到自动写入。'],
      ['Review the synced file in Overleaf.', '请在 Overleaf 中查看同步后的文件。'],
      ['Check Overleaf manually before running again. Local mirror refresh and auto compile were skipped.', '再次运行前请先手动检查 Overleaf。本地 mirror 刷新和自动编译已跳过。'],
      ['Switch Overleaf to Reviewing/Track Changes manually and rerun, or turn off Track before writing.', '请在 Overleaf 手动切到 Reviewing/Track Changes 后重新运行，或关闭“留痕”再写入。'],
      ['The main agent must review and adopt the withheld files before syncing them.', '主代理需核对并接管未同步文件后再写回。'],
      ['Select the intended region again and request only changes within it. Valid written parts can be undone.', '请重新选择目标范围，仅请求修改该范围。已写入的合法部分可撤销。'],
      ['Reload the Overleaf project or reopen the .tex file you want to process, then retry.', '请刷新 Overleaf 项目或重新打开要处理的 .tex 文件后再试。'],
      ['Retry with an explicit target such as @file:main.tex and the exact section to edit; if this repeats, open Technical Details.', '请带上明确目标重试，例如 @file:main.tex 和具体要修改的小节；如果重复出现，请打开 Technical Details。'],
      ['Restart Codex Overleaf or start a new run if the installed skill is not visible immediately.', '如果新安装的 skill 没有立刻出现，请重启 Codex Overleaf 或开始新一轮运行。'],
      ['If files still need to be deleted, rerun and confirm deletion separately.', '如果仍需要删除文件，请重新运行并单独确认删除。'],
      ['Expand the write result, review the skipped reasons, then retry after fixing them.', '请展开写入结果查看跳过原因，处理后可以重试。'],
      ['Adjust the task description and run again.', '可以调整任务描述后重新运行。'],
      ['Continue the session or run the next task.', '可以继续追问，或运行下一项任务。']
    ]
  };
  // Next steps saved before v2.8.5 said "conversation". Each is read as the
  // text that replaced it, so it re-localizes to the current pair in English too.
  const LEGACY_META_COPY = {
    nextStep: [
      ['You can continue the conversation, or adjust @context and run again.', 'You can continue the session, or adjust @context and run again.'],
      ['Continue the conversation, or switch to Auto to let Codex edit files.', 'Continue the session, or switch to Auto to let Codex edit files.'],
      ['Continue the conversation or run the next task.', 'Continue the session or run the next task.']
    ]
  };
  // Skipped-write next steps are composed from the outcome copy and name only
  // the recovery buttons the card renders; every combination relocalizes.
  for (const first of ['runOutcomePartialRetryNext', 'runOutcomePartialNext']) {
    for (const undo of ['', 'undoRun', 'undoPartialRun']) {
      META_COPY.nextStep.push(['en', 'zh'].map(locale => joinSentences(locale, I18n.t(locale, first),
        undo ? trForRun(locale, 'codex', 'runOutcomePartialUndoNext', { undo: I18n.t(locale, undo) }) : '')));
    }
  }
  for (const key of ['runOutcomeDeclinedNext', 'runOutcomeSaveCheckNext', 'runOutcomeLockedNext']) {
    META_COPY.nextStep.push(['en', 'zh'].map(locale => I18n.t(locale, key)));
  }

  let errorNextSteps;
  const errorNextStepTemplates = [];
  function localizeErrorNextStep(value, tx) {
    if (!errorNextSteps) {
      errorNextSteps = new Map();
      const add = pair => {
        if (!pair.every(text => typeof text === 'string' && text)) return;
        if (pair.every(text => text.includes('{file}'))) {
          for (const template of pair) {
            const parts = template.split('{file}');
            if (parts.length === 2) errorNextStepTemplates.push({ pair,
              pattern: new RegExp('^' + parts.map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('([^\\r\\n]*?)') + '$') });
          }
        }
        for (const text of pair) {
          if (!errorNextSteps.has(text)) errorNextSteps.set(text, pair);
          const antigravityText = brandCopy(text, 'antigravity');
          if (antigravityText !== text && !errorNextSteps.has(antigravityText)) errorNextSteps.set(antigravityText, pair);
        }
      };
      // Reuse the producer's own bilingual copy rather than maintain another
      // translation catalog. Only exact, known next-step prose is accepted.
      for (const key of Object.keys(I18n?.MESSAGES?.en || {})) {
        if (/^failureReason_.+_next$/.test(key)) add([I18n.MESSAGES.en[key], I18n.MESSAGES.zh[key]]);
      }
      const catalog = FailureReasons?.FAILURE_CODE_CATALOG || {};
      for (const [code, entry] of Object.entries(catalog)) {
        const key = `failureReason_${code}_next`;
        const pair = [I18n?.MESSAGES?.en?.[key], I18n?.MESSAGES?.zh?.[key]];
        if (entry.fallbackNextAction && pair.every(Boolean)) errorNextSteps.set(entry.fallbackNextAction, pair);
      }
      const legacyInputs = ['Mode must be "ask" or "auto"', 'Agent returned invalid JSON',
        'Could not parse Codex output', 'timed out', 'output limit exceeded',
        'unsupported_parameter reasoning.summary', 'quota', 'checkpoint', 'changed while Codex was working'];
      if (AgentTranscript?.translateRawError) {
        for (const message of [...Object.keys(catalog), ...legacyInputs]) {
          add(['en', 'zh'].map(locale => AgentTranscript.translateRawError(message, { locale }).nextStep));
        }
        add(['en', 'zh'].map(locale => AgentTranscript.translateRawError('', { locale, codexReturned: true }).nextStep));
      }
      // Next steps saved before v2.8.5 said conversation/plugin/插件; map each
      // to the pair of the text that replaced it.
      const legacyNextSteps = [
        ['Retry the task. If the context limit is reached again, use /compact or start a new conversation with less context.',
          'Retry the task. If the context limit is reached again, use /compact or start a new session with less context.'],
        ['Reload the extension and run again; the plugin will omit incompatible parameters based on model capability.',
          'Reload the extension and run again; it will omit incompatible parameters based on model capability.'],
        ['请刷新扩展并重新运行；插件会按模型能力自动去掉不兼容参数。', '请刷新扩展并重新运行；扩展会按模型能力自动去掉不兼容参数。'],
        ["Open Technical Details to inspect the error. Codex's answer is preserved in the conversation.",
          "Open Technical Details to inspect the error. Codex's answer is preserved in the session."]
      ];
      for (const [legacy, current] of legacyNextSteps) {
        const pair = errorNextSteps.get(current);
        if (!pair) continue;
        for (const text of [legacy, brandCopy(legacy, 'antigravity')]) {
          if (!errorNextSteps.has(text)) errorNextSteps.set(text, pair);
        }
      }
    }
    const pair = errorNextSteps.get(value);
    if (pair) return tx(...pair);
    for (const entry of errorNextStepTemplates) {
      const match = entry.pattern.exec(String(value || ''));
      if (match) return tx(...entry.pair).replace('{file}', () => match[1]);
    }
    return value;
  }

  function localizeMetaRow(row, options) {
    if (!row || typeof row !== 'object') return row;
    const entry = FLAT_REPORT_STATUS_SECTIONS.find(item => item.key === row.key);
    if (!entry) return row;
    const { tx } = options;
    let value = row.value;
    const matches = text => candidate => candidate === text || brandCopy(candidate, 'antigravity') === text;
    const legacy = (LEGACY_META_COPY[row.key] || []).find(([saved]) => matches(value)(saved));
    const pair = (META_COPY[row.key] || []).find(values => values.some(matches(legacy ? legacy[1] : value)));
    if (pair) value = tx(...pair);
    if (row.key === 'nextStep') value = localizeErrorNextStep(value, tx);
    if (row.key === 'writeResult') {
      const counts = /^(?:已写入 (\d+) 项，跳过 (\d+) 项|wrote (\d+) items?, skipped (\d+) items?)$/.exec(String(value || ''));
      if (counts) {
        const written = Number(counts[1] ?? counts[3]), skipped = Number(counts[2] ?? counts[4]);
        value = tx(`wrote ${written} item${written === 1 ? '' : 's'}, skipped ${skipped} item${skipped === 1 ? '' : 's'}`,
          `已写入 ${written} 项，跳过 ${skipped} 项`);
      }
    }
    if (row.key === 'undo') {
      const count = /^(?:可撤销本轮 (\d+) 项写入|this run has (\d+) reversible writes?)$/.exec(String(value || ''));
      if (count) {
        const n = Number(count[1] ?? count[2]);
        value = tx(`this run has ${n} reversible write${n === 1 ? '' : 's'}`, `可撤销本轮 ${n} 项写入`);
      }
    }
    if (['nextStep', 'unchangedReason'].includes(row.key) && options.getLocale && options.tr) {
      value = FailureReasons?.localizeFailureMessage?.(value, options.getLocale(), key => {
        const translated = options.tr(key);
        return translated === key ? undefined : translated;
      }) ?? value;
    }
    return { ...row, label: tx(entry.en, entry.zh), value };
  }

  function splitFlatCompletionReport(text, tx = value => value) {
    const raw = typeof text === 'string' ? text : '';
    if (!raw.trim()) return { body: raw, meta: [] };
    const bodySections = [], meta = [];
    for (const section of raw.split(/\n{2,}/)) {
      const trimmed = section.trim();
      if (!trimmed) continue;
      const entry = trimmed.includes('\n') ? null
        : FLAT_REPORT_STATUS_SECTIONS.find(item => item.prefixes.some(prefix => trimmed.startsWith(prefix)));
      if (entry) {
        const prefix = entry.prefixes.find(value => trimmed.startsWith(value));
        const value = trimmed.slice(prefix.length).trim();
        if (value) {
          meta.push({ key: entry.key, label: tx(entry.en, entry.zh), value });
          continue;
        }
      }
      bodySections.push(trimmed);
    }
    return { body: bodySections.join('\n\n'), meta };
  }

  const REPORT_BODY_SECTIONS = [['Checked', '检查范围'], ['Findings', '发现'], ['Planned changes', '计划修改'],
    ['Changes', '修改'], ['Skipped', '跳过原因']];

  // A stored skipped-write Next names recovery buttons as they were when the
  // run finished. Re-project it from the run's current state, so it names only
  // the buttons the card renders now; other product and model text stays.
  const LEGACY_PARTIAL_NEXT = ['Review the skipped reasons. You can use "Undo written parts" to roll back what already reached Overleaf, then fix conflicts and retry.',
    '请查看跳过原因。已写入的部分可以点击“撤销已写入部分”回退，处理冲突后再重试。'];
  const PARTIAL_NEXT_VARIANTS = [LEGACY_PARTIAL_NEXT, ...META_COPY.nextStep.filter(pair =>
    pair[0].startsWith(I18n.t('en', 'runOutcomePartialRetryNext')) || pair[0].startsWith(I18n.t('en', 'runOutcomePartialNext')))];
  const SYNCED_NEXT = ['Review the synced file in Overleaf.', '请在 Overleaf 中查看同步后的文件。'];
  function projectRecoveryNextStep(row, run, { tx, tr, locale, projectRunSettlement, reviewed = false }) {
    if (row?.key !== 'nextStep' || run.forkSnapshot) return row;
    if (canCheckSave(run) && row.value === tx(...SYNCED_NEXT)) return { ...row, value: tr('runOutcomeSaveCheckNext') };
    if (!PARTIAL_NEXT_VARIANTS.some(pair => tx(...pair) === row.value)) return row;
    const undo = undoActionLabel(run, tr, projectRunSettlement, reviewed);
    return { ...row, value: joinSentences(locale, tr(canRetrySync(run) ? 'runOutcomePartialRetryNext' : 'runOutcomePartialNext'),
      undo ? tr('runOutcomePartialUndoNext', { undo }) : '', canCheckSave(run) ? tr('runOutcomeSaveCheckNext') : '') };
  }

  // A successful Retry sync adds one product line after the original body.
  const RETRY_SYNC_LINE = /(?:^|\n\n)(?:Retry sync wrote (\d+) edits?\.|重试同步已写入 (\d+) 处修改。)$/;
  function formatRetrySyncLine(count, tx) {
    return tx(`Retry sync wrote ${count} edit${count === 1 ? '' : 's'}.`, `重试同步已写入 ${count} 处修改。`);
  }

  function projectCompletionBody(body, tx = value => value) {
    if (typeof body !== 'string' || !body) return body;
    const retry = RETRY_SYNC_LINE.exec(body);
    if (retry) {
      const rest = body.slice(0, retry.index);
      const line = formatRetrySyncLine(Number(retry[1] ?? retry[2]), tx);
      return rest ? `${projectCompletionBody(rest, tx)}\n\n${line}` : line;
    }
    const sections = REPORT_BODY_SECTIONS;
    let rest = body, previous = -1, language;
    const projected = [];
    while (rest) {
      let found;
      for (let index = previous + 1; index < sections.length && !found; index++) {
        for (const locale of [0, 1]) {
          const prefix = sections[index][locale] + (locale ? '：\n' : ':\n');
          if ((language === undefined || locale === language) && rest.startsWith(prefix)) {
            found = { index, locale, prefix }; break;
          }
        }
      }
      if (!found) return body;
      language = found.locale;
      previous = found.index;
      rest = rest.slice(found.prefix.length);
      const heading = tx(sections[previous][0] + ':', sections[previous][1] + '：');
      // Skipped may contain arbitrary model/error prose. Only a complete,
      // exact product-owned governance block can be re-projected.
      if (previous === sections.length - 1) {
        if (!/^- [^\r\n]+/.test(rest)) return body;
        projected.push(heading + '\n' + projectGovernanceSkippedBody(rest, tx));
        return projected.join('\n\n');
      }
      const boundary = rest.indexOf('\n\n');
      const items = boundary < 0 ? rest : rest.slice(0, boundary);
      if (!/^- [^\r\n]+(?:\n- [^\r\n]+)*$/.test(items)) return body;
      projected.push(heading + '\n' + items);
      if (boundary < 0) return projected.join('\n\n');
      rest = rest.slice(boundary + 2);
      if (!rest) return body;
    }
    return body;
  }

  function projectGovernanceSkippedBody(body, tx) {
    const locale = tx('en', 'zh');
    const lookup = key => I18n.t(locale, key);
    const operationLabels = { edit: '编辑', create: '新建', delete: '删除', move: '移动', rename: '重命名', upload: '上传', replace: '替换' };
    const pattern = /(^|\n)- ([^\r\n]+?)(?:: (edit|create|delete|move|rename|upload|replace|binary-create|overwrite-binary) was not written|：(编辑|新建|删除|移动|重命名|上传|替换|binary-create|overwrite-binary)没有写入)\n([ \t]*)(?:Reason|原因): ([^\r\n]+)\n\5(?:Stage|阶段): (?:unknown|preflight)\n\5(?:Code|代码): (unknown_legacy_failure|governance_blocked|governance_readonly|governance_writable_allowlist)\n\5(?:Next|下一步): ([^\r\n]+)(?=\n- |$)/g;
    return body.replace(pattern, (block, prefix, file, enOperation, zhOperation, indent, message, code, next) => {
      const display = FailureReasons.formatFailureReasonForDisplay({ code: 'unknown_legacy_failure', userMessage: message }, locale, lookup);
      if (!['governance_blocked', 'governance_readonly', 'governance_writable_allowlist'].includes(display.code)) return block;
      if (code !== 'unknown_legacy_failure' && code !== 'governance_blocked' && code !== display.code) return block;
      const nextKeys = [display.code, 'unknown_legacy_failure'].flatMap(value => [
        FailureReasons.FAILURE_CODE_CATALOG[value]?.fallbackNextAction,
        I18n.t('en', `failureReason_${value}_next`), I18n.t('zh', `failureReason_${value}_next`)
      ]);
      if (!nextKeys.includes(next)) return block;
      const operation = enOperation || Object.keys(operationLabels).find(key => operationLabels[key] === zhOperation) || zhOperation;
      const header = tx(`${file}: ${operation} was not written`, `${file}：${operationLabels[operation] || operation}没有写入`);
      const failure = { code: display.code, stage: 'preflight', userMessage: display.userMessage, nextAction: display.nextAction };
      return `${prefix}- ${header}\n${AgentTranscript.formatFailureBlock(failure, locale, indent)}`;
    });
  }

  function parseReportBody(body) {
    const parsed = { language: undefined, sections: [], extra: [] };
    let current = -1;
    for (const part of String(body || '').split('\n\n')) {
      if (!part) continue;
      let found = null;
      REPORT_BODY_SECTIONS.forEach((pair, index) => pair.forEach((label, language) => {
        const prefix = label + (language ? '：\n' : ':\n');
        if (!found && part.startsWith(prefix)) found = { index, language, items: part.slice(prefix.length) };
      }));
      if (found) {
        if (parsed.language === undefined) parsed.language = found.language;
        parsed.sections[found.index] = found.items;
        current = found.index;
      } else if (current >= 0) parsed.sections[current] += '\n\n' + part;
      else parsed.extra.push(part);
    }
    return parsed;
  }

  const WRITE_RESULT = /^(?:wrote (\d+) items?, skipped (\d+) items?|已写入 (\d+) 项，跳过 (\d+) 项)$/;
  function readWriteResult(meta) {
    const counts = WRITE_RESULT.exec(String(meta.find(row => row?.key === 'writeResult')?.value || ''));
    return counts ? { wrote: Number(counts[1] ?? counts[3]), skipped: Number(counts[2] ?? counts[4]) } : null;
  }

  // The answer Codex gave before writeback, proven by its product source.
  function originalAnswerPrefix(structured) {
    const source = structured?.conclusionSource, raw = structured?.conclusion;
    if (source?.origin !== 'product' || source.key !== 'writeback' || source.prefixKey
      || !(source.prefixLength > 0) || typeof raw !== 'string'
      || AgentTranscript.projectProductConclusion(source, 'en', undefined, raw, { brand: 'antigravity' }) == null) return '';
    return raw.slice(0, source.prefixLength);
  }

  // Put the original answer in place of the retry's product prefix. The result
  // must verify against its source, or the retry conclusion stays unchanged.
  function spliceRetryConclusion(prefix, retry) {
    const source = retry.conclusionSource;
    if (!prefix || source?.origin !== 'product' || source.key !== 'writeback' || !(source.prefixLength >= 0)) return null;
    let suffix = '';
    if (source.prefixLength > 0) suffix = retry.conclusion.slice(source.prefixLength);
    else if (!source.hasCompile && source.outcome !== 'synced') {
      // A bare outcome sentence becomes the note that follows an answer.
      const match = ['en', 'zh'].flatMap(language => ['codex', 'antigravity'].map(brand => ({ language, brand })))
        .find(({ language, brand }) => AgentTranscript.projectProductConclusion({ origin: 'product', key: source.outcome },
          language, undefined, '', { brand }) === retry.conclusion);
      if (!match) return null;
      suffix = '\n\n' + AgentTranscript.projectProductConclusion({ origin: 'product', key: `${source.outcome}_note` },
        match.language, undefined, '', { brand: match.brand });
    } else return null;
    const conclusion = prefix + suffix;
    const conclusionSource = { ...source, prefixLength: prefix.length, prefixKey: '' };
    return AgentTranscript.projectProductConclusion(conclusionSource, 'en', undefined, conclusion, { brand: 'antigravity' }) == null
      ? null : { conclusion, conclusionSource };
  }

  // One report for a run after Retry sync: Codex's original answer and body,
  // the Changes from both attempts, the retry's current skips and meta, and a
  // line that counts the edits the retry wrote. Counts stay readable by
  // projectFinishedRun; Undo/save rows come from the retry (the run's state).
  function mergeRetryReport(original, retry, { locale = 'en' } = {}) {
    if (!retry || typeof retry !== 'object' || typeof retry.conclusion !== 'string') return null;
    const tx = (en, zh) => locale === 'zh' ? zh : en;
    const before = original && typeof original === 'object' ? original : {};
    const retryMeta = Array.isArray(retry.meta) ? retry.meta : [];
    const beforeMeta = Array.isArray(before.meta) ? before.meta : [];
    const written = readWriteResult(retryMeta)?.wrote || 0;
    const spliced = spliceRetryConclusion(originalAnswerPrefix(before), retry);
    const strip = body => String(body || '').replace(RETRY_SYNC_LINE, '');
    const old = parseReportBody(strip(before.body)), next = parseReportBody(strip(retry.body));
    const language = old.language ?? next.language ?? (locale === 'zh' ? 1 : 0);
    const changes = [...new Set([old.sections[3], next.sections[3]].filter(Boolean)
      .flatMap(items => items.split('\n')).filter(Boolean))];
    const sections = [old.sections[0], old.sections[1], changes.length ? '' : old.sections[2] || next.sections[2],
      changes.join('\n'), next.sections[4]];
    const body = [...old.extra, ...sections.flatMap((items, index) => items
      ? [REPORT_BODY_SECTIONS[index][language] + (language ? '：\n' : ':\n') + items] : []), ...next.extra,
    ...(written > 0 ? [formatRetrySyncLine(written, tx)] : [])].join('\n\n');
    const counts = readWriteResult(beforeMeta), retryCounts = readWriteResult(retryMeta);
    const present = [...new Set([beforeMeta, retryMeta].flatMap(meta => String(meta.find(row => row?.key === 'alreadyPresent')?.value || '')
      .split(', ').filter(Boolean)))].join(', ');
    const meta = retryMeta.map(row => {
      if (row?.key === 'writeResult' && counts && retryCounts) {
        const wrote = counts.wrote + retryCounts.wrote, skipped = retryCounts.skipped;
        return { ...row, value: tx(`wrote ${wrote} item${wrote === 1 ? '' : 's'}, skipped ${skipped} item${skipped === 1 ? '' : 's'}`,
          `已写入 ${wrote} 项，跳过 ${skipped} 项`) };
      }
      return row?.key === 'alreadyPresent' && present ? { ...row, value: present } : row;
    });
    if (present && !meta.some(row => row?.key === 'alreadyPresent')) {
      meta.unshift({ key: 'alreadyPresent', label: I18n.t(locale, 'writeAlreadyPresent'), value: present });
    }
    const structured = { ...retry, ...(spliced || {}), body, meta };
    return { structured, text: formatMergedReportText(structured, locale) };
  }

  // The flat report text that rides beside the structured payload.
  function formatMergedReportText(structured, locale = 'en') {
    const zh = locale === 'zh';
    const sections = [];
    if (structured?.conclusion) sections.push(zh ? `结论：${structured.conclusion}` : `Conclusion: ${structured.conclusion}`);
    if (structured?.body) sections.push(structured.body);
    const meta = Array.isArray(structured?.meta) ? structured.meta : [];
    // The order formatHumanReport writes; splitFlatCompletionReport reads any order.
    for (const key of ['alreadyPresent', 'unchangedReason', 'writeResult', 'undo', 'nextStep', 'saveState']) {
      const entry = FLAT_REPORT_STATUS_SECTIONS.find(item => item.key === key);
      const value = meta.find(row => row?.key === key)?.value;
      if (value) sections.push(entry.prefixes[zh ? 1 : 0] + (zh ? '' : ' ') + value);
    }
    return sections.join('\n\n');
  }

  function projectCompletionMeta(meta, run, options) {
    const { trackedChangeInFlight, isTrackedChangeLifecycleRun, projectRunSettlement } = options;
    // Transient: suggestions handled in Overleaf's Review panel. Saved rows stay as stored.
    const reviewed = options.reviewedInOverleaf === true;
    if (!Array.isArray(meta) || !run) return meta;
    const locale = options.getLocale?.() || (options.tx?.('en', 'zh') === 'zh' ? 'zh' : 'en');
    const brand = brandForRun(run);
    const tx = (en, zh) => brandCopy(locale === 'zh' ? zh : en, brand);
    const tr = (key, values) => trForRun(locale, brand, key, values);
    const runOptions = { ...options, tx, tr, getLocale: () => locale, brand };
    const undone = run.undoStatus === 'applied' || run.trackedChangeStatus === 'rejected';
    const rows = (undone ? meta.filter(row => row?.key !== 'saveState') : meta).map(row => localizeMetaRow(row, runOptions))
      .filter(row => row?.key !== 'recoveryRetention' && row?.key !== 'directoryObservation')
      .map(row => projectRecoveryNextStep(row, run, { tx, tr, locale, projectRunSettlement, reviewed }));
    const pending = run.pendingDirectoryCleanup;
    if (!run.forkSnapshot && pending?.v === 1 && pending.runId === run.id
      && pending.projectId === run.runProjectId && pending.projectId === options.projectId
      && pending.accountScopeId && pending.accountScopeId === options.accountScopeId) {
      const paths = [...new Set((Array.isArray(pending.directories) ? pending.directories : []).filter(item => item?.projectId === pending.projectId
        && typeof item.path === 'string' && item.path && !/^[\\/]|^[A-Za-z]:|[\u0000-\u001f\u007f]/.test(item.path)
        && !item.path.replace(/\\/g, '/').split('/').some(part => !part || part === '.' || part === '..')).map(item => item.path))];
      if (paths.length) rows.push({ key: 'directoryObservation', label: tx('Folders', '文件夹'),
        value: tx('The run recorded these folders at completion; their current status has not been rechecked: ',
          '本轮结束时记录了以下文件夹，当前状态尚未重新核验：') + paths.join(', ') });
    }
    // Write in My Style travels with the run snapshot; name the style it applied.
    const styleLabel = String(run.executionSnapshot?.writingStyle?.label || '').trim();
    if (styleLabel) rows.push({ key: 'writingStyle', label: tx('Writing style', '写作风格'), value: styleLabel });
    const retentionOmitted = hasOmittedRecoveryRetention(run);
    const undoUnavailable = !undone && run.trackedChangeStatus !== 'accepted'
      ? projectRunSettlement?.(run).undoUnavailable || [] : [];
    const inFlight = trackedChangeInFlight?.get(run.id);
    const tracked = isTrackedChangeLifecycleRun(run);
    const pendingFileUndo = tracked && run.trackedChangeStatus === 'needs_review' && run.undoOperations?.some(operation => operation?.undoCreatedFile?.v === 1 || operation?.type === 'create');
    let undo;
    if (run.undoStatus === 'running' || inFlight === 'reject') {
      undo = tx('Undoing changes...', '正在撤销修改…');
    } else if (run.undoStatus === 'applied' || (tracked && run.trackedChangeStatus === 'rejected')) {
      undo = tx('This run\'s changes have been undone.', '本轮修改已撤销。');
    } else if (tracked && run.trackedChangeStatus === 'accepted') {
      undo = tx('Changes accepted; undo is no longer available.', '修改已接受，无法再撤销。');
    } else if (run.undoStatus === 'partial' || pendingFileUndo) {
      undo = hasUndoProgress(run)
        ? projectRunSettlement(run).canUndo
          ? tx(pendingFileUndo ? 'Some changes were undone; retry the remaining files.' : 'Some changes were undone; remaining changes can still be undone.', pendingFileUndo ? '已撤销部分修改，可重试剩余文件。' : '已撤销部分修改，剩余修改仍可撤销。')
          : tx('Some changes were undone.', '已撤销部分修改。')
        : projectRunSettlement(run).canUndo
          ? tx(pendingFileUndo ? 'Undo is incomplete; retry the remaining files.' : 'Undo is incomplete; remaining changes can still be undone.', pendingFileUndo ? '撤销未完成，可重试剩余文件。' : '撤销未完成，剩余修改仍可撤销。')
          : tx('Undo is incomplete.', '撤销未完成。');
    }
    if (!undo && !run.saveCheck && !run.saveConfirmedAt && !retentionOmitted && !undoUnavailable.length) return rows;
    const projected = rows.map(row => row?.key === 'undo' && undo
      ? { ...row, label: tx('Undo', '撤销'), value: undo }
      : row?.key === 'saveState' && (run.saveCheck || run.saveConfirmedAt)
        ? { ...row, label: tx('Save', '保存'), value: run.saveCheck
          ? tx('Pending confirmation', '待确认') : tx('Saved', '已确认保存') }
        : row);
    if (retentionOmitted) {
      const budget = ['run-budget', 'session-budget'].includes(run.recoveryRetention.reason);
      const directory = run.recoveryRetention.directoryCleanup === true ? tx(
        'Recorded folder observations were not retained; their current status is unknown.',
        '文件夹历史观测记录未保留，当前状态未核验。') : '';
      const recovery = budget
        ? tx('Persistent recovery data was not retained: local recovery budget exceeded. After reload, use Overleaf history to recover.',
          '持久恢复材料未保留：超过本地恢复预算，刷新后请使用 Overleaf 历史恢复。')
        : tx('Persistent recovery data was not retained. After reload, use Overleaf history to recover.',
          '持久恢复材料未保留，刷新后请使用 Overleaf 历史恢复。');
      projected.push({ key: 'recoveryRetention', label: tx('Recovery data', '恢复材料'),
        value: directory && (run.recoveryRetention.coreRetained === true || undone || run.trackedChangeStatus === 'accepted')
          ? directory : [recovery, directory].filter(Boolean).join(' ') });
    }
    if (undoUnavailable.length) {
      const warning = tr('failureReason_snapshot_undo_unavailable_user')
        + ' ' + undoUnavailable.map(item => item.path).join(', ');
      const retained = projected.find(row => row.key === 'recoveryRetention');
      if (retained) { retained.value += ' ' + warning; retained.undoUnavailable = true; }
      else projected.push({ key: 'recoveryRetention', label: tx('Recovery data', '恢复材料'), undoUnavailable: true, value: warning });
    }
    return projected;
  }

  function hasOmittedRecoveryRetention(run) {
    return run?.recoveryRetention?.state === 'omitted' && (run.recoveryRetention.directoryCleanup === true
      || (run.undoStatus !== 'applied' && !['accepted', 'rejected'].includes(run.trackedChangeStatus)));
  }

  function hasUndoProgress(run) {
    const failures = run?.settlement?.failures || run?.settlementFacts?.failures || [];
    return (Array.isArray(run?.events) ? run.events : []).some(event => {
      if (!['completed', 'failed'].includes(event?.status) || event.streamRole || ['report', 'guidance', 'stream'].includes(event.kind)) return false;
      const count = String(event.title || '').match(/^(?:Undo result: (?:undone|rejected) (\d+) (?:item\(s\)|file\(s\)|tracked change\(s\)), skipped \d+(?: item\(s\))?|撤销结果：已(?:撤销|拒绝) (\d+) (?:项|条留痕|个文件)，跳过 \d+ (?:项|条))$/);
      if (!(Number(count?.[1] || count?.[2]) > 0)) return false;
      const detail = event.detail || {}, applied = detail.Undone || detail.Rejected || detail['已撤销'] || detail['已拒绝'];
      const skipped = detail.Skipped || detail['跳过'], path = item => item?.File || item?.['文件'];
      return Array.isArray(applied) && Array.isArray(skipped) && applied.some(item =>
        typeof path(item) === 'string' && path(item).trim() && !skipped.some(other => path(other) === path(item))
        && !(Array.isArray(failures) && failures.some(failure => failure?.code === 'undo_not_verified'
          && (!failure.file || failure.file === path(item)))));
    });
  }

  // Generic reasons say nothing beyond "no files were written", so they stay in
  // the details. Both locales match because a report keeps its original locale.
  const GENERIC_UNCHANGED_REASONS = new Set([
    'No file changes need to sync back to Overleaf.', '没有产生需要同步回 Overleaf 的文件改动。',
    'No approved file changes remain to sync back to Overleaf.', '没有剩余已确认的文件改动需要同步回 Overleaf。',
    'This run was Ask mode.', '这轮是只问不改。'
  ]);

  // One summary line for the meta rows: what was written, whether it can be
  // undone, and a pending save. The rows themselves stay behind the disclosure,
  // which opens by itself only when something needs the user's attention.
  // `changeSummary` says the answer already shows the synced-files header;
  // `reviewed` says the suggestions were accepted or rejected in Overleaf.
  function summarizeCompletionMeta(rows, run, { tx, failed = false, unconfirmed = false, changeSummary = false, reviewed = false } = {}) {
    const find = key => String(rows.find(row => row?.key === key)?.value || '').trim();
    const counts = find('writeResult').match(/wrote (\d+) items?, skipped (\d+)|已写入 (\d+) 项，跳过 (\d+) 项/);
    const wrote = Number(counts?.[1] ?? counts?.[3] ?? 0), skipped = Number(counts?.[2] ?? counts?.[4] ?? 0);
    // Declining an upload or a deletion is the user's choice, not an incomplete write.
    const settledFailures = (run?.settlement || run?.settlementFacts)?.failures;
    const declined = failed && !unconfirmed && skipped > 0 && Array.isArray(settledFailures) && settledFailures.length > 0
      && settledFailures.every(item => FailureReasons.isUserDeclinedFailure?.(item));
    if (declined) failed = false;
    const reason = find('unchangedReason');
    const undone = run?.undoStatus === 'applied' || run?.trackedChangeStatus === 'rejected';
    const retentionOmitted = hasOmittedRecoveryRetention(run);
    const undoUnavailable = rows.some(row => row?.undoUnavailable === true);
    const savePending = !undone && (Boolean(run?.saveCheck) || (!run?.saveConfirmedAt && /^(?:Pending|待确认)/.test(find('saveState'))));
    const pendingFileUndo = run?.trackedChangeStatus === 'needs_review'
      && run.undoOperations?.some(operation => operation?.undoCreatedFile?.v === 1 || operation?.type === 'create');
    const facts = [];
    if (failed) facts.push({ key: 'write', tone: 'fail', text: unconfirmed ? tx('Write not confirmed', '写入结果未确认') : tx('Write incomplete', '写入未完成') });
    // Each written item is one operation, so the unit is edits; the header counts files.
    else if (wrote) facts.push({ key: 'write', text: tx(`Wrote ${wrote} edit${wrote === 1 ? '' : 's'}`, `已写入 ${wrote} 项修改`) });
    else if (find('alreadyPresent')) facts.push({ key: 'write', text: tx(I18n.t('en', 'writeAlreadyPresent'), I18n.t('zh', 'writeAlreadyPresent')) });
    else if (reason && !GENERIC_UNCHANGED_REASONS.has(reason)) facts.push({ key: 'write', text: tx('Not written: ', '未写入：') + reason.replace(/[.。]$/, '') });
    else facts.push({ key: 'write', text: tx('No files written', '未写入文件') });
    if (skipped) facts.push(declined ? { key: 'skip', text: tx(`${skipped} skipped by you`, `已按你的选择跳过 ${skipped} 项`) }
      : { key: 'skip', tone: 'warn', text: tx(`${skipped} skipped`, `跳过 ${skipped} 项`) });
    const undoable = Number(find('undo').match(/(\d+)/)?.[1] || 0);
    const undo = run?.undoStatus === 'running' || /^(?:Undoing changes\.\.\.|正在撤销修改…)$/.test(find('undo')) ? tx('Undoing…', '正在撤销…')
      : run?.undoStatus === 'applied' || run?.trackedChangeStatus === 'rejected' ? tx('Changes undone', '已撤销本轮修改')
        : run?.trackedChangeStatus === 'accepted' ? tx('Changes accepted', '修改已接受')
          // Accepted or rejected in Overleaf's Review panel: nothing is left to undo here.
          : reviewed ? tx(I18n.t('en', 'runReviewedInOverleaf'), I18n.t('zh', 'runReviewedInOverleaf'))
          : pendingFileUndo || run?.undoStatus === 'partial'
            ? (hasUndoProgress(run) ? tx('Partly undone', '已撤销部分修改') : tx('Undo incomplete', '撤销未完成'))
            // The undo count uses another unit than the write count; the details keep it.
            : undoable ? tx('Undo available', '可撤销')
              // With nothing written, "Nothing to undo" repeats the write fact; the
              // expanded details still carry the full Undo row.
              : undoUnavailable ? tx('Undo incomplete', '撤销未完成')
                : failed || retentionOmitted || !wrote ? '' : tx('Nothing to undo', '无可撤销写入');
    if (undo) facts.push({ key: 'undo', text: undo });
    if (retentionOmitted) facts.push({ key: 'recoveryRetention', tone: 'warn',
      text: run.recoveryRetention.coreRetained === true
        ? tx('Folder observations not retained after reload', '刷新后文件夹观测记录未保留')
        : tx('Recovery data not retained after reload', '刷新后恢复材料未保留') });
    if (savePending) facts.push({ key: 'save', tone: 'warn', text: tx('Save pending', '保存待确认') });
    // The synced-files header already counts a clean write; keep one count in view.
    if (changeSummary && !failed && wrote && facts[0]?.key === 'write' && facts.length > 1) facts.shift();
    const attention = failed || (skipped > 0 && !declined) || retentionOmitted || undoUnavailable;
    const warnKeys = new Set([...(failed || (skipped > 0 && !declined) ? ['writeResult', 'nextStep'] : []),
      ...(retentionOmitted || undoUnavailable ? ['recoveryRetention'] : []), ...(savePending ? ['saveState'] : [])]);
    return { facts, open: attention, warnKeys };
  }

  return { splitFlatCompletionReport, projectNotStartedRun, projectFinishedRun, projectCompletionConclusion, projectCompletionBody, projectCompletionMeta, summarizeCompletionMeta,
    canRetrySync, canCheckSave, mergeRetryReport, formatMergedReportText };
});
