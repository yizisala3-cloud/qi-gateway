// Real Edge UI, isolated synthetic API; no deployment data or QQ connection.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { server: base } = require('../tools/preview_planning.cjs');
const baseHandler = base.listeners('request')[0];
const output = path.resolve('tests/qq-reminders-20261101-fixes-browser');
const plans = [], operations = new Map(), writes = [];
let loseReceipt = false, failRead = false;
const json = (res,body,status=200) => {res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(body));};
function snapshot() {
  const events = plans.filter(r=>r.state==='active').map(r=>({content:r.content,at:r.at,due:Date.parse(r.at)/1000,source:'independent',all_day:true,task_id:r.task_id}));
  return {plans,events,history:[],days:7,plan_count:plans.filter(r=>r.state==='active').length,upcoming_count:events.length,today_count:events.length,enabled:true,connected:true,active_window:'08:00–24:00'};
}
const server = http.createServer(async(req,res)=>{
  try {
    const url = new URL(req.url,'http://localhost');
    if(url.pathname.startsWith('/admin/api/qqbot/reminders')) {
      if(req.method==='GET') return json(res,failRead?{error:'模拟读取失败'}:snapshot(),failRead?503:200);
      const chunks=[];for await(const chunk of req)chunks.push(chunk);
      const body=JSON.parse(Buffer.concat(chunks)), key=req.headers['idempotency-key'];
      writes.push({body,key});
      let result=operations.get(key);
      if(!result){
        const id=url.pathname.split('/')[5];
        let row=plans.find(r=>r.id===id);
        if(!row){row={id:String(plans.length+1),version:0,source:'web',state:'active'};plans.push(row);}
        if(body.action){row.state=body.action==='pause'?'paused':body.action==='resume'?'active':'cancelled';row.updated=Date.now()/1000;}
        else {
          const nextAt = row.at === body.at && row.repeat === body.repeat ? row.next_at : Date.parse(body.at)/1000;
          Object.assign(row,body,{next_at:nextAt});
        }
        row.version++;
        result={ok:true,saved:true,reminder:structuredClone(row)};operations.set(key,result);
      }
      if(loseReceipt){loseReceipt=false;res.writeHead(200,{'Content-Type':'application/json'});res.end('{');return;}
      return json(res,result);
    }
    return await baseHandler(req,res);
  }catch(error){json(res,{error:error.message},500);}
});
(async()=>{
  await fs.mkdir(output,{recursive:true});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const browser=await chromium.launch({channel:'msedge',headless:true});
  const results=[],errors=[];
  try{
    for(const width of [1440,390]){
      const context=await browser.newContext({viewport:{width,height:1000},timezoneId:'America/Los_Angeles'});
      await context.addInitScript(()=>{localStorage.setItem('qi-token','local-log-preview');localStorage.setItem('qi-visited','1');});
      await context.addInitScript(()=>{
        const interval=window.setInterval;
        window.setInterval=(callback,delay,...args)=>{
          if(delay===15000)window.__reminderTestRefresh=()=>callback(...args);
          return interval(callback,delay,...args);
        };
      });
      const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));
      await page.goto(`http://127.0.0.1:${server.address().port}/admin/#planning`);
      const tab=page.locator('[data-tab="reminders"]');await tab.waitFor();
      const tabs=await page.locator('#planning-tabs .tab').allTextContents();
      assert.deepEqual(tabs.slice(0,4).map(t=>t.trim()),['当前待办','全部待办','主动提醒','备忘录']);
      await tab.click();await page.locator('[data-reminder-act="today"]').waitFor();
      await page.locator('[data-reminder-act="all"]').click();
      await page.getByRole('button',{name:'新建提醒',exact:true}).click();
      let dialog=page.getByRole('dialog',{name:'新建主动提醒'});
      await dialog.locator('#active-reminder-content').fill(`晚上收衣服 ${width}`);
      await dialog.locator('[data-reminder-repeat] .retro-select-field').click();
      const repetition = width === 390 ? 'weekly' : 'daily';
      await page.getByRole('option',{name:width === 390 ? '每周' : '每天',exact:true}).click();
      await dialog.locator('[data-reminder-save]').click();
      await dialog.waitFor({state:'detached'});
      await page.locator('[data-reminders-root]').getByText(`晚上收衣服 ${width}`,{exact:true}).first().waitFor();
      assert.equal(plans.at(-1).repeat,repetition);assert.equal(plans.at(-1).task_id,null);
      assert.ok(plans.at(-1).at.endsWith('Z'));
      await page.screenshot({path:path.join(output,`reminders-${width}.png`),fullPage:true});
      const currentId=plans.at(-1).id;
      await page.locator(`[data-reminder-act="pause"][data-id="${currentId}"]`).click();
      await page.locator(`[data-reminder-act="resume"][data-id="${currentId}"]`).waitFor();
      await page.locator(`[data-reminder-act="resume"][data-id="${currentId}"]`).click();
      await page.locator(`[data-reminder-act="pause"][data-id="${currentId}"]`).waitFor();
      const originalAnchor = new Date(Date.now() - 8*86400000).toISOString();
      const originalNext = plans.at(-1).next_at;
      Object.assign(plans.at(-1),{at:originalAnchor,next_valid_at:originalNext});
      await Promise.all([
        page.waitForResponse(response=>response.url().endsWith('/admin/api/qqbot/reminders') && response.request().method()==='GET'),
        page.evaluate(()=>window.__reminderTestRefresh()),
      ]);
      await page.locator(`[data-reminder-act="edit"][data-id="${currentId}"]`).click();
      dialog=page.getByRole('dialog',{name:'编辑主动提醒'});
      await dialog.locator('#active-reminder-content').fill(`改后内容 ${width}`);
      await dialog.locator('[data-reminder-save]').click();await dialog.waitFor({state:'detached'});
      assert.equal(plans.at(-1).content,`改后内容 ${width}`);
      assert.equal(plans.at(-1).at,originalAnchor);
      assert.equal(plans.at(-1).next_at,originalNext);
      await page.getByRole('button',{name:'新建提醒',exact:true}).click();
      await page.getByRole('dialog',{name:'新建主动提醒'}).getByRole('button',{name:'关闭弹窗',exact:true}).click();
      await page.getByRole('button',{name:'新建提醒',exact:true}).click();
      dialog=page.getByRole('dialog',{name:'新建主动提醒'});
      await dialog.locator('#active-reminder-content').fill(`回执丢失 ${width}`);
      loseReceipt=true;
      const before=plans.length;
      await dialog.locator('[data-reminder-save]').click();
      await dialog.getByText('保存结果未确认',{exact:false}).waitFor();
      await dialog.locator('[data-reminder-save]').click();await dialog.waitFor({state:'detached'});
      assert.equal(plans.length,before+1);assert.equal(writes.at(-1).key,writes.at(-2).key);
      const cancelId=plans.at(-1).id;
      await page.locator(`[data-reminder-act="cancel"][data-id="${cancelId}"]`).click();
      const confirmDialog=page.getByRole('dialog',{name:'取消提醒',exact:true});
      await confirmDialog.getByRole('button',{name:'确认',exact:true}).click();
      await page.locator(`[data-reminder-act="cancel"][data-id="${cancelId}"]`).waitFor({state:'detached'});
      assert.equal(await page.locator(`[data-reminder-select="plan"][data-key="${cancelId}"]`).count(),0);
      await page.locator('[data-reminder-act="history"]').click();
      await page.locator(`[data-reminder-select="history"][data-key^="archive:${cancelId}:"]`).getByText('已取消',{exact:true}).waitFor();
      assert.equal(plans.at(-1).state,'cancelled');
      await page.locator('[data-reminder-act="all"]').click();
      failRead=true;await page.evaluate(()=>window.__reminderTestRefresh());
      await page.getByText('提醒读取失败：',{exact:false}).waitFor();
      failRead=false;await page.getByRole('button',{name:'重试',exact:true}).click();
      await page.locator('[data-reminder-act="today"]').waitFor();
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`no horizontal overflow ${width}`);
      await page.locator('[data-tab="all"]').click();await tab.click();
      await page.locator('[data-reminder-act="today"]').waitFor();
      results.push({width,checks:['tab-position',`create-${repetition}`,'shanghai-time','pause-resume','edit','content-edit-preserves-anchor','dismiss-reopen','lost-receipt-idempotency','cancel-history','read-retry','no-overflow','tab-remount']});
      await context.close();
    }
    assert.deepEqual(errors,[]);
    await fs.writeFile(path.join(output,'results.json'),JSON.stringify({results,errors},null,2));
    process.stdout.write(JSON.stringify({passed:results,errors})+'\n');
  }finally{await browser.close();server.close();}
})().catch(error=>{process.stderr.write(error.stack+'\n');server.close();process.exitCode=1;});
