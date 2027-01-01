# Create and edit a dashboard

Anyone can build a dashboard from a template without an account, change it, and rely on it being saved, undoable and
restorable.

## Sub-features

- `create-template` a template opens as a new dashboard in edit mode, with the chosen title.
- `create-charts` its charts draw data.
- `create-visitor` another visitor can see it but not edit it.
- `edit-rename`, `edit-autosave`, `edit-persisted` a change saves itself and survives a reload.
- `edit-undo`, `edit-redo`, `edit-redo-saved` the keyboard shortcuts work and the result is saved.
- `edit-restore`, `edit-restore-live`, `edit-restore-persisted`, `edit-restore-charts` an older version comes back,
  also for a visitor who has the page open.

## How to get to it (user's view)

- Landing page → **Build a dashboard, no sign-up**. The script does this.
- `/new` directly, or **New dashboard** when signed in. Not driven.
- Import of an exported file on the same page. Not driven.

## Driving it

`node .claude/skills/verify-patchbay/scripts/create-and-edit.mjs <run>`

1. From the landing page to the templates; picks **Sales**, types a title, creates the dashboard.
2. Checks that both chart canvases contain at least two colours, so an empty canvas fails.
3. Renames the first widget in its editor and waits for the "Saved" status.
4. Ctrl+Z, then Ctrl+Shift+Z, then a reload.
5. Opens the same address in a second browser profile.
6. Restores the oldest version from the version history and reloads again.

**Proof:** `04-reloaded.png` shows the new name after a reload, `05-another-visitor.png` has no Edit button, and
`07-restored.png` shows the original name with drawn charts.

## Gotchas

- Only the browser that created an anonymous dashboard can edit it: the key is in that browser's storage.
- Saving waits 600 ms after the last change. Wait for the status "Saved", not for a fixed time.
- Ctrl+Z inside a text field undoes typing, not the change. Close the editor first.
- The server allows about 20 new dashboards in a row from one address, then answers 429. Launch a new run.
