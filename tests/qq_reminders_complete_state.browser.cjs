// Complete server identity states, bounded display history, and legacy absence fallback.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {once}=require('node:events');
const {server}=require('../tools/preview_qq_reminders.cjs');
const root=path.resolve('tests/qq-reminders-20261101-complete-state-fix');
const output=path.join(root,'extended'),base='/admin/api/qqbot/reminders',results=[],errors=[];
const frames=page=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
function gate(){let release;return {promise:new Promise(resolve=>{release=resolve;}),release:()=>release()};}
const legacy=value=>{const copy=structuredClone(value);delete copy.reminder_states;return copy;};
async function test(browser,width,name,check) {
  const context=await browser.newContext({viewport:{width,height:1000},timezoneId:'America/Los_Angeles'});
  const page=await context.newPage(),holds=[];
  page.on('pageerror',error=>errors.push({width,name,message:error.message}));
  await page.clock.install({time:new Date('2026-11-01T12:00:00+08:00')});
  await page.addInitScript(()=>{const interval=window.setInterval;window.setInterval=(fn,delay,...args)=>{
    if(delay===15000)window.__completeTick=()=>fn(...args);return interval(fn,delay,...args);};});
  await page.route('**/admin/api/planning/tasks?include_inactive=false',route=>route.fulfill({contentType:'application/json',body:'[]'}));
  const hold=()=>{const item=gate();holds.push(item);return item;};
  const go=async()=>{
    await page.goto(`http://127.0.0.1:${server.address().port}/admin/?preview=reminders#planning`);
    return page.locator('[data-reminders-root]');
  };
  const tick=async()=>{
    const response=page.waitForResponse(response=>response.url().includes(base)&&response.request().method()==='GET');
    await page.evaluate(()=>window.__completeTick());await response;await frames(page);
  };
  try {await check({page,hold,go,tick});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));results.push({width,name});}
  catch(error){throw new Error(`${name} ${width}: ${error.stack}`);}
  finally {holds.forEach(item=>item.release());await context.close();}
}

async function capped(browser,width,terminal,action,calibration,{old=false,fresh=false,replay=false,dedup=false}={}) {
  const name=`${terminal}-${action}-${calibration}${old?'-legacy':''}${fresh?'-fresh':''}${replay?'-replay':''}${dedup?'-dedup':''}`;
  return test(browser,width,name,async({page,hold,go,tick})=>{
    const f=JSON.parse(await fs.readFile(path.join(root,`complete-${terminal}-${action}${dedup?'-dedup':''}.json`),'utf8'));
    const snapshotOf=value=>old?legacy(value):value;
    let snapshot=snapshotOf(f.initial),readMode=200,first=true,next=false;
    const ack=hold(),entered=hold(),read=hold(),requests=[];
    await page.route('**/admin/api/qqbot/reminders**',async route=>{
      const request=route.request();
      if(request.method()==='GET') {
        const body=JSON.stringify(snapshot),mode=readMode;
        if(mode==='hold')await read.promise;if(page.isClosed())return;
        return route.fulfill({status:mode===503?503:200,contentType:'application/json',body:mode===503?'{"error":"校准读取失败"}':body});
      }
      const body=request.postDataJSON();requests.push({body,key:request.headers()['idempotency-key']});
      if(next) {
        assert.equal(body.version,f.fresh.plans[0].version);
        return route.fulfill({status:400,contentType:'application/json',body:'{"error":"只采样下一操作版本，未执行"}'});
      }
      assert.equal(body.version,f.old_request.version);
      if(replay && first){first=false;return route.fulfill({status:503,contentType:'application/json',body:'{"error":"原结果未确认"}'});}
      entered.release();await ack.promise;if(page.isClosed())return;
      return route.fulfill({contentType:'application/json',body:JSON.stringify(f.old_receipt)});
    });
    const ui=await go();await ui.locator('[data-reminder-act="all"]').click();
    await ui.locator(`[data-key="${f.id}"]`).click();
    const panel=page.locator('.detail-panel');
    await panel.locator(`[data-reminder-act="${action}"]`).click();
    if(action==='cancel')await page.getByRole('dialog',{name:'取消提醒',exact:true}).getByRole('button',{name:'确认',exact:true}).click();
    if(action==='edit') {
      const dialog=page.getByRole('dialog',{name:'编辑主动提醒'});
      await dialog.locator('#active-reminder-content').fill(f.old_request.content);await dialog.locator('[data-reminder-save]').click();
      if(replay) {
        await dialog.getByRole('button',{name:'核实原请求',exact:true}).waitFor();
        await dialog.locator('[data-reminder-close]').click();
        if(width<1100)await page.keyboard.press('Escape');
        await ui.getByRole('button',{name:'核实原请求',exact:true}).click();
      }
    }
    await entered.promise;snapshot=snapshotOf(f.capped);await tick();
    assert.equal(await ui.locator(`[data-reminder-select="plan"][data-key="${f.id}"]`).count(),0);
    assert.equal(await panel.locator('[data-reminder-detail]').count(),0);
    if(fresh){snapshot=snapshotOf(f.fresh);await tick();}
    readMode=calibration;ack.release();
    await page.getByText(/已保留最新状态|正在核对最新状态/).waitFor();await frames(page);
    const card=ui.locator(`[data-reminder-select="plan"][data-key="${f.id}"]`);
    assert.equal(await card.count(),fresh?1:0);
    if(replay)assert.deepEqual(requests[0],requests[1]);
    if(fresh)assert.ok((await card.innerText()).includes('真正的高版本安排'));
    await ui.locator('[data-reminder-act="today"]').evaluate(el=>el.click());
    assert.equal(await ui.getByText(fresh?'真正的高版本安排':f.old_receipt.reminder.content,{exact:true}).count(),fresh?1:0);
    await ui.locator('[data-reminder-act="history"]').evaluate(el=>el.click());
    assert.equal(await ui.locator(`[data-reminder-select="history"][data-key*="${f.id}"]`).count(),0);
    readMode=200;read.release();await frames(page);
    snapshot=snapshotOf(f.fresh);await tick();await ui.locator('[data-reminder-act="all"]').evaluate(el=>el.click());
    const newCard=ui.locator(`[data-key="${f.id}"]`);await newCard.getByText('真正的高版本安排',{exact:true}).waitFor();
    await newCard.evaluate(el=>el.click());await panel.locator('[data-reminder-detail="plan"]').waitFor();
    assert.ok((await panel.innerText()).includes('真正的高版本安排'));
    next=true;
    const request=page.waitForRequest(request=>request.url().includes(base)&&request.method()==='PATCH');
    await panel.locator('[data-reminder-act="pause"]').click();assert.equal((await request).postDataJSON().version,f.fresh.plans[0].version);
  });
}

(async()=>{
  await fs.mkdir(output,{recursive:true});server.listen(0,'127.0.0.1');await once(server,'listening');
  const browser=await chromium.launch({channel:'msedge',headless:true});
  try {
    for(const width of [1440,390]) {
      for(const terminal of ['cancelled','completed'])for(const action of ['pause','resume','edit','cancel']) {
        for(const calibration of ['hold',503])for(const old of [false,true])await capped(browser,width,terminal,action,calibration,{old});
        await capped(browser,width,terminal,action,'hold',{fresh:true});
      }
      for(const terminal of ['cancelled','completed'])await capped(browser,width,terminal,'edit','hold',{replay:true});
      for(const calibration of ['hold',503])await capped(browser,width,'completed','edit',calibration,{dedup:true});
      await test(browser,width,'new-create-after-empty-complete-index',async({page,go})=>{
        const f=JSON.parse(await fs.readFile(path.join(root,'complete-cancelled-edit.json'),'utf8'));
        let snapshot=f.expired;
        await page.route('**/admin/api/qqbot/reminders**',async route=>{
          if(route.request().method()==='GET')return route.fulfill({contentType:'application/json',body:JSON.stringify(snapshot)});
          assert.equal(route.request().method(),'POST');
          const row=f.new_receipt.reminder;
          snapshot={...snapshot,plans:[{...row,next_valid_at:row.next_at}],reminder_states:[{id:row.id,version:row.version,state:row.state}]};
          return route.fulfill({contentType:'application/json',body:JSON.stringify(f.new_receipt)});
        });
        const ui=await go();await ui.locator('[data-reminder-act="all"]').click();await page.locator('[data-act="reminder-new"]').click();
        const dialog=page.getByRole('dialog',{name:'新建主动提醒'});await dialog.locator('#active-reminder-content').fill(f.new_receipt.reminder.content);
        const value=new Date(Date.parse(f.new_receipt.reminder.at)+8*3600000).toISOString().slice(0,16);
        await dialog.locator('#active-reminder-time').evaluate((input,value)=>input._applyRetroValue(value),value);
        await dialog.locator('[data-reminder-save]').click();await dialog.waitFor({state:'detached'});
        await ui.getByText('真正的新建提醒',{exact:true}).waitFor();assert.equal(await ui.locator('[data-reminder-select="plan"]').count(),1);
      });
      for(const invalid of ['type','missing','version','duplicate','state'])await test(browser,width,'bad-state-index-'+invalid,async({page,go})=>{
        const f=JSON.parse(await fs.readFile(path.join(root,'complete-cancelled-edit.json'),'utf8'));
        const broken=structuredClone(f.fresh);let bad=true;
        const target=broken.reminder_states.find(row=>row.id===f.id);
        if(invalid==='type')broken.reminder_states={};
        if(invalid==='missing')broken.reminder_states=broken.reminder_states.filter(row=>row.id!==f.id);
        if(invalid==='version')target.version=0;
        if(invalid==='duplicate')broken.reminder_states.push({...target});
        if(invalid==='state')target.state='paused';
        await page.route('**/admin/api/qqbot/reminders**',route=>route.fulfill({contentType:'application/json',body:JSON.stringify(bad?broken:f.fresh)}));
        const ui=await go();await ui.getByText('提醒读取失败',{exact:false}).waitFor();
        assert.equal(await ui.locator('[data-reminder-select]').count(),0);
        bad=false;await ui.getByRole('button',{name:'重试',exact:true}).click();await ui.locator('[data-reminder-act="all"]').click();
        await ui.getByText('真正的高版本安排',{exact:true}).waitFor();
      });
      process.stdout.write(JSON.stringify({width,passed:results.filter(row=>row.width===width).length})+'\n');
    }
    assert.deepEqual(errors,[]);
    await fs.writeFile(path.join(output,'results.json'),JSON.stringify({results,errors},null,2));
    process.stdout.write(JSON.stringify({passed:results.length,errors})+'\n');
  } finally {await browser.close();server.close();}
})().catch(error=>{process.stderr.write(error.stack+'\n');server.close();process.exitCode=1;});
