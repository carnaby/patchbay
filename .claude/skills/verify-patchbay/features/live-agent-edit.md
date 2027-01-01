# Live agent edit

An AI agent changes a dashboard over MCP and the change appears in the owner's open page at once, without a reload.
The owner can undo it with one click.

## Sub-features

- `live-connected` the page shows it is connected (a filled dot next to "live" on a widget).
- `live-add`, `live-no-reload` the agent's widget appears in the page that was already open.
- `live-others`, `live-undo-others` the widgets that were already there go on undisturbed.
- `live-toast` a message says who changed what and offers **Undo**.
- `live-undo`, `live-undo-saved` Undo removes the change for the user and for the agent.
- `live-history` the version history credits the agent.
- `live-private` nobody else can open the private dashboard.

## How to get to it (user's view)

- Settings → Personal access tokens → **Create token**, then any MCP client with that token at `/mcp`. The script
  does this.
- An MCP client that signs in with OAuth. Not driven.

## Driving it

`node .claude/skills/verify-patchbay/scripts/live-agent-edit.mjs <run>`

1. Signs in, creates a dashboard from the **Live signal** template and leaves edit mode.
2. Creates a token in Settings and connects the official MCP client with it.
3. Confirms in both views, page and `get_dashboard`, that the widget does not exist yet.
4. The agent calls `apply_operations` with `addWidget`. The widget must appear within 5 seconds.
5. Clicks **Undo** and asks the agent again.
6. Opens the version history, then the dashboard's address as a signed-out visitor.

**Proof:** `02-agent-edit-arrived.png` shows the new widget and the message; `03-after-undo.png` shows neither.

## Gotchas

- Every token appears in the app as `Personal token (MCP)`, whatever name it was given in Settings.
- The message goes away after 8 seconds. Click Undo before anything slow.
- The toolbar has its own undo button, only in edit mode, named `Undo (Ctrl+Z)`. Match `Undo` exactly.
- The signed-out visitor causes a 404 in the console. The script expects that one and no other.
- The number on the gauge trails the KPI for a moment after every update, because it is animated. A number
  that falls to 0 and counts up again means the widget was rebuilt.
- Not covered: an agent's edit while the user has unsaved changes (the "Conflict" banner).
