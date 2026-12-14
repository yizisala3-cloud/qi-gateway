// Exercise real reminder UI feedback with isolated HTTP faults; never send QQ.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {once}=require('node:events');
const {server}=require('../tools/preview_qq_reminders.cjs');
const output=path.resolve('tests/qq-reminders-20261101-feedback');
const base='/admin/api/qqbot/reminders';
const fixed=Date.parse('2026-11-01T12:00:00+08:00');
const seed={id:'plan',version:1,content:'每天收衣服',at:'2026-11-01T13:00:00+08:00',
  repeat:'daily',state:'active',source:'web',task_id:null,all_day:true};
const results=[],errors=[];

function snapshot(state) {
  const plans=state.plans;
  const events=plans.filter(row=>row.state==='active').map(row=>({key:row.id,reminder_id:row.id,
    content:row.content,at:row.at,source:'independent',all_day:true,repeat:row.repeat,task_id:row.task_id}));
  events.push({key:'followup',content:'问问阅读进度',at:'2026-11-01T14:00:00+08:00',source:'followup',task_id:101});
  return {plans,events,all_events:events,history:[{key:'history',content:'过去的提醒',
    at:'2026-11-01T11:00:00+08:00',source:'independent',repeat:'once',task_id:null,status:'confirmed'}],
    server_now:new Date(fixed).toISOString(),enabled:true,connected:true,active_window:'08:00–24:00',
    warning:state.warning||'',planning_truncated:!!state.truncated};
}

async function fault(route,mode) {
  if(mode==='ok' || mode==='lost' || mode==='wrong-state')return false;
  if(mode==='hang')return true;
  if(mode==='network'){await route.abort('failed');return true;}
  const status=typeof mode==='number'?mode:200;
  const body=mode==='malformed'?'{':JSON.stringify(mode==='incomplete'?{}:{error:`模拟故障 ${mode}`});
  await route.fulfill({status,contentType:'application/json',body});return true;
}

async function run(browser,width,name,setup,check) {
  const state={plans:[structuredClone(seed)],read:'ok',write:'ok',tasks:'ok',writes:[],operations:new Map()};
  setup?.(state);
  const context=await browser.newContext({viewport:{width,height:1000},timezoneId:'America/Los_Angeles'});
  const page=await context.newPage();
  await page.clock.install({time:new Date(fixed)});
  page.on('pageerror',error=>errors.push({name,width,message:error.message}));
  await page.addInitScript(()=>{
    const interval=window.setInterval;
    window.setInterval=(callback,delay,...args)=>{
      if(delay===15000)window.__feedbackTick=()=>callback(...args);
      return interval(callback,delay,...args);
    };
  });
  await page.route('**/admin/api/planning/tasks?include_inactive=false',async route=>{
    if(await fault(route,state.tasks))return;
    await route.fulfill({contentType:'application/json',body:'[]'});
  });
  await page.route('**/admin/api/qqbot/reminders**',async route=>{
    const request=route.request();
    if(request.method()==='GET') {
      if(await fault(route,state.read))return;
      return route.fulfill({contentType:'application/json',body:JSON.stringify(snapshot(state))});
    }
    const body=request.postDataJSON(),key=request.headers()['idempotency-key'];
    state.writes.push({body,key});
    if(await fault(route,state.write))return;
    let result=state.operations.get(key);
    if(!result) {
      let row=state.plans.find(row=>row.id===new URL(request.url()).pathname.split('/')[5]);
      if(!row){row={id:'new-'+state.plans.length,version:0,source:'web',state:'active',all_day:true};state.plans.push(row);}
      if(body.action)row.state={pause:'paused',resume:'active',cancel:'cancelled'}[body.action];
      else Object.assign(row,body);
      row.version++;
      result={ok:true,saved:true,reminder:structuredClone(row)};state.operations.set(key,result);
    }
    if(state.write==='wrong-state')result={...result,reminder:{...result.reminder,state:'active'}};
    if(state.afterWriteRead)state.read=state.afterWriteRead;
    return route.fulfill({contentType:'application/json',body:state.write==='lost'?'{':JSON.stringify(result)});
  });
  const root=page.locator('[data-reminders-root]');
  const ready=()=>root.locator('[data-reminder-act="today"]').waitFor();
  const newEditor=async()=>{
    await ready();await page.locator('[data-act="reminder-new"]').click();
    const dialog=page.getByRole('dialog',{name:'新建主动提醒'});
    await dialog.locator('#active-reminder-content').fill('提醒喝水');return dialog;
  };
  const tick=()=>page.evaluate(()=>window.__feedbackTick());
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/admin/?preview=reminders#planning`);
    await check({page,state,root,ready,newEditor,tick});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`${name}: overflow`);
    results.push({width,name});
  } catch(error) {throw new Error(`${name} (${width}): ${error.stack}`);}
  finally {await context.close();}
}

(async()=>{
  await fs.mkdir(output,{recursive:true});server.listen(0,'127.0.0.1');await once(server,'listening');
  const browser=await chromium.launch({channel:'msedge',headless:true});
  try {
    for(const width of [1440,390]) {
      const test=(name,setup,check)=>run(browser,width,name,setup,check);
      await test('removed-source-tags-and-unassociated-wording',null,async({page,root,ready,newEditor})=>{
        await ready();assert.equal(await root.locator('.tag').filter({hasText:/^(AI跟进|独立提醒)$/}).count(),0);
        await root.locator('[data-key="plan"]').click();
        const panel=page.locator('.detail-panel');
        await panel.locator('[data-reminder-detail]').waitFor();
        assert.equal(await panel.locator('.tag').filter({hasText:/^(AI跟进|独立提醒)$/}).count(),0);
        assert.ok(await panel.getByText('无关联待办',{exact:true}).isVisible());
        if(width<=480)await page.keyboard.press('Escape');else await panel.locator('.detail-collapse').click();
        const dialog=await newEditor();assert.ok(await dialog.getByRole('button',{name:'关联待办（可选）：无关联待办',exact:true}).isVisible());
        await dialog.locator('[data-reminder-close]').click();
        await root.locator('[data-key="followup"]').click();await panel.locator('[data-reminder-detail]').waitFor();
        assert.equal(await panel.locator('.tag').filter({hasText:/^(AI跟进|独立提醒)$/}).count(),0);
        await page.screenshot({path:path.join(output,`labels-${width}.png`),fullPage:true});
      });
      for(const mode of [401,403,503,'network','malformed','incomplete']) {
        await test('read-failure-and-retry-'+mode,s=>{s.read=mode;},async({page,state,root,ready})=>{
          await root.getByText('提醒读取失败：',{exact:false}).waitFor();
          if([401,403].includes(mode))assert.ok(await root.getByText('重新登录',{exact:false}).isVisible());
          if(mode==='malformed')assert.ok(await root.getByText('未收到完整的读取结果',{exact:false}).isVisible());
          state.read='ok';await root.getByRole('button',{name:'重试',exact:true}).click();await ready();
          assert.equal(await root.locator('[role="alert"]').count(),0);
        });
      }
      await test('background-read-error-survives-render-and-recovers',null,async({page,state,root,ready,tick})=>{
        await ready();state.read=503;await tick();await root.getByText('提醒读取失败：',{exact:false}).waitFor();
        await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
        assert.ok(await root.getByRole('button',{name:'重试',exact:true}).isVisible());
        state.read='ok';await root.getByRole('button',{name:'重试',exact:true}).click();
        await root.getByText('提醒读取失败：',{exact:false}).waitFor({state:'detached'});
      });
      await test('task-warning-and-validation-do-not-overwrite-each-other',s=>{s.tasks=503;},async({page,state,newEditor})=>{
        const dialog=await newEditor();await dialog.locator('[data-reminder-task-feedback]').waitFor({state:'visible'});
        await dialog.locator('#active-reminder-content').fill('');await dialog.locator('[data-reminder-save]').click();
        await dialog.locator('[data-reminder-feedback]').getByText('提醒内容须为1到1000字',{exact:false}).waitFor();
        assert.ok(await dialog.locator('[data-reminder-task-feedback]').isVisible());assert.equal(state.writes.length,0);
        await dialog.locator('#active-reminder-content').fill('喝水');await dialog.locator('[data-reminder-save]').click();
        await dialog.waitFor({state:'detached'});assert.equal(state.writes.at(-1).body.task_id,null);
      });
      await test('bad-local-time-is-validation-failure-not-unknown',null,async({state,newEditor})=>{
        const dialog=await newEditor();await dialog.locator('#active-reminder-time').evaluate(el=>{el.value='bad';});
        await dialog.locator('[data-reminder-save]').click();
        await dialog.locator('[data-reminder-feedback]').getByText('保存失败：',{exact:false}).waitFor();
        assert.equal(state.writes.length,0);assert.equal(await dialog.getByText('保存结果未确认',{exact:false}).count(),0);
      });
      for(const mode of [400,401,403,404,409,500,'network','malformed','incomplete']) {
        await test('create-failure-'+mode,s=>{s.write=mode;},async({page,newEditor})=>{
          const dialog=await newEditor();await dialog.locator('[data-reminder-save]').click();
          await dialog.locator('[data-reminder-feedback][role="alert"]').waitFor({state:'visible'});
          assert.equal(await page.locator('.toast-ok').count(),0);
          if([500,'network','malformed','incomplete'].includes(mode)) {
            assert.ok(await dialog.getByRole('button',{name:'核实原请求',exact:true}).isVisible());
            assert.ok(await dialog.locator('#active-reminder-content').isDisabled());
          } else if(mode===400)assert.ok(await dialog.locator('#active-reminder-content').isEditable());
          else assert.ok(await dialog.locator('[data-reminder-save]').isHidden());
        });
      }
      await test('lost-save-receipt-retries-same-operation-once',s=>{s.write='lost';},async({state,newEditor})=>{
        const dialog=await newEditor();await dialog.locator('[data-reminder-save]').click();
        await dialog.getByRole('button',{name:'核实原请求',exact:true}).waitFor();state.write='ok';
        await dialog.locator('[data-reminder-save]').click();await dialog.waitFor({state:'detached'});
        assert.equal(state.plans.length,2);assert.equal(state.writes.length,2);assert.deepEqual(state.writes[0],state.writes[1]);
      });
      await test('unknown-save-then-verification-rejection-keeps-frozen-request',s=>{s.write='network';},async({state,newEditor})=>{
        const dialog=await newEditor();await dialog.locator('[data-reminder-save]').click();
        await dialog.getByRole('button',{name:'核实原请求',exact:true}).waitFor();state.write=400;
        await dialog.locator('[data-reminder-save]').click();
        await dialog.getByText('原请求未能核实',{exact:false}).waitFor();
        assert.ok(await dialog.getByRole('button',{name:'核实原请求',exact:true}).isVisible());
        assert.ok(await dialog.locator('#active-reminder-content').isDisabled());assert.deepEqual(state.writes[0],state.writes[1]);
        state.write='ok';await dialog.locator('[data-reminder-save]').click();await dialog.waitFor({state:'detached'});
        assert.deepEqual(state.writes[0],state.writes[2]);assert.equal(state.plans.length,2);
      });
      await test('edit-failure-keeps-user-input',s=>{s.write=400;},async({page,root,ready,state})=>{
        await ready();await root.locator('[data-reminder-act="all"]').click();
        await root.locator('[data-reminder-act="edit"][data-id="plan"]').click();
        const dialog=page.getByRole('dialog',{name:'编辑主动提醒'});
        await dialog.locator('#active-reminder-content').fill('编辑后内容');await dialog.locator('[data-reminder-save]').click();
        await dialog.getByText('保存失败：',{exact:false}).waitFor();
        assert.equal(await dialog.locator('#active-reminder-content').inputValue(),'编辑后内容');assert.equal(state.plans[0].content,seed.content);
      });
      const controlCases=[['pause',400],['pause',401],['cancel',403],['cancel',404],['resume',409],
        ['resume',500],['pause','malformed'],['resume','incomplete'],['cancel','network'],['cancel','wrong-state']];
      for(const [action,mode] of controlCases) {
        await test(`control-${action}-${mode}`,s=>{s.write=mode;if(action==='resume')s.plans[0].state='paused';},async({page,root,ready})=>{
          await ready();await root.locator('[data-reminder-act="all"]').click();
          await root.locator(`[data-reminder-act="${action}"][data-id="plan"]`).click();
          if(action==='cancel')await page.getByRole('dialog',{name:'取消提醒',exact:true}).getByRole('button',{name:'确认',exact:true}).click();
          await root.locator('[data-reminder-operation-feedback]').waitFor();
          assert.ok(await page.locator('.toast-err').count());assert.equal(await page.locator('.toast-ok').count(),0);
          assert.ok(await root.locator('[data-reminder-operation-feedback]').getByText(/暂停|恢复|取消/).count());
        });
      }
      await test('control-and-read-double-failure-both-visible',s=>{s.write='incomplete';s.read='ok';},async({page,state,root,ready})=>{
        await ready();state.read=503;await root.locator('[data-reminder-act="all"]').click();
        await root.locator('[data-reminder-act="pause"][data-id="plan"]').click();
        await root.getByText('提醒读取失败：',{exact:false}).waitFor();
        assert.ok(await root.locator('[data-reminder-operation-feedback]').isVisible());
        state.read='ok';await root.getByRole('button',{name:'重试',exact:true}).click();
        await root.getByText('提醒读取失败：',{exact:false}).waitFor({state:'detached'});
        assert.ok(await root.locator('[data-reminder-operation-feedback]').isVisible());assert.equal(state.writes.length,1);
      });
      await test('read-timeout-is-not-hidden-by-polling',s=>{s.read='hang';},async({page,root})=>{
        await page.waitForFunction(()=>!!window.__feedbackTick);await page.clock.runFor(20001);
        await root.getByText('请求超时',{exact:false}).waitFor();assert.ok(await root.getByRole('button',{name:'重试',exact:true}).isVisible());
      });
      await test('save-timeout-retains-original-request',s=>{s.write='hang';},async({page,newEditor})=>{
        const dialog=await newEditor();await dialog.locator('[data-reminder-save]').click();await page.clock.runFor(20001);
        await dialog.getByText('请求超时',{exact:false}).waitFor();assert.ok(await dialog.getByRole('button',{name:'核实原请求',exact:true}).isEnabled());
      });
      await test('control-timeout-and-double-click',s=>{s.write='hang';},async({page,state,root,ready})=>{
        await ready();await root.locator('[data-reminder-act="all"]').click();
        const button=root.locator('[data-reminder-act="pause"][data-id="plan"]');await button.evaluate(el=>{el.click();el.click();});
        await page.clock.runFor(20001);await root.locator('[data-reminder-operation-feedback]').getByText('请求超时',{exact:false}).waitFor();
        assert.equal(state.writes.length,1);
      });
      await test('tasks-timeout-has-own-message',s=>{s.tasks='hang';},async({page,newEditor})=>{
        const dialog=await newEditor();await page.clock.runFor(20001);await dialog.locator('[data-reminder-task-feedback]').getByText('请求超时',{exact:false}).waitFor();
        assert.ok(await dialog.locator('[data-reminder-save]').isEnabled());
      });
      await test('successful-save-with-failed-reload-reports-both',s=>{s.afterWriteRead=503;},async({page,root,newEditor})=>{
        const dialog=await newEditor();await dialog.locator('[data-reminder-save]').click();await dialog.waitFor({state:'detached'});
        await root.getByText('提醒读取失败：',{exact:false}).waitFor();assert.ok(await page.locator('.toast-ok').count());
      });
      await test('partial-results-and-backend-warning-visible',s=>{s.warning='发送记录暂时读取失败';s.truncated=true;},async({root,ready})=>{
        await ready();assert.ok(await root.getByText('发送记录暂时读取失败',{exact:true}).isVisible());
        assert.ok(await root.getByText('当前为部分结果',{exact:false}).isVisible());
      });
      process.stdout.write(JSON.stringify({width,cases:results.filter(row=>row.width===width).length})+'\n');
    }
    assert.deepEqual(errors,[]);await fs.writeFile(path.join(output,'results.json'),JSON.stringify({results,errors},null,2));
    process.stdout.write(JSON.stringify({passed:results.length,errors})+'\n');
  } finally {await browser.close();server.close();}
})().catch(error=>{process.stderr.write(error.stack+'\n');server.close();process.exitCode=1;});
