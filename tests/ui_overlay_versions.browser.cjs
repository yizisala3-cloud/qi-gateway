// Real browser; synthetic local preview only. Two ui.js URLs share one document.
const { chromium } = require('playwright');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const base = process.argv[2] || 'http://127.0.0.1:8829';
const out = path.resolve(process.argv[3] || 'codex/临时验证/模型配置下拉修复-20261026/versions-after');
(async () => {
  await fs.mkdir(out, { recursive: true });
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const checks = [], errors = [];
  try {
    const context = await browser.newContext();
    await context.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
    await context.addInitScript(() => localStorage.setItem('qi-token', 'local-model-preview'));
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base + '/admin/index.html#/config?tab=api');
    await page.locator('[data-model-purpose="qq"]').waitFor();
    await page.evaluate(async () => {
      const { modal } = await import('/admin/js/ui.js?v=independent-dynamic-module');
      window.crossVersionDialog = modal({ title: '用途配置', body: '<label>供应商<select aria-label="版本测试供应商"><option>使用现有配置</option><option>新供应商</option></select></label>' });
    });
    await page.locator('.modal .retro-select-field').click();
    assert.equal(await page.locator('.retro-select-pop').evaluate(pop => pop.inert), false);
    await page.getByRole('option', { name: '新供应商', exact: true }).click();
    assert.equal(await page.locator('.modal select').inputValue(), '新供应商');
    checks.push('cross-version dropdown accepts pointer selection');
    await page.locator('.modal .retro-select-field').click();
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.retro-select-pop').count(), 0);
    assert.equal(await page.locator('.modal').count(), 1);
    checks.push('Escape closes dropdown and retains its owning modal');
    await page.locator('.modal .retro-select-field').click();
    await page.keyboard.press('Home');
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('.modal select').inputValue(), '使用现有配置');
    checks.push('cross-version keyboard selection works');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.modal').count(), 0);
    assert.equal(await page.locator('body > [inert]').count(), 0);
    assert.equal(await page.locator('body').evaluate(body => body.style.overflow), '');
    checks.push('closing releases inert background and scroll lock');
    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(out, 'browser-results.json'), JSON.stringify({ checks, page_errors: errors }, null, 2));
    process.stdout.write(JSON.stringify({ checks: checks.length, page_errors: errors.length }) + '\n');
  } finally { await browser.close(); }
})().catch(error => { process.stderr.write(error.stack + '\n'); process.exitCode = 1; });
