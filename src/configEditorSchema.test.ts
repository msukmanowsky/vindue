import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { json } from "@codemirror/lang-json";
import { configDiagnostics } from "./configEditorSchema";
import { DEFAULT_CONFIG } from "./store";

const stateOf = (value: unknown) =>
  EditorState.create({ doc: JSON.stringify(value, null, 2), extensions: [json()] });

/** The doc text each diagnostic underlines, with its message. */
const marks = (value: unknown) => {
  const state = stateOf(value);
  return configDiagnostics(state).map((d) => ({
    text: state.doc.sliceString(d.from, d.to),
    message: d.message,
  }));
};

const base = { version: 1, ...DEFAULT_CONFIG };

describe("config editor diagnostics", () => {
  it("is clean for a valid config", () => {
    expect(marks(base)).toEqual([]);
  });

  it("underlines an out-of-range value", () => {
    const m = marks({ ...base, grid: { ...base.grid, rows: 13 } });
    expect(m).toHaveLength(1);
    expect(m[0].text).toBe("13");
  });

  it("underlines an unknown key by name", () => {
    const m = marks({ ...base, api: { ...base.api, extra: true } });
    expect(m).toEqual([{ text: '"extra"', message: 'Unknown key "extra"' }]);
  });

  it("flags a missing required key on its parent", () => {
    const { enabled: _drop, ...api } = base.api;
    const m = marks({ ...base, api });
    expect(m).toEqual([{ text: '"api"', message: 'Missing required key "enabled"' }]);
  });

  it("underlines an invalid shortcut key code by name", () => {
    const sel = { startRow: 0, endRow: 0, startCol: 0, endCol: 0 };
    const m = marks({
      ...base,
      shortcuts: { assignment: "pinned", keys: { KeyA: { monitor: null, selection: sel } } },
    });
    expect(m).toHaveLength(1);
    expect(m[0].text).toBe('"KeyA"');
    expect(m[0].message).toMatch(/isn't an assignable key/);
  });

  it("underlines a selection that breaks a cross-field rule", () => {
    const sel = { startRow: 2, endRow: 1, startCol: 0, endCol: 0 };
    const m = marks({
      ...base,
      shortcuts: { assignment: "pinned", keys: { Digit1: { monitor: null, selection: sel } } },
    });
    expect(m.map((x) => x.message)).toEqual(["start must be <= end"]);
    expect(m[0].text.startsWith("{")).toBe(true);
  });
});
