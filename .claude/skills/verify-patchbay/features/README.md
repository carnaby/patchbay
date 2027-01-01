# Feature map

What a user can do in Patchbay, how to drive it, and what proves that it works. Read the feature's file before its
script.

| Feature                                           | Script                | Why unit tests miss it                                                |
| ------------------------------------------------- | --------------------- | --------------------------------------------------------------------- |
| [Live agent edit](live-agent-edit.md)             | `live-agent-edit.mjs` | MCP, the event stream and the open page have to work together         |
| [Create and edit a dashboard](create-and-edit.md) | `create-and-edit.mjs` | autosave, undo, drawn charts and a second visitor need a real browser |
| [Wall screen](wall-screen.md)                     | `wall-screen.mjs`     | idle time, touch and full screen exist only in a browser              |

Not mapped yet: filters and clicks on charts, sharing and claiming, uploads, secrets, sound cues, phone layout, import
and export, use cases. Say so when a change touches them; do not count them as verified.

## Adding a feature

One Markdown file with the sections the others have (sub-features, how a user gets there, driving it, gotchas) and one
script in `scripts/`, built like the example in [SKILL.md](../SKILL.md). The IDs in the file are the IDs the script prints. Prove a new script twice: it passes on the
app, and it fails when you break the behaviour on purpose (then restore the code).
