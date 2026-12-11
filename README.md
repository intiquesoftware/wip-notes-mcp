# WIP Notes MCP Server

![WIP Notes MCP server: a notes workspace connected to an AI assistant](assets/wip-notes-mcp-header.png)

Let Claude, ChatGPT, Gemini or any other MCP client search, write and organize the notes in
[WIP Notes](https://www.intiquesoftware.com/wip-notes/), our local-first notes app for macOS.

**You need the WIP Notes app.** This server works on the app's notes and does nothing without it.
[Download WIP Notes](https://www.intiquesoftware.com/wip-notes/download/) and try it free for
30 days. No account or credit card.

```
Find my notes about the Henderson proposal and summarize what's still open.
Turn this meeting transcript into a checklist note in my Client Work notebook.
Move every green note in Drafts to the Shipped notebook.
```

## Requirements

- macOS 14 Sonoma or later
- [WIP Notes](https://www.intiquesoftware.com/wip-notes/), opened at least once so its database exists
- [Node.js](https://nodejs.org) 22 or later

## Install

No API key and no sign-up.

**Claude Code**

```bash
claude mcp add wip-notes -- npx -y @intiquesoftware/wip-notes-mcp
```

**Claude Desktop**: add this to `~/Library/Application Support/Claude/claude_desktop_config.json`,
then restart Claude. **Gemini CLI** takes the same block in `~/.gemini/settings.json`.

```json
{
  "mcpServers": {
    "wip-notes": {
      "command": "npx",
      "args": ["-y", "@intiquesoftware/wip-notes-mcp"]
    }
  }
}
```

For ChatGPT and step-by-step help, see the
[AI setup guide](https://www.intiquesoftware.com/wip-notes/ai-setup/).

## Tools

| Area | Tools |
|---|---|
| Read and search | `list_notebooks`, `list_notes`, `get_note`, `search_notes` |
| Write notes | `create_note`, `update_note`, `delete_note` |
| Formatted notes | `import_from_file`, `update_from_file`, `import_from_url` |
| Notebooks | `create_notebook`, `update_notebook`, `delete_notebook` |
| Note groups | `list_note_groups`, `create_note_group`, `update_note_group`, `delete_note_group` |
| Organize | `move_note`, `move_notes` |

`create_note` and `update_note` take plain text only. For headings, checklists, tables or links,
the assistant writes an HTML file and uses `import_from_file` or `update_from_file`.

## Your data

- The server runs on your Mac and reads the WIP Notes database directly. We never receive your notes.
- Any note your AI assistant reads goes to that assistant's provider, under its own privacy terms.
- The server goes online only to fetch a web page you import, or images in imported content.
- Deleting moves items to the trash, the same way the app does.

## Settings

The database is expected at `~/Library/Application Support/WIP Notes/wip-notes.db`. Set the
`WIP_NOTES_DB` environment variable to use a different path.

## Try it on Glama

[![WIP Notes MCP server](https://glama.ai/mcp/servers/intiquesoftware/wip-notes-mcp/badges/score.svg)](https://glama.ai/mcp/servers/intiquesoftware/wip-notes-mcp)

See the server's details and score on its
[Glama listing](https://glama.ai/mcp/servers/intiquesoftware/wip-notes-mcp).

## Development

```bash
npm install
npm test
```

## Links

- [WIP Notes](https://www.intiquesoftware.com/wip-notes/)
- [npm package](https://www.npmjs.com/package/@intiquesoftware/wip-notes-mcp)
- [Support](https://www.intiquesoftware.com/wip-notes/support/)

MIT licensed. Made by [Intique Software](https://www.intiquesoftware.com/). The license covers this
server; the WIP Notes app is sold separately.
