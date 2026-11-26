// Schema awareness for the config.json editor (lazy-loaded with it):
//   - lint underlines from the same validation Apply runs (src/configSchema.ts
//     — the generated schema via Zod, plus the cross-field rules), located on
//     the exact key or value through CodeMirror's JSON syntax tree;
//   - autocomplete read straight off the generated JSON Schema: keys (with
//     their Rust doc-comment descriptions) where a key goes, allowed values
//     where a value goes, assignable key codes under shortcuts.keys.
import type { EditorState } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { linter, type Diagnostic } from "@codemirror/lint";
import { jsonParseLinter } from "@codemirror/lang-json";
import type { CompletionContext, CompletionResult, Completion } from "@codemirror/autocomplete";
import { configIssues, type ConfigIssue } from "./configSchema";
import { configJsonSchema } from "./generated/configSchema";
import { SHORTCUT_KEYS } from "./shortcuts";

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

// ---------- autocomplete ----------

/** Loose view of a JSON Schema node — only what completion reads. */
interface SchemaNode {
  description?: string;
  type?: string | readonly string[];
  const?: unknown;
  oneOf?: readonly SchemaNode[];
  anyOf?: readonly SchemaNode[];
  properties?: Record<string, SchemaNode>;
  additionalProperties?: SchemaNode | boolean;
  propertyNames?: { pattern?: string };
  required?: readonly string[];
}

const ROOT = configJsonSchema as unknown as SchemaNode;

/** The schema node for a value at `path` (object keys only), or null. */
function schemaAt(path: string[]): SchemaNode | null {
  let node: SchemaNode | null = ROOT;
  for (const seg of path) {
    if (!node) return null;
    const viaProp: SchemaNode | undefined = node.properties?.[seg];
    const ap: SchemaNode | boolean | undefined = node.additionalProperties;
    node = viaProp ?? (typeof ap === "object" ? ap : null);
  }
  return node;
}

/** Object-key path from the root to an Object node (array elements stop it). */
function objectPath(state: EditorState, obj: SyntaxNode): string[] | null {
  const path: string[] = [];
  let n: SyntaxNode | null = obj;
  while (n && n.name !== "JsonText") {
    const parent: SyntaxNode | null = n.parent;
    if (!parent) break;
    if (parent.name === "Property") {
      const name = parent.getChild("PropertyName");
      if (!name) return null;
      path.unshift(keyText(state, name));
      n = parent.parent; // the Object holding the property
      continue;
    }
    if (parent.name === "JsonText") break;
    return null; // inside an array or broken structure
  }
  return path;
}

const typesOf = (node: SchemaNode): string[] =>
  node.type === undefined ? [] : typeof node.type === "string" ? [node.type] : [...node.type];

/** Literal value completions a schema node allows. */
function valueOptions(node: SchemaNode): Completion[] {
  const out: Completion[] = [];
  for (const alt of node.oneOf ?? node.anyOf ?? []) {
    if (alt.const !== undefined) {
      out.push({ label: JSON.stringify(alt.const), type: "enum", info: alt.description });
    }
  }
  const types = typesOf(node);
  if (types.includes("boolean")) {
    out.push({ label: "true", type: "keyword" }, { label: "false", type: "keyword" });
  }
  if (types.includes("null")) out.push({ label: "null", type: "keyword" });
  if (types.includes("object")) out.push({ label: "{}", type: "keyword", info: "Object" });
  return out;
}

/**
 * Completion source: key names in key position, allowed values after a
 * colon. Contexts come from the JSON syntax tree around the cursor.
 */
export function configCompletions(ctx: CompletionContext): CompletionResult | null {
  const { state, pos } = ctx;
  const tree = ensureSyntaxTree(state, state.doc.length, 200) ?? syntaxTree(state);
  let node: SyntaxNode | null = tree.resolveInner(pos, -1);

  // Value position: inside a Property, after its ":".
  for (let n: SyntaxNode | null = node; n; n = n.parent) {
    if (n.name === "Property") {
      const colon = n.getChild(":");
      const name = n.getChild("PropertyName");
      if (colon && name && pos > colon.from) {
        const obj = n.parent;
        const base = obj ? objectPath(state, obj) : null;
        const schema = base && schemaAt([...base, keyText(state, name)]);
        const options = schema ? valueOptions(schema) : [];
        if (!options.length) return null;
        const word = ctx.matchBefore(/[\w"{}]*/);
        if (!word || (word.from === word.to && !ctx.explicit)) {
          // Right after ": " is a good moment to offer values unprompted.
          if (!/:\s*$/.test(state.doc.sliceString(Math.max(0, pos - 4), pos))) return null;
        }
        return { from: word ? word.from : pos, options, validFor: /^[\w"]*$/ };
      }
      break;
    }
    if (n.name === "Object" || n.name === "Array") break;
  }

  // Key position: directly inside an Object.
  while (node && node.name !== "Object") {
    if (node.name === "Array" || node.name === "JsonText") return null;
    node = node.parent;
  }
  if (!node) return null;
  const path = objectPath(state, node);
  const schema = path && schemaAt(path);
  if (!schema) return null;

  const present = new Set<string>();
  for (let c = node.firstChild; c; c = c.nextSibling) {
    const name = c.name === "Property" ? c.getChild("PropertyName") : null;
    if (name && !(pos >= name.from && pos <= name.to)) present.add(keyText(state, name));
  }

  const word = ctx.matchBefore(/"?[\w$]*/);
  if (!word || (word.from === word.to && !ctx.explicit)) return null;
  // closeBrackets may already have typed the closing quote: swallow it.
  const to = state.doc.sliceString(pos, pos + 1) === '"' ? pos + 1 : pos;
  const key = (k: string, info?: string, boost = 0): Completion => ({
    label: `"${k}"`,
    displayLabel: k,
    apply: (view, _c, from) => {
      const insert = `"${k}": `;
      view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length } });
    },
    type: "property",
    info,
    boost,
  });

  const options: Completion[] = [];
  const required = new Set(schema.required ?? []);
  for (const [k, sub] of Object.entries(schema.properties ?? {})) {
    if (!present.has(k)) options.push(key(k, sub.description, required.has(k) ? 1 : 0));
  }
  // A record of shortcuts: offer the free assignable key codes.
  if (schema.propertyNames && typeof schema.additionalProperties === "object") {
    for (const [code, glyph] of Object.entries(SHORTCUT_KEYS)) {
      if (!present.has(code)) options.push(key(code, `Shortcut on the ${glyph} key`));
    }
  }
  if (!options.length) return null;
  return { from: word.from, options, validFor: /^"?[\w$]*$/ };
}
