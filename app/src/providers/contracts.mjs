import { HistoryAIError } from '../core/errors.mjs';

export const PROVIDER_INTERFACES = Object.freeze({
  research: ['research'],
  factCheck: ['verifyClaims'],
  tts: ['synthesize'],
  alignment: ['align'],
  visualImmediate: ['generate'],
  visualBatch: ['prepareBatch'],
  visualQa: ['evaluate'],
  mediaProbe: ['probe'],
  renderer: ['render'],
});

export function assertProvider(provider, interfaceName) {
  const methods = PROVIDER_INTERFACES[interfaceName];
  if (!methods) throw new HistoryAIError(`Unknown provider interface: ${interfaceName}`, { code: 'UNKNOWN_PROVIDER_INTERFACE' });
  if (!provider?.id) throw new HistoryAIError(`${interfaceName} provider must expose a stable id.`, { code: 'INVALID_PROVIDER' });
  const missing = methods.filter((method) => typeof provider[method] !== 'function');
  if (missing.length) {
    throw new HistoryAIError(`${provider.id} does not implement ${interfaceName}: ${missing.join(', ')}`, {
      code: 'INVALID_PROVIDER', details: { provider: provider.id, interfaceName, missing },
    });
  }
  return provider;
}
