/** Recipe and proof: ../features/live-agent-edit.md */
import { journey } from './journey.mjs';

const NOTE = 'Agent note';
/** Every personal token goes by this name in the app, whatever the token itself is called. */
const AGENT = 'Personal token (MCP)';

await journey(
  'live-agent-edit',
  async ({ url, newPage, signIn, createDashboard, connectAgent, check, shot, expectProblem }) => {
    const page = await newPage();
    await signIn(page, 'owner@example.com');
    const id = await createDashboard(page, 'Live signal', 'Verify live edit');
    await page.getByRole('button', { name: 'Done', exact: true }).click();

    const agent = await connectAgent(page);

    const note = page.getByRole('region', { name: NOTE, exact: true });
    const agentSees = async () => (await agent.call('get_dashboard', { dashboardId: id })).includes(NOTE);
    // Gone after any navigation or reload, so it proves the page was never loaded again.
    await page.evaluate(() => {
      window.__sameDocument = true;
      window.__widgets = [...document.querySelectorAll('main section')];
    });
    // A rebuilt widget looks the same but starts again: a gauge counts up from 0.
    const othersKept = () =>
      page.evaluate(() => window.__widgets.length > 0 && window.__widgets.every((w) => w.isConnected));
    // The dot next to "live" is filled only while the event stream is connected.
    await check('live-connected', 'the page is connected to live changes', () =>
      page.locator('section span.animate-pulse.bg-good').first().isVisible(),
    );
    await check(
      'live-before',
      'the widget does not exist yet, for the user or the agent',
      async () => (await note.count()) === 0 && !(await agentSees()),
    );
    await shot(page, 'before');

    await agent.call('apply_operations', {
      dashboardId: id,
      operations: [
        {
          op: 'addWidget',
          widget: {
            id: 'agent-note',
            type: 'text',
            title: NOTE,
            config: { markdown: 'Written over **MCP**.' },
          },
        },
      ],
    });
    await check(
      'live-add',
      'the widget appears in the open page',
      () => note.getByText('Written over MCP.').isVisible(),
      {
        within: 5000,
      },
    );
    await check('live-no-reload', 'the page was not reloaded', () =>
      page.evaluate(() => window.__sameDocument === true),
    );
    await check('live-others', 'the widgets that were there are not rebuilt', othersKept, { within: 0 });
    const undo = page.getByRole('button', { name: 'Undo', exact: true });
    await check('live-toast', 'a message names the agent and offers Undo', async () => {
      if ((await undo.count()) !== 1) return false;
      const text = await undo.locator('xpath=..').textContent();
      return text.includes(AGENT) && text.replace(/\s+/g, ' ');
    });
    await note.scrollIntoViewIfNeeded();
    await shot(page, 'agent-edit-arrived');

    await undo.click();
    await check('live-undo', 'Undo removes the widget from the page', async () => (await note.count()) === 0);
    await check('live-undo-others', 'Undo does not rebuild the other widgets', othersKept, { within: 0 });
    await check(
      'live-undo-saved',
      'the agent no longer finds the widget either',
      async () => !(await agentSees()),
    );
    await shot(page, 'after-undo');

    await page.getByRole('button', { name: 'Version history' }).click();
    const history = page.getByRole('dialog', { name: 'Version history' });
    await check('live-history', 'the version history credits the agent', () =>
      history.getByRole('listitem').filter({ hasText: AGENT }).first().isVisible(),
    );
    await shot(page, 'version-history');

    const stranger = await newPage();
    expectProblem(`404 (Not Found) (${url}/api/dashboards/${id})`);
    await stranger.goto(`${url}/d/${id}`);
    await check('live-private', 'a signed-out visitor cannot open the private dashboard', () =>
      stranger.getByText('Dashboard not found').isVisible(),
    );
    await agent.close();
  },
);
