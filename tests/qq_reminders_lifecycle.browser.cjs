// Close editors and reorder write/read replies in real Edge, with isolated API data.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {once}=require('node:events');
const {server}=require('../tools/preview_qq_reminders.cjs');
const output=path.resolve('tests/qq-reminders-20261101-lifecycle-fix/extended');
const fixed=Date.parse('2026-11-01T12:00:00+08:00'),results=[],errors=[];
const frames=page=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
function gate(){let release;const promise=new Promise(resolve=>{release=resolve;});return {promise,release};}
async function fixture(browser,width,initial='active') {
  const context=await browser.newContext({viewport:{width,height:1000},timezoneId:'America/Los_Angeles'});
  const page=await context.newPage();await page.clock.install({time:new Date(fixed)});
  page.on('pageerror',error=>errors.push({width,message:error.message}));
  const state={plans:[{id:'plan',version:1,content:'原始提醒',at:new Date(fixed+3600000).toISOString(),
    next_at:(fixed+3600000)/1000,repeat:'daily',state:initial,source:'web',task_id:null,all_day:true}],
    operations:new Map(),writes:[],held:[],written:gate(),hold:true,mode:200,readMode:200,readGate:gate()};
  function snapshot(){const events=state.plans.filter(row=>row.state==='active').map(row=>({key:`${row.id}:${row.version}`,
    reminder_id:row.id,version:row.version,content:row.content,at:new Date(row.next_at*1000).toISOString(),
    repeat:row.repeat,source:'independent',all_day:true,task_id:null}));
    return {plans:state.plans.map(row=>({...row,next_valid_at:row.next_at})),events,all_events:events,history:[],
      server_now:new Date(fixed).toISOString(),enabled:true,connected:true,active_window:'08:00–24:00'};}
  await page.addInitScript(()=>{const interval=window.setInterval;window.setInterval=(fn,delay,...args)=>{
    if(delay===15000)window.__lifecycleTick=()=>fn(...args);return interval(fn,delay,...args);};});
  await page.route('**/admin/api/planning/tasks?include_inactive=false',route=>route.fulfill({contentType:'application/json',body:'[]'}));
  await page.route('**/admin/api/qqbot/reminders**',async route=>{
    const request=route.request();
    if(request.method()==='GET') {
      const body=JSON.stringify(snapshot()),mode=state.readMode;
      if(mode==='hold')await state.readGate.promise;
      if(page.isClosed())return;
      return route.fulfill({status:mode===503?503:200,contentType:'application/json',body:mode===503?'{"error":"校准读取失败"}':body});
    }
    const body=request.postDataJSON(),key=request.headers()['idempotency-key'],mode=state.mode;
    let result=state.operations.get(key);
    if(mode!==400 && !result) {
      let row=state.plans.find(row=>row.id===new URL(request.url()).pathname.split('/')[5]);
      if(row && row.version!==body.version)return route.fulfill({status:409,contentType:'application/json',body:'{"error":"版本已改变"}'});
      if(!row){row={id:'new-'+state.plans.length,version:0,state:'active',source:'web',all_day:true};state.plans.push(row);}
      if(body.action)row.state={pause:'paused',resume:'active',cancel:'cancelled'}[body.action];
      else {Object.assign(row,body);row.next_at=Date.parse(row.at)/1000;}
      row.version++;row.updated=fixed/1000;
      result={ok:true,saved:true,reminder:structuredClone(row)};state.operations.set(key,result);
    }
    const hold=gate();state.held.push(hold);state.writes.push({body,key,result});state.written.release();
    if(state.hold)await hold.promise;
    if(page.isClosed())return;
    if(mode==='network')return route.abort('failed');
    return route.fulfill({status:typeof mode==='number'?mode:200,contentType:'application/json',
      body:JSON.stringify(mode===400 || mode===503 ? {error:mode===400?'内容被拒绝':'服务暂不可用'}:result)});
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/admin/?preview=reminders#planning`);
  const root=page.locator('[data-reminders-root]');await root.locator('[data-reminder-act="all"]').click();
  const open=async edit=>{
    if(edit)await root.locator('[data-reminder-act="edit"][data-id="plan"]').click();
    else await page.locator('[data-act="reminder-new"]').click();
    const dialog=page.getByRole('dialog',{name:edit?'编辑主动提醒':'新建主动提醒'});
    await dialog.locator('#active-reminder-content').fill('本次保存内容');return dialog;
  };
  const close=async()=>{state.held.forEach(hold=>hold.release());state.readGate.release();await context.close();};
  return {page,state,root,open,close};
}

async function test(browser,width,name,initial,check) {
  if(process.env.REMINDER_CASE && !name.includes(process.env.REMINDER_CASE))return;
  const f=await fixture(browser,width,initial);
  try {await check(f);assert.ok(await f.page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));results.push({width,name});}
  catch(error){throw new Error(`${name} ${width}: ${error.stack}`);}
  finally {await f.close();}
}

(async()=>{
  await fs.mkdir(output,{recursive:true});server.listen(0,'127.0.0.1');await once(server,'listening');
  const browser=await chromium.launch({channel:'msedge',headless:true});
  try {
    for(const width of [1440,390]) {
      for(const edit of [false,true])for(const method of ['button','escape','mask'])for(const outcome of [200,400,503,'network','timeout']) {
        await test(browser,width,`${edit?'edit':'new'}-${method}-${outcome}`,'active',async({page,state,root,open})=>{
          state.mode=outcome==='timeout'?200:outcome;
          const dialog=await open(edit);await dialog.locator('[data-reminder-save]').click();await state.written.promise;
          if(method==='button')await dialog.locator('[data-reminder-close]').click();
          else if(method==='escape')await page.keyboard.press('Escape');
          else await page.locator('.modal-mask').click({position:{x:2,y:2}});
          await dialog.waitFor({state:'detached'});
          if(outcome==='timeout')await page.clock.runFor(20050);
          else {state.held[0].release();await frames(page);}
          if(outcome===200) {
            await page.getByText('提醒已保存',{exact:true}).waitFor();
            assert.equal(await root.getByText('本次保存内容',{exact:true}).count(),1);
          } else {
            const message=[400].includes(outcome)?'保存失败':'保存结果未确认';
            await root.locator('[data-reminder-operation-feedback]').getByText(message,{exact:false}).waitFor();
            assert.equal(await page.getByText('提醒已保存',{exact:true}).count(),0);
            if(outcome!==400) {
              assert.equal(state.writes.length,1);state.mode=200;state.hold=false;
              await root.getByRole('button',{name:'核实原请求',exact:true}).click();
              await page.getByText('提醒已保存',{exact:true}).waitFor();
              assert.equal(state.writes.length,2);assert.deepEqual(state.writes[0].body,state.writes[1].body);
              assert.equal(state.writes[0].key,state.writes[1].key);
              assert.equal(state.plans.length,edit?1:2);
            }
          }
        });
      }
      for(const action of ['pause','resume','edit','cancel'])for(const calibration of ['hold',503]) {
        await test(browser,width,`old-${action}-new-read-calibration-${calibration}`,action==='resume'?'paused':'active',async({page,state,root,open})=>{
          await root.locator('[data-key="plan"]').click();
          const panel=page.locator('.detail-panel');
          if(action==='edit') {
            await panel.locator('[data-reminder-act="edit"]').click();
            const dialog=page.getByRole('dialog',{name:'编辑主动提醒'});
            await dialog.locator('#active-reminder-content').fill('旧写入内容');await dialog.locator('[data-reminder-save]').click();
          } else {
            await panel.locator(`[data-reminder-act="${action}"]`).click();
            if(action==='cancel')await page.getByRole('dialog',{name:'取消提醒',exact:true}).getByRole('button',{name:'确认',exact:true}).click();
          }
          await state.written.promise;
          state.plans[0]={...state.plans[0],version:3,state:'active',content:'版本三的新提醒',next_at:(fixed+7200000)/1000};
          await page.evaluate(()=>window.__lifecycleTick());await root.getByText('版本三的新提醒',{exact:true}).waitFor();
          state.readMode=calibration;state.held[0].release();
          await page.getByText('已保留最新状态',{exact:false}).waitFor();await frames(page);
          assert.equal(await root.getByText('版本三的新提醒',{exact:true}).count(),1);
          assert.equal(await root.getByText('原始提醒',{exact:true}).count(),0);
          if(calibration===503) {
            await root.getByText('提醒读取失败',{exact:false}).waitFor();
            await root.locator('[data-key="plan"]').evaluate(el=>el.click());
          }
          assert.ok((await panel.innerText()).includes('版本三的新提醒'));
          assert.ok((await panel.innerText()).includes('14:00'));
          assert.equal(await panel.locator('[data-reminder-act="pause"]:enabled').count(),1);
          await root.locator('[data-reminder-act="today"]').evaluate(el=>el.click());
          assert.equal(await root.getByText('版本三的新提醒',{exact:true}).count(),1);
          assert.ok((await root.locator('.plan-list').innerText()).includes('14:00'));
          await root.locator('[data-reminder-act="all"]').evaluate(el=>el.click());
          await root.locator('[data-key="plan"]').evaluate(el=>el.click());
          state.mode=200;state.hold=false;state.written=gate();
          await panel.locator('[data-reminder-act="pause"]').click();await state.written.promise;
          assert.equal(state.writes[1].body.version,3);
        });
      }
      await test(browser,width,'two-save-receipts-reverse','active',async({page,state,root,open})=>{
        const first=await open(true);await first.locator('#active-reminder-content').fill('版本二');
        await first.locator('[data-reminder-save]').click();await state.written.promise;
        await first.locator('[data-reminder-close]').click();
        await page.evaluate(()=>window.__lifecycleTick());await root.getByText('版本二',{exact:true}).waitFor();
        const second=await open(true);await second.locator('#active-reminder-content').fill('版本三');
        state.hold=false;await second.locator('[data-reminder-save]').click();await second.waitFor({state:'detached'});
        await root.getByText('版本三',{exact:true}).waitFor();state.readMode='hold';
        state.held[0].release();await page.getByText('已保留最新状态',{exact:false}).waitFor();
        assert.equal(await root.getByText('版本三',{exact:true}).count(),1);
        assert.equal(await root.getByText('版本二',{exact:true}).count(),0);
      });
      await test(browser,width,'same-version-settlement-is-kept','active',async({page,state,root,open})=>{
        const dialog=await open(true);await dialog.locator('[data-reminder-save]').click();await state.written.promise;
        state.plans[0].next_at=(fixed+25*3600000)/1000;
        await page.evaluate(()=>window.__lifecycleTick());
        await root.getByText('每天 · 11/02 13:00',{exact:false}).waitFor();
        state.readMode='hold';state.held[0].release();await dialog.waitFor({state:'detached'});
        assert.ok((await root.locator('.plan-list').innerText()).includes('11/02 13:00'));
        await root.locator('[data-reminder-act="today"]').click();assert.equal(await root.locator('.plan-item').count(),0);
      });
      for(const outcome of [200,400,503])await test(browser,width,'page-unmount-'+outcome,'active',async({page,state,root,open})=>{
        state.mode=outcome;const dialog=await open(false);
        await dialog.locator('[data-reminder-save]').click();await state.written.promise;
        await page.evaluate(()=>{location.hash='#/config';});await root.waitFor({state:'detached'});
        state.held[0].release();
        await page.getByText(outcome===200?'提醒已保存':outcome===400?'保存失败':'保存结果未确认',{exact:outcome===200}).waitFor();
        await page.evaluate(()=>{location.hash='#/planning';});await page.locator('[data-tab="reminders"]').click();
        const nextRoot=page.locator('[data-reminders-root]');await nextRoot.locator('[data-reminder-act="all"]').click();
        if(outcome===503) {
          state.mode=200;state.hold=false;await nextRoot.getByRole('button',{name:'核实原请求',exact:true}).click();
          await nextRoot.getByRole('button',{name:'核实原请求',exact:true}).waitFor({state:'detached'});
          assert.equal(state.writes.length,2);assert.equal(state.writes[0].key,state.writes[1].key);
        }
        if(outcome!==400)assert.equal(await nextRoot.getByText('本次保存内容',{exact:true}).count(),1);
      });
      process.stdout.write(JSON.stringify({width,passed:results.filter(row=>row.width===width).length})+'\n');
    }
    assert.deepEqual(errors,[]);
    await fs.writeFile(path.join(output,'results.json'),JSON.stringify({results,errors},null,2));
    process.stdout.write(JSON.stringify({passed:results.length,errors})+'\n');
  } finally {await browser.close();server.close();}
})().catch(error=>{process.stderr.write(error.stack+'\n');server.close();process.exitCode=1;});
