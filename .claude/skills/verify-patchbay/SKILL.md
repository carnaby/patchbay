---

name: verify-patchbay
description: Use when a change to Patchbay has to be proven in the running app and not only by unit tests, such as the editor, autosave, live updates, MCP edits arriving in the browser or presentation mode, or when someone asks to run Patchbay, try a feature as a user, or take screenshots as proof.
---

# Verify Patchbay

Starts a disposable Patchbay, drives a feature in Chrome the way a user does, keeps the proof and cleans up. Commands
run from the repository root.

Needs Node 24, installed dependencies (`pnpm install --frozen-lockfile`) and Google Chrome.

## 1. Launch

```bash
node .claude/skills/verify-patchbay/scripts/run.mjs up
```

It prints the **run folder**, the URL and the evidence folder once the app is usable, normally within 15 seconds. Use
that run folder wherever a command below says `<run>`.

Each run has its own build, port, data folder and server, so several runs and `pnpm dev` can work side by side. The
server listens on 127.0.0.1 only, serves synthetic data (`OFFLINE=1`), accepts any email at sign-in and ignores `.env`
and the settings of your shell. It stops by itself after two hours.

Run folders are created in `patchbay-verify` in the system's temporary folder. Set `PATCHBAY_VERIFY_DIR` to keep them
elsewhere, outside the repository. The first run also downloads `playwright-core` there; the repository's
dependencies do not change.

## 2. Doctor

```bash
node .claude/skills/verify-patchbay/scripts/run.mjs doctor <run>
```

Read-only. Run it whenever something looks off. The feature scripts run it first and refuse an instance that fails.

| It says                               | Do                                                          |
| ------------------------------------- | ----------------------------------------------------------- |
| `FAIL sources unchanged since launch` | The app was edited after launch. Clean up and launch again. |
| `FAIL server answers`                 | Read `<run>/work/server.log`, clean up and launch again.    |
| `FAIL same repository`                | Use the scripts of the checkout that started the run.       |

## 3. Drive

Pick the feature in [features/README.md](features/README.md), read its file, then run its script:

```bash
node .claude/skills/verify-patchbay/scripts/live-agent-edit.mjs <run>
node .claude/skills/verify-patchbay/scripts/create-and-edit.mjs <run>
node .claude/skills/verify-patchbay/scripts/wall-screen.mjs <run>
```

The scripts are independent: run them at the same time against one run. Each takes up to a minute, prints one line per
check and exits 1 if any check fails.

For anything they do not cover, write your own script and save it as `<run>/evidence/<name>/<name>.mjs`, where it
survives cleanup as part of the proof. This one is complete:

```js
// On Windows the path after file:/// starts with the drive: file:///C:/...
import { journey } from 'file:///<repository>/.claude/skills/verify-patchbay/scripts/journey.mjs';

await journey('kpi-stays', async ({ newPage, signIn, createDashboard, connectAgent, check, shot }) => {
  const page = await newPage();
  await signIn(page, 'owner@example.com');
  const dashboardId = await createDashboard(page, 'Live signal', 'KPI stays');
  const agent = await connectAgent(page);
  const widget = { id: 'note', type: 'text', title: 'Note', config: { markdown: 'Hello' } };
  await agent.call('apply_operations', { dashboardId, operations: [{ op: 'addWidget', widget }] });
  await check('note', 'the note arrives', () => page.getByRole('region', { name: 'Note' }).isVisible());
  await check('kpi', 'the KPI is still there', () =>
    page.getByRole('region', { name: 'Alpha now' }).isVisible(),
  );
  await shot(page, 'both');
  await agent.close();
});
```

Run it with `<run>` as its argument. Useful to know:

- The header of `scripts/journey.mjs` lists every helper. `page` is a Playwright page.
- Every widget is a region named by its title. Find elements by role and visible name.
- The operations an agent may send are described by the MCP tool `get_reference`, and in
  `packages/core/src/ops.ts`.
- For a flicker or an animation, `shot()` is too slow. Take `page.screenshot({ path, clip })` in a loop and save the
  frames under `dir`.

When a check fails, look at the screenshots first, then decide: a fault in the app is reported, not worked around. Do
not loosen a check to make it pass.

## 4. Evidence

Everything lands in `<run>/evidence/<feature>/`: numbered screenshots (`01-before.png`), an accessibility snapshot (`.aria.yml`) next to
each, and `report.json` with every check, browser errors, the commit and whether the app had local changes.

Before you claim that a feature works:

- open the screenshots and look at them; a passing script can still show a broken page,
- have the action and the state after it, not only the last screen,
- confirm a change from a second view: a reload, another visitor, or the agent over MCP,
- say which checks ran and which ways into the feature you did not try.

## 5. Clean up

```bash
node .claude/skills/verify-patchbay/scripts/run.mjs down <run>
```

Always, also after a failure. It stops the server this run started, deletes all of `<run>/work/` (data, build,
logs) and keeps `<run>/evidence/` with the server log added. It never stops a process by name or port. If it reports that something
still answers on the port, find out what that is instead of killing it.

Report the evidence folder's full path. It is in a temporary folder unless `PATCHBAY_VERIFY_DIR` says otherwise, so
copy out what has to last.

## Limits

Synthetic data and one desktop browser: this does not prove real connectors, Google sign-in, OAuth for agents, Safari,
Firefox, a real TV or phone, or the Docker image.
