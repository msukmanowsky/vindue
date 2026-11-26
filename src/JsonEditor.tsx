// config.json editor for the Settings window: a deliberately minimal
// CodeMirror 6 setup — JSON highlighting, auto-indent on Enter, Tab to
// indent, bracket matching/auto-close, line numbers, undo history — plus
// schema awareness from src/configEditorSchema.ts (underlines from the same
// validation Apply runs, autocomplete from the generated schema). No search.
import { useEffect, useRef } from "react";
import { EditorState } from "@codemirror/state";
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  bracketMatching,
  HighlightStyle,
  indentOnInput,
  indentUnit,
  syntaxHighlighting,
} from "@codemirror/language";
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
} from "@codemirror/autocomplete";
import { json } from "@codemirror/lang-json";
import { tags as t } from "@lezer/highlight";
import { lintGutter } from "@codemirror/lint";
import { configCompletions, configLinter } from "./configEditorSchema";

// Token colors tuned for the app's dark palette (styles.css :root).
const jsonHighlight = HighlightStyle.define([
  { tag: t.propertyName, color: "#8ab4ff" },
  { tag: t.string, color: "#a5d6a7" },
  { tag: t.number, color: "#ffb86c" },
  { tag: [t.bool, t.null], color: "#d7a6ff" },
  { tag: [t.brace, t.squareBracket, t.separator], color: "#9a9aa6" },
]);

const theme = EditorView.theme(
  {
    "&": {
      height: "100%",
      fontSize: "12px",
      color: "var(--text)",
      backgroundColor: "var(--input-bg)",
    },
    ".cm-scroller": {
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      lineHeight: "1.5",
    },
    ".cm-content": { caretColor: "var(--text)", padding: "8px 0" },
    ".cm-cursor": { borderLeftColor: "var(--text)" },
    ".cm-gutters": {
      backgroundColor: "var(--input-bg)",
      color: "#5c5c68",
      border: "none",
    },
    ".cm-activeLine": { backgroundColor: "rgba(255, 255, 255, 0.035)" },
    ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--text-dim)" },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": {
      backgroundColor: "rgba(52, 120, 246, 0.35)",
    },
    ".cm-matchingBracket": {
      backgroundColor: "rgba(255, 255, 255, 0.1)",
      outline: "1px solid rgba(255, 255, 255, 0.25)",
    },
    "&.cm-focused": { outline: "none" },
    ".cm-lintRange-error": {
      backgroundImage: "none",
      textDecoration: "underline wavy #ff6b6b",
      textUnderlineOffset: "3px",
    },
    ".cm-tooltip": {
      backgroundColor: "#24242c",
      color: "var(--text)",
      border: "1px solid var(--cell-hover)",
      borderRadius: "6px",
    },
    ".cm-diagnostic-error": { borderLeftColor: "#ff6b6b" },
    ".cm-tooltip-autocomplete > ul > li": { padding: "2px 8px" },
    ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
      backgroundColor: "var(--sel)",
      color: "#fff",
    },
    ".cm-completionInfo": {
      backgroundColor: "#24242c",
      border: "1px solid var(--cell-hover)",
      borderRadius: "6px",
      maxWidth: "280px",
      padding: "6px 8px",
    },
    ".cm-gutter-lint": { width: "12px" },
  },
  { dark: true },
);

export default function JsonEditor({
  value,
  onChange,
  onSave,
}: {
  value: string;
  onChange: (v: string) => void;
  /** ⌘S — apply the config. */
  onSave?: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  // Latest callbacks for the (once-registered) extensions.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;

  useEffect(() => {
    if (!host.current) return;
    const v = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          drawSelection(),
          history(),
          indentOnInput(),
          bracketMatching(),
          closeBrackets(),
          indentUnit.of("  "),
          EditorState.tabSize.of(2),
          json(),
          syntaxHighlighting(jsonHighlight),
          configLinter,
          lintGutter(),
          autocompletion({ override: [configCompletions], icons: false }),
          theme,
          keymap.of([
            {
              key: "Mod-s",
              preventDefault: true,
              run: () => {
                onSaveRef.current?.();
                return true;
              },
            },
            ...closeBracketsKeymap,
            ...completionKeymap,
            ...defaultKeymap,
            ...historyKeymap,
            indentWithTab,
          ]),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) onChangeRef.current(u.state.doc.toString());
          }),
        ],
      }),
    });
    view.current = v;
    return () => {
      v.destroy();
      view.current = null;
    };
    // Created once; external value changes are synced below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // External updates (disk reload, form → JSON switch): replace the doc only
  // when it actually differs, so typing never round-trips through here.
  useEffect(() => {
    const v = view.current;
    if (!v) return;
    const cur = v.state.doc.toString();
    if (cur !== value) {
      v.dispatch({ changes: { from: 0, to: cur.length, insert: value } });
    }
  }, [value]);

  return <div className="json-editor" ref={host} />;
}
