import type { AppMode, ModelDescriptor } from './types';

/**
 * Custom Cloudflare R2 / CDN base URL where your Devil-X ONNX model folders live.
 * Set VITE_MODEL_CDN_URL in .env before building, e.g. https://cdn.yourdomain.com/
 */
export const MODEL_CDN_BASE = (import.meta.env?.VITE_MODEL_CDN_URL as string | undefined) || '';

export const MODEL_CATALOG: readonly ModelDescriptor[] = [
  {
    id: 'devil-x-core',
    revision: 'main',
    name: 'Devil-X',
    publisher: 'MD.Shamim (Devil-X)',
    mode: 'text',
    task: 'text-generation',
    backend: 'webgpu',
    dtype: { webgpu: 'q4f16', wasm: 'q4f16' },
    downloadBytes: 2_853_939_028,
    contextTokens: 4_096,
    license: 'Proprietary (Devil-X)',
    tier: 'recommended',
    customHost: MODEL_CDN_BASE,
    description: 'Devil-X — Fast uncensored AI optimized for 4GB–8GB+ RAM and WebGPU.'
  },
  {
    id: 'devil-x-pro-q8',
    revision: 'main',
    name: 'Devil-X Pro',
    publisher: 'MD.Shamim (Devil-X)',
    mode: 'text',
    task: 'text-generation',
    backend: 'webgpu',
    dtype: { webgpu: 'q8', wasm: 'q8' },
    downloadBytes: 3_916_358_275,
    contextTokens: 4_096,
    license: 'Proprietary (Devil-X)',
    tier: 'quality',
    customHost: MODEL_CDN_BASE,
    description: 'Devil-X Pro (Q8) — Maximum precision edition for 12GB–16GB+ RAM systems.'
  }
] as const;

export function modelsForMode(mode: AppMode): readonly ModelDescriptor[] {
  return MODEL_CATALOG.filter((model) => model.mode === mode && model.browserVerified !== false);
}

export function getModel(modelId: string): ModelDescriptor | undefined {
  return MODEL_CATALOG.find((model) => model.id === modelId);
}

export function recommendedModel(mode: AppMode): ModelDescriptor {
  const models = modelsForMode(mode);
  const model = models.find((candidate) => candidate.tier === 'recommended') ?? models[0];
  if (!model) throw new Error(`No ${mode} model is configured.`);
  return model;
}
