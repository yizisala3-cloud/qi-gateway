// Replay actual API terminal snapshots and exercise unknown-write verification chains.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {once}=require('node:events');
const {server}=require('../tools/preview_qq_reminders.cjs');
const output=path.resolve('tests/qq-reminders-20261101-terminal-fix/extended');
const fixtureRoot=path.dirname(output),base='/admin/api/qqbot/reminders';
const results=[],errors=[];
const frames=page=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
function gate(){let release;return {promise:new Promise(resolve=>{release=resolve;}),release:()=>release()};}
async function test(browser,width,name,check) {
  const context=await browser.newContext({viewport:{width,height:1000},timezoneId:'America/Los_Angeles'});
  const page=await context.newPage(),holds=[];
  page.on('pageerror',error=>errors.push({width,name,message:error.message}));
  await page.clock.install({time:new Date('2026-11-01T12:00:00+08:00')});
  await page.addInitScript(()=>{const interval=window.setInterval;window.setInterval=(fn,delay,...args)=>{
    if(delay===15000)window.__terminalTick=()=>fn(...args);return interval(fn,delay,...args);};});
  await page.route('**/admin/api/planning/tasks?include_inactive=false',route=>route.fulfill({contentType:'application/json',body:'[]'}));
  const hold=()=>{const item=gate();holds.push(item);return item;};
  const go=async()=>{
    await page.goto(`http://127.0.0.1:${server.address().port}/admin/?preview=reminders#planning`);
    const root=page.locator('[data-reminders-root]');await root.locator('[data-reminder-act="all"]').click();return root;
  };
  const tick=async()=>{
    const response=page.waitForResponse(response=>response.url().includes(base)&&response.request().method()==='GET');
    await page.evaluate(()=>window.__terminalTick());await response;await frames(page);
  };
  try {await check({page,go,tick,hold});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));results.push({width,name});}
  catch(error){throw new Error(`${name} (${width}): ${error.stack}`);}
  finally {holds.forEach(item=>item.release());await context.close();}
}

async function terminalCase(browser,width,action,terminal,calibration,replay=false,expire=false) {
  return test(browser,width,`${terminal}-${action}-${calibration}${replay?'-replay':''}${expire?'-expired-history':''}`,async({page,go,tick,hold})=>{
    const fixture=JSON.parse(await fs.readFile(path.join(fixtureRoot,`contract-${terminal}-${action}.json`),'utf8'));
    let snapshot=fixture.initial,readMode=200,writeCount=0,finalOperation=false;
    const write=hold(),entered=hold(),read=hold(),requests=[];
    await page.route('**/admin/api/qqbot/reminders**',async route=>{
      const request=route.request();
      if(request.method()==='GET') {
        const body=JSON.stringify(snapshot),mode=readMode;
        if(mode==='hold')await read.promise;if(page.isClosed())return;
        return route.fulfill({status:mode===503?503:200,contentType:'application/json',body:mode===503?'{"error":"校准暂时失败"}':body});
      }
      const payload=request.postDataJSON();requests.push({body:payload,key:request.headers()['idempotency-key']});writeCount++;
      if(finalOperation) {
        assert.equal(payload.version,fixture.fresh.plans[0].version);
        return route.fulfill({status:400,contentType:'application/json',body:'{"error":"下一操作版本取样，未执行"}'});
      }
      assert.equal(payload.version,fixture.old_request.version);
      if(replay && writeCount===1)return route.fulfill({status:503,contentType:'application/json',body:'{"error":"响应未确认"}'});
      entered.release();await write.promise;if(page.isClosed())return;
      return route.fulfill({contentType:'application/json',body:JSON.stringify(fixture.old_receipt)});
    });
    const root=await go();
    if(action==='edit') {
      await root.locator(`[data-reminder-act="edit"][data-id="${fixture.id}"]`).click();
      const dialog=page.getByRole('dialog',{name:'编辑主动提醒'});
      await dialog.locator('#active-reminder-content').fill(fixture.old_request.content);
      await dialog.locator('[data-reminder-save]').click();
      if(replay) {
        await dialog.getByRole('button',{name:'核实原请求',exact:true}).waitFor();
        await dialog.locator('[data-reminder-close]').click();
        await root.getByRole('button',{name:'核实原请求',exact:true}).click();
      }
    } else {
      await root.locator(`[data-reminder-act="${action}"][data-id="${fixture.id}"]`).click();
      if(action==='cancel')await page.getByRole('dialog',{name:'取消提醒',exact:true}).getByRole('button',{name:'确认',exact:true}).click();
    }
    await entered.promise;snapshot=fixture.latest;await tick();
    assert.equal(await root.locator(`[data-reminder-select="plan"][data-key="${fixture.id}"]`).count(),0);
    if(expire) {
      snapshot={...fixture.latest,history:[],server_now:new Date(Date.parse(fixture.latest.server_now)+72*3600000+1000).toISOString()};
      await tick();
    }
    readMode=calibration;write.release();
    await page.getByText('已保留最新状态',{exact:false}).waitFor();await frames(page);
    assert.equal(await root.locator(`[data-reminder-select="plan"][data-key="${fixture.id}"]`).count(),0);
    if(replay)assert.deepEqual(requests[0],requests[1]);
    await root.locator('[data-reminder-act="today"]').evaluate(el=>el.click());
    assert.equal(await root.locator('.plan-item').count(),0);
    await root.locator('[data-reminder-act="history"]').evaluate(el=>el.click());
    if(expire)assert.equal(await root.locator('.plan-item').count(),0);
    else {
      const latest=fixture.latest.history.reduce((left,right)=>left.version>right.version?left:right);
      const card=root.locator(`[data-key="${latest.key}"]`);assert.equal(await card.count(),1);
      await card.evaluate(el=>el.click());
      const panel=page.locator('.detail-panel');await panel.locator('[data-reminder-detail="history"]').waitFor();
      assert.ok((await panel.innerText()).includes(terminal==='cancelled'?'已取消':'已结束'));
      assert.equal(await panel.locator('[data-reminder-act="edit"]').count(),0);
      if(width<1100)await page.keyboard.press('Escape');
    }
    readMode=200;read.release();await frames(page);
    if(!expire) {
      snapshot=fixture.fresh;await tick();await root.locator('[data-reminder-act="all"]').evaluate(el=>el.click());
      await root.getByText('合法新版本',{exact:true}).waitFor();
      finalOperation=true;
      const request=page.waitForRequest(request=>request.url().includes(base)&&request.method()==='PATCH');
      await root.locator(`[data-reminder-act="pause"][data-id="${fixture.id}"]`).evaluate(el=>el.click());
      assert.equal((await request).postDataJSON().version,fixture.fresh.plans[0].version);
    }
  });
}

async function verificationCase(browser,width,kind,presentation) {
  return test(browser,width,`verify-${kind}-${presentation}`,async({page,go,hold})=>{
    const fixture=JSON.parse(await fs.readFile(path.join(fixtureRoot,'terminal-fixtures-edit.json'),'utf8'));
    let snapshot=kind==='edit'?fixture.initial:{...fixture.initial,plans:[],reminder_states:[],events:[],all_events:[],history:[]};
    let mode=503,receipt=null;
    const requests=[],timeouts=[];
    await page.route('**/admin/api/qqbot/reminders**',async route=>{
      const request=route.request();
      if(request.method()==='GET')return route.fulfill({contentType:'application/json',body:JSON.stringify(snapshot)});
      const body=request.postDataJSON();requests.push({body,key:request.headers()['idempotency-key']});
      receipt ||= kind==='edit'?fixture.old_receipt:{ok:true,saved:true,reminder:{...fixture.old_receipt.reminder,...body,id:'new-reminder',version:1}};
      if(mode==='timeout'){const timeout=hold();timeouts.push(timeout);await timeout.promise;if(page.isClosed())return;}
      if(mode==='network')return route.abort('failed');
      return route.fulfill({status:typeof mode==='number'?mode:200,contentType:'application/json',
        body:mode==='malformed'?'{':mode==='incomplete'?'{}':JSON.stringify(mode===200?receipt:{error:`核实请求 ${mode}`})});
    });
    let root=await go();
    if(kind==='edit')await root.locator(`[data-reminder-act="edit"][data-id="${fixture.id}"]`).click();
    else await page.locator('[data-act="reminder-new"]').click();
    let dialog=page.getByRole('dialog',{name:kind==='edit'?'编辑主动提醒':'新建主动提醒'});
    await dialog.locator('#active-reminder-content').fill(kind==='edit'?fixture.old_request.content:'核实新建提醒');
    await dialog.locator('[data-reminder-save]').click();await dialog.getByRole('button',{name:'核实原请求',exact:true}).waitFor();
    if(presentation!=='open')await dialog.locator('[data-reminder-close]').click();
    if(presentation==='page') {
      await page.evaluate(()=>{location.hash='#/config';});await root.waitFor({state:'detached'});
      await page.evaluate(()=>{location.hash='#/planning';});await page.locator('[data-tab="reminders"]').click();
      root=page.locator('[data-reminders-root]');await root.getByRole('button',{name:'核实原请求',exact:true}).waitFor();
    }
    const host=presentation==='open'?dialog:root;
    for(const failure of [401,403,404,409,400,503,'network','malformed','incomplete','timeout']) {
      mode=failure;
      if(failure===401)await page.evaluate(()=>localStorage.setItem('qi-token','expired-local-token'));
      const request=page.waitForRequest(request=>request.url().includes(base)&&request.method()!=='GET');
      await host.getByRole('button',{name:'核实原请求',exact:true}).click();await request;
      if(failure==='timeout')await page.clock.runFor(20050);
      const feedback=presentation==='open'?dialog.locator('[data-reminder-feedback]'):root.locator('[data-reminder-operation-feedback]');
      await feedback.getByText('本次核实未完成',{exact:false}).waitFor();
      await host.getByRole('button',{name:'核实原请求',exact:true}).waitFor();
      assert.ok((await feedback.innerText()).includes('结果未确认'));
      assert.ok(!(await feedback.innerText()).includes('保存失败'));
      assert.deepEqual(requests[0],requests.at(-1));
      if(presentation==='open')assert.ok(await dialog.locator('#active-reminder-content').isDisabled());
    }
    mode=200;await page.evaluate(()=>localStorage.setItem('qi-token','local-log-preview'));
    await host.getByRole('button',{name:'核实原请求',exact:true}).click();
    await page.getByText('提醒已保存',{exact:true}).waitFor();
    assert.equal(requests.length,12);requests.forEach(request=>assert.deepEqual(request,requests[0]));
    assert.equal(await root.locator('[data-reminder-act="verify-save"]').count(),0);
    if(presentation==='open')await dialog.waitFor({state:'detached'});
    timeouts.forEach(timeout=>timeout.release());
  });
}

(async()=>{
  await fs.mkdir(output,{recursive:true});server.listen(0,'127.0.0.1');await once(server,'listening');
  const browser=await chromium.launch({channel:'msedge',headless:true});
  try {
    for(const width of [1440,390]) {
      for(const terminal of ['cancelled','completed'])for(const action of ['pause','resume','edit','cancel'])for(const calibration of ['hold',503])
        await terminalCase(browser,width,action,terminal,calibration);
      for(const terminal of ['cancelled','completed'])for(const calibration of ['hold',503])
        await terminalCase(browser,width,'edit',terminal,calibration,true);
      await terminalCase(browser,width,'edit','cancelled','hold',true,true);
      for(const kind of ['new','edit'])for(const presentation of ['open','closed','page'])await verificationCase(browser,width,kind,presentation);
      process.stdout.write(JSON.stringify({width,passed:results.filter(row=>row.width===width).length})+'\n');
    }
    assert.deepEqual(errors,[]);
    await fs.writeFile(path.join(output,'results.json'),JSON.stringify({results,errors},null,2));
    process.stdout.write(JSON.stringify({passed:results.length,errors})+'\n');
  } finally {await browser.close();server.close();}
})().catch(error=>{process.stderr.write(error.stack+'\n');server.close();process.exitCode=1;});
