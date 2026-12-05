import { describe, expect, it } from 'vitest';
import { MODEL_CATALOG, modelsForMode, recommendedModel } from '../src/models';
import { defaultPreferences, parsePreferences } from '../src/preferences';

describe('Devil-X text-only model selection and preferences', () => {
  it('exposes only Devil-X text models', () => {
    expect(modelsForMode('text')).toHaveLength(2);
    expect(MODEL_CATALOG.every((model) => model.name.startsWith('Devil-X'))).toBe(true);
    expect(recommendedModel('text').id).toBe('devil-x-core');
  });

  it('falls back safely for malformed preferences', () => {
    expect(parsePreferences('{bad json')).toEqual(defaultPreferences());
    expect(parsePreferences(JSON.stringify({ version: 0 }))).toEqual(defaultPreferences());
  });

  it('migrates onboarding state from version one without retaining old models', () => {
    const parsed = parsePreferences(null, JSON.stringify({ version: 1, onboardingComplete: true, compactSidebar: true }));
    expect(parsed.version).toBe(2);
    expect(parsed.onboardingComplete).toBe(true);
    expect(parsed.compactSidebar).toBe(true);
    expect(parsed.autoUnload).toBe(true);
    expect(parsed.selectedModelByMode.text).toBe(recommendedModel('text').id);
  });

  it('replaces unknown model selections with the default Devil-X edition', () => {
    const parsed = parsePreferences(JSON.stringify({
      ...defaultPreferences(),
      selectedModelByMode: {
        text: 'unknown/model-id'
      }
    }));
    expect(parsed.selectedModelByMode.text).toBe('devil-x-core');
  });
});
