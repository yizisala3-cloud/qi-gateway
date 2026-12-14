// Real browser clock, stale API data and a hung refresh: expiry never needs a successful request.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {once}=require('node:events');
const {server}=require('../tools/preview_qq_reminders.cjs');
const output=path.resolve('tests/qq-reminders-20261101-retention');
const now=Date.parse('2026-11-01T12:00:00+08:00'),ttl=72*3600000;
const iso=millis=>new Date(millis).toISOString();
const plan=(id,state,at,repeat='once')=>({id,version:1,state,content:id,at:iso(at),repeat,source:'web',task_id:null,all_day:true});
const event=(key,at,extra={})=>({key,content:key,source:'independent',at:iso(at),due:at/1000,status:'confirmed',repeat:'once',task_id:null,...extra});
const fixture={
  plans:[plan('active-repeat','active',now-30*86400000,'daily'),plan('paused-repeat','paused',now-30*86400000,'weekly'),
    plan('future-once','active',now+30*86400000),plan('completed','completed',now-3600000),
    {...plan('cancelled','cancelled',now+10*86400000),updated:(now-7200000)/1000},
    plan('legacy-ended','completed',now-5400000),plan('expired-plan','completed',now-ttl)],
  events:[],all_events:[],
  history:[event('expires-soon',now-ttl+30000),event('expired-history',now-ttl),event('ancient-history',now-5*86400000),
    event('sent-once',now-3600000,{reminder_id:'completed'}),
    event('recent-repeat',now-1800000,{reminder_id:'active-repeat',repeat:'daily'}),
    event('expired-repeat-history',now-ttl,{reminder_id:'active-repeat',repeat:'daily'})],
  today_start:'2026-11-01T00:00:00+08:00',today_end:'2026-11-02T00:00:00+08:00',
  plan_count:2,today_count:0,days:7,upcoming_count:0,enabled:true,connected:true,active_window:'08:00–24:00',warning:'',
};

(async()=>{
  await fs.mkdir(output,{recursive:true});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const browser=await chromium.launch({channel:'msedge',headless:true});
  const results=[],errors=[];
  try {
    for(const width of [1440,900,390]) {
      const context=await browser.newContext({viewport:{width,height:1000},timezoneId:'America/Los_Angeles'});
      const page=await context.newPage();
      await page.clock.install({time:new Date(now)});
      let reads=0;const pending=[];
      page.on('pageerror',error=>errors.push(error.message));
      await page.route('**/admin/api/qqbot/reminders',async route=>{
        assert.equal(route.request().method(),'GET');
        reads++;
        if(reads>1)await new Promise(resolve=>pending.push(resolve));
        // Deliberately return the same old snapshot after expiry as well.
        return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(fixture)});
      });
      await page.goto(`http://127.0.0.1:${server.address().port}/admin/?preview=reminders#planning`);
      const root=page.locator('[data-reminders-root]'),panel=page.locator('.detail-panel'),checks=[];
      await root.locator('[data-reminder-act="today"]').waitFor();
      await root.locator('[data-reminder-act="all"]').click();
      assert.equal(await root.locator('[data-reminder-select="plan"]').count(),3);
      for(const id of ['completed','cancelled','legacy-ended','expired-plan'])assert.equal(await root.locator(`[data-key="${id}"]`).count(),0);
      checks.push('terminal-reminders-move-out-of-all','old-anchor-repeating-and-paused-rules-stay');
      await root.locator('[data-key="active-repeat"]').click();
      await panel.locator('[data-reminder-detail="plan"]').waitFor();
      assert.equal(await panel.getByText('发送记录',{exact:true}).count(),1);
      const close=async()=>{
        if(width<=480)await page.keyboard.press('Escape');else await panel.locator('.detail-collapse').click();
        await panel.locator('[data-reminder-detail]').waitFor({state:'detached'});
      };
      await close();
      await root.locator('[data-reminder-act="history"]').click();
      assert.equal(await root.locator('[data-reminder-select="history"]').count(),5);
      assert.equal(await root.locator('[data-key="sent-once"]').count(),1);
      for(const key of ['expired-history','ancient-history','expired-repeat-history'])assert.equal(await root.locator(`[data-key="${key}"]`).count(),0);
      assert.equal(await root.getByText('expired-plan',{exact:true}).count(),0);
      checks.push('old-data-hidden-before-database-cleanup','legacy-ended-and-cancelled-are-history-snapshots','completion-receipt-is-not-duplicated');
      await root.locator('[data-key="archive:cancelled:1"]').click();
      await panel.locator('[data-reminder-detail="history"]').waitFor();
      assert.equal(await panel.locator('[data-reminder-act]').count(),0);
      assert.ok(await panel.getByText('取消时间 · 北京时间',{exact:true}).isVisible());
      await close();checks.push('cancel-history-is-readonly-and-uses-cancel-time');
      await root.locator('[data-key="expires-soon"]').click();
      await panel.locator('[data-reminder-detail="history"]').waitFor();
      await page.clock.pauseAt(await page.evaluate(()=>Date.now()+50));
      const remaining=now+30000-await page.evaluate(()=>Date.now());
      await page.clock.runFor(remaining-1);
      assert.equal(await root.locator('[data-key="expires-soon"]').count(),1);
      assert.ok(reads>1); // Refresh is still in flight and has not replaced the DOM.
      await page.clock.runFor(1);
      assert.equal(await root.locator('[data-key="expires-soon"]').count(),0);
      assert.equal(await panel.locator('[data-reminder-detail]').count(),0);
      assert.equal(await root.locator('[data-key="sent-once"]').count(),1);
      checks.push('record-stays-until-72-hours','expiry-timer-removes-record-with-request-hung','expired-selection-clears-and-newer-history-stays');
      await page.screenshot({path:path.join(output,`expired-${width}.png`),fullPage:true,animations:'disabled'});
      const response=page.waitForResponse(value=>value.url().endsWith('/admin/api/qqbot/reminders'));
      pending.splice(0).forEach(resolve=>resolve());await response;
      assert.equal(await root.locator('[data-key="expires-soon"]').count(),0);
      checks.push('late-stale-response-does-not-resurrect-history');
      await context.close();results.push({width,checks});
    }
    const skew=await browser.newPage({viewport:{width:1440,height:1000}});
    skew.on('pageerror',error=>errors.push(error.message));
    await skew.clock.install({time:new Date(now+10*86400000)});
    await skew.route('**/admin/api/qqbot/reminders',route=>route.fulfill({status:200,contentType:'application/json',
      body:JSON.stringify({...fixture,server_now:iso(now)})}));
    await skew.goto(`http://127.0.0.1:${server.address().port}/admin/?preview=reminders#planning`);
    const root=skew.locator('[data-reminders-root]');
    await root.locator('[data-reminder-act="today"]').waitFor();
    await root.locator('[data-reminder-act="history"]').click();
    assert.equal(await root.locator('[data-key="expires-soon"]').count(),1);
    await skew.clock.pauseAt(await skew.evaluate(()=>Date.now()+50));
    await skew.clock.runFor(35000);
    assert.equal(await root.locator('[data-key="expires-soon"]').count(),0);
    assert.equal(await root.locator('[data-key="sent-once"]').count(),1);
    results.push({width:1440,checks:['server-clock-overrides-device-clock-skew','server-clock-expiry-still-progresses','stale-server-time-cannot-roll-retention-back']});
    await skew.close();
    assert.deepEqual(errors,[]);
    await fs.writeFile(path.join(output,'results.json'),JSON.stringify({results,errors},null,2));
    process.stdout.write(JSON.stringify({checks:results.reduce((sum,row)=>sum+row.checks.length,0),errors})+'\n');
  }finally{await browser.close();server.close();}
})().catch(error=>{process.stderr.write(error.stack+'\n');server.close();process.exitCode=1;});
