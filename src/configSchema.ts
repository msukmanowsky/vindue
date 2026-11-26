// config.json validation and types, derived from ONE definition: the JSON
// Schema generated from the Rust config structs (src-tauri/src/config.rs →
// docgen → src/generated/configSchema.ts). Nothing here restates the shape:
//   - types:     FromSchema<typeof configJsonSchema> (compile time — a schema
//                change the TS code doesn't handle fails `tsc`)
//   - validator: z.fromJSONSchema(configJsonSchema) (runtime)
// plus the two cross-field rules a schema can't express, mirrored by the
// Rust validate_config. fixtures/validate-cases.json pins both sides to the
// same accept/reject decisions.
import { z } from "zod";
import type { FromSchema } from "json-schema-to-ts";
import { configJsonSchema } from "./generated/configSchema";

/** config.json exactly as the schema describes it. */
export type ConfigFile = FromSchema<typeof configJsonSchema>;
export type GridConfig = ConfigFile["grid"];
export type ShortcutsConfig = ConfigFile["shortcuts"];
export type PanelAssignment = ShortcutsConfig["assignment"];
export type ShortcutDef = ShortcutsConfig["keys"][string];
export type MonitorRef = NonNullable<ShortcutDef["monitor"]>;
export type Selection = ShortcutDef["selection"];

const zodConfig = z.fromJSONSchema(
  // The generated const is deeply readonly; Zod's input type isn't.
  configJsonSchema as unknown as Parameters<typeof z.fromJSONSchema>[0],
);

/** One validation problem, located by its path into the config value. */
export interface ConfigIssue {
  /** Path to the offending value, e.g. ["grid", "rows"]. */
  path: (string | number)[];
  /** Unknown keys reported at `path` (an object), when that's the problem. */
  keys?: string[];
  /** The key at the end of `path` itself is invalid (e.g. not an assignable key code). */
  badKey?: boolean;
  message: string;
}

/** Thrown by validateConfig; `errors` are display strings, `issues` located. */
export class ConfigValidationError extends Error {
  readonly issues: ConfigIssue[];
  readonly errors: string[];
  constructor(issues: ConfigIssue[]) {
    const errors = issues.map(
      (i) => `${i.path.length ? i.path.join(".") : "config"}: ${i.message}`,
    );
    super(errors.join("; "));
    this.name = "ConfigValidationError";
    this.issues = issues;
    this.errors = errors;
  }
}

/** The cross-field rules (run on a schema-valid config). */
function selectionIssues(cfg: ConfigFile): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const { rows, cols } = cfg.grid;
  for (const [key, def] of Object.entries(cfg.shortcuts.keys)) {
    const s = def.selection;
    const path = ["shortcuts", "keys", key, "selection"];
    if (s.startRow > s.endRow || s.startCol > s.endCol) {
      issues.push({ path, message: "start must be <= end" });
    }
    if (s.endRow >= rows || s.endCol >= cols) {
      issues.push({ path, message: `must fit within the ${rows}×${cols} grid` });
    }
  }
  return issues;
}

/** All problems with a config value (empty = valid). */
export function configIssues(value: unknown): ConfigIssue[] {
  const r = zodConfig.safeParse(value);
  if (!r.success) {
    return r.error.issues.map((i) => ({
      path: i.path.map((p) => (typeof p === "symbol" ? String(p) : p)),
      keys: i.code === "unrecognized_keys" ? i.keys : undefined,
      badKey: i.code === "invalid_key" || undefined,
      message: i.message,
    }));
  }
  return selectionIssues(value as ConfigFile);
}

/**
 * Validate a config value; resolves to it unchanged, or rejects with a
 * ConfigValidationError listing every problem. Async for call-site
 * compatibility (callers await it).
 */
export async function validateConfig(value: unknown): Promise<Record<string, unknown>> {
  const issues = configIssues(value);
  if (issues.length) throw new ConfigValidationError(issues);
  return value as Record<string, unknown>;
}
