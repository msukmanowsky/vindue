# Changelog

## [Unreleased]

### Added

- Live destination preview: while dragging (or hovering a shortcut chip) the
  on-screen outline frames where the window will land, and the footer shows
  its size
- Native glass panels — Liquid Glass on macOS 26+, HUD vibrancy before that
- config.json editor with JSON syntax highlighting, auto-indent, bracket
  matching and ⌘S to apply (CodeMirror 6, loaded only when opened); it
  underlines schema problems on the exact key or value and autocompletes
  keys, values and shortcut key codes from the schema
- Published JSON Schema for config.json (`vindue.app/config.schema.json`),
  linked via `$schema` so VS Code and other editors validate and autocomplete
  the file too
- Copy-ready MCP setup (endpoint, `claude mcp add`, `mcpServers` JSON) in
  Settings → API & MCP

### Changed

- Settings save automatically; the config.json view applies explicitly
- Settings use a sidebar with one section per pane, switches for on/off
  options, one-line help with docs links, and a larger drag-to-edit region
  grid per shortcut
- Saved shortcut regions are faintly tinted on the panel grid
- Window gaps and screen margins are now points, so they look the same on
  every display (they were physical pixels, i.e. half size on Retina)
- Panel footer hints use keycaps and higher contrast; header uses proper icons
  with keyboard focus rings
- config.json's shape now has one definition — the Rust config structs —
  from which the JSON Schema, both validators and the TypeScript types are
  generated (Yup replaced by Zod)
- Dependencies: Tauri 2.12.7, rmcp 3.11, utoipa 6, React 19.3.1, Vite 8.4

## [0.1.0] - 2026-09-25

Initial release.
