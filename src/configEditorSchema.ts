// Schema awareness for the config.json editor (lazy-loaded with it): lint
// underlines from the same validation Apply runs (src/configSchema.ts — the
// generated schema via Zod, plus the cross-field rules), located on the
// exact key or value through CodeMirror's JSON syntax tree.
import type { EditorState } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { linter, type Diagnostic } from "@codemirror/lint";
import { jsonParseLinter } from "@codemirror/lang-json";
import { configIssues, type ConfigIssue } from "./configSchema";

/** The JSON value node of a Property (the node after its ":"). */
function propertyValue(prop: SyntaxNode): SyntaxNode | null {
  let n = prop.firstChild;
  while (n && n.name !== ":") n = n.nextSibling;
  return n?.nextSibling ?? null;
}

/** Decoded key text of a PropertyName node. */
function keyText(state: EditorState, name: SyntaxNode): string {
  const raw = state.doc.sliceString(name.from, name.to);
  try {
    return JSON.parse(raw) as string;
  } catch {
    return raw.replace(/^"|"$/g, "");
  }
}

/** The Property node for `key` directly inside an Object node. */
function findProperty(state: EditorState, obj: SyntaxNode, key: string): SyntaxNode | null {
  for (let c = obj.firstChild; c; c = c.nextSibling) {
    if (c.name !== "Property") continue;
    const name = c.getChild("PropertyName");
    if (name && keyText(state, name) === key) return c;
  }
  return null;
}

interface Located {
  /** The value node at the deepest path segment that exists. */
  value: SyntaxNode;
  /** Its key (PropertyName), when it is an object member. */
  key: SyntaxNode | null;
  /** Whether the full path resolved (false: a segment is missing). */
  complete: boolean;
  /** The first missing segment, when incomplete. */
  missing?: string | number;
}

/** Walk the syntax tree along a config path (object keys, array indexes). */
export function locate(state: EditorState, path: (string | number)[]): Located | null {
  // Config files are small: make sure the whole doc is parsed (the view
  // parses lazily) before walking it.
  const tree = ensureSyntaxTree(state, state.doc.length, 200) ?? syntaxTree(state);
  const root = tree.topNode.firstChild;
  if (!root) return null;
  let value: SyntaxNode = root;
  let key: SyntaxNode | null = null;
  for (const seg of path) {
    let next: SyntaxNode | null = null;
    let nextKey: SyntaxNode | null = null;
    if (value.name === "Object" && typeof seg === "string") {
      const prop = findProperty(state, value, seg);
      if (prop) {
        nextKey = prop.getChild("PropertyName");
        next = propertyValue(prop);
      }
    } else if (value.name === "Array" && typeof seg === "number") {
      let i = 0;
      for (let c = value.firstChild; c; c = c.nextSibling) {
        if (["[", "]", ","].includes(c.name)) continue;
        if (i++ === seg) {
          next = c;
          break;
        }
      }
    }
    if (!next) return { value, key, complete: false, missing: seg };
    value = next;
    key = nextKey;
  }
  return { value, key, complete: true };
}

/** Diagnostics for one validation issue. */
function diagnosticsFor(state: EditorState, issue: ConfigIssue): Diagnostic[] {
  const at = locate(state, issue.path);
  if (!at) return [];
  // Unknown keys: underline each offending key name.
  if (issue.keys?.length && at.complete && at.value.name === "Object") {
    return issue.keys.flatMap((k) => {
      const prop = findProperty(state, at.value, k);
      const name = prop?.getChild("PropertyName");
      return name
        ? [{ from: name.from, to: name.to, severity: "error" as const, message: `Unknown key "${k}"` }]
        : [];
    });
  }
  // An invalid key (e.g. "KeyA" under shortcuts.keys): underline the key name.
  if (issue.badKey && at.complete && at.key) {
    const k = keyText(state, at.key);
    const message =
      issue.path[0] === "shortcuts" && issue.path[1] === "keys"
        ? `"${k}" isn't an assignable key — use Digit0-9, Backquote, Minus, Equal, BracketLeft, BracketRight, Backslash, Semicolon, Quote, Comma, Period or Slash`
        : `Invalid key "${k}"`;
    return [{ from: at.key.from, to: at.key.to, severity: "error", message }];
  }
  // A required key that isn't there: flag the object that should hold it
  // (its key, or the opening brace for the root).
  if (!at.complete) {
    const anchor = at.key ?? at.value.firstChild ?? at.value;
    return [
      {
        from: anchor.from,
        to: anchor.to,
        severity: "error",
        message: `Missing required key "${String(at.missing)}"`,
      },
    ];
  }
  // Otherwise underline the offending value itself.
  return [{ from: at.value.from, to: at.value.to, severity: "error", message: issue.message }];
}

/** Schema/cross-field diagnostics for a doc that parses as JSON. */
export function configDiagnostics(state: EditorState): Diagnostic[] {
  let value: unknown;
  try {
    value = JSON.parse(state.doc.toString());
  } catch {
    return [];
  }
  return configIssues(value).flatMap((i) => diagnosticsFor(state, i));
}

const syntaxLint = jsonParseLinter();

/**
 * Lint: JSON syntax errors first (precise positions from the parser); once
 * the text parses, every schema/cross-field issue, located on its key or
 * value. Same rules Apply enforces, so a clean editor means Apply succeeds.
 */
export const configLinter = linter(
  (view) => {
    const syntax = syntaxLint(view);
    return syntax.length ? syntax : configDiagnostics(view.state);
  },
  { delay: 300 },
);
