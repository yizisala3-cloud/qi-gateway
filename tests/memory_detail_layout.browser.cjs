// Responsive acceptance against real admin assets and synthetic local data only.
const { chromium } = require('C:/Users/Administrator/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { once } = require('node:events');
const { server } = require('../tools/preview_memory.cjs');
const output = path.resolve(__dirname, 'memory-detail-20261028');
const sizes = [[1920, 1080], [1440, 900], [1280, 720], [1101, 600],
  [1024, 768], [820, 1180], [768, 1024], [600, 600],
  [480, 800], [390, 844], [375, 667], [320, 568]];

async function geometry(page, name) {
  const layout = await page.evaluate(() => {
    const panel = document.querySelector('.memory-browser .detail-panel');
    const rect = el => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    };
    return { panel: rect(panel), head: rect(panel.querySelector('.detail-head')),
      body: rect(panel.querySelector('.detail-body')), foot: rect(panel.querySelector('.detail-foot')),
      overflow: document.documentElement.scrollWidth > innerWidth + 1,
      innerOverflow: [...panel.querySelectorAll('.detail-head, .detail-body, .detail-foot')]
        .some(el => el.scrollWidth > el.clientWidth + 1),
      viewport: { width: innerWidth, height: innerHeight } };
  });
  const { panel, head, body, foot, viewport } = layout;
  assert.ok(panel.x >= -1 && panel.y >= -1, `${name}: panel outside upper/left edge ${JSON.stringify(layout)}`);
  assert.ok(panel.right <= viewport.width + 1 && panel.bottom <= viewport.height + 1,
    `${name}: panel outside viewport ${JSON.stringify(layout)}`);
  assert.ok(body.y >= head.bottom - 1 && body.bottom <= foot.y + 1,
    `${name}: body overlaps fixed heading or actions`);
  assert.ok(foot.bottom <= panel.bottom + 1 && foot.height > 20, `${name}: missing/clipped footer`);
  assert.equal(layout.overflow || layout.innerOverflow, false, `${name}: horizontal overflow`);
  return layout;
}

(async () => {
  let browser;
  const results = [], errors = [];
  try {
    await fs.mkdir(output, { recursive: true });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}/admin/`;
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    async function open(width, height, theme = 'day', route = '#/memories?memory=501', motion = 'reduce', touch = false) {
      const context = await browser.newContext({ viewport: { width, height },
        timezoneId: 'America/Los_Angeles', reducedMotion: motion, ...(touch ? { hasTouch: true, isMobile: true } : {}) });
      const page = await context.newPage();
      page.on('pageerror', error => errors.push({ width, height, route, message: error.message }));
      await page.addInitScript(theme => localStorage.setItem('qi-theme', theme), theme);
      await page.goto(base + route);
      await page.locator('.detail-title').filter({ hasText: '#501' }).waitFor();
      await page.waitForTimeout(300);
      return { page, context };
    }

    if (process.env.MEMORY_MOTION_ONLY !== '1') {
      for (const theme of ['day', 'night']) {
        for (const [width, height] of theme === 'day' ? sizes : [[1440, 900], [1024, 768], [320, 568]]) {
          const { page, context } = await open(width, height, theme);
          const name = `${width}x${height}-${theme}`;
          const layout = await geometry(page, name);
          assert.equal(await page.locator('.memory-content').count(), 2);
          assert.doesNotMatch(await page.locator('.detail-body').innerText(), /连续感 ID|主题键|创建时间|连续感类型/);
          assert.equal(await page.locator('.memory-more').getAttribute('open'), null);
          const colors = await page.locator('.detail-badges .tag:not(.tag-green), .memory-content-tags .tag').evaluateAll(
            tags => tags.map(el => [getComputedStyle(el).color, getComputedStyle(el).backgroundColor].join('|')));
          assert.ok(new Set(colors).size >= 2 && new Set(colors).size <= 3, `${name}: expected restrained gold/green accents`);
          const metrics = await page.locator('.detail-badges .tag-muted').evaluateAll(
            tags => tags.map(el => [getComputedStyle(el).color, getComputedStyle(el).backgroundColor].join('|')));
          assert.equal(new Set(metrics).size, 1, `${name}: heat and importance must share a neutral palette`);
          if (width > 1100) {
            await page.locator('.memory-browser > .page-main').evaluate(el => { el.scrollTop = el.scrollHeight; });
            const after = await geometry(page, name + '-list-scrolled');
            assert.ok(Math.abs(after.panel.y - layout.panel.y) < 1, `${name}: list scrolling moves detail`);
            await page.locator('.memory-browser > .page-main').evaluate(el => { el.scrollTop = 0; });
          } else if (width > 480) {
            assert.ok(Math.abs((layout.panel.x + layout.panel.right) / 2 - width / 2) < 1, `${name}: dialog off center`);
            assert.ok(Math.abs((layout.panel.y + layout.panel.bottom) / 2 - height / 2) < 1, `${name}: dialog not vertically centered`);
          } else assert.ok(Math.abs(layout.panel.bottom - height) < 1, `${name}: sheet not bottom aligned`);
          await page.screenshot({ path: path.join(output, name + '.png') });
          await page.locator('.memory-more > summary').click();
          await page.waitForTimeout(100);
          assert.equal(await page.locator('.memory-more').getAttribute('open'), '');
          await geometry(page, name + '-expanded');
          if (width <= 1100) {
            await page.locator('.memory-more > summary').focus();
            await page.keyboard.press('Tab');
            await page.keyboard.press('Shift+Tab');
            assert.equal(await page.evaluate(() => document.activeElement.matches('.memory-more > summary')), true);
            await page.keyboard.press('Enter');
            assert.equal(await page.locator('.memory-more').getAttribute('open'), null);
            await page.keyboard.press('Escape');
            await page.waitForTimeout(100);
            assert.equal(await page.locator('.memory-browser.detail-open').count(), 0);
          }
          results.push({ name, panel: layout.panel, passed: true });
          await context.close();
        }
      }

      // Actual scrolling must preserve sheet height; fixed timestamps test Shanghai day precision.
      for (const [width, height] of [[1280, 720], [1024, 768], [390, 844], [320, 568]]) {
        const { page, context } = await open(width, height);
        await page.route('**/admin/api/data/memories?*', async route => {
          const url = new URL(route.request().url());
          if (url.searchParams.get('limit') !== '1') return route.continue();
          const response = await route.fetch();
          const payload = await response.json();
          payload.data = payload.data.map(row => ({ ...row,
            title: '长标题：从整理旧照片聊到旅行安排，再慢慢记下那些值得保存的日常片段与未完成的计划',
            content: '<img src=x onerror="window.__memory_xss=true">\n' + '值得慢慢读完的一段记忆。'.repeat(185) + '\n长文末尾可达',
            memory_time: '2026-10-27T16:30:00Z', time_precision: 'day',
            tags: ['很长的普通标签'.repeat(8), '完整标签二', '完整标签三', '完整标签四'],
            evidence_start_time: '2026-10-27T16:00:00Z', evidence_end_time: '2026-10-27T17:00:00Z' }));
          await route.fulfill({ response, json: payload });
        });
        await page.reload();
        await page.getByText('长文末尾可达', { exact: false }).first().waitFor();
        await page.waitForTimeout(150);
        const name = `${width}x${height}-long`;
        const before = await geometry(page, name);
        assert.equal(await page.locator('.memory-time-card').first().locator('strong').innerText(), '2026/10/28');
        assert.equal(await page.locator('.memory-content img').count(), 0);
        assert.equal(await page.evaluate(() => window.__memory_xss), undefined);
        assert.equal(await page.locator('.memory-content-tags .tag').count(), 4);
        const body = page.locator('.detail-body');
        await body.evaluate(el => { el.scrollTop = el.scrollHeight; });
        await page.waitForTimeout(150);
        assert.ok(await body.evaluate(el => el.scrollTop > 0 && el.scrollHeight > el.clientHeight));
        await page.locator('.memory-more > summary').click();
        await body.evaluate(el => { el.scrollTop = el.scrollHeight; });
        await page.waitForTimeout(150);
        const after = await geometry(page, name + '-bottom');
        assert.ok(Math.abs(after.panel.height - before.panel.height) < 1, `${name}: scrolling shrank panel`);
        await page.screenshot({ path: path.join(output, name + '.png') });
        results.push({ name, passed: true });
        await context.close();
      }

      // Existing request forms and shared profile browser still fit each form factor.
      for (const [width, height] of [[1440, 900], [1024, 768], [390, 844]]) {
        const { page, context } = await open(width, height);
        await page.goto(base + '#/memories?view=requests&request=801');
        await page.locator('[data-act="req-approve"]').waitFor();
        await page.waitForTimeout(200);
        await geometry(page, `${width}-request`);
        await page.locator('[data-act="req-approve"]').click();
        await page.locator('#rv-content').waitFor();
        await geometry(page, `${width}-request-form`);
        await page.goto(base + '#/persona?tab=profile');
        await page.locator('[data-act="open-mem"]').first().click();
        await page.locator('.memory-content').first().waitFor();
        await page.waitForTimeout(200);
        await geometry(page, `${width}-profile`);
        results.push({ name: `${width}-request-and-profile`, passed: true });
        await context.close();
      }
      const responsive = await open(1024, 768);
      const centered = await geometry(responsive.page, 'tablet-before-drag');
      const title = await responsive.page.locator('.detail-title').boundingBox();
      await responsive.page.mouse.move(title.x + 30, title.y + 8);
      await responsive.page.mouse.down();
      await responsive.page.mouse.move(title.x + 100, title.y + 48, { steps: 8 });
      await responsive.page.mouse.up();
      const moved = await geometry(responsive.page, 'tablet-after-drag');
      assert.ok(moved.panel.x > centered.panel.x + 40 && moved.panel.y > centered.panel.y + 20);
      for (const [width, height] of [[390, 844], [1440, 900], [1024, 768]]) {
        await responsive.page.setViewportSize({ width, height });
        await responsive.page.waitForTimeout(100);
        await geometry(responsive.page, `resize-${width}`);
      }
      await responsive.page.setViewportSize({ width: 390, height: 844 });
      await responsive.page.waitForTimeout(100);
      const handle = await responsive.page.locator('.detail-sheet-handle').boundingBox();
      await responsive.page.mouse.move(handle.x + handle.width / 2, handle.y + 12);
      await responsive.page.mouse.down();
      await responsive.page.mouse.move(handle.x + handle.width / 2, 835, { steps: 12 });
      await responsive.page.mouse.up();
      await responsive.page.waitForTimeout(100);
      assert.equal(await responsive.page.locator('.memory-browser.detail-open').count(), 0);
      results.push({ name: 'tablet-drag-resize-and-phone-dismiss', passed: true });
      await responsive.context.close();

      for (const [width, height] of [[1440, 900], [1024, 768], [390, 844]]) {
        const { page, context } = await open(width, height);
        await page.goto(base + '#/planning');
        await page.locator('[data-occ="1001"]').first().click();
        await page.locator('.detail-title').filter({ hasText: '整理网关前端改版思路' }).waitFor();
        await page.waitForTimeout(200);
        const planning = await page.locator('#planning-layout .detail-panel').boundingBox();
        assert.ok(planning.x >= -1 && planning.y >= -1 && planning.y + planning.height <= height + 1);
        assert.equal(await page.locator('.memory-browser').count(), 0);
        results.push({ name: `${width}-planning-regression`, passed: true });
        await context.close();
      }
    }
    for (const [width, height, motion] of [[1440, 900, 'no-preference'], [1024, 768, 'no-preference'],
      [390, 844, 'no-preference'], [390, 844, 'reduce']]) {
      const { page, context } = await open(width, height, 'day', '#/memories?memory=501', motion, width <= 480);
      if (width <= 1100) await page.keyboard.press('Escape');
      const card = page.locator('[data-act="open-mem"][data-id="502"]');
      if (width > 1100) {
        const before = await card.boundingBox();
        await card.hover();
        await page.waitForTimeout(230);
        const hovered = await card.boundingBox();
        assert.ok(hovered.y < before.y - 1, 'pointer hover should lift card');
      }
      if (width <= 480) await card.tap();
      else await card.click();
      await page.locator('.detail-title').filter({ hasText: '#502' }).waitFor();
      const animations = await page.locator('.detail-panel').evaluate(async panel => {
        const effects = panel.getAnimations({ subtree: true }).filter(animation => animation.playState === 'running');
        const finite = effects.every(animation => animation.effect.getComputedTiming().endTime < 1000);
        await Promise.all(effects.map(animation => animation.finished));
        return { count: effects.length, finite };
      });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(animations.finite, true);
      assert.equal(animations.count > 0, motion === 'no-preference', `${width}: motion preference ignored`);
      const beforeExpand = await geometry(page, `${width}-${motion}-settled`);
      await page.locator('.memory-more > summary').click();
      await page.locator('.memory-more-body').evaluate(async body => {
        await Promise.all(body.getAnimations().map(animation => animation.finished));
      });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const expanded = await geometry(page, `${width}-${motion}-more`);
      if (width <= 480) {
        const body = page.locator('.detail-body');
        await body.evaluate(el => { el.scrollTop = el.scrollHeight; });
        await page.waitForTimeout(100);
        const scrolled = await geometry(page, `${width}-${motion}-scrolled`);
        assert.ok(Math.abs(scrolled.panel.height - expanded.panel.height) < 1,
          JSON.stringify({ width, motion, beforeExpand, expanded, scrolled }));
      }
      assert.ok(expanded.panel.height >= beforeExpand.panel.height - 1);
      results.push({ name: `${width}-${motion}-motion`, passed: true });
      await context.close();
    }
    assert.deepEqual(errors, []);
    const resultFile = process.env.MEMORY_MOTION_ONLY === '1' ? 'motion-results.json' : 'results.json';
    await fs.writeFile(path.join(output, resultFile), JSON.stringify({ results, errors }, null, 2));
    process.stdout.write(JSON.stringify({ passed: results.length, errors, output }) + '\n');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => {
  process.stderr.write(JSON.stringify({ level: 'error', operation: 'memory_detail_layout_test', stack: error.stack }) + '\n');
  process.exitCode = 1;
});
