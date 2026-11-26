// Settings window: a form view (default) plus a raw-JSON view of config.json,
// both validated against the schema generated from the Rust config structs. The form autosaves (debounced)
// like a native macOS settings window; the JSON view applies explicitly,
// since half-typed JSON is never valid. External edits to the file are
// picked up automatically (file-stamp poll + store reload), so there is no
// Reload button.
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { availableMonitors, type Monitor } from "@tauri-apps/api/window";
import { appConfigDir, homeDir } from "@tauri-apps/api/path";
import { openPath, openUrl } from "@tauri-apps/plugin-opener";
import {
  Columns3,
  FileJson,
  GalleryHorizontal,
  GalleryVertical,
  Grid3x3,
  Keyboard,
  Monitor as MonitorIcon,
  Plug,
  Rows3,
  Settings2,
  SquareDashedMousePointer,
  X,
} from "lucide-react";
import { ConfigValidationError, validateConfig } from "./configSchema";
import {
  DEFAULT_CONFIG,
  readRawConfig,
  type AppConfig,
  type PanelAssignment,
} from "./store";
import { apiInfo, commitConfig, configStamp, monitorNames, reloadConfig, type ApiInfo } from "./bindings";
import {
  rescaleSelection,
  selectionFromCells,
  type Cell,
  type Selection,
} from "./geometry";
import {
  friendlyMonitorName,
  monitorLabels,
  shortcutColor,
  SHORTCUT_KEYS,
  type MonitorRef,
  type ShortcutDef,
} from "./shortcuts";
import HotkeyInput from "./HotkeyInput";
// CodeMirror is ~100 KB gzipped and only the config.json view needs it; a
// separate chunk keeps it out of the bundle every panel window parses.
const JsonEditor = lazy(() => import("./JsonEditor"));
import "./styles.css";

function toConfig(valid: Record<string, unknown>): AppConfig {
  return {
    // Carried through so form saves keep the editor's schema link (and the
    // form ↔ disk comparison doesn't see a phantom difference).
    ...(typeof valid.$schema === "string" ? { $schema: valid.$schema } : {}),
    general:
      (valid.general as AppConfig["general"] | undefined) ??
      DEFAULT_CONFIG.general,
    grid: valid.grid as AppConfig["grid"],
    keybindings: valid.keybindings as AppConfig["keybindings"],
    shortcuts: valid.shortcuts as AppConfig["shortcuts"],
    api: valid.api as AppConfig["api"],
  };
}

function clampNum(s: string, min: number, max: number): number {
  const n = Number(s);
  if (Number.isNaN(n)) return min;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** Key-order-insensitive JSON fingerprint, for content comparisons. */
function sortDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v != null && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, x]) => [k, sortDeep(x)]),
    );
  }
  return v;
}

function canonical(v: unknown): string {
  return JSON.stringify(sortDeep(v));
}

/** Mini-grid cell size (px) in the shortcut rows — big enough to drag on. */
const MINI_CELL = 15;

/** "Columns 1–3 · rows 1–6" (1-based, inclusive) for a shortcut region. */
function regionLabel(sel: Selection): string {
  const span = (word: string, a: number, b: number) =>
    a === b ? `${word} ${a + 1}` : `${word}s ${a + 1}–${b + 1}`;
  const cols = span("Column", sel.startCol, sel.endCol);
  return `${cols} · ${span("row", sel.startRow, sel.endRow)}`;
}

const SECTIONS = [
  { id: "general", label: "General", icon: Settings2 },
  { id: "grid", label: "Grid", icon: Grid3x3 },
  { id: "keybindings", label: "Hotkey", icon: Keyboard },
  { id: "shortcuts", label: "Shortcuts", icon: SquareDashedMousePointer },
  { id: "api", label: "API & MCP", icon: Plug },
] as const;

type SectionId = (typeof SECTIONS)[number]["id"];

/** "Learn more" link into the docs site (opener scope: https://vindue.app/*). */
function DocLink({ path }: { path: string }) {
  return (
    <a
      className="doc-link"
      href={`https://vindue.app${path}`}
      onClick={(e) => {
        e.preventDefault();
        openUrl(`https://vindue.app${path}`).catch((err) =>
          console.error("openUrl failed:", err),
        );
      }}
    >
      Learn more
    </a>
  );
}

/**
 * Number field that commits only finished values: typing edits local text,
 * and the clamped number is committed on blur, Enter, or a stepper/arrow
 * step. Committing every keystroke saved half-typed values (typing "12"
 * into Rows passed through 1, rescaling every shortcut lossily; clearing
 * the port bound the API to 1024) once Settings began autosaving.
 */
function NumberInput({
  value,
  min,
  max,
  onCommit,
  ...rest
}: {
  value: number;
  min: number;
  max: number;
  onCommit: (n: number) => void;
} & Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "min" | "max">) {
  const [text, setText] = useState(String(value));
  const focused = useRef(false);
  // Follow external changes (disk reloads, rescales) unless mid-edit.
  useEffect(() => {
    if (!focused.current) setText(String(value));
  }, [value]);

  const commit = (raw: string) => {
    // An emptied field means "never mind", not "the minimum".
    if (raw.trim() === "") {
      setText(String(value));
      return;
    }
    const n = clampNum(raw, min, max);
    setText(String(n));
    if (n !== value) onCommit(n);
  };

  return (
    <input
      {...rest}
      type="number"
      min={min}
      max={max}
      value={text}
      onFocus={() => (focused.current = true)}
      onBlur={(e) => {
        focused.current = false;
        commit(e.target.value);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit(e.currentTarget.value);
      }}
      onChange={(e) => {
        setText(e.target.value);
        // Stepper clicks and arrow keys produce whole values with no text
        // input type — commit those immediately; typed text waits.
        const it = (e.nativeEvent as InputEvent).inputType;
        if (!it) commit(e.target.value);
      }}
    />
  );
}

/** Read-only, selectable value with a Copy button (endpoint, snippets). */
function CopyField({
  label,
  value,
  multiline = false,
}: {
  label: string;
  value: string;
  multiline?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (e) {
      console.error("clipboard write failed:", e);
    }
  };
  return (
    <div className="field wide">
      <span>{label}</span>
      <div className={`copy-field${multiline ? " multiline" : ""}`}>
        {multiline ? <pre>{value}</pre> : <code>{value}</code>}
        <button className="copy" onClick={copy}>
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
    </div>
  );
}

/** A labelled macOS-style switch row (a checkbox with role="switch"). */
function Toggle({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label className="toggle-row">
      <span>{label}</span>
      <input
        type="checkbox"
        role="switch"
        className="switch"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
    </label>
  );
}

export default function Settings() {
  const [view, setView] = useState<"form" | "json">("form");
  const [section, setSection] = useState<SectionId>("general");
  const [version, setVersion] = useState(1);
  const [form, setForm] = useState<AppConfig | null>(null);
  const [text, setText] = useState("");
  const [errors, setErrors] = useState<string[]>([]);
  const [status, setStatus] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [savedHotkey, setSavedHotkey] = useState<string | undefined>();
  const [monitors, setMonitors] = useState<Monitor[]>([]);
  const [nameMap, setNameMap] = useState<Map<number, string>>(new Map());
  const [pathAbs, setPathAbs] = useState<string | null>(null);
  const [pathDisplay, setPathDisplay] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [apiStatus, setApiStatus] = useState<ApiInfo | null>(null);
  const [picking, setPicking] = useState(false);
  const [drag, setDrag] = useState<{ key: string; anchor: Cell; focus: Cell } | null>(null);
  const dragRef = useRef(drag);
  dragRef.current = drag;

  // Auto-reload bookkeeping: fingerprint of the file as last seen, and the
  // canonical content as last loaded/saved (detects our own writes).
  const stampRef = useRef<string | null>(null);
  const savedCanonRef = useRef("");
  // Grid as last seen on disk — save-time best-effort rescale compares
  // against it to detect grid changes made in the JSON view.
  const diskGridRef = useRef<{ rows: number; cols: number } | null>(null);
  // Live refs for the poll closure (registered once).
  const viewRef = useRef(view);
  viewRef.current = view;
  const formRef = useRef(form);
  formRef.current = form;
  const textRef = useRef(text);
  textRef.current = text;
  const versionRef = useRef(version);
  versionRef.current = version;

  const applyContent = async (raw: Record<string, unknown>, str: string) => {
    savedCanonRef.current = canonical(raw);
    const g = raw.grid as { rows?: number; cols?: number } | undefined;
    diskGridRef.current =
      g && typeof g.rows === "number" && typeof g.cols === "number"
        ? { rows: g.rows, cols: g.cols }
        : null;
    const kb = raw.keybindings as { openPanel?: string } | undefined;
    setSavedHotkey(typeof kb?.openPanel === "string" ? kb.openPanel : undefined);
    setConflict(false);
    try {
      const valid = await validateConfig(raw);
      const wasBroken = formRef.current == null;
      setVersion(typeof raw.version === "number" ? raw.version : 1);
      setForm(toConfig(valid));
      setText(str);
      setErrors([]);
      setStatus(null);
      setPicking(false);
      setDrag(null);
      if (wasBroken) setView("form");
    } catch (e) {
      // Invalid config on disk: drop into the JSON view for manual repair.
      setForm(null);
      setText(str);
      setErrors(e instanceof ConfigValidationError ? e.errors : [String(e)]);
      setView("json");
    }
  };

  const refreshFromDisk = async () => {
    const stamp = await configStamp(); // fingerprint what we're about to read
    await reloadConfig();
    const raw = await readRawConfig();
    stampRef.current = stamp;
    await applyContent(raw, JSON.stringify(raw, null, 2));
  };

  useEffect(() => {
    refreshFromDisk().catch((e) => console.error("initial config load failed:", e));
    availableMonitors()
      .then(setMonitors)
      .catch((e) => console.error("availableMonitors failed:", e));
    monitorNames()
      .then((names) => setNameMap(new Map(names)))
      .catch((e) => console.error("monitorNames failed:", e));
    apiInfo()
      .then(setApiStatus)
      .catch((e) => console.error("apiInfo failed:", e));
    Promise.all([appConfigDir(), homeDir()])
      .then(([dir, home]) => {
        const abs = `${dir}config.json`;
        const h = home.endsWith("/") ? home : `${home}/`;
        setPathAbs(abs);
        setPathDisplay(abs.startsWith(h) ? `~/${abs.slice(h.length)}` : abs);
      })
      .catch((e) => console.error("config path resolution failed:", e));
  }, []);

  // Watch config.json for external edits (hand edits, or shortcut assignment
  // from the panel) and reload when our own view has no unsaved changes.
  useEffect(() => {
    const t = setInterval(async () => {
      try {
        const stamp = await configStamp();
        if (stamp == null || stamp === stampRef.current) return;
        await reloadConfig();
        const raw = await readRawConfig();
        const str = JSON.stringify(raw, null, 2);
        stampRef.current = stamp;
        const diskCanon = canonical(raw);
        if (diskCanon === savedCanonRef.current) return; // our own save
        const editingCanon = (() => {
          if (viewRef.current === "json") {
            try {
              return canonical(JSON.parse(textRef.current));
            } catch {
              return "unsaved";
            }
          }
          return formRef.current
            ? canonical({ version: versionRef.current, ...formRef.current })
            : "unsaved";
        })();
        if (editingCanon !== savedCanonRef.current) {
          setConflict(true); // unsaved edits — don't clobber them
          return;
        }
        await applyContent(raw, str);
      } catch {
        /* transient — next tick retries */
      }
    }, 1000);
    return () => clearInterval(t);
  }, []);

  // "Add shortcut" listens for the next assignable key press. New shortcuts
  // default to *Current display (follows panel)*; pin one per row if wanted.
  useEffect(() => {
    if (!picking) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPicking(false);
        return;
      }
      if (e.metaKey || e.ctrlKey || !(e.code in SHORTCUT_KEYS)) return;
      e.preventDefault();
      setPicking(false);
      const cur = formRef.current;
      if (!cur) return;
      if (cur.shortcuts.keys[e.code]) {
        setErrors([`Key "${SHORTCUT_KEYS[e.code]}" is already assigned — remove it first`]);
        return;
      }
      const selection: Selection = {
        startRow: 0,
        endRow: cur.grid.rows - 1,
        startCol: 0,
        endCol: cur.grid.cols - 1,
      };
      setErrors([]);
      setForm({
        ...cur,
        shortcuts: {
          ...cur.shortcuts,
          keys: { ...cur.shortcuts.keys, [e.code]: { monitor: null, selection } },
        },
      });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [picking]);

  // Commit a mini-grid drag on release (anywhere in the window).
  useEffect(() => {
    const onUp = () => {
      const d = dragRef.current;
      setDrag(null);
      if (!d || !form) return;
      const def = form.shortcuts.keys[d.key];
      if (!def) return;
      const sel = selectionFromCells(d.anchor, d.focus);
      setForm({
        ...form,
        shortcuts: {
          ...form.shortcuts,
          keys: { ...form.shortcuts.keys, [d.key]: { ...def, selection: sel } },
        },
      });
    };
    window.addEventListener("mouseup", onUp);
    return () => window.removeEventListener("mouseup", onUp);
  });

  const switchJson = () => {
    if (view === "json") return;
    if (form) setText(JSON.stringify({ version, ...form }, null, 2));
    setErrors([]);
    setStatus(null);
    setView("json");
  };

  /** Leave the JSON view for the form; false (+ errors) if the text is invalid. */
  const switchForm = async (): Promise<boolean> => {
    if (view === "form") return true;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      setErrors([`Invalid JSON: ${String(e)}`]);
      return false;
    }
    let valid: Record<string, unknown>;
    try {
      valid = await validateConfig(parsed);
    } catch (e) {
      setErrors(e instanceof ConfigValidationError ? e.errors : [String(e)]);
      return false;
    }
    setErrors([]);
    setVersion(typeof valid.version === "number" ? valid.version : version);
    setForm(toConfig(valid));
    setView("form");
    return true;
  };

  const selectSection = async (id: SectionId) => {
    if (view === "json" && !(await switchForm())) return;
    setPicking(false);
    setSection(id);
  };

  /**
   * Show the committed (validated, possibly rescaled) config — unless the
   * form moved on while the commit was in flight. Then the newer edits stay
   * put; their own pending autosave commits them next.
   */
  const adoptSaved = (valid: Record<string, unknown>, sentCanon: string | null) => {
    const cur = formRef.current;
    if (
      sentCanon != null &&
      cur &&
      canonical({ version: versionRef.current, ...cur }) !== sentCanon
    ) {
      return;
    }
    setForm(toConfig(valid));
    setText(JSON.stringify(valid, null, 2));
  };

  const save = async () => {
    setStatus(null);
    let value: unknown;
    // The exact form content this save sends: if the user keeps editing
    // while the commit round-trips, their newer form must not be replaced
    // by this (older) snapshot when it lands.
    let sentCanon: string | null = null;
    if (view === "form") {
      if (!form) return;
      value = { version, ...form };
      sentCanon = canonical(value);
    } else {
      try {
        value = JSON.parse(text);
      } catch (e) {
        setErrors([`Invalid JSON: ${String(e)}`]);
        return;
      }
    }

    // Best effort: if the grid changed vs. what's on disk (JSON-view edit),
    // proportionally remap any selections that no longer fit. Form-view
    // saves are a no-op here — patchGrid already rescaled them live.
    const dg = diskGridRef.current;
    const vg = (value as { grid?: { rows?: number; cols?: number } })?.grid;
    if (
      dg &&
      vg &&
      typeof vg.rows === "number" &&
      typeof vg.cols === "number" &&
      (dg.rows !== vg.rows || dg.cols !== vg.cols)
    ) {
      const sc = (value as { shortcuts?: { keys?: Record<string, ShortcutDef> } }).shortcuts;
      if (sc?.keys && typeof sc.keys === "object") {
        const to = { rows: vg.rows, cols: vg.cols };
        const remapped: Record<string, ShortcutDef> = {};
        let changed = false;
        for (const [k, def] of Object.entries(sc.keys)) {
          const s = def?.selection;
          if (s && (s.endRow >= to.rows || s.endCol >= to.cols)) {
            remapped[k] = { ...def, selection: rescaleSelection(s, dg, to) };
            changed = true;
          } else {
            remapped[k] = def;
          }
        }
        if (changed) {
          value = { ...(value as object), shortcuts: { ...sc, keys: remapped } };
        }
      }
    }

    let valid: Record<string, unknown>;
    try {
      valid = await validateConfig(value);
    } catch (e) {
      setErrors(e instanceof ConfigValidationError ? e.errors : [String(e)]);
      return;
    }
    setErrors([]);
    // One commit pipeline on the Rust side: validate → store write →
    // broadcast to open panels → hotkey swap → API-server rebind.
    try {
      await commitConfig(valid);
    } catch (err) {
      // Only the hotkey swap failed (conflict): everything else was saved
      // and applied, and the Rust side put the previous hotkey back in
      // config.json — mirror that so the form and the file agree.
      const kept = {
        ...valid,
        keybindings: {
          ...(valid.keybindings as Record<string, unknown>),
          openPanel: savedHotkey ?? "",
        },
      };
      savedCanonRef.current = canonical(kept);
      diskGridRef.current = valid.grid as { rows: number; cols: number };
      setConflict(false);
      adoptSaved(kept, sentCanon);
      setErrors([
        String(err),
        "All other settings were saved; the previous hotkey remains active.",
      ]);
      return;
    }
    savedCanonRef.current = canonical(valid);
    diskGridRef.current = valid.grid as { rows: number; cols: number };
    setConflict(false);
    adoptSaved(valid, sentCanon);
    setSavedHotkey((valid.keybindings as { openPanel: string }).openPanel);
    flashStatus(view === "json" ? "Applied" : "Saved");
  };

  // Brief confirmation that an autosave/apply landed.
  const statusTimer = useRef<number | undefined>(undefined);
  const flashStatus = (msg: string) => {
    setStatus(msg);
    window.clearTimeout(statusTimer.current);
    statusTimer.current = window.setTimeout(() => setStatus(null), 1600);
  };

  // Autosave: any form edit commits ~half a second after the last change
  // (debounced so typing a port or dragging a mini-grid isn't a write per
  // keystroke). Paused while a key is being picked or a region dragged, and
  // a no-op when the form already matches what's on disk.
  useEffect(() => {
    if (view !== "form" || !form || picking || drag) return;
    if (canonical({ version, ...form }) === savedCanonRef.current) return;
    const t = window.setTimeout(() => {
      save().catch((e) => console.error("autosave failed:", e));
    }, 500);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form, view, picking, drag]);

  const discardEdits = async () => {
    await refreshFromDisk();
    setStatus("Reloaded from disk.");
  };

  const copyPath = async () => {
    if (!pathAbs) return;
    try {
      await navigator.clipboard.writeText(pathAbs);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (e) {
      console.error("clipboard write failed:", e);
    }
  };

  const openInEditor = async () => {
    if (!pathAbs) return;
    try {
      await openPath(pathAbs);
    } catch (e) {
      console.error("openPath(config.json) failed:", e);
    }
  };

  const mcpUrl = `http://127.0.0.1:${form?.api.port ?? 47725}/mcp`;

  // ----- form mutation helpers -----

  const patch = (p: Partial<AppConfig>) => form && setForm({ ...form, ...p });

  const patchGrid = (p: Partial<AppConfig["grid"]>) => {
    if (!form) return;
    const grid = { ...form.grid, ...p };
    if (grid.rows === form.grid.rows && grid.cols === form.grid.cols) {
      setForm({ ...form, grid });
      return;
    }
    // Best effort: remap saved selections proportionally onto the new grid,
    // so "left half" stays the left half.
    const keys: Record<string, ShortcutDef> = {};
    for (const [k, def] of Object.entries(form.shortcuts.keys)) {
      keys[k] = { ...def, selection: rescaleSelection(def.selection, form.grid, grid) };
    }
    setForm({ ...form, grid, shortcuts: { ...form.shortcuts, keys } });
  };

  const patchGap = (key: "width" | "height", n: number) => {
    if (!form) return;
    setForm({
      ...form,
      grid: { ...form.grid, windowGap: { ...form.grid.windowGap, [key]: n } },
    });
  };

  const patchEdgeMargin = (key: "top" | "right" | "bottom" | "left", n: number) => {
    if (!form) return;
    setForm({
      ...form,
      grid: { ...form.grid, screenMargins: { ...form.grid.screenMargins, [key]: n } },
    });
  };

  const setShortcutMonitor = (code: string, ref: MonitorRef | null) => {
    if (!form) return;
    const def = form.shortcuts.keys[code];
    if (!def) return;
    setForm({
      ...form,
      shortcuts: {
        ...form.shortcuts,
        keys: { ...form.shortcuts.keys, [code]: { ...def, monitor: ref } },
      },
    });
  };

  const removeShortcut = (code: string) => {
    if (!form) return;
    const rest = { ...form.shortcuts.keys };
    delete rest[code];
    setForm({ ...form, shortcuts: { ...form.shortcuts, keys: rest } });
  };

  // Canonical labels for the connected monitors — friendly names, with
  // positional suffixes disambiguating identical displays ("… (left)").
  const labels = monitorLabels(monitors, nameMap);

  const monitorLabel = (i: number) => labels[i] ?? `Display ${i + 1}`;

  const selectValue = (def: ShortcutDef): string => {
    if (def.monitor == null) return "current";
    if (def.monitor.name != null) {
      // Match the canonical label, or the raw tao name for entries saved
      // before friendly names existed ("Monitor #<id>").
      const byName = labels.indexOf(def.monitor.name);
      if (byName >= 0) return String(byName);
      const byRaw = monitors.findIndex((m) => m.name === def.monitor?.name);
      if (byRaw >= 0) return String(byRaw);
    }
    if (def.monitor.index < monitors.length) return String(def.monitor.index);
    return "missing";
  };

  const onSelectMonitor = (code: string) => (e: React.ChangeEvent<HTMLSelectElement>) => {
    const v = e.target.value;
    if (v === "missing") return;
    if (v === "current") {
      setShortcutMonitor(code, null);
      return;
    }
    const i = Number(v);
    setShortcutMonitor(code, { name: monitorLabel(i), index: i });
  };

  const numField = (
    label: string,
    value: number,
    min: number,
    max: number,
    set: (n: number) => void,
    icon?: React.ReactNode,
  ) => (
    <label className="field">
      <span>
        {icon}
        {label}
      </span>
      <NumberInput value={value} min={min} max={max} onCommit={set} />
    </label>
  );

  const edgeInput = (key: "top" | "right" | "bottom" | "left") => (
    <label className={`mw-edge mw-${key}`}>
      <NumberInput
        value={form?.grid.screenMargins[key] ?? 0}
        min={0}
        max={300}
        onCommit={(n) => patchEdgeMargin(key, n)}
        aria-label={`${key} screen margin`}
        title={`${key} screen margin (pt)`}
      />
    </label>
  );

  const miniGrid = (code: string, def: ShortcutDef, color: string) => {
    if (!form) return null;
    const active =
      drag && drag.key === code ? selectionFromCells(drag.anchor, drag.focus) : def.selection;
    const cells = [];
    for (let r = 0; r < form.grid.rows; r++) {
      for (let c = 0; c < form.grid.cols; c++) {
        const inSel =
          r >= active.startRow &&
          r <= active.endRow &&
          c >= active.startCol &&
          c <= active.endCol;
        cells.push(
          <div
            key={`${r},${c}`}
            className={`mini-cell${inSel ? " sel" : ""}`}
            onMouseDown={(e) => {
              e.preventDefault();
              setDrag({
                key: code,
                anchor: { row: r, col: c },
                focus: { row: r, col: c },
              });
            }}
            onMouseEnter={() =>
              setDrag((d) => (d && d.key === code ? { ...d, focus: { row: r, col: c } } : d))
            }
          />,
        );
      }
    }
    return (
      <div
        className="mini-grid"
        title="Drag across the cells to change this region"
        style={
          {
            gridTemplateColumns: `repeat(${form.grid.cols}, ${MINI_CELL}px)`,
            gridTemplateRows: `repeat(${form.grid.rows}, ${MINI_CELL}px)`,
            "--chip": color,
          } as React.CSSProperties
        }
      >
        {cells}
      </div>
    );
  };

  return (
    <div className="settings">
      <nav className="sidebar" aria-label="Settings sections">
        {SECTIONS.map((sec) => (
          <button
            key={sec.id}
            className={view === "form" && section === sec.id ? "on" : ""}
            onClick={() => selectSection(sec.id)}
            disabled={form == null}
          >
            <sec.icon size={15} aria-hidden />
            {sec.label}
          </button>
        ))}
        <div className="sidebar-spacer" />
        <button className={view === "json" ? "on" : ""} onClick={switchJson}>
          <FileJson size={15} aria-hidden />
          config.json
        </button>
      </nav>

      <main className="pane">
        <header>
          <h1>
            {view === "json"
              ? "config.json"
              : SECTIONS.find((x) => x.id === section)?.label}
          </h1>
        </header>

        {view === "json" && (
          <>
            <div className="config-path">
              <code title={pathAbs ?? undefined}>{pathDisplay ?? "…"}</code>
              <button className="copy" onClick={copyPath}>
                {copied ? "Copied" : "Copy"}
              </button>
              <button className="copy" onClick={openInEditor} disabled={!pathAbs}>
                Open
              </button>
            </div>
            <Suspense fallback={<div className="json-editor" />}>
              <JsonEditor value={text} onChange={setText} onSave={save} />
            </Suspense>
          </>
        )}

        {view === "form" && form && (
          <div className="form">
            {section === "general" && (
              <section className="settings-section">
                <div className="section-head">
                  <p className="hint">
                    How Vindue starts up. <DocLink path="/docs/guide/settings" />
                  </p>
                </div>
                <div className="section-body">
                  <Toggle
                    label="Launch Vindue at login"
                    checked={form.general.autostart}
                    onChange={(v) => patch({ general: { autostart: v } })}
                  />
                </div>
              </section>
            )}

            {section === "grid" && (
              <section className="settings-section">
                <div className="section-head">
                  <p className="hint">
                    How the panel divides each display. Saved shortcuts rescale with it. <DocLink path="/docs/guide/settings" />
                  </p>
                </div>
                <div className="section-body">
                  <div className="row">
                    {numField("Rows", form.grid.rows, 1, 12, (n) => patchGrid({ rows: n }), (
                      <Rows3 size={15} aria-hidden />
                    ))}
                    {numField("Columns", form.grid.cols, 1, 12, (n) => patchGrid({ cols: n }), (
                      <Columns3 size={15} aria-hidden />
                    ))}
                  </div>
                  <span className="group-label">Window gap (pt)</span>
                  <div className="row">
                    {numField("Horizontal", form.grid.windowGap.width, 0, 300, (n) =>
                      patchGap("width", n),
                    (
                      <GalleryHorizontal size={15} aria-hidden />
                    ))}
                    {numField("Vertical", form.grid.windowGap.height, 0, 300, (n) =>
                      patchGap("height", n),
                    (
                      <GalleryVertical size={15} aria-hidden />
                    ))}
                  </div>
                  <span className="group-label">Screen margins (pt)</span>
                  <div className="margin-widget">
                    {edgeInput("top")}
                    {edgeInput("left")}
                    <div className="mw-monitor" aria-hidden>
                      <MonitorIcon size={26} />
                    </div>
                    {edgeInput("right")}
                    {edgeInput("bottom")}
                  </div>
                </div>
              </section>
            )}

            {section === "keybindings" && (
              <section className="settings-section">
                <div className="section-head">
                  <p className="hint">
                    The global hotkey that opens the panel. <DocLink path="/docs/guide/settings" />
                  </p>
                </div>
                <div className="section-body">
                  <div className="field wide">
                    <span>Open Vindue</span>
                    <div className="hotkey-row">
                      <HotkeyInput
                        value={form.keybindings.openPanel}
                        onChange={(v) => patch({ keybindings: { openPanel: v } })}
                        registeredHotkey={savedHotkey ?? form.keybindings.openPanel}
                      />
                      {form.keybindings.openPanel && (
                        <button
                          className="copy"
                          title="Clear the hotkey — the panel stays reachable from the menu bar"
                          onClick={() => patch({ keybindings: { openPanel: "" } })}
                        >
                          ✕ Clear
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </section>
            )}

            {section === "shortcuts" && (
              <section className="settings-section">
                <div className="section-head">
                  <p className="hint">
                    Keys that apply saved regions while the panel is open. <DocLink path="/docs/guide/shortcuts" />
                  </p>
                </div>
                <div className="section-body">
                  <label className="field wide">
                    <span>Panel assignments save as</span>
                    <select
                      value={form.shortcuts.assignment}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          shortcuts: {
                            ...form.shortcuts,
                            assignment: e.target.value as PanelAssignment,
                          },
                        })
                      }
                    >
                      <option value="pinned">
                        Pinned — bind to the display it's created on
                      </option>
                      <option value="relative">
                        Relative — follows the panel at apply time
                      </option>
                    </select>
                  </label>
                  {Object.keys(form.shortcuts.keys).length === 0 && (
                    <p className="hint">
                      None yet — press an assignable key while the panel is open
                      to save its dragged region, or use Add below.
                    </p>
                  )}
                  {Object.entries(form.shortcuts.keys).map(([code, def]) => {
                    const color = shortcutColor(code, Object.keys(form.shortcuts.keys));
                    const missing = selectValue(def) === "missing";
                    return (
                      <div className="shortcut-row" key={code}>
                        <span className="chip" style={{ background: color }}>
                          {SHORTCUT_KEYS[code]}
                        </span>
                        {miniGrid(code, def, color)}
                        <div className="shortcut-meta">
                          <select value={selectValue(def)} onChange={onSelectMonitor(code)}>
                            <option value="current">Relative (follows panel)</option>
                            {monitors.map((_, i) => (
                              <option key={i} value={String(i)}>
                                {monitorLabel(i)}
                              </option>
                            ))}
                            {missing && (
                              <option value="missing">
                                ⚠{" "}
                                {friendlyMonitorName(def.monitor?.name ?? null, nameMap) ??
                                  `Display ${(def.monitor?.index ?? 0) + 1}`}{" "}
                                (not connected)
                              </option>
                            )}
                          </select>
                          <span className="hint">
                            {regionLabel(
                              drag && drag.key === code
                                ? selectionFromCells(drag.anchor, drag.focus)
                                : def.selection,
                            )}
                          </span>
                        </div>
                        <button
                          className="del"
                          title="Remove"
                          aria-label={`Remove shortcut ${SHORTCUT_KEYS[code]}`}
                          onClick={() => removeShortcut(code)}
                        >
                          <X size={14} aria-hidden />
                        </button>
                      </div>
                    );
                  })}
                  <button
                    className="add"
                    onClick={() => {
                      setErrors([]);
                      setStatus(null);
                      setPicking(true);
                    }}
                    disabled={picking}
                  >
                    {picking ? "Press an assignable key… (esc cancels)" : "+ Add shortcut"}
                  </button>
                </div>
              </section>
            )}

            {section === "api" && (
              <section className="settings-section">
                <div className="section-head">
                  <p className="hint">
                    Local control for scripts and AI clients, on 127.0.0.1 only. <DocLink path="/docs/guide/automating" />
                  </p>
                </div>
                <div className="section-body">
                  <Toggle
                    label="Enable the local API and MCP server"
                    checked={form.api.enabled}
                    onChange={(v) => patch({ api: { ...form.api, enabled: v } })}
                  />
                  <div className="row">
                    {numField("Port", form.api.port, 1024, 65535, (n) =>
                      patch({ api: { ...form.api, port: n } }),
                    )}
                  </div>
                  <CopyField label="MCP endpoint" value={mcpUrl} />
                  <CopyField
                    label="Claude Code"
                    value={`claude mcp add --transport http vindue ${mcpUrl}`}
                  />
                  <CopyField
                    label="Other MCP clients (JSON config)"
                    multiline
                    value={JSON.stringify(
                      { mcpServers: { vindue: { type: "http", url: mcpUrl } } },
                      null,
                      2,
                    )}
                  />
                  {apiStatus && (
                    <p className="hint">
                      {apiStatus.running
                        ? `Listening on port ${apiStatus.boundPort}.`
                        : form.api.enabled
                          ? "Not running."
                          : "Disabled."}
                    </p>
                  )}
                </div>
              </section>
            )}
          </div>
        )}

        {errors.length > 0 && (
          <ul className="errors">
            {errors.map((e, i) => (
              <li key={i}>{e}</li>
            ))}
          </ul>
        )}
        {conflict && (
          <div className="status warn">
            config.json changed on disk while you were editing — your next change
            overwrites it, or discard your edits.
          </div>
        )}
        {status && !conflict && <div className="status">{status}</div>}

        {(view === "json" || conflict) && (
          <footer>
            {conflict && <button onClick={discardEdits}>Discard edits</button>}
            {view === "json" && (
              <button className="primary" onClick={save}>
                Apply
              </button>
            )}
          </footer>
        )}
      </main>
    </div>
  );
}
