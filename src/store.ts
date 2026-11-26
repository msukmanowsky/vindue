// Config persistence via the official store plugin. The canonical file lives at:
// ~/Library/Application Support/com.oddinteractive.vindue/config.json
// Edit it in the Settings window (schema-validated) or by hand, then relaunch.
// Top-level keys mirror the Settings UI sections 1:1: general, grid,
// keybindings, shortcuts, api. The Rust seed (src-tauri/src/config.rs) is
// pinned to this shape from both directions — see src/store.test.ts and the
// Rust `default_config_is_the_documented_shape` test.
import { load } from "@tauri-apps/plugin-store";
import type { ConfigFile, GridConfig, ShortcutDef } from "./configSchema";

/** What a panel-mode assignment (key + drag) saves as its monitor binding. */
export type { PanelAssignment } from "./configSchema";

/**
 * The in-memory config: the schema's shape minus `version` (tracked
 * separately), with the optional `general` section always filled in.
 */
export type AppConfig = Omit<ConfigFile, "version" | "general"> & {
  general: NonNullable<ConfigFile["general"]>;
};

export const DEFAULT_CONFIG: AppConfig = {
  $schema: "https://vindue.app/config.schema.json",
  general: { autostart: true },
  grid: {
    rows: 6,
    cols: 6,
    windowGap: { width: 0, height: 0 },
    screenMargins: { top: 0, right: 0, bottom: 0, left: 0 },
  },
  keybindings: { openPanel: "" },
  shortcuts: { assignment: "pinned", keys: {} },
  api: { port: 47725, enabled: true },
};

async function openStore() {
  return load("config.json", { autoSave: false });
}

export async function loadConfig(): Promise<AppConfig> {
  try {
    const store = await openStore();
    const [general, grid, keybindings, shortcuts, api] = await Promise.all([
      store.get<AppConfig["general"]>("general"),
      store.get<GridConfig>("grid"),
      store.get<AppConfig["keybindings"]>("keybindings"),
      store.get<AppConfig["shortcuts"]>("shortcuts"),
      store.get<AppConfig["api"]>("api"),
    ]);
    return {
      general: general ?? DEFAULT_CONFIG.general,
      grid: grid ?? DEFAULT_CONFIG.grid,
      keybindings: keybindings ?? DEFAULT_CONFIG.keybindings,
      shortcuts: shortcuts ?? DEFAULT_CONFIG.shortcuts,
      api: api ?? DEFAULT_CONFIG.api,
    };
  } catch {
    return DEFAULT_CONFIG;
  }
}

export async function saveShortcut(key: string, def: ShortcutDef): Promise<void> {
  const store = await openStore();
  const current = (await store.get<AppConfig["shortcuts"]>("shortcuts")) ??
    DEFAULT_CONFIG.shortcuts;
  await store.set("shortcuts", {
    ...current,
    keys: { ...current.keys, [key]: def },
  });
  await store.save();
}

export async function readRawConfig(): Promise<Record<string, unknown>> {
  const store = await openStore();
  return Object.fromEntries(await store.entries());
}
