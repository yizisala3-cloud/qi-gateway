// Calendar boundaries and a complete, ungrouped reminder list in the real frontend.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {once}=require('node:events');
const {server}=require('../tools/preview_qq_reminders.cjs');
const output=path.resolve('tests/qq-reminders-20261101-today-pending');
const seconds=value=>Date.parse(value)/1000;
const basePlan={version:1,source:'web',repeat:'once',state:'active',all_day:true,task_id:null};
const fixture={
  plans:[
    {...basePlan,id:'daily',content:'每天的提醒',repeat:'daily',at:'2026-10-01T22:00:00+08:00',next_valid_at:seconds('2026-11-01T22:00:00+08:00')},
    {...basePlan,id:'far',content:'一个月后的提醒',at:'2026-12-01T10:00:00+08:00'},
    {...basePlan,id:'paused',content:'暂停的提醒',state:'paused',at:'2026-12-15T10:00:00+08:00'},
    {...basePlan,id:'completed',content:'已结束的提醒',state:'completed',at:'2026-10-20T10:00:00+08:00'},
    {...basePlan,id:'cancelled',content:'已取消的提醒',state:'cancelled',archived_at:seconds('2026-10-20T10:00:00+08:00'),at:'2026-12-20T10:00:00+08:00'},
  ],
  events:[
    {key:'midnight-pending',content:'零点待发送',at:'2026-11-01T00:00:00+08:00',source:'independent'},
    {key:'midnight',content:'零点记录',at:'2026-11-01T00:00:00+08:00',source:'independent',reminder_id:'daily'},
    {key:'late',content:'今日最后一刻',at:'2026-11-01T23:59:59.999+08:00',source:'independent',reminder_id:'daily',all_day:true},
    {key:'tomorrow',content:'明日零点',at:'2026-11-02T00:00:00+08:00',source:'independent',reminder_id:'daily'},
    {key:'yesterday',content:'昨日最后一刻',at:'2026-10-31T23:59:59.999+08:00',source:'independent',reminder_id:'daily'},
    ...['failed','missed','completed','cancelled'].map(status=>({key:status,content:status,at:'2026-11-01T10:00:00+08:00',source:'independent'})),
  ],
  all_events:[
    {key:'late',content:'今日最后一刻',at:'2026-11-01T23:59:59.999+08:00',source:'independent',reminder_id:'daily',all_day:true},
    {key:'far-planning',content:'两个月后的待办提醒',at:'2027-01-01T10:00:00+08:00',source:'planning',task_id:10,all_day:true},
    {key:'far-followup',content:'未来的跟进提醒',at:'2027-02-01T10:00:00+08:00',source:'followup',task_id:20,all_day:false},
  ],
  history:[
    {key:'midnight',content:'零点记录',at:'2026-11-01T00:00:00+08:00',source:'independent',reminder_id:'daily',status:'confirmed',repeat:'once',task_id:null},
    {key:'noon',content:'中午已发送',at:'2026-11-01T12:00:00+08:00',source:'independent',status:'unknown',repeat:'once',task_id:null},
    {key:'old-history',content:'昨天的发送记录',at:'2026-10-31T12:00:00+08:00',source:'independent',status:'confirmed'},
    {key:'queued',content:'零八点排队中',at:'2026-11-01T08:00:00+08:00',source:'independent',status:'queued'},
    {key:'in-flight',content:'零九点正在发送',at:'2026-11-01T09:00:00+08:00',source:'independent',status:'in_flight'},
    ...['failed','missed','completed','cancelled'].map(status=>({key:status,content:status,at:'2026-11-01T10:00:00+08:00',source:'independent',status})),
  ],
  today_start:'2026-11-01T00:00:00+08:00',today_end:'2026-11-02T00:00:00+08:00',
  days:7,today_count:1,plan_count:4,upcoming_count:4,enabled:true,connected:true,warning:'',active_window:'08:00–24:00',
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
      await page.clock.install({time:new Date('2026-11-01T12:00:00+08:00')});
      let snapshot=structuredClone(fixture);
      page.on('pageerror',error=>errors.push(error.message));
      await page.addInitScript(()=>{
        const interval=window.setInterval;
        window.setInterval=(callback,delay,...args)=>{
          if(delay===15000)window.__viewsTick=()=>callback(...args);
          return interval(callback,delay,...args);
        };
      });
      await page.route('**/admin/api/qqbot/reminders',route=>{
        assert.equal(route.request().method(),'GET');
        return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(snapshot)});
      });
      await page.goto(`http://127.0.0.1:${server.address().port}/admin/?preview=reminders#planning`);
      const root=page.locator('[data-reminders-root]'),panel=page.locator('.detail-panel');
      await root.locator('[data-reminder-act="today"]').waitFor();
      const checks=[];
      assert.deepEqual((await root.locator('.subtab').allTextContents()).map(s=>s.trim()),['今日提醒','全部提醒','历史记录']);
      assert.equal(await root.locator('.subtab.active').innerText(),'今日提醒');
      assert.deepEqual(await root.locator('[data-reminder-select]').evaluateAll(cards=>cards.map(card=>card.dataset.key)),['midnight-pending','queued','in-flight','late']);
      assert.ok(await root.getByText('北京时间 00:00–24:00',{exact:true}).isVisible());
      checks.push('today-shanghai-midnight-inclusive-next-midnight-exclusive','today-excludes-all-final-outcomes-and-their-stale-projections','today-keeps-queued-and-in-flight-deliveries');
      await root.locator('[data-key="queued"]').click();
      await panel.locator('[data-reminder-detail="history"]').waitFor();
      assert.equal(await panel.locator('[data-reminder-act]').count(),0);
      const close=async()=>{
        if(width<=480)await page.keyboard.press('Escape');else await panel.locator('.detail-collapse').click();
        await panel.locator('[data-reminder-detail]').waitFor({state:'detached'});
      };
      await close();checks.push('today-pending-delivery-snapshot-readonly');
      await page.screenshot({path:path.join(output,`today-${width}.png`),fullPage:true,animations:'disabled'});
      await root.locator('[data-reminder-act="all"]').click();
      assert.equal(await root.locator('.plan-list').count(),1);
      assert.equal(await root.locator('.plan-group-title').count(),0);
      assert.equal(await root.locator('[data-reminder-select]').count(),5);
      assert.equal(await root.locator('[data-key="daily"]').count(),1);
      for(const id of ['far','paused','far-planning','far-followup'])assert.equal(await root.locator(`[data-key="${id}"]`).count(),1);
      for(const id of ['completed','cancelled'])assert.equal(await root.locator(`[data-key="${id}"]`).count(),0);
      assert.ok(!/未来7天|未来七天|独立提醒计划/.test(await root.innerText()));
      checks.push('all-has-no-date-cutoff-or-group-split','all-includes-paused-and-far-future-but-archives-terminal','repeating-reminder-appears-once');
      await root.locator('[data-key="far"]').click();
      await panel.locator('[data-reminder-detail="plan"]').waitFor();
      assert.equal(await panel.locator('[data-reminder-act]').count(),3);
      await close();checks.push('far-future-plan-opens-management-detail');
      await page.screenshot({path:path.join(output,`all-${width}.png`),fullPage:true,animations:'disabled'});
      await root.locator('[data-reminder-act="history"]').click();
      assert.equal(await root.locator('[data-reminder-select="history"]').count(),9);
      assert.equal(await root.locator('[data-reminder-select="plan"]').count(),0);
      await root.locator('[data-key="midnight"]').click();
      await panel.locator('[data-reminder-detail="history"]').waitFor();
      assert.ok(await panel.getByText('已确认发送',{exact:true}).count());
      assert.equal(await panel.locator('[data-reminder-act]').count(),0);
      await close();checks.push('history-keeps-final-receipt-with-readonly-detail');
      await root.locator('[data-reminder-act="today"]').click();
      await root.locator('[data-key="late"]').click();
      await panel.locator('[data-reminder-detail="event"]').waitFor();
      snapshot.history.push({...snapshot.events.find(event=>event.key==='late'),status:'confirmed'});
      await Promise.all([page.waitForResponse(response=>response.url().endsWith('/admin/api/qqbot/reminders')),
        page.evaluate(()=>window.__viewsTick())]);
      await panel.locator('[data-reminder-detail]').waitFor({state:'detached'});
      assert.equal(await root.locator('[data-key="late"]').count(),0);
      await root.locator('[data-reminder-act="history"]').click();
      assert.equal(await root.locator('[data-key="late"]').count(),1);
      await root.locator('[data-reminder-act="today"]').click();
      checks.push('receipt-refresh-removes-selected-event-from-today-and-keeps-it-in-history');
      await root.locator('[data-key="midnight-pending"]').click();
      await panel.locator('[data-reminder-detail="event"]').waitFor();
      snapshot.today_start='2026-11-02T00:00:00+08:00';snapshot.today_end='2026-11-03T00:00:00+08:00';
      snapshot.server_now='2026-11-02T00:00:00+08:00';
      await Promise.all([page.waitForResponse(response=>response.url().endsWith('/admin/api/qqbot/reminders')),
        page.evaluate(()=>window.__viewsTick())]);
      await panel.locator('[data-reminder-detail]').waitFor({state:'detached'});
      assert.equal(await root.locator('[data-key="late"]').count(),0);
      assert.equal(await root.locator('[data-key="tomorrow"]').count(),1);
      checks.push('midnight-refresh-switches-day-and-clears-old-selection');
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      checks.push('no-horizontal-overflow');
      results.push({width,checks});await context.close();
    }
    assert.deepEqual(errors,[]);
    await fs.writeFile(path.join(output,'results.json'),JSON.stringify({results,errors},null,2));
    process.stdout.write(JSON.stringify({checks:results.reduce((sum,row)=>sum+row.checks.length,0),errors})+'\n');
  }finally{await browser.close();server.close();}
})().catch(error=>{process.stderr.write(error.stack+'\n');server.close();process.exitCode=1;});
