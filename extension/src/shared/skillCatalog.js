(function initCodexOverleafSkillCatalog(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CodexOverleafSkillCatalog = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function skillCatalogFactory() {
  'use strict';

  // Mirrors the per-map cap of the global preference store (globalPreferences.js).
  const MAX_SKILL_PREFERENCES = 200;

  // The one localized name/description table for the skills bundled with the
  // extension. Settings and the slash menu both read it, so a skill keeps one
  // name everywhere. Entries are [English, Chinese].
  const OFFICIAL_SKILLS = Object.freeze({
    'annotated-rewrite': Object.freeze({
      // User decision (v2.8.5): off unless the user has explicitly turned it on.
      enabledByDefault: false,
      title: Object.freeze(['Annotated rewrite', '批注式改写']),
      description: Object.freeze([
        'Keeps the original text as % [original] comment blocks above each rewrite in the .tex source, so you can compare before and after.',
        '改写时在 .tex 源文件中以 % [original] 注释块保留原文，新内容写在其后，便于对照修改前后。'
      ]),
      note: Object.freeze([
        'Off by default. Use the switch to turn it on or off; the choice applies to all projects. Delete the comment blocks once you have reviewed them.',
        '默认关闭。用右侧开关开启或关闭，设置适用于所有项目。核对完成后可删除这些注释块。'
      ])
    }),
    'parallel-subagents': Object.freeze({
      enabledByDefault: true,
      title: Object.freeze(['Parallel subagents', '并行子代理']),
      description: Object.freeze([
        'Splits independent subtasks across parallel Codex workers.',
        '将相互独立的子任务分配给多个并行的 Codex 子代理。'
      ])
    }),
    'reviewer-response': Object.freeze({
      enabledByDefault: true,
      title: Object.freeze(['Reviewer response', '审稿回复']),
      description: Object.freeze([
        'Maps reviewer comments to evidence, edits and reply drafts.',
        '把审稿意见对应到论文证据、修改和回复草稿。'
      ])
    })
  });
  const OFFICIAL_SKILL_IDS = Object.freeze(Object.keys(OFFICIAL_SKILLS));

  function getEntry(id) {
    const key = String(id || '').trim();
    return Object.prototype.hasOwnProperty.call(OFFICIAL_SKILLS, key) ? OFFICIAL_SKILLS[key] : null;
  }

  function isOfficialSkill(id) {
    return Boolean(getEntry(id));
  }

  // Skills without an entry keep the historical "enabled unless turned off" default.
  function isEnabledByDefault(id) {
    return getEntry(id)?.enabledByDefault !== false;
  }

  // An explicit stored boolean wins; otherwise the catalog default applies.
  function isSkillEnabled(map, id) {
    const key = String(id || '').trim();
    if (map && typeof map === 'object' && !Array.isArray(map)
      && Object.prototype.hasOwnProperty.call(map, key) && typeof map[key] === 'boolean') {
      return map[key];
    }
    return isEnabledByDefault(key);
  }

  // `language` is either a tx(english, chinese) function or a locale code.
  function pick(pair, language) {
    if (!pair) return '';
    if (typeof language === 'function') return String(language(pair[0], pair[1]) || '');
    return language === 'zh' ? pair[1] : pair[0];
  }

  function cleanText(value) {
    return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  }

  // Display copy for one skill. Official skills use the table; other skills
  // keep their own metadata.
  function localizeSkill(skill, language) {
    const id = String(skill?.id || '').trim();
    const entry = getEntry(id);
    if (entry) {
      return {
        id,
        official: true,
        title: pick(entry.title, language),
        description: pick(entry.description, language),
        note: pick(entry.note, language)
      };
    }
    return {
      id,
      official: false,
      title: cleanText(skill?.title) || cleanText(skill?.name) || id,
      description: cleanText(skill?.description),
      note: ''
    };
  }

  // Plans one preference patch for `changes` ({ id: boolean }) that never grows
  // the stored map past `max` entries. Existing entries are always updated in
  // place. A new entry is stored only when it differs from the default, and
  // only while room remains; the rest are returned as `skipped`.
  function planSkillPreferencePatch(currentMap, changes, options = {}) {
    const max = Number.isSafeInteger(options.max) ? options.max : MAX_SKILL_PREFERENCES;
    const defaultFor = typeof options.isEnabledByDefault === 'function' ? options.isEnabledByDefault : isEnabledByDefault;
    const current = currentMap && typeof currentMap === 'object' && !Array.isArray(currentMap) ? currentMap : {};
    const patch = {};
    const skipped = [];
    let size = Object.keys(current).length;
    for (const [rawId, rawEnabled] of Object.entries(changes || {})) {
      const id = String(rawId || '').trim();
      if (!id || typeof rawEnabled !== 'boolean') continue;
      if (Object.prototype.hasOwnProperty.call(current, id)) {
        if (current[id] !== rawEnabled) patch[id] = rawEnabled;
        continue;
      }
      if (defaultFor(id) === rawEnabled) continue;
      if (size >= max) {
        skipped.push(id);
        continue;
      }
      patch[id] = rawEnabled;
      size += 1;
    }
    return { patch, skipped };
  }

  return Object.freeze({
    MAX_SKILL_PREFERENCES,
    OFFICIAL_SKILL_IDS,
    isOfficialSkill,
    isEnabledByDefault,
    isSkillEnabled,
    localizeSkill,
    planSkillPreferencePatch
  });
});
