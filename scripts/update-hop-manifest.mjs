export const OLDEST_UPDATE_BASE = Object.freeze({
  tag: 'v2.7.6',
  limits: Object.freeze({
    maxFiles: 600,
    maxCompressedBytes: 32 * 1024 * 1024,
    maxDecompressedBytes: 96 * 1024 * 1024,
    maxFileBytes: 16 * 1024 * 1024
  })
});

const BUILT_IN_OVERLEAF_MATCHES = ['www.overleaf.com', 'overleaf.com', 'cn.overleaf.com']
  .flatMap(host => [`https://${host}/project`, `https://${host}/project/*`]);

const STANDALONE_CONTENT_SCRIPTS = [
  'src/content/moduleRegistryKernel.js',
  'src/content/updateIdle.js',
  'src/content/updateSafetyReceiver.js'
];

export function managedRuntimeAssets(manifest) {
  if (!manifest || manifest.schemaVersion !== 1 || !Array.isArray(manifest.matches)
    || !Array.isArray(manifest.js) || !Array.isArray(manifest.css)) {
    throw new Error('Managed runtime manifest is invalid.');
  }
  if (!BUILT_IN_OVERLEAF_MATCHES.every(match => manifest.matches.includes(match))
    || manifest.matches.some(value => typeof value !== 'string'
    || !/^https:\/\/(?:[a-z0-9-]+\.)*overleaf\.com\/project(?:\/\*)?$/.test(value))) {
    throw new Error('Managed runtime match patterns are invalid.');
  }
  if (manifest.runAt !== undefined && !['document_start', 'document_end', 'document_idle'].includes(manifest.runAt)) {
    throw new Error('Managed runtime runAt is invalid.');
  }
  const paths = [...manifest.js, ...manifest.css];
  if (!manifest.js.length || paths.some(value => typeof value !== 'string'
    || value.split('/').some(segment => !segment || segment === '.')
    || value.includes('..') || !/^[a-zA-Z0-9_./-]+$/.test(value))) {
    throw new Error('Managed runtime file list is invalid.');
  }
  if (!manifest.js.includes('src/content/generated/content.bundle.js')) {
    throw new Error('Managed runtime must load the generated content bundle.');
  }
  return [...paths, ...STANDALONE_CONTENT_SCRIPTS];
}
