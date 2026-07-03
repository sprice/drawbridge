export interface Settings {
  readonly blockOnFailure: boolean;
  readonly enabled: boolean;
  /**
   * Show the real values in your own sent messages instead of the placeholder
   * tokens. Default false: tokens stay visible so the redaction is obvious.
   */
  readonly revealOwnMessages: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  blockOnFailure: true,
  revealOwnMessages: false,
};

const SETTINGS_KEY = "settings";

export async function loadSettings(): Promise<Settings> {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  const value = stored[SETTINGS_KEY] as Partial<Settings> | undefined;
  return { ...DEFAULT_SETTINGS, ...value };
}

export async function saveSettings(settings: Settings): Promise<void> {
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
}

export function onSettingsChanged(
  callback: (settings: Settings) => void
): void {
  chrome.storage.local.onChanged.addListener((changes) => {
    const change = changes[SETTINGS_KEY];
    if (change) {
      callback({
        ...DEFAULT_SETTINGS,
        ...(change.newValue as Partial<Settings>),
      });
    }
  });
}
