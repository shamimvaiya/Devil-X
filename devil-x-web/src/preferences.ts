import { modelsForMode, recommendedModel } from './models';
import type { AppMode, AppPreferencesV2 } from './types';

export const PREFERENCES_KEY = 'devilx.preferences.v2';
const LEGACY_KEY = 'aether.preferences.v2';
const MODES: AppMode[] = ['text'];

export function defaultPreferences(): AppPreferencesV2 {
  return {
    version: 2,
    onboardingComplete: false,
    activeMode: 'text',
    selectedModelByMode: {
      text: recommendedModel('text').id
    },
    compactSidebar: false,
    theme: 'dark',
    autoUnload: true,
    contextTokens: 4096,
    maxNewTokens: 2048,
    temperature: 0.7,
    topP: 0.9
  };
}

export function parsePreferences(value: string | null, legacyValue: string | null = null): AppPreferencesV2 {
  const defaults = defaultPreferences();
  try {
    if (value) {
      const parsed = JSON.parse(value) as Partial<AppPreferencesV2>;
      if (parsed.version === 2) {
        const selections = { ...defaults.selectedModelByMode };
        for (const mode of MODES) {
          const candidate = parsed.selectedModelByMode?.[mode];
          if (typeof candidate === 'string' && modelsForMode(mode).some((model) => model.id === candidate)) selections[mode] = candidate;
        }
        return {
          ...defaults,
          version: 2,
          onboardingComplete: parsed.onboardingComplete === true,
          activeMode: 'text',
          selectedModelByMode: selections,
          compactSidebar: parsed.compactSidebar === true,
          theme: (['dark', 'light', 'system'].includes(parsed.theme as string) ? parsed.theme : 'dark') as AppPreferencesV2['theme'],
          autoUnload: parsed.autoUnload !== false,
          contextTokens: typeof parsed.contextTokens === 'number' && parsed.contextTokens >= 512 && parsed.contextTokens <= 16384 ? parsed.contextTokens : 4096,
          maxNewTokens: typeof parsed.maxNewTokens === 'number' && parsed.maxNewTokens >= 128 && parsed.maxNewTokens <= 8192 ? parsed.maxNewTokens : 2048,
          temperature: typeof parsed.temperature === 'number' && parsed.temperature >= 0 && parsed.temperature <= 1.5 ? parsed.temperature : 0.7,
          topP: typeof parsed.topP === 'number' && parsed.topP >= 0.1 && parsed.topP <= 1 ? parsed.topP : 0.9
        };
      }
    }
    if (legacyValue) {
      const legacy = JSON.parse(legacyValue) as { onboardingComplete?: boolean; compactSidebar?: boolean };
      return {
        ...defaults,
        onboardingComplete: legacy.onboardingComplete === true,
        compactSidebar: legacy.compactSidebar === true
      };
    }
  } catch {
    return defaults;
  }
  return defaults;
}

export function loadPreferences(): AppPreferencesV2 {
  const preferences = parsePreferences(
    globalThis.localStorage?.getItem(PREFERENCES_KEY) ?? null,
    globalThis.localStorage?.getItem(LEGACY_KEY) ?? null
  );
  savePreferences(preferences);
  globalThis.localStorage?.removeItem(LEGACY_KEY);
  return preferences;
}

export function savePreferences(preferences: AppPreferencesV2): void {
  globalThis.localStorage?.setItem(PREFERENCES_KEY, JSON.stringify(preferences));
}
