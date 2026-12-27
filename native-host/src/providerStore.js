'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const {
  computeConnectionFingerprint,
  computeDraftFingerprint,
  getEndpointHost,
  isResolvedWireApi,
  normalizeProviderDraft,
  normalizeSecret,
  providerError,
  sanitizeProfile
} = require('./providerProfile');

const SCHEMA_VERSION = 1;
const STORE_FILE_MAX_BYTES = 1024 * 1024;
// A compact journal contains two bounded Store files plus revision/schema keys.
const STORE_TRANSACTION_MAX_BYTES = 2 * STORE_FILE_MAX_BYTES + 1024;
const STORE_LOCK_TIMEOUT_MS = 2500;
const STORE_LOCK_STALE_MS = 30000;
const STORE_LOCK_ABANDONED_MS = 10 * 60 * 1000;
const STORE_LOCK_RETRY_MS = 25;
const heldStoreLocks = new Map();

function listProviders(env = process.env) {
  return withProviderStoreLock(env, () => listProvidersUnlocked(env));
}

function upsertProvider(params = {}, env = process.env) {
  return withProviderStoreLock(env, () => upsertProviderUnlocked(params, env));
}

function activateProvider(params = {}, env = process.env) {
  return withProviderStoreLock(env, () => activateProviderUnlocked(params, env));
}

function deleteProvider(params = {}, env = process.env) {
  return withProviderStoreLock(env, () => deleteProviderUnlocked(params, env));
}

function clearProviderSecret(params = {}, env = process.env) {
  return withProviderStoreLock(env, () => clearProviderSecretUnlocked(params, env));
}

function recordProviderDiagnostic(params = {}, env = process.env) {
  return withProviderStoreLock(env, () => recordProviderDiagnosticUnlocked(params, env));
}

function resolveDraftSecret(params = {}, env = process.env) {
  return withProviderStoreLock(env, () => resolveDraftSecretUnlocked(params, env));
}

function loadProviderState(env = process.env) {
  return withProviderStoreLock(env, () => loadProviderStateUnlocked(env));
}

function listProvidersUnlocked(env = process.env) {
  const state = loadProviderStateUnlocked(env);
  return buildCatalog(state);
}

function upsertProviderUnlocked(params = {}, env = process.env) {
  const state = loadProviderStateUnlocked(env);
  const now = Date.now();
  const requestedId = normalizeId(params.profileId);
  if (requestedId === 'builtin' || requestedId === 'antigravity') {
    throw providerError('provider_not_editable', 'Fixed providers cannot be edited.');
  }
  const existing = requestedId ? state.public.profiles.find(profile => profile.id === requestedId) : null;
  const expectedRevision = normalizeRevision(params.expectedRevision);
  if (existing && existing.revision !== expectedRevision) {
    throw providerError('provider_revision_conflict', 'Provider changed in another tab. Reload it and retry.');
  }
  if (!existing && requestedId && expectedRevision !== 0) {
    throw providerError('provider_not_found', 'Provider no longer exists.');
  }
  const id = existing?.id || crypto.randomUUID();
  const draft = normalizeProviderDraft(params.draft || {});
  const currentSecret = state.secrets.secrets[id] || '';
  const secret = applySecretMutation(currentSecret, params.secretMutation);
  const providedDiagnostics = normalizeProvidedDiagnostics(params);
  const modelDiagnostics = {};
  for (const model of draft.models) {
    const connectionFingerprint = computeConnectionFingerprint(draft, secret, model.id);
    const provided = providedDiagnostics.get(model.id);
    const previous = existing?.modelDiagnostics?.[model.id];
    if (provided?.connectionFingerprint === connectionFingerprint && isResolvedWireApi(provided.wireApi)) {
      modelDiagnostics[model.id] = buildStoredDiagnostic(provided, connectionFingerprint, now);
    } else if (previous?.connectionFingerprint === connectionFingerprint && isResolvedWireApi(previous.wireApi)) {
      modelDiagnostics[model.id] = { ...previous };
    }
  }
  const defaultDiagnostic = modelDiagnostics[draft.defaultModelId];
  const resolvedWireApi = draft.wireApiPreference === 'auto'
    ? defaultDiagnostic?.wireApi || ''
    : draft.wireApiPreference;
  const models = draft.models.map(model => {
    const diagnostic = modelDiagnostics[model.id];
    return {
      ...model,
      resolvedUpstreamResponseMode: diagnostic?.upstreamResponseMode || ''
    };
  });
  const endpointHost = getEndpointHost(draft.baseUrl);
  const destinationUnchanged = Boolean(existing && existing.baseUrl === draft.baseUrl);
  let endpointDisclosureHost = destinationUnchanged && existing?.endpointDisclosureHost === endpointHost
    ? existing.endpointDisclosureHost
    : '';
  let endpointDisclosureBaseUrl = destinationUnchanged && existing?.endpointDisclosureBaseUrl === draft.baseUrl
    ? existing.endpointDisclosureBaseUrl
    : '';
  let endpointDisclosureAcceptedAt = endpointDisclosureHost && endpointDisclosureBaseUrl
    ? existing?.endpointDisclosureAcceptedAt || now
    : 0;
  if (params.activate === true) {
    assertCanActivate({
      profile: { ...draft, resolvedWireApi },
      disclosureHost: params.disclosureHost,
      disclosureBaseUrl: params.disclosureBaseUrl,
      endpointHost
    });
    endpointDisclosureHost = endpointHost;
    endpointDisclosureBaseUrl = draft.baseUrl;
    endpointDisclosureAcceptedAt = now;
  }
  const revision = (existing?.revision || 0) + 1;
  const secretMutationKind = params.secretMutation?.kind || 'unchanged';
  const secretUpdatedAt = secret
    ? (secretMutationKind === 'replace' ? now : existing?.secretUpdatedAt || 0)
    : 0;
  const profile = {
    id,
    revision,
    ...draft,
    models,
    resolvedWireApi,
    endpointDisclosureHost,
    endpointDisclosureBaseUrl,
    endpointDisclosureAcceptedAt,
    secretUpdatedAt,
    modelDiagnostics,
    lastVerified: defaultDiagnostic
      ? {
          revision,
          at: defaultDiagnostic.at,
          modelId: draft.defaultModelId,
          wireApi: defaultDiagnostic.wireApi,
          upstreamResponseMode: defaultDiagnostic.upstreamResponseMode,
          draftFingerprint: defaultDiagnostic.connectionFingerprint
        }
      : null,
    createdAt: existing?.createdAt || now,
    updatedAt: now
  };
  const profiles = existing
    ? state.public.profiles.map(item => item.id === id ? profile : item)
    : [...state.public.profiles, profile];
  const secrets = { ...state.secrets.secrets };
  if (secret) {
    secrets[id] = secret;
  } else {
    delete secrets[id];
  }
  commitProviderState(state, {
    public: {
      ...state.public,
      activeProviderId: params.activate === true
        ? id
        : state.public.activeProviderId === id && endpointDisclosureBaseUrl !== draft.baseUrl
          ? 'builtin'
          : state.public.activeProviderId,
      profiles
    },
    secrets: { ...state.secrets, secrets }
  });
  const next = loadProviderStateUnlocked(env);
  return { ...buildCatalog(next), savedProviderId: id };
}

function activateProviderUnlocked(params = {}, env = process.env) {
  const state = loadProviderStateUnlocked(env);
  const providerId = normalizeId(params.providerId) || 'builtin';
  if (providerId === 'builtin' || providerId === 'antigravity') {
    commitProviderState(state, {
      public: { ...state.public, activeProviderId: providerId },
      secrets: state.secrets
    });
    return buildCatalog(loadProviderStateUnlocked(env));
  }
  const profile = state.public.profiles.find(item => item.id === providerId);
  if (!profile) {
    throw providerError('provider_not_found', 'Provider no longer exists.');
  }
  if (profile.revision !== normalizeRevision(params.expectedRevision)) {
    throw providerError('provider_revision_conflict', 'Provider changed in another tab. Reload it and retry.');
  }
  const endpointHost = getEndpointHost(profile.baseUrl);
  assertCanActivate({
    profile,
    disclosureHost: params.disclosureHost,
    disclosureBaseUrl: params.disclosureBaseUrl,
    endpointHost
  });
  const nextProfile = {
    ...profile,
    revision: profile.revision + 1,
    lastVerified: profile.lastVerified
      ? { ...profile.lastVerified, revision: profile.revision + 1 }
      : null,
    endpointDisclosureHost: endpointHost,
    endpointDisclosureBaseUrl: profile.baseUrl,
    endpointDisclosureAcceptedAt: Date.now(),
    updatedAt: Date.now()
  };
  commitProviderState(state, {
    public: {
      ...state.public,
      activeProviderId: providerId,
      profiles: state.public.profiles.map(item => item.id === providerId ? nextProfile : item)
    },
    secrets: state.secrets
  });
  return buildCatalog(loadProviderStateUnlocked(env));
}

function clearProviderSecretUnlocked(params = {}, env = process.env) {
  const state = loadProviderStateUnlocked(env);
  const providerId = normalizeId(params.providerId);
  const profile = state.public.profiles.find(item => item.id === providerId);
  if (!profile) {
    throw providerError('provider_not_found', 'Provider no longer exists.');
  }
  if (profile.revision !== normalizeRevision(params.expectedRevision)) {
    throw providerError('provider_revision_conflict', 'Provider changed in another tab. Reload it and retry.');
  }
  const nextRevision = profile.revision + 1;
  const nextProfile = {
    ...profile,
    revision: nextRevision,
    resolvedWireApi: profile.wireApiPreference === 'auto' ? '' : profile.wireApiPreference,
    models: profile.models.map(model => ({ ...model, resolvedUpstreamResponseMode: '' })),
    modelDiagnostics: {},
    lastVerified: null,
    secretUpdatedAt: 0,
    updatedAt: Date.now()
  };
  const secrets = { ...state.secrets.secrets };
  delete secrets[providerId];
  commitProviderState(state, {
    public: {
      ...state.public,
      activeProviderId: state.public.activeProviderId === providerId ? 'builtin' : state.public.activeProviderId,
      profiles: state.public.profiles.map(item => item.id === providerId ? nextProfile : item)
    },
    secrets: { ...state.secrets, secrets }
  });
  return buildCatalog(loadProviderStateUnlocked(env));
}

function recordProviderDiagnosticUnlocked(params = {}, env = process.env) {
  const state = loadProviderStateUnlocked(env);
  const providerId = normalizeId(params.profileId);
  const profile = state.public.profiles.find(item => item.id === providerId);
  if (!profile || profile.revision !== normalizeRevision(params.expectedRevision)) {
    return { recorded: false };
  }
  const modelId = String(params.modelId || '').trim();
  // Draft tests may cover models that are not saved yet; only saved models carry diagnostics.
  if (!profile.models.some(model => model.id === modelId)) {
    return { recorded: false };
  }
  const secret = state.secrets.secrets[providerId] || '';
  const connectionFingerprint = computeConnectionFingerprint(profile, secret, modelId);
  if (connectionFingerprint !== String(params.connectionFingerprint || '') || !isResolvedWireApi(params.wireApi)) {
    return { recorded: false };
  }
  const now = Date.now();
  const diagnostic = buildStoredDiagnostic(params, connectionFingerprint, now);
  const modelDiagnostics = {
    ...(profile.modelDiagnostics || {}),
    [modelId]: diagnostic
  };
  const nextProfile = {
    ...profile,
    resolvedWireApi: profile.wireApiPreference === 'auto' && modelId === profile.defaultModelId
      ? diagnostic.wireApi
      : profile.resolvedWireApi,
    models: profile.models.map(model => model.id === modelId
      ? { ...model, resolvedUpstreamResponseMode: diagnostic.upstreamResponseMode }
      : model),
    modelDiagnostics,
    lastVerified: modelId === profile.defaultModelId
      ? {
          revision: profile.revision,
          at: diagnostic.at,
          modelId,
          wireApi: diagnostic.wireApi,
          upstreamResponseMode: diagnostic.upstreamResponseMode,
          draftFingerprint: connectionFingerprint
        }
      : profile.lastVerified,
    updatedAt: now
  };
  commitProviderState(state, {
    public: {
      ...state.public,
      profiles: state.public.profiles.map(item => item.id === providerId ? nextProfile : item)
    },
    secrets: state.secrets
  });
  return { recorded: true };
}

function deleteProviderUnlocked(params = {}, env = process.env) {
  const state = loadProviderStateUnlocked(env);
  const providerId = normalizeId(params.providerId);
  if (!providerId || providerId === 'builtin' || providerId === 'antigravity') {
    throw providerError('provider_not_found', `${providerId === 'antigravity' ? 'Antigravity' : 'Built-in Codex'} cannot be deleted.`);
  }
  const profile = state.public.profiles.find(item => item.id === providerId);
  if (!profile) {
    throw providerError('provider_not_found', 'Provider no longer exists.');
  }
  if (profile.revision !== normalizeRevision(params.expectedRevision)) {
    throw providerError('provider_revision_conflict', 'Provider changed in another tab. Reload it and retry.');
  }
  const secrets = { ...state.secrets.secrets };
  delete secrets[providerId];
  commitProviderState(state, {
    public: {
      ...state.public,
      activeProviderId: state.public.activeProviderId === providerId ? 'builtin' : state.public.activeProviderId,
      profiles: state.public.profiles.filter(item => item.id !== providerId)
    },
    secrets: { ...state.secrets, secrets }
  });
  return buildCatalog(loadProviderStateUnlocked(env));
}

function resolveDraftSecretUnlocked(params = {}, env = process.env) {
  const state = loadProviderStateUnlocked(env);
  const id = normalizeId(params.profileId);
  const existing = id ? state.public.profiles.find(profile => profile.id === id) : null;
  if (existing && existing.revision !== normalizeRevision(params.expectedRevision)) {
    throw providerError('provider_revision_conflict', 'Provider changed in another tab. Reload it and retry.');
  }
  return applySecretMutation(id ? state.secrets.secrets[id] || '' : '', params.secretMutation);
}

function isMatchingStorePair(publicStore, secretStore) {
  // Legacy stores have no transaction ID on either side. A revision alone
  // cannot distinguish two writers that both started from the same snapshot.
  const id = publicStore?.transactionId;
  return Number.isSafeInteger(publicStore?.storeRevision)
    && publicStore.storeRevision >= 0
    && publicStore.storeRevision === secretStore?.storeRevision
    && id === secretStore.transactionId
    && (id === undefined || (typeof id === 'string' && id.trim() !== ''));
}

function loadProviderStateUnlocked(env = process.env) {
  const paths = getProviderStorePaths(env);
  ensurePrivateDirectory(paths.root);
  recoverInterruptedTransaction(paths);
  const publicStore = readJson(paths.publicFile, defaultPublicStore());
  const secretStore = readJson(paths.secretFile, defaultSecretStore());
  if (!isMatchingStorePair(publicStore, secretStore)) {
    throw providerError('provider_store_corrupt', 'Provider profile and secret stores are out of sync.');
  }
  const profiles = Array.isArray(publicStore.profiles)
    ? publicStore.profiles.map(normalizeStoredProfile)
    : [];
  return {
    paths,
    stored: { public: publicStore, secrets: secretStore },
    public: {
      schemaVersion: SCHEMA_VERSION,
      storeRevision: normalizeRevision(publicStore.storeRevision),
      activeProviderId: normalizeId(publicStore.activeProviderId) || 'builtin',
      profiles
    },
    secrets: {
      schemaVersion: SCHEMA_VERSION,
      storeRevision: normalizeRevision(secretStore.storeRevision),
      secrets: normalizeSecretMap(secretStore.secrets)
    }
  };
}

function commitProviderState(previous, next) {
  const { paths } = previous;
  const revision = previous.public.storeRevision + 1;
  const transactionId = crypto.randomUUID();
  const previousPublic = previous.stored.public;
  const previousSecrets = previous.stored.secrets;
  const version = { schemaVersion: SCHEMA_VERSION, storeRevision: revision, transactionId };
  const nextPublic = { ...mergeStoredChanges(previousPublic, previous.public, next.public), ...version };
  const nextSecrets = { ...mergeStoredChanges(previousSecrets, previous.secrets, next.secrets), ...version };
  const compactPublic = Buffer.byteLength(`${JSON.stringify(previousPublic, null, 2)}\n`) > STORE_FILE_MAX_BYTES;
  const compactSecrets = Buffer.byteLength(`${JSON.stringify(previousSecrets, null, 2)}\n`) > STORE_FILE_MAX_BYTES;
  const journal = {
    schemaVersion: SCHEMA_VERSION,
    nextRevision: revision,
    nextTransactionId: transactionId,
    previousPublic,
    previousSecrets,
    compactPublic,
    compactSecrets
  };
  // Validate every write, including rollback copies, before replacing any file.
  serializeStoreJson(paths.publicFile, nextPublic, compactPublic);
  serializeStoreJson(paths.secretFile, nextSecrets, compactSecrets);
  serializeStoreJson(paths.publicFile, previousPublic, compactPublic);
  serializeStoreJson(paths.secretFile, previousSecrets, compactSecrets);
  serializeStoreJson(paths.transactionFile, journal);
  atomicWriteJson(paths, paths.transactionFile, journal);
  try {
    atomicWriteJson(paths, paths.secretFile, nextSecrets, compactSecrets);
    atomicWriteJson(paths, paths.publicFile, nextPublic, compactPublic);
    clearProviderTransaction(paths);
  } catch (error) {
    try {
      // Leave the journal for the successor if this writer was paused too long.
      assertProviderStoreLock(paths.lockFile);
      atomicWriteJson(paths, paths.secretFile, previousSecrets, compactSecrets);
      atomicWriteJson(paths, paths.publicFile, previousPublic, compactPublic);
      clearProviderTransaction(paths);
    } catch (_restoreError) {
      // The journal remains the recovery source on the next Native Host start.
    }
    throw providerError('provider_store_unavailable', 'Provider settings could not be saved.', { cause: error });
  }
}

function mergeStoredChanges(stored, before, after) {
  if (isDeepStrictEqual(before, after)) return stored;
  if (!stored || !before || !after || typeof stored !== 'object' || typeof before !== 'object' || typeof after !== 'object') return after;
  if (Array.isArray(before) || Array.isArray(after)) {
    // Profiles and models carry stable IDs; changed membership must not persist
    // normalization defaults into unrelated records at the storage boundary.
    if (!Array.isArray(stored) || !Array.isArray(before) || !Array.isArray(after)
      || [...before, ...after].some(item => !item?.id)) return after;
    const oldById = new Map(before.map(item => [item.id, item]));
    const storedById = new Map(stored.map(item => [typeof item === 'string' ? item : item?.id, item]));
    return after.map(item => mergeStoredChanges(storedById.get(item.id), oldById.get(item.id), item));
  }
  const result = { ...stored };
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!Object.prototype.hasOwnProperty.call(after, key)) delete result[key];
    else if (!isDeepStrictEqual(before[key], after[key])) result[key] = mergeStoredChanges(stored[key], before[key], after[key]);
  }
  return result;
}

function recoverInterruptedTransaction(paths) {
  if (!fs.existsSync(paths.transactionFile)) {
    return;
  }
  const journal = readJson(paths.transactionFile, null);
  if (!isMatchingStorePair(journal?.previousPublic, journal?.previousSecrets)) {
    throw providerError('provider_store_corrupt', 'Provider transaction journal is invalid.');
  }
  const currentPublic = readJson(paths.publicFile, defaultPublicStore());
  const currentSecrets = readJson(paths.secretFile, defaultSecretStore());
  const hasTransactionId = journal.nextTransactionId !== undefined;
  // A late journal can follow another writer's complete commit, even at the
  // same revision. Legacy journals still use the revision-only commit test.
  if (isMatchingStorePair(currentPublic, currentSecrets)
    && (hasTransactionId || currentPublic.storeRevision === journal.nextRevision)) {
    clearProviderTransaction(paths);
    return;
  }
  if (hasTransactionId) {
    const next = { storeRevision: journal.nextRevision, transactionId: journal.nextTransactionId };
    const belongsToJournal = file => isMatchingStorePair(file, journal.previousPublic) || isMatchingStorePair(file, next);
    if (!belongsToJournal(currentPublic) || !belongsToJournal(currentSecrets)) {
      throw providerError('provider_store_corrupt', 'Provider transaction does not match the stored files.');
    }
  }
  serializeStoreJson(paths.secretFile, journal.previousSecrets, journal.compactSecrets === true);
  serializeStoreJson(paths.publicFile, journal.previousPublic, journal.compactPublic === true);
  atomicWriteJson(paths, paths.secretFile, journal.previousSecrets, journal.compactSecrets === true);
  atomicWriteJson(paths, paths.publicFile, journal.previousPublic, journal.compactPublic === true);
  clearProviderTransaction(paths);
}

function clearProviderTransaction(paths) {
  assertProviderStoreLock(paths.lockFile);
  fs.rmSync(paths.transactionFile, { force: true });
}

function buildCatalog(state) {
  const providers = [
    {
      id: 'builtin',
      kind: 'builtin',
      revision: 0,
      name: 'Built-in Codex',
      editable: false,
      deletable: false,
      models: [],
      hasSecret: false
    },
    {
      id: 'antigravity',
      kind: 'antigravity',
      revision: 0,
      name: 'Antigravity',
      editable: false,
      deletable: false,
      models: [],
      hasSecret: false
    },
    ...state.public.profiles.map(profile => sanitizeProfile(profile, Boolean(state.secrets.secrets[profile.id])))
  ];
  const activeProviderId = providers.some(provider => provider.id === state.public.activeProviderId)
    ? state.public.activeProviderId
    : 'builtin';
  return {
    activeProviderId,
    providers,
    storeRevision: state.public.storeRevision
  };
}

function assertCanActivate({ profile, disclosureHost, disclosureBaseUrl, endpointHost }) {
  if (!endpointHost
    || endpointHost !== String(disclosureHost || '').trim()
    || profile.baseUrl !== String(disclosureBaseUrl || '').trim()) {
    throw providerError('provider_disclosure_required', 'Confirm the provider endpoint before activation.');
  }
}

function normalizeProvidedDiagnostics(params = {}) {
  const result = new Map();
  const values = Array.isArray(params.diagnostics) ? params.diagnostics : [];
  for (const value of values) {
    const modelId = String(value?.modelId || value?.testedModelId || '').trim();
    if (modelId) {
      result.set(modelId, {
        ...value,
        connectionFingerprint: String(value.connectionFingerprint || value.draftFingerprint || '')
      });
    }
  }
  if (params.verifiedDraftFingerprint && params.draft?.defaultModelId) {
    result.set(String(params.draft.defaultModelId), {
      modelId: String(params.draft.defaultModelId),
      connectionFingerprint: String(params.verifiedDraftFingerprint),
      wireApi: params.verifiedWireApi,
      upstreamResponseMode: params.verifiedUpstreamResponseMode
    });
  }
  return result;
}

function buildStoredDiagnostic(value, connectionFingerprint, now) {
  const upstreamResponseMode = String(value?.upstreamResponseMode || value?.resolvedUpstreamResponseMode || '').toLowerCase();
  return {
    status: 'tested',
    at: normalizeRevision(value?.at) || now,
    wireApi: String(value?.wireApi || value?.resolvedWireApi || '').toLowerCase(),
    upstreamResponseMode: upstreamResponseMode === 'buffered' ? 'buffered' : 'streaming',
    durationMs: normalizeRevision(value?.durationMs),
    connectionFingerprint
  };
}

function applySecretMutation(currentSecret, mutation = {}) {
  const kind = mutation?.kind || 'unchanged';
  if (kind === 'unchanged') {
    return currentSecret;
  }
  if (kind === 'clear') {
    return '';
  }
  if (kind === 'replace') {
    return normalizeSecret(mutation.value);
  }
  throw providerError('provider_secret_invalid', 'Unknown API key mutation.');
}

function normalizeStoredProfile(value) {
  if (!value || typeof value !== 'object' || !normalizeId(value.id)) {
    throw providerError('provider_store_corrupt', 'Provider store contains an invalid profile.');
  }
  const legacyOutputBudget = value.outputBudgetVersion !== 1
    && [8192, 32768].includes(Number(value.maxOutputTokens));
  const normalized = normalizeProviderDraft(legacyOutputBudget ? { ...value, maxOutputTokens: 65536 } : value);
  return {
    id: normalizeId(value.id),
    revision: Math.max(1, normalizeRevision(value.revision)),
    ...normalized,
    // Keep the old provenance until an explicit upsert persists the new value.
    // Unrelated mutations must not mark an unmigrated raw record as current.
    outputBudgetVersion: value.outputBudgetVersion === 1 ? 1 : 0,
    resolvedWireApi: isResolvedWireApi(value.resolvedWireApi) ? value.resolvedWireApi : '',
    endpointDisclosureHost: String(value.endpointDisclosureHost || ''),
    endpointDisclosureBaseUrl: String(value.endpointDisclosureBaseUrl || ''),
    endpointDisclosureAcceptedAt: normalizeRevision(value.endpointDisclosureAcceptedAt),
    secretUpdatedAt: normalizeRevision(value.secretUpdatedAt),
    modelDiagnostics: normalizeStoredDiagnostics(value.modelDiagnostics),
    lastVerified: value.lastVerified && typeof value.lastVerified === 'object' ? { ...value.lastVerified } : null,
    createdAt: normalizeRevision(value.createdAt),
    updatedAt: normalizeRevision(value.updatedAt)
  };
}

function normalizeStoredDiagnostics(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  const result = {};
  for (const [modelId, diagnostic] of Object.entries(value).slice(0, 32)) {
    if (!modelId || !diagnostic || typeof diagnostic !== 'object') continue;
    result[modelId] = {
      status: diagnostic.status === 'failed' ? 'failed' : 'tested',
      at: normalizeRevision(diagnostic.at),
      wireApi: isResolvedWireApi(diagnostic.wireApi) ? String(diagnostic.wireApi).toLowerCase() : '',
      upstreamResponseMode: diagnostic.upstreamResponseMode === 'buffered' ? 'buffered' : 'streaming',
      durationMs: normalizeRevision(diagnostic.durationMs),
      errorCode: String(diagnostic.errorCode || ''),
      connectionFingerprint: String(diagnostic.connectionFingerprint || '')
    };
  }
  return result;
}

function normalizeSecretMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  const result = {};
  for (const [id, secret] of Object.entries(value)) {
    const normalizedId = normalizeId(id);
    if (normalizedId) {
      result[normalizedId] = normalizeSecret(secret);
    }
  }
  return result;
}

function getProviderStorePaths(env = process.env) {
  const root = path.resolve(env.CODEX_OVERLEAF_PROVIDER_STORE_DIR || path.join(os.homedir(), '.codex-overleaf'));
  return {
    root,
    publicFile: path.join(root, 'providers.json'),
    secretFile: path.join(root, 'provider-secrets.json'),
    transactionFile: path.join(root, 'provider-transaction.json'),
    lockFile: path.join(root, 'provider-store.lock')
  };
}

function withProviderStoreLock(env, callback) {
  const paths = getProviderStorePaths(env);
  ensurePrivateDirectory(paths.root);
  // Only internal reads use loadProviderStateUnlocked. Another public
  // operation must never borrow this writer's token or recover its journal.
  if (heldStoreLocks.has(paths.lockFile)) {
    throw providerStoreBusy();
  }
  const lock = acquireProviderStoreLock(paths.lockFile);
  heldStoreLocks.set(paths.lockFile, lock);
  try {
    return callback();
  } finally {
    heldStoreLocks.delete(paths.lockFile);
    releaseProviderStoreLock(paths.lockFile, lock);
  }
}

function providerStoreBusy() {
  return providerError('provider_store_busy', 'Provider settings are being updated by another Native Host. Retry shortly.');
}

function publishProviderStoreLock(pending, lockFile, token) {
  try {
    // The link shares the pending inode. Start the lock's age at publication,
    // not when a long wait for the previous owner began.
    const now = new Date();
    fs.utimesSync(pending, now, now);
    fs.linkSync(pending, lockFile);
    return;
  } catch (error) {
    // Windows can report ERROR_INVALID_FUNCTION as EISDIR on volumes without hard links.
    if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EISDIR'].includes(error.code)) throw error;
  }
  // Exclusive create still respects another writer. A crash before the token
  // is complete leaves a lock recoverable only after the abandonment bound.
  const fd = fs.openSync(lockFile, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, token, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function acquireProviderStoreLock(lockFile) {
  const deadline = Date.now() + STORE_LOCK_TIMEOUT_MS;
  const attemptId = crypto.randomUUID();
  const nonce = attemptId.replaceAll('-', '');
  const pending = `${lockFile}.tmp-${nonce}`;
  try {
    const token = `${process.pid}:${Date.now()}:${nonce}:${os.hostname()}`;
    // Prefer publishing the complete token atomically.
    fs.writeFileSync(pending, token, { flag: 'wx', mode: 0o600, flush: true });
    while (true) {
      try {
        publishProviderStoreLock(pending, lockFile, token);
        return token;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      try {
        if (reapStaleStoreLock(lockFile, attemptId)) continue;
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (Date.now() >= deadline) throw providerStoreBusy();
      sleepSync(STORE_LOCK_RETRY_MS);
    }
  } catch (error) {
    if (error.code === 'provider_store_busy') throw error;
    throw providerError('provider_store_unavailable', 'Provider settings could not be locked.', { cause: error });
  } finally {
    try { fs.unlinkSync(pending); } catch (_error) {}
  }
}

function isDeadLocalProcess(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

function overlappingLockAttempts(lockFile, attemptId, otherId) {
  // A pending token exists throughout acquisition and is touched before each
  // publication attempt. Compare those times, never a cleanup marker's.
  const pending = id => `${lockFile}.tmp-${id.replaceAll('-', '')}`;
  const other = fs.statSync(pending(otherId), { throwIfNoEntry: false });
  return other && fs.statSync(pending(attemptId)).mtimeMs - other.mtimeMs <= STORE_LOCK_TIMEOUT_MS;
}

function reapStaleStoreLock(lockFile, attemptId) {
  const age = Date.now() - fs.statSync(lockFile).mtimeMs;
  if (age <= STORE_LOCK_STALE_MS) return false;
  const token = fs.readFileSync(lockFile, 'utf8');
  // The legacy local lock used a 16-hex nonce and omitted the host.
  const owner = /^([1-9]\d*):\d+:([a-f0-9]{16}|[a-f0-9]{32})(?::(.+))?$/.exec(token);
  // PID reuse, foreign hosts and partial tokens cannot block the store forever.
  const abandoned = age >= STORE_LOCK_ABANDONED_MS;
  if (!abandoned && (!owner || (owner[3] && owner[3] !== os.hostname())
    || !isDeadLocalProcess(Number(owner[1])))) return false;

  // Two reapers could both check the old token, then one could unlink the
  // other's replacement lock. Advertise before checking for competing reapers
  // and keep the unique marker until the final token check and unlink finish.
  const root = path.dirname(lockFile);
  const nonce = owner?.[2] || crypto.createHash('sha256').update(token).digest('hex');
  const prefix = `${path.basename(lockFile)}.reap-${nonce}-`;
  const marker = `${prefix}${process.pid}-${attemptId}`;
  const markerPath = path.join(root, marker);
  fs.writeFileSync(markerPath, '', { flag: 'wx', mode: 0o600 });
  try {
    for (const entry of fs.readdirSync(root)) {
      if (entry === marker || !entry.startsWith(prefix)) continue;
      const contender = /^([1-9]\d*)-([a-f0-9-]{36})$/.exec(entry.slice(prefix.length));
      if (!contender || !isDeadLocalProcess(Number(contender[1]))) {
        if (!abandoned || (contender && overlappingLockAttempts(lockFile, attemptId, contender[2]))) return false;
      }
      fs.rmSync(path.join(root, entry), { force: true });
    }
    const currentAge = Date.now() - fs.statSync(lockFile).mtimeMs;
    if ((abandoned ? currentAge < STORE_LOCK_ABANDONED_MS : currentAge <= STORE_LOCK_STALE_MS)
      || fs.readFileSync(lockFile, 'utf8') !== token || !fs.existsSync(markerPath)) return false;
    fs.unlinkSync(lockFile);
    return true;
  } finally {
    fs.rmSync(markerPath, { force: true });
  }
}

function assertProviderStoreLock(lockFile) {
  const token = heldStoreLocks.get(lockFile);
  try {
    if (token && fs.readFileSync(lockFile, 'utf8') === token) return;
  } catch (_error) {}
  throw providerError('provider_store_unavailable', 'Provider settings could not be locked.');
}

function releaseProviderStoreLock(lockFile, token) {
  try {
    if (fs.readFileSync(lockFile, 'utf8') === token) fs.unlinkSync(lockFile);
  } catch (_error) {}
}

function sleepSync(durationMs) {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(signal, 0, 0, durationMs);
}

function ensurePrivateDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(directory, 0o700);
  } catch (_error) {
    // Windows and restricted filesystems may not expose POSIX chmod semantics.
  }
}

function atomicWriteJson(paths, target, value, compact = false) {
  const serialized = serializeStoreJson(target, value, compact);
  const temp = `${target}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, serialized, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.chmodSync(temp, 0o600);
    } catch (_error) {}
    assertProviderStoreLock(paths.lockFile);
    fs.renameSync(temp, target);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch (_error) {}
    throw error;
  }
}

function getStoreFileMaxBytes(target) {
  return path.basename(target) === 'provider-transaction.json' ? STORE_TRANSACTION_MAX_BYTES : STORE_FILE_MAX_BYTES;
}

function serializeStoreJson(target, value, compact = false) {
  const serialized = `${JSON.stringify(value, null, compact || path.basename(target) === 'provider-transaction.json' ? undefined : 2)}\n`;
  const maxBytes = getStoreFileMaxBytes(target);
  if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    throw providerError('provider_store_too_large', `Provider settings exceed the ${maxBytes}-byte limit for ${path.basename(target)}. Reduce the configuration and retry.`);
  }
  return serialized;
}

function readJson(target, fallback) {
  if (!fs.existsSync(target)) {
    return fallback;
  }
  try {
    const stat = fs.statSync(target);
    if (!stat.isFile() || stat.size > getStoreFileMaxBytes(target)) {
      throw new Error('invalid provider store file');
    }
    return JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch (error) {
    throw providerError('provider_store_corrupt', `Provider store ${path.basename(target)} is invalid.`, { cause: error });
  }
}

function defaultPublicStore() {
  return { schemaVersion: SCHEMA_VERSION, storeRevision: 0, activeProviderId: 'builtin', profiles: [] };
}

function defaultSecretStore() {
  return { schemaVersion: SCHEMA_VERSION, storeRevision: 0, secrets: {} };
}

function normalizeId(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return /^[A-Za-z0-9_-]{1,80}$/.test(text) ? text : '';
}

function normalizeRevision(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : 0;
}

module.exports = {
  activateProvider,
  clearProviderSecret,
  deleteProvider,
  getProviderStorePaths,
  listProviders,
  loadProviderState,
  recordProviderDiagnostic,
  resolveDraftSecret,
  upsertProvider
};
