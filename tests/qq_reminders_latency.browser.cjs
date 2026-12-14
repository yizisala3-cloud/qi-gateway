// Gate synthetic HTTP replies to measure native UI feedback independently of network delay.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {once}=require('node:events');
const {server}=require('../tools/preview_qq_reminders.cjs');
const baseline=process.argv.includes('--baseline');
const output=path.resolve('tests/qq-reminders-20261101-latency',baseline?'baseline':'after');
const results=[],errors=[];
function gate(){let release;const promise=new Promise(resolve=>{release=resolve;});return {promise,release};}
const frames=page=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));

async function fixture(browser,width) {
  const context=await browser.newContext({viewport:{width,height:1000},timezoneId:'America/Los_Angeles'});
  const page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));
  const state={plans:[{id:'plan',version:1,content:'延迟测试提醒',repeat:'daily',state:'active',source:'web',
    at:new Date(Date.now()+3600000).toISOString(),next_at:Date.now()/1000+3600,task_id:null,all_day:true}],
    gets:0,writes:[],holdReads:false,holdWrites:false,holdTasks:false,heldReads:[],readGate:gate(),writeGate:gate(),taskGate:gate()};
  const snapshot=()=>({plans:structuredClone(state.plans),events:state.plans.filter(row=>row.state==='active').map(row=>({
    key:`reminder:${row.id}:${row.version}:${row.next_at}`,reminder_id:row.id,content:row.content,at:new Date(row.next_at*1000).toISOString(),
    source:'independent',repeat:row.repeat,task_id:null,all_day:true})),history:[],server_now:new Date().toISOString(),
    enabled:true,connected:true,active_window:'08:00–24:00',warning:''});
  await page.addInitScript(()=>{
    const interval=window.setInterval;
    window.setInterval=(callback,delay,...args)=>{
      if(delay===15000)window.__latencyTick=()=>callback(...args);
      return interval(callback,delay,...args);
    };
  });
  await page.route('**/admin/api/planning/tasks?include_inactive=false',async route=>{
    if(state.holdTasks)await state.taskGate.promise;
    if(page.isClosed())return;
    await route.fulfill({contentType:'application/json',body:'[]'});
  });
  await page.route('**/admin/api/qqbot/reminders**',async route=>{
    const request=route.request();
    if(request.method()==='GET') {
      state.gets++;
      const body=snapshot();
      if(state.holdReads && state.separateReads){const hold=gate();state.heldReads.push({...hold,request});await hold.promise;}
      else if(state.holdReads)await state.readGate.promise;
      if(page.isClosed())return;
      if(state.readFailure)return route.fulfill({status:503,contentType:'application/json',body:'{"error":"模拟读取失败"}'});
      return route.fulfill({contentType:'application/json',body:JSON.stringify(body)});
    }
    const body=request.postDataJSON();state.writes.push(body);
    if(state.holdWrites)await state.writeGate.promise;
    if(page.isClosed())return;
    if(state.writeFailure)return route.fulfill({status:400,contentType:'application/json',body:'{"error":"模拟校验失败"}'});
    let row=state.plans.find(row=>row.id===new URL(request.url()).pathname.split('/')[5]);
    if(!row){row={id:'new',version:0,state:'active',source:'web',all_day:true};state.plans.push(row);}
    if(body.action){row.state={pause:'paused',resume:'active',cancel:'cancelled'}[body.action];row.updated=Date.now()/1000;}
    else {Object.assign(row,body);row.next_at=Date.parse(row.at)/1000;}
    row.version++;
    return route.fulfill({contentType:'application/json',body:JSON.stringify({ok:true,saved:true,reminder:row})});
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/admin/?preview=reminders#planning`);
  const root=page.locator('[data-reminders-root]');await root.locator('[data-reminder-act="all"]').click();
  return {context,page,state,root,close:async()=>{state.readGate.release();state.writeGate.release();state.taskGate.release();state.heldReads.forEach(held=>held.release());await context.close();}};
}

(async()=>{
  await fs.mkdir(output,{recursive:true});server.listen(0,'127.0.0.1');await once(server,'listening');
  const browser=await chromium.launch({channel:'msedge',headless:true});
  try {
    for(const width of [1440,390]) {
      {
        const f=await fixture(browser,width),{page,state,root}=f;
        try {
          state.holdWrites=true;state.holdReads=true;
          const pending=await page.evaluate(()=>{
            const start=performance.now();document.querySelector('[data-reminder-act="pause"][data-id="plan"]').click();
            return new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>{
              const card=document.querySelector('[data-key="plan"]');
              resolve({elapsed:performance.now()-start,visible:/暂停中/.test(card.textContent),
                disabled:[...card.querySelectorAll('[data-reminder-act]')].every(button=>button.disabled)});
            })));
          });
          const receipt=page.waitForResponse(response=>response.request().method()==='PATCH');
          state.writeGate.release();await receipt;await frames(page);
          const updated=await root.locator('[data-key="plan"]').evaluate(card=>({paused:card.textContent.includes('已暂停'),
            resumeReady:!!card.querySelector('[data-reminder-act="resume"]:not(:disabled)')}));
          let secondWrite=false;
          if(updated.resumeReady) {
            await Promise.all([page.waitForResponse(response=>response.request().method()==='PATCH'),
              root.locator('[data-reminder-act="resume"][data-id="plan"]').click()]);await frames(page);
            secondWrite=state.writes.length===2;
          }
          results.push({width,name:'control',pending,updated,secondWrite,readStillHeld:state.holdReads});
          if(!baseline){assert.ok(pending.visible&&pending.disabled);assert.ok(pending.elapsed<250);assert.ok(updated.paused&&updated.resumeReady&&secondWrite);}
        } finally {await f.close();}
      }
      {
        const f=await fixture(browser,width),{page,state,root}=f;
        try {
          state.holdTasks=true;
          const opened=await page.evaluate(()=>{
            const start=performance.now();document.querySelector('[data-act="reminder-new"]').click();
            return new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>{
              const input=document.querySelector('#active-reminder-content');resolve({elapsed:performance.now()-start,editable:!!input&&!input.disabled});
            })));
          });
          const dialog=page.getByRole('dialog',{name:'新建主动提醒'});
          await dialog.locator('#active-reminder-content').fill('不等待关联待办列表');
          state.holdReads=true;state.holdWrites=true;
          await dialog.locator('[data-reminder-save]').click();await frames(page);
          const pending=await dialog.locator('[data-reminder-save]').evaluate(button=>({visible:/保存中/.test(button.textContent),disabled:button.disabled}));
          const receipt=page.waitForResponse(response=>response.request().method()==='POST');
          state.writeGate.release();await receipt;await frames(page);
          const updated={closed:await dialog.count()===0,listed:await root.getByText('不等待关联待办列表',{exact:true}).count()===1};
          results.push({width,name:'create',opened,pending,updated});
          if(!baseline){assert.ok(opened.editable&&opened.elapsed<250);assert.ok(pending.visible&&pending.disabled);assert.ok(updated.closed&&updated.listed);}
        } finally {await f.close();}
      }
      {
        const f=await fixture(browser,width),{page,state,root}=f;
        try {
          await root.locator('[data-reminder-act="edit"][data-id="plan"]').click();
          const dialog=page.getByRole('dialog',{name:'编辑主动提醒'});
          await dialog.locator('#active-reminder-content').fill('立即展示已确认的修改');
          state.holdReads=true;
          const receipt=page.waitForResponse(response=>response.request().method()==='PATCH');
          await dialog.locator('[data-reminder-save]').click();await receipt;await frames(page);
          const listed=await root.getByText('立即展示已确认的修改',{exact:true}).count()===1;
          results.push({width,name:'edit',listed,readStillHeld:state.holdReads});if(!baseline)assert.ok(listed);
        } finally {await f.close();}
      }
      if(!baseline) {
        {
          const f=await fixture(browser,width),{page,state,root}=f;
          try {
            await root.locator('[data-key="plan"]').click();
            const panel=page.locator('.detail-panel');await panel.locator('[data-reminder-detail="plan"]').waitFor();
            state.holdWrites=true;state.holdReads=true;
            await panel.locator('[data-reminder-act="pause"]').click();await frames(page);
            assert.ok(await panel.getByRole('button',{name:'暂停中…',exact:true}).isDisabled());
            assert.ok(await root.getByRole('button',{name:'暂停中…',exact:true}).isDisabled());
            const receipt=page.waitForResponse(response=>response.request().method()==='PATCH');state.writeGate.release();await receipt;await frames(page);
            assert.ok(await panel.getByRole('button',{name:'恢复',exact:true}).isEnabled());
            assert.ok(await root.getByRole('button',{name:'恢复',exact:true}).isEnabled());
            results.push({width,name:'list-and-detail-synchronize-before-reload'});
          } finally {await f.close();}
        }
        {
          const f=await fixture(browser,width),{page,state,root}=f;
          try {
            state.holdReads=true;
            await root.locator('[data-reminder-act="cancel"][data-id="plan"]').click();
            const receipt=page.waitForResponse(response=>response.request().method()==='PATCH');
            await page.getByRole('dialog',{name:'取消提醒',exact:true}).getByRole('button',{name:'确认',exact:true}).click();
            await receipt;await frames(page);
            assert.equal(await root.locator('[data-reminder-select="plan"]').count(),0);
            await root.locator('[data-reminder-act="history"]').click();
            assert.equal(await root.getByText('已取消',{exact:true}).count(),1);
            results.push({width,name:'cancel-moves-to-history-without-waiting-for-reload'});
          } finally {await f.close();}
        }
        {
          const f=await fixture(browser,width),{page,state,root}=f;
          try {
            state.holdReads=true;state.separateReads=true;
            await Promise.all([page.waitForRequest(request=>request.url().endsWith('/qqbot/reminders')&&request.method()==='GET'),
              page.evaluate(()=>window.__latencyTick())]);
            await Promise.all([page.waitForResponse(response=>response.request().method()==='PATCH'),
              root.locator('[data-reminder-act="pause"][data-id="plan"]').click()]);await frames(page);
            assert.equal(state.heldReads.length,2);
            for(const held of [state.heldReads[1],state.heldReads[0]]) {
              const response=page.waitForResponse(response=>response.request()===held.request);held.release();await response;await frames(page);
              assert.ok(await root.getByRole('button',{name:'恢复',exact:true}).isEnabled());
            }
            results.push({width,name:'late-pre-write-read-cannot-undo-confirmed-state'});
          } finally {await f.close();}
        }
        {
          const f=await fixture(browser,width),{page,state,root}=f;
          try {
            state.holdWrites=true;state.holdReads=true;state.writeFailure=true;
            await root.locator('[data-reminder-act="pause"][data-id="plan"]').click();await frames(page);
            assert.equal(await root.getByText('已暂停',{exact:true}).count(),0);
            const receipt=page.waitForResponse(response=>response.request().method()==='PATCH');state.writeGate.release();await receipt;await frames(page);
            assert.ok(await root.getByRole('button',{name:'暂停',exact:true}).isEnabled());
            assert.ok(await root.locator('[data-reminder-operation-feedback]').isVisible());
            results.push({width,name:'failed-write-keeps-state-and-unlocks-before-reload'});
          } finally {await f.close();}
        }
        {
          const f=await fixture(browser,width),{page,state,root}=f;
          try {
            state.readFailure=true;
            await page.evaluate(()=>window.__latencyTick());
            await root.getByRole('button',{name:'重试',exact:true}).waitFor();
            state.readFailure=false;state.holdReads=true;
            const retry=root.getByRole('button',{name:'重试',exact:true});
            await retry.click();await frames(page);
            assert.ok(await root.getByRole('button',{name:'读取中…',exact:true}).isDisabled());
            const count=state.gets;
            await root.locator('[data-reminder-act="refresh"]').evaluate(el=>{el.click();el.click();});
            await frames(page);assert.equal(state.gets,count);
            const response=page.waitForResponse(response=>response.request().method()==='GET');state.readGate.release();await response;await frames(page);
            assert.equal(await root.locator('[data-reminder-act="refresh"]').count(),0);
            results.push({width,name:'retry-shows-waiting-state-and-cannot-overlap'});
          } finally {await f.close();}
        }
      }
    }
    assert.deepEqual(errors,[]);
    await fs.writeFile(path.join(output,'results.json'),JSON.stringify({results,errors},null,2));
    process.stdout.write(JSON.stringify({baseline,results,errors})+'\n');
  } finally {await browser.close();server.close();}
})().catch(error=>{process.stderr.write(error.stack+'\n');server.close();process.exitCode=1;});
