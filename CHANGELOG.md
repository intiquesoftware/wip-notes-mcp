# Changelog

All notable changes to this server are listed here. Versions follow [semver](https://semver.org/).

## [0.16.3] - 2026-12-11

### Changed
- Releases are now tested on GitHub and published from there, so npm shows which commit each version
  was built from. No changes to the tools.

## [0.16.2] - 2026-12-11

### Added
- `server.json` and the `mcpName` field, so the server can be listed in the official MCP Registry.
  No changes to the tools.

## [0.16.1] - 2026-12-11

### Changed
- The npm package now includes the README and links to the WIP Notes website, this repository and the
  issue tracker. No changes to the tools.

## [0.16.0] - 2026-11-09

First public source release. Matches the npm package `@intiquesoftware/wip-notes-mcp@0.16.0`.

### Added
- `update_from_file` gives an existing note formatted content and keeps its id, order and creation date.
- `get_note` accepts `raw: true` to return the stored rich-text JSON.
- `create_note` and `update_note` reject HTML and markdown, and point to the import tools instead.

### Changed
- The package is now scoped as `@intiquesoftware/wip-notes-mcp`. The old `wip-notes-mcp` is deprecated.
- Writes change only the affected rows, so they no longer overwrite edits made in the open app.
- Delete tools move items to the trash, and trashed items are hidden from every tool.
- Node.js 22 or later is required.
