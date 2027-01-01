/** Recipe and proof: ../features/wall-screen.md */
import { journey } from './journey.mjs';

const SCREEN = { viewport: { width: 1920, height: 1080 }, hasTouch: true };

await journey('wall-screen', async ({ url, newPage, signIn, createDashboard, check, shot }) => {
  const page = await newPage(SCREEN);
  await signIn(page, 'wall@example.com');
  const id = await createDashboard(page, 'Live signal', 'Verify wall screen');
  await page.getByRole('button', { name: 'Done', exact: true }).click();

  const exit = (p) => p.getByRole('button', { name: 'Exit', exact: true });
  const barOpacity = (p) => exit(p).evaluate((e) => getComputedStyle(e.parentElement).opacity);
  const presenting = (p) => new URL(p.url()).searchParams.get('present') === '1';
  const number = (p) => p.getByRole('region', { name: 'Alpha now' }).textContent();

  await page.getByRole('button', { name: 'Present on a screen (F)' }).click();
  await check(
    'wall-start',
    'the toolbar is gone and the address says present=1',
    async () => presenting(page) && !(await page.getByRole('button', { name: 'Share' }).isVisible()),
  );
  await check(
    'wall-bar-hides',
    'the bar fades out when nobody touches the screen',
    async () => (await barOpacity(page)) === '0',
  );
  const before = await number(page);
  await shot(page, 'unattended');
  await check(
    'wall-live',
    'numbers keep changing with no input',
    async () => (await number(page)) !== before,
  );
  await shot(page, 'unattended-later');

  // A finger rests on the glass for a moment, and the bar wakes meanwhile: an instant tap, or a locator's tap that
  // waits for the button, passes even when the waking tap would press Exit.
  const touch = await page.context().newCDPSession(page);
  const tap = async (x, y) => {
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await page.waitForTimeout(80);
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  const box = await exit(page).boundingBox();
  const spot = [box.x + box.width / 2, box.y + box.height / 2];
  await tap(...spot);
  await check(
    'wall-wake',
    'a tap on the hidden Exit button only shows the bar',
    async () => (await barOpacity(page)) === '1',
  );
  await page.waitForTimeout(600);
  await check('wall-stray-tap', 'that tap did not end the presentation', () => presenting(page), {
    within: 0,
  });
  await shot(page, 'bar-awake');
  await tap(...spot);
  await check(
    'wall-exit',
    'a second tap on the visible Exit button ends it',
    async () => !presenting(page) && (await page.getByRole('button', { name: 'Share' }).isVisible()),
  );
  await shot(page, 'exited');

  // A TV opens the link with nobody there to click.
  const tv = await page.context().newPage();
  await tv.goto(`${url}/d/${id}?present=1`);
  await check(
    'wall-link',
    'the present=1 link opens straight into the presentation',
    async () => presenting(tv) && (await exit(tv).count()) === 1 && (await number(tv)).length > 0,
  );
  await tv.getByRole('region', { name: 'Signal', exact: true }).hover();
  await tv
    .getByRole('region', { name: 'Signal', exact: true })
    .getByRole('button', { name: 'Maximise' })
    .click();
  const overlay = tv.getByRole('dialog', { name: 'Signal' });
  await check('wall-maximise', 'one widget can be maximised', () => overlay.isVisible());
  await shot(tv, 'maximised');
  await check(
    'wall-unattended-close',
    'left alone, the maximised widget closes by itself',
    async () => (await overlay.count()) === 0,
    { within: 40_000 },
  );
  await check('wall-still-presenting', 'the presentation goes on afterwards', () => presenting(tv), {
    within: 0,
  });
  await shot(tv, 'back-to-the-board');
});
