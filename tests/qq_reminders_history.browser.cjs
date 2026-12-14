// Historical snapshots stay independent of later plan versions at all supported widths.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {once}=require('node:events');
const {server}=require('../tools/preview_qq_reminders.cjs');
const output=path.resolve('tests/qq-reminders-20261101-history');
const review=path.resolve('codex/审查日志/规划管理/QQ提醒详情复审-26.11.01.01.51');

(async()=>{
  await fs.mkdir(output,{recursive:true});
  const original=JSON.parse(await fs.readFile(path.join(review,'history-api-fixture.json'),'utf8'));
  const cases=[
    {name:'daily-unassociated-to-weekly-associated',oldRepeat:'daily',oldTask:null,newRepeat:'weekly',newTask:10,frequency:'每天',association:'无关联待办'},
    {name:'weekly-associated-to-daily-unassociated',oldRepeat:'weekly',oldTask:10,newRepeat:'daily',newTask:null,frequency:'每周三',association:'#10'},
    {name:'weekly-changes-weekday-and-association',oldRepeat:'weekly',oldTask:10,newRepeat:'weekly',newTask:20,frequency:'每周三',association:'#10'},
    {name:'once-associated-to-daily-unassociated',oldRepeat:'once',oldTask:20,newRepeat:'daily',newTask:null,frequency:'单次',association:'#20'},
    {name:'daily-associated-to-once-other-task',oldRepeat:'daily',oldTask:10,newRepeat:'once',newTask:20,frequency:'每天',association:'#10'},
    {name:'missing-historical-fields',newRepeat:'weekly',newTask:10,frequency:'未记录',association:'未记录'},
    {name:'historical-plan-removed',oldRepeat:'daily',oldTask:null,newRepeat:'weekly',newTask:10,frequency:'每天',association:'无关联待办',removed:true},
  ];
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const browser=await chromium.launch({channel:'msedge',headless:true});
  const results=[],errors=[];
  try {
    for(const width of [1440,900,390]) {
      const context=await browser.newContext({viewport:{width,height:1000},timezoneId:'America/Los_Angeles'});
      const page=await context.newPage();
      await page.clock.install({time:new Date('2026-10-21T13:01:00+08:00')});
      let snapshot;
      page.on('pageerror',error=>errors.push({width,message:error.message}));
      await page.addInitScript(()=>{
        const interval=window.setInterval;
        window.setInterval=(callback,delay,...args)=>{
          if(delay===15000)window.__historyTick=()=>callback(...args);
          return interval(callback,delay,...args);
        };
      });
      await page.route('**/admin/api/qqbot/reminders',route=>{
        assert.equal(route.request().method(),'GET');
        return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(snapshot)});
      });
      const panel=page.locator('.detail-panel'),root=page.locator('[data-reminders-root]');
      const close=async()=>{
        if(width<=480)await page.keyboard.press('Escape');
        else await panel.locator('.detail-collapse').click();
        await panel.locator('[data-reminder-detail]').waitFor({state:'detached'});
      };
      const value=label=>panel.locator('.kv').filter({has:page.getByText(label,{exact:true})}).locator('.v');
      const frequency=()=>panel.locator('.plan-detail-time').filter({has:page.getByText('重复规则',{exact:true})}).locator('strong');
      for(const sample of cases) {
        snapshot=structuredClone(original);
        const historical=snapshot.history[0],current=snapshot.plans[0];
        if(sample.oldRepeat)historical.repeat=sample.oldRepeat;else delete historical.repeat;
        if('oldTask' in sample)historical.task_id=sample.oldTask;else delete historical.task_id;
        Object.assign(current,{content:'修改后的计划',repeat:sample.newRepeat,task_id:sample.newTask,
          at:'2026-10-24T01:01:00+08:00',source:'web'});
        if(sample.removed)snapshot.plans=[];
        await page.goto(`http://127.0.0.1:${server.address().port}/admin/?preview=reminders&historyCase=${sample.name}#planning`);
        await root.locator('[data-reminder-act="today"]').waitFor();
        await root.locator('[data-reminder-act="history"]').click();
        await root.locator('[data-reminder-select="history"]').first().click();
        await panel.locator('[data-reminder-detail="history"]').waitFor();
        assert.equal(await frequency().innerText(),sample.frequency);
        assert.equal(await value('关联待办').innerText(),sample.association);
        assert.equal(await panel.locator('.detail-title').innerText(),'历史收衣服');
        assert.equal(await value('提醒来源').innerText(),'独立提醒');
        assert.equal(await value('提醒编号').innerText(),historical.reminder_id);
        assert.equal(await value('投递状态').innerText(),'已确认发送');
        assert.equal(await panel.getByText('首次安排',{exact:true}).count(),0);
        assert.equal(await panel.getByText('创建时间',{exact:true}).count(),0);
        assert.equal(await panel.locator('[data-reminder-act]').count(),0);
        const before=await panel.locator('[data-reminder-detail]').innerText();
        Object.assign(current,{repeat:'once',task_id:99,at:'2026-10-27T22:00:00+08:00',content:'再次修改',source:'qq_direct'});
        await Promise.all([page.waitForResponse(response=>response.url().endsWith('/admin/api/qqbot/reminders')),
          page.evaluate(()=>window.__historyTick())]);
        assert.equal(await panel.locator('[data-reminder-detail]').innerText(),before);
        if(sample===cases[0])await page.screenshot({path:path.join(output,`history-fixed-${width}.png`),fullPage:true});
        await close();
        if(!sample.removed) {
          await root.locator('[data-reminder-act="all"]').click();
          await root.locator('[data-reminder-select="plan"]').first().click();
          await panel.locator('[data-reminder-detail="plan"]').waitFor();
          assert.equal(await frequency().innerText(),'单次');
          assert.equal(await value('关联待办').innerText(),'#99');
          assert.equal(await value('提醒来源').innerText(),'QQ设置');
          assert.equal(await panel.locator('.detail-title').innerText(),'再次修改');
          assert.equal(await panel.locator('[data-reminder-act]').count(),3);
          await close();
        }
        results.push({width,case:sample.name,passed:true});
      }
      await context.close();
    }
    assert.deepEqual(errors,[]);
    await fs.writeFile(path.join(output,'history-results.json'),JSON.stringify({results,errors},null,2));
    process.stdout.write(JSON.stringify({passed:results.length,errors})+'\n');
  } finally {await browser.close();server.close();}
})().catch(error=>{process.stderr.write(error.stack+'\n');server.close();process.exitCode=1;});
