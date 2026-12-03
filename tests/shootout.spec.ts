import { expect, test } from '@playwright/test';
import type { LeagueState } from '../src/domain/types';

test('doubles submission shows both names and badges and lets the partner withdraw', async ({
  page,
}) => {
  await page.goto('/shootout');
  await page.getByRole('button', { name: 'Submit time', exact: true }).click();
  await page.getByLabel('Format', { exact: true }).selectOption('doubles');
  await page.getByLabel('Doubles partner', { exact: true }).selectOption('colleague-01');
  await page.getByLabel('Stopwatch time (seconds)').fill('39.12');
  await page.getByRole('dialog').getByRole('button', { name: 'Submit time', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const row = page.locator('.shootout-table tbody tr');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('39.12s');
  await expect(row.locator('a')).toHaveCount(2);
  const profileLinks = await row
    .locator('a')
    .evaluateAll((links) => links.map((a) => a.getAttribute('href')!));
  for (const link of profileLinks) {
    await page.goto(link);
    await expect(page.locator('img[src="/badges/shootout_leader-v2.svg"]').first()).toBeVisible();
  }
  await page.goto('/display');
  await expect(page.locator('.tv-shootout tbody tr')).toHaveCount(1);
  await expect(page.locator('.tv-shootout tbody tr')).toContainText(' & ');
  await page.goto('/shootout');
  await page.getByLabel('Playing as').selectOption('colleague-01');
  await expect(page.locator('.shootout-history')).toContainText('39.12s');
  await page.getByRole('button', { name: 'Submit time', exact: true }).click();
  await page.getByLabel('Format', { exact: true }).selectOption('doubles');
  await page.getByLabel('Doubles partner', { exact: true }).selectOption('p01');
  await page.getByLabel('Stopwatch time (seconds)').fill('40.12');
  await page.getByRole('dialog').getByRole('button', { name: 'Submit time', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('39.12s');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page
    .locator('.shootout-attempt')
    .filter({ hasText: '39.12s' })
    .getByRole('button', { name: 'Withdraw', exact: true })
    .click();
  await page.getByLabel('Reason', { exact: true }).fill('Partner noticed a stopwatch error');
  await page.getByRole('button', { name: 'Yes, withdraw' }).click();
  await expect(row).toContainText('40.12s');
  await page.reload();
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('40.12s');
});

test('shootout submission, penalties, shared leader badge and withdrawal work on mobile and desktop', async ({
  page,
}, info) => {
  await page.goto('/shootout');
  await expect(page.getByRole('heading', { name: '6 Red Shootout', exact: true })).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Read the full rules and foul guide' }),
  ).toHaveAttribute('href', 'https://aebf.asn.au/6-red-rules-and-guide/');
  await page.getByRole('button', { name: 'Submit time', exact: true }).click();
  await page.getByLabel('Stopwatch time (seconds)').fill('40.71');
  await page.getByLabel('Fouls', { exact: true }).fill('1');
  await expect(page.locator('.shootout-total')).toContainText('45.71s');
  await page.getByRole('dialog').getByRole('button', { name: 'Submit time', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.shootout-table tbody tr')).toHaveCount(1);
  await expect(page.locator('.shootout-table tbody tr')).toContainText('45.71s');
  await page.getByLabel('Playing as').selectOption('colleague-01');
  await page.getByRole('button', { name: 'Submit time', exact: true }).click();
  await page.getByLabel('Stopwatch time (seconds)').fill('45.71');
  await page.getByRole('dialog').getByRole('button', { name: 'Submit time', exact: true }).click();
  await expect(page.locator('.shootout-table tbody tr td:first-child')).toHaveText(['1', '1']);
  await expect(
    page.locator('.shootout-table img[src="/badges/shootout_leader-v2.svg"]'),
  ).toHaveCount(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({
    path: `.tools/screenshots/${info.project.name}-shootout.png`,
    fullPage: true,
  });
  await page.getByRole('button', { name: 'Withdraw', exact: true }).click();
  await page.getByLabel('Reason', { exact: true }).fill('Wrong stopwatch time');
  await page.getByRole('button', { name: 'Yes, withdraw' }).click();
  await expect(page.locator('.shootout-table tbody tr')).toHaveCount(1);
  await expect(page.locator('.shootout-history')).toContainText('Withdrawn');
  await page.goto('/display');
  await expect(page.locator('.tv-shootout tbody tr')).toHaveCount(1);
  await expect(page.locator('.tv-shootout')).toContainText('45.71s');
});

test('TV contains the leaderboard, current and next booking without overflow', async ({
  page,
}, info) => {
  await page.clock.install({ time: new Date('2026-10-20T09:05:00Z') });
  await page.goto('/shootout');
  await expect(page.getByRole('heading', { name: '6 Red Shootout', exact: true })).toBeVisible();
  await page.evaluate(() => {
    const key = 'virtuoso-pool-league.v1';
    const state = JSON.parse(localStorage.getItem(key)!) as LeagueState;
    state.shootoutAttempts = state.players.slice(0, 10).map((p, i) => ({
      id: `tv-attempt-${i}`,
      playerId: p.id,
      elapsedCs: 4571 + i,
      fouls: 0,
      playedOn: '2026-10-20',
      createdAt: '2026-10-20T08:00:00Z',
      status: 'recorded',
      history: [{ action: 'submitted', actorId: p.id, at: '2026-10-20T08:00:00Z' }],
    }));
    state.shootoutAttempts[1].elapsedCs = 4571;
    localStorage.setItem(key, JSON.stringify(state));
  });
  for (const [width, height] of [
    [1920, 1080],
    [1536, 700],
    [1280, 720],
  ]) {
    await page.setViewportSize({ width, height });
    await page.goto('/display');
    await expect(page.locator('.tv-shootout tbody tr')).toHaveCount(height < 850 ? 3 : 5);
    await expect(page.locator('.tv-countdown')).toBeVisible();
    await expect(page.locator('.tv-next')).toContainText('Next on the table');
    expect(
      await page
        .locator('.tv-grid > *')
        .evaluateAll((cards) =>
          cards
            .filter((c) => c.scrollHeight > c.clientHeight + 1)
            .map((c) => ({ name: c.className, height: c.clientHeight, scroll: c.scrollHeight })),
        ),
    ).toEqual([]);
    expect(
      await page.locator('.tv-table').evaluate((card) => {
        const b = card.getBoundingClientRect();
        return [...card.querySelectorAll('h1,h2,h3,p,strong,small,.tv-current-foot')].every(
          (c) =>
            c.getBoundingClientRect().bottom <= b.bottom &&
            c.getBoundingClientRect().right <= b.right,
        );
      }),
    ).toBe(true);
    await page.screenshot({
      path: `.tools/screenshots/${info.project.name}-shootout-tv-${width}.png`,
    });
  }
  const seen = new Set(
    await page
      .locator('.tv-shootout tbody tr')
      .evaluateAll((rows) => rows.map((r) => r.textContent)),
  );
  for (let i = 0; i < 8; i++) {
    await page.clock.runFor(10000);
    for (const row of await page.locator('.tv-shootout tbody tr').allTextContents()) seen.add(row);
  }
  expect(seen.size).toBe(10);
});
