// Current assets in Edge against local synthetic data; no real QQ or database.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {once} = require('node:events');
const {server,plans} = require('../tools/preview_qq_reminders.cjs');
const output = path.resolve('tests/qq-reminders-20261101-details');

(async()=>{
  await fs.mkdir(output,{recursive:true});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const url=`http://127.0.0.1:${server.address().port}/admin/?preview=reminders#planning`;
  const browser=await chromium.launch({channel:'msedge',headless:true});
  const results=[],requests=[],errors=[];
  try {
    for(const width of [1440,900,390]) {
      const context=await browser.newContext({viewport:{width,height:1000},timezoneId:'America/Los_Angeles'});
      await context.addInitScript(()=>{
        const interval=window.setInterval;
        window.setInterval=(callback,delay,...args)=>{
          if(delay===15000)window.__reminderTestRefresh=()=>callback(...args);
          return interval(callback,delay,...args);
        };
      });
      const page=await context.newPage();
      page.on('pageerror',error=>errors.push(error.message));
      const checks=[];
      await page.goto(url);
      await page.locator('[data-tab="reminders"].active').waitFor();
      const root=page.locator('[data-reminders-root]');
      await root.locator('[data-reminder-act="today"]').waitFor();
      assert.equal(await page.locator('#planning-reminders .plan-region-head').count(),0);
      checks.push('removed-marked-heading');
      await root.locator('[data-reminder-act="all"]').click();
      const panel=page.locator('.detail-panel');
      const closeDetail=async()=>{
        if(width<=480) await page.keyboard.press('Escape');
        else await panel.locator('.detail-collapse').click();
        await panel.locator('[data-reminder-detail]').waitFor({state:'detached'});
      };
      await root.locator('[data-reminder-select="event"]').first().click();
      await panel.locator('[data-reminder-detail="event"]').waitFor();
      assert.ok(await panel.getByText('提醒安排',{exact:true}).isVisible());
      checks.push('upcoming-event-detail');
      await closeDetail();

      const planCard=root.locator('[data-reminder-select="plan"][data-key="preview-daily"]');
      await planCard.focus();await planCard.press('Enter');
      await panel.locator('[data-reminder-detail="plan"]').waitFor();
      assert.ok(await panel.getByText('提醒信息',{exact:true}).isVisible());
      assert.equal(await planCard.getAttribute('aria-pressed'),'true');
      checks.push('keyboard-plan-detail');
      await panel.getByRole('button',{name:'暂停',exact:true}).click();
      await panel.getByRole('button',{name:'恢复',exact:true}).waitFor();
      await panel.getByRole('button',{name:'恢复',exact:true}).click();
      await panel.getByRole('button',{name:'暂停',exact:true}).waitFor();
      checks.push('detail-pause-resume-live-update');
      const original={...plans.find(row=>row.id==='preview-daily')};
      await panel.getByRole('button',{name:'编辑',exact:true}).click();
      let dialog=page.getByRole('dialog',{name:'编辑主动提醒'});
      await dialog.locator('#active-reminder-content').fill(`晚上十点提醒我收衣服 ${width}`);
      await dialog.getByRole('button',{name:'保存',exact:true}).click();
      await dialog.waitFor({state:'detached'});
      await panel.locator('.detail-title').getByText(`晚上十点提醒我收衣服 ${width}`,{exact:true}).waitFor();
      assert.equal(plans.find(row=>row.id==='preview-daily').at,original.at);
      assert.equal(plans.find(row=>row.id==='preview-daily').next_at,original.next_at);
      checks.push('detail-edit-keeps-repeat-schedule');
      await page.screenshot({path:path.join(output,`detail-${width}.png`),fullPage:true});
      await closeDetail();
      await page.evaluate(()=>window.__reminderTestRefresh());
      await root.locator('[data-reminder-act="today"]').waitFor();
      assert.equal(await panel.locator('[data-reminder-detail]').count(),0);
      checks.push('closed-detail-stays-closed-on-refresh');

      await root.locator('[data-reminder-select="event"][data-key^="planning:"]').click();
      await panel.locator('[data-reminder-detail="event"]').waitFor();
      assert.ok(await panel.getByText('#102',{exact:true}).isVisible());
      assert.equal(await panel.getByRole('button',{name:'编辑',exact:true}).count(),0);
      await closeDetail();checks.push('planning-event-readonly-detail');
      await root.locator('[data-reminder-act="history"]').click();
      await root.locator('[data-reminder-select="history"][data-key="history-2"]').click();
      await panel.locator('[data-reminder-detail="history"]').waitFor();
      assert.ok(await panel.getByText('投递结果未知，请在QQ核实',{exact:true}).first().isVisible());
      assert.equal(await panel.getByRole('button',{name:'编辑',exact:true}).count(),0);
      await closeDetail();checks.push('historical-result-readonly-detail');
      await root.locator('[data-reminder-act="all"]').click();
      await planCard.click();await panel.locator('[data-reminder-detail]').waitFor();
      await closeDetail();
      await page.locator('[data-tab="all"]').click();
      await page.locator('[data-tab="reminders"]').click();
      await root.locator('[data-reminder-act="today"]').waitFor();
      assert.equal(await panel.locator('[data-reminder-detail]').count(),0);
      checks.push('tab-change-clears-selection');

      for(const state of ['active','paused']) {
        const expiredAnchor=new Date(Date.now()-3600000).toISOString();
        const expired={id:`expired-${state}-${width}`,version:1,source:'web',state,
          content:`已过期单次 ${state} ${width}`,repeat:'once',at:expiredAnchor,
          next_at:Date.parse(expiredAnchor)/1000,task_id:null,all_day:true};
        plans.push(expired);
        await Promise.all([
          page.waitForResponse(response=>response.url().endsWith('/admin/api/qqbot/reminders') && response.request().method()==='GET'),
          page.evaluate(()=>window.__reminderTestRefresh()),
        ]);
        await root.locator(`[data-reminder-act="edit"][data-id="${expired.id}"]`).click();
        dialog=page.getByRole('dialog',{name:'编辑主动提醒'});
        const visibleTime=await dialog.locator('#active-reminder-time').inputValue();
        const displayedAt=new Date(visibleTime+':00+08:00').toISOString();
        assert.ok(Date.parse(displayedAt)>Date.now());
        if(state==='paused')await dialog.locator('#active-reminder-content').fill(expired.content+' 改后');
        const observedNow=Date.now()/1000;
        const [request]=await Promise.all([
          page.waitForRequest(request=>request.method()==='PATCH' && request.url().endsWith('/'+expired.id)),
          dialog.getByRole('button',{name:'保存',exact:true}).click(),
        ]);
        await dialog.waitFor({state:'detached'});
        const body=request.postDataJSON();
        assert.equal(Date.parse(body.at),Date.parse(displayedAt));
        assert.equal(Date.parse(expired.at),Date.parse(displayedAt));
        assert.equal(expired.state,state);
        assert.ok(expired.next_at>observedNow);
        requests.push({width,state,expiredAnchor,displayedAt,observedNow,body});
        checks.push(`expired-once-${state}-visible-submitted-saved-time`);
      }
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      checks.push('no-horizontal-overflow');
      if(width===1440) {
        await page.evaluate(()=>document.documentElement.dataset.theme='night');
        await planCard.click();await panel.locator('[data-reminder-detail]').waitFor();
        await page.screenshot({path:path.join(output,'detail-night.png'),fullPage:true});
        await closeDetail();checks.push('night-theme-detail');
      }
      results.push({width,checks});await context.close();
    }
    assert.deepEqual(errors,[]);
    await fs.writeFile(path.join(output,'expired-once-requests.json'),JSON.stringify(requests,null,2));
    await fs.writeFile(path.join(output,'results.json'),JSON.stringify({results,errors},null,2));
    process.stdout.write(JSON.stringify({results,errors})+'\n');
  } finally {await browser.close();server.close();}
})().catch(error=>{process.stderr.write(error.stack+'\n');server.close();process.exitCode=1;});
