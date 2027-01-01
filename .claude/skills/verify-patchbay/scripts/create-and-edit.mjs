/** Recipe and proof: ../features/create-and-edit.md */
import { journey } from './journey.mjs';

const RENAMED = 'Renamed by verification';

/** Charts that have really drawn something: a canvas with at least two different opaque colours. */
const paintedCharts = (page) =>
  page.locator('main canvas').evaluateAll(
    (canvases) =>
      canvases.filter((c) => {
        const { data } = c.getContext('2d').getImageData(0, 0, c.width, c.height);
        const colours = new Set();
        for (let i = 0; i < data.length; i += 4)
          if (data[i + 3] === 255) colours.add(data.slice(i, i + 3).join());
        return colours.size >= 2;
      }).length,
  );

await journey('create-and-edit', async ({ url, newPage, check, shot }) => {
  const page = await newPage();
  await page.goto(url);
  await page.getByRole('link', { name: 'Build a dashboard, no sign-up' }).first().click();
  await page.waitForURL('**/new');
  await shot(page, 'templates');
  await page.getByRole('region', { name: 'Templates' }).getByRole('button', { name: 'Sales' }).click();
  await page.getByLabel('Title (optional)').fill('Verify editing');
  await page.getByRole('button', { name: 'Create dashboard' }).click();
  await page.waitForURL('**/d/*');
  const address = new URL(page.url()).origin + new URL(page.url()).pathname;
  await check(
    'create-template',
    'the dashboard opens in edit mode with its title',
    async () =>
      (await page.getByRole('button', { name: 'Done', exact: true }).isVisible()) &&
      (await page.getByRole('heading', { level: 1 }).textContent()).includes('Verify editing'),
  );
  // The Sales template has two charts.
  const chartsDrawn = async () => (await paintedCharts(page)) === 2;
  await check('create-charts', 'both charts have drawn data', chartsDrawn);
  await shot(page, 'created');

  const firstWidget = page.locator('main section').first();
  const original = await firstWidget.getAttribute('aria-label');
  const named = (name) => page.locator('main').getByRole('region', { name, exact: true });
  await named(original).getByRole('button', { name: 'Edit widget' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit widget' });
  await editor.getByLabel('Title', { exact: true }).fill(RENAMED);
  await shot(page, 'renaming');
  await editor.getByRole('button', { name: 'Close', exact: true }).click();
  const saved = () => page.getByText(/^Saved /).isVisible();
  await check('edit-rename', 'the widget shows its new name', () => named(RENAMED).isVisible());
  await check('edit-autosave', 'the change saves itself', saved);

  await page.keyboard.press('Control+z');
  await check('edit-undo', 'Ctrl+Z brings the old name back', () => named(original).isVisible());
  await page.keyboard.press('Control+Shift+z');
  await check('edit-redo', 'Ctrl+Shift+Z applies the new name again', () => named(RENAMED).isVisible());
  await check('edit-redo-saved', 'the redone change is saved', saved);

  await page.goto(address);
  await check('edit-persisted', 'the new name survives a reload', () => named(RENAMED).isVisible());
  await shot(page, 'reloaded');

  const visitor = await newPage();
  await visitor.goto(address);
  await check(
    'create-visitor',
    'another visitor sees the dashboard but cannot edit it',
    async () =>
      (await visitor.getByRole('region', { name: RENAMED, exact: true }).isVisible()) &&
      (await visitor.getByRole('button', { name: 'Edit', exact: true }).count()) === 0,
  );
  await shot(visitor, 'another-visitor');

  await page.getByRole('button', { name: 'Version history' }).click();
  const history = page.getByRole('dialog', { name: 'Version history' });
  await history.getByRole('button', { name: 'Restore' }).last().waitFor();
  await shot(page, 'version-history');
  await history.getByRole('button', { name: 'Restore' }).last().click();
  await history.getByRole('button', { name: 'Close', exact: true }).click();
  await check('edit-restore', 'restoring the first version brings the old name back', () =>
    named(original).isVisible(),
  );
  await check('edit-restore-live', 'the other visitor sees the restored version without a reload', () =>
    visitor.getByRole('region', { name: original, exact: true }).isVisible(),
  );
  await page.goto(address);
  await check('edit-restore-persisted', 'the restored version survives a reload', () =>
    named(original).isVisible(),
  );
  await check('edit-restore-charts', 'both charts have drawn data again', chartsDrawn);
  await shot(page, 'restored');
});
