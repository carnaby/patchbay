/**
 * The frame every feature script runs in: refuses an unhealthy instance, starts Chrome, records each check, and always
 * closes Chrome. `journey(name, body)` calls `body` with:
 *
 * - `url`, `run`, `dir`: the app's address, the run folder, this script's evidence folder
 * - `newPage(options?)`: a page in its own browser profile; `page.context().newPage()` shares the sign-in
 * - `signIn(page, email)`: any email works
 * - `createDashboard(page, template, title)`: returns its ID and leaves the page in edit mode ("Done" ends it)
 * - `connectAgent(page)`: an MCP client acting for the user signed in on that page: `call(tool, args)`, `close()`
 * - `check(id, what, probe, { within }?)`: repeats `probe` until it returns something truthy, 15 s by default
 * - `shot(page, label)`: screenshot of the viewport and accessibility snapshot, after loading spinners are gone
 * - `expectProblem(text)`: allows a browser error the script causes on purpose
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect, loadPlaywright, REPO } from './run.mjs';

const PATIENCE_MS = 15_000;

export async function journey(name, body) {
  if (!process.argv[2]) {
    console.error(`Usage: node ${process.argv[1]} <run folder printed by "run.mjs up">`);
    process.exit(2);
  }
  const run = resolve(process.argv[2]);
  const health = await inspect(run);
  if (!health.ok) {
    const failed = health.checks.filter((c) => !c.ok).map((c) => `${c.name} (${c.detail})`);
    console.error(`Not driving this instance: ${failed.join(', ')}`);
    process.exit(1);
  }
  const { url, source } = health.info;
  const dir = join(run, 'evidence', name);
  mkdirSync(dir, { recursive: true });

  const started = Date.now();
  const results = [];
  const problems = [];
  const expected = [];
  /** Allows one browser error the journey causes on purpose, such as the 404 of a page that must stay closed. */
  const expectProblem = (text) => expected.push(text);
  const contexts = [];
  let shots = 0;
  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch(
    process.env.PATCHBAY_VERIFY_CHROME
      ? { executablePath: process.env.PATCHBAY_VERIFY_CHROME }
      : { channel: 'chrome' },
  );

  /** A page in its own browser profile. Pages that share a sign-in: `page.context().newPage()`. */
  const newPage = async (options = {}) => {
    const context = await browser.newContext({
      viewport: { width: 1400, height: 1000 },
      colorScheme: 'light',
      ...options,
    });
    context.setDefaultTimeout(PATIENCE_MS);
    contexts.push(context);
    context.on('page', (page) => {
      page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
      page.on('console', (m) => {
        if (m.type() === 'error') problems.push(`console error: ${m.text()} (${m.location().url})`);
      });
    });
    return context.newPage();
  };

  /** Passes when `probe` returns something truthy in time; keeps asking, so nothing needs a fixed wait. */
  const check = async (id, what, probe, { within = PATIENCE_MS } = {}) => {
    const from = Date.now();
    let value;
    let error;
    do {
      try {
        value = await probe();
        error = undefined;
      } catch (e) {
        error = e instanceof Error ? e.message.split('\n')[0] : String(e);
      }
      if (value && !error) break;
      await new Promise((r) => setTimeout(r, 100));
    } while (Date.now() - from < within);
    const ok = Boolean(value) && !error;
    const detail = error ?? (typeof value === 'string' || typeof value === 'number' ? String(value) : '');
    results.push({ id, what, ok, detail, ms: Date.now() - from });
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${id}: ${what}${detail ? ` [${detail}]` : ''}`);
    return ok;
  };

  /** What the user sees, as a picture and as the text an accessibility tree carries. */
  const shot = async (page, label) => {
    // A picture of spinners proves nothing. If they never go, the picture still shows that.
    const loading = page.locator('main .animate-spin');
    for (let i = 0; i < 50 && (await loading.count()) > 0; i++) await page.waitForTimeout(100);
    const file = join(dir, `${String(++shots).padStart(2, '0')}-${label}`);
    await page.screenshot({ path: `${file}.png` });
    writeFileSync(`${file}.aria.yml`, await page.locator('body').ariaSnapshot());
  };

  const signIn = async (page, email) => {
    await page.goto(`${url}/login`);
    await page.getByLabel('Email').fill(email);
    await page.getByRole('button', { name: 'Sign in as this email' }).click();
    await page.waitForURL('**/me');
  };

  /** Through the New dashboard page, as a user does. Returns the dashboard's ID; the page is in edit mode. */
  const createDashboard = async (page, template, title) => {
    await page.goto(`${url}/new`);
    await page.getByRole('region', { name: 'Templates' }).getByRole('button', { name: template }).click();
    await page.getByLabel('Title (optional)').fill(title);
    await page.getByRole('button', { name: 'Create dashboard' }).click();
    await page.waitForURL('**/d/*');
    await page.getByRole('button', { name: 'Done', exact: true }).waitFor();
    return new URL(page.url()).pathname.split('/').pop();
  };

  const unexpected = () => problems.filter((p) => !expected.some((text) => p.includes(text)));
  /** The token is made in Settings, as a user does it, and never written to the evidence. */
  const connectAgent = async (page) => {
    const settings = await page.context().newPage();
    await settings.goto(`${url}/settings`);
    await settings.getByLabel('Name', { exact: true }).fill('Verify agent');
    await settings.getByRole('button', { name: 'Create token' }).click();
    const dialog = settings.getByRole('dialog', { name: 'Copy your token now' });
    const token = await dialog.locator('code').first().textContent();
    await settings.close();
    return openMcp(url, token);
  };

  let crash;
  try {
    await body({ url, run, dir, newPage, signIn, createDashboard, connectAgent, check, shot, expectProblem });
  } catch (e) {
    crash = e instanceof Error ? (e.stack ?? e.message) : String(e);
    console.error(`FAIL the journey stopped: ${crash}`);
    for (const page of contexts.flatMap((c) => c.pages()))
      await shot(page, 'where-it-stopped').catch(() => {});
  } finally {
    await browser.close();
  }
  if (!crash)
    await check('no-errors', 'no errors in the browser console', () => unexpected().length === 0, {
      within: 0,
    });
  const ok = !crash && results.every((r) => r.ok);
  writeFileSync(
    join(dir, 'report.json'),
    JSON.stringify(
      { name, ok, url, source, seconds: (Date.now() - started) / 1000, results, problems, crash },
      null,
      2,
    ),
  );
  for (const p of unexpected()) console.log(`     ${p}`);
  console.log(`${ok ? 'PASSED' : 'FAILED'} ${name}: ${join(dir, 'report.json')}`);
  process.exitCode = ok ? 0 : 1;
}

/** The official MCP client, the one the server tests use. */
async function openMcp(url, token) {
  const require = createRequire(join(REPO, 'apps/server/package.json'));
  const entry = pathToFileURL(require.resolve('@modelcontextprotocol/client')).href;
  const module = await import(entry);
  const { Client, StreamableHTTPClientTransport } = module.Client ? module : module.default;
  const client = new Client({ name: 'verify-patchbay', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return {
    close: () => client.close(),
    async call(name, args) {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content ?? []).map((c) => c.text ?? '').join('\n');
      if (result.isError) throw new Error(`${name}: ${text.slice(0, 500)}`);
      return text;
    },
  };
}
