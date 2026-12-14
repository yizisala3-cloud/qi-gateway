// Real UI and preview HTTP validation; isolated mock data, no QQ or database.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {once}=require('node:events');
const {server}=require('../tools/preview_qq_reminders.cjs');
const output=path.resolve('tests/qq-reminders-20261101-validation');
const results=[],errors=[];
const local=value=>new Date(value+8*3600000).toISOString().slice(0,16);

(async()=>{
  await fs.mkdir(output,{recursive:true});server.listen(0,'127.0.0.1');await once(server,'listening');
  const url=`http://127.0.0.1:${server.address().port}`;
  const browser=await chromium.launch({channel:'msedge',headless:true});
  try {
    for(const width of [1440,390]) {
      const context=await browser.newContext({viewport:{width,height:1000},timezoneId:'America/Los_Angeles'});
      const page=await context.newPage();
      page.on('pageerror',error=>errors.push({width,message:error.message}));
      let writes=0;
      page.on('request',request=>{if(request.url().includes('/admin/api/qqbot/reminders') && request.method()!=='GET')writes++;});
      const setTime=(dialog,value)=>dialog.locator('#active-reminder-time').evaluate((input,value)=>input._applyRetroValue(value),value);
      const open=async()=>{
        await page.locator('[data-act="reminder-new"]').click();
        const dialog=page.getByRole('dialog',{name:'新建主动提醒'});
        await dialog.locator('#active-reminder-content').fill('校验测试'+width);return dialog;
      };
      await page.goto(url+'/admin/?preview=reminders#planning');
      await page.locator('[data-reminder-act="today"]').waitFor();
      for(const repeat of ['once','daily','weekly']) {
        const dialog=await open(),before=writes;
        await dialog.locator('[data-reminder-repeat] input').evaluate((input,value)=>{input.value=value;},repeat);
        const past=local(Date.now()-86400000);
        await setTime(dialog,past);await dialog.locator('[data-reminder-save]').click();
        await dialog.getByText('提醒时间已过去，请选择未来时间',{exact:false}).waitFor();
        assert.equal(writes,before);assert.equal(await dialog.locator('#active-reminder-time').inputValue(),past);
        const timeButton=dialog.locator('[data-reminder-time] button');
        assert.equal(await timeButton.getAttribute('aria-invalid'),'true');assert.ok(await timeButton.evaluate(el=>el===document.activeElement));
        assert.ok(!await dialog.innerText().then(text=>text.includes('Bad Request') || text.includes('重复规则错误')));
        if(repeat==='once') {
          // Capture the settled 150ms border transition rather than its first frame.
          await page.waitForTimeout(200);
          assert.ok(await timeButton.evaluate(el=>el===document.activeElement));
          await page.screenshot({path:path.join(output,`past-time-${width}.png`),fullPage:true});
        }
        await setTime(dialog,local(Date.now()+3600000));await dialog.locator('[data-reminder-save]').click();
        await dialog.waitFor({state:'detached'});assert.equal(writes,before+1);
        results.push({width,case:'past-'+repeat+'-correct-and-save'});
      }
      for(const [name,value,message] of [
        ['empty-time','','请选择提醒日期和时间'],
        ['invalid-time','bad','提醒时间格式无效'],
        ['invalid-calendar','2026-02-30T10:00','提醒时间格式无效'],
      ]) {
        const dialog=await open(),before=writes;
        await setTime(dialog,value);await dialog.locator('[data-reminder-save]').click();
        await dialog.getByText(message,{exact:false}).waitFor();assert.equal(writes,before);
        assert.equal(await dialog.locator('[data-reminder-time] button').getAttribute('aria-invalid'),'true');
        await dialog.locator('[data-reminder-close]').click();results.push({width,case:name});
      }
      {
        const dialog=await open(),before=writes;
        await dialog.locator('#active-reminder-content').fill('');await dialog.locator('[data-reminder-save]').click();
        await dialog.getByText('提醒内容须为1到1000字',{exact:false}).waitFor();assert.equal(writes,before);
        assert.ok(await dialog.locator('#active-reminder-content').evaluate(el=>el===document.activeElement));
        assert.equal(await dialog.locator('[data-reminder-time] button').getAttribute('aria-invalid'),null);
        await dialog.locator('[data-reminder-close]').click();results.push({width,case:'empty-content-distinct'});
      }
      {
        const dialog=await open();
        await page.route('**/admin/api/qqbot/reminders',async route=>{
          if(route.request().method()==='GET')return route.continue();
          return route.fulfill({status:400,contentType:'application/json',body:JSON.stringify({
            error:'提醒时间已过去，请选择未来时间',error_code:'reminder_validation',details:{field:'at'}})});
        });
        await dialog.locator('[data-reminder-save]').click();
        await dialog.getByText('提醒时间已过去，请选择未来时间',{exact:false}).waitFor();
        assert.equal(await dialog.locator('[data-reminder-time] button').getAttribute('aria-invalid'),'true');
        assert.ok(!await dialog.innerText().then(text=>text.includes('Bad Request')));
        assert.ok(await dialog.locator('#active-reminder-content').isEditable());
        await page.unroute('**/admin/api/qqbot/reminders');await dialog.locator('[data-reminder-close]').click();
        results.push({width,case:'server-deadline-rejection-focuses-time'});
      }
      {
        await page.locator('[data-reminder-act="all"]').click();
        await page.locator('[data-reminder-act="edit"][data-id="preview-daily"]').click();
        const dialog=page.getByRole('dialog',{name:'编辑主动提醒'}),before=writes;
        await dialog.locator('#active-reminder-content').fill('保持原重复时间'+width);
        await dialog.locator('[data-reminder-save]').click();await dialog.waitFor({state:'detached'});
        assert.equal(writes,before+1);results.push({width,case:'past-recurring-anchor-content-edit'});
      }
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      await context.close();
    }
    assert.deepEqual(errors,[]);
    await fs.writeFile(path.join(output,'results.json'),JSON.stringify({results,errors},null,2));
    process.stdout.write(JSON.stringify({passed:results.length,errors})+'\n');
  } finally {await browser.close();server.close();}
})().catch(error=>{process.stderr.write(error.stack+'\n');server.close();process.exitCode=1;});
