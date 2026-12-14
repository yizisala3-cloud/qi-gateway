// Local visual preview only. No dotenv, real QQ, model, or database connections.
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { server: planning } = require('./preview_planning.cjs');
const planningHandler = planning.listeners('request')[0];
const TOKEN = 'local-log-preview';
const started = Date.now()/1000;
const iso = seconds => new Date(seconds*1000).toISOString();
const day = seconds => new Intl.DateTimeFormat('en-CA', { timeZone:'Asia/Shanghai', year:'numeric',month:'2-digit',day:'2-digit' }).format(new Date(seconds*1000));
const clockToday = time => Date.parse(`${day(started)}T${time}+08:00`)/1000;
const later = time => clockToday(time) > started ? clockToday(time) : clockToday(time)+86400;
function next(anchor, repeat, now) {
  const first = Date.parse(anchor)/1000;
  if(first > now) return first;
  if(repeat === 'once') return null;
  const step = repeat === 'daily' ? 86400 : 7*86400;
  return first + (Math.floor((now-first)/step)+1)*step;
}
const plans = [
  {id:'preview-once', content:'十分钟后提醒我关火', repeat:'once', at:iso(started+600), source:'qq_direct', state:'active'},
  {id:'preview-daily', content:'晚上十点提醒我收衣服', repeat:'daily', at:iso(later('22:00:00')-7*86400), source:'web', state:'active'},
  {id:'preview-weekly', content:'每周整理读书笔记，留下本周最喜欢的一句话', repeat:'weekly', at:iso(started+2*86400+3600), source:'qq_confirm', state:'active',task_id:102},
  {id:'preview-paused', content:'睡前喝一杯温水', repeat:'daily', at:iso(later('23:00:00')), source:'web', state:'paused'},
  {id:'preview-finished', content:'出门前带好雨伞和钥匙', repeat:'once', at:iso(started-3600), source:'qq_direct', state:'completed'},
].map(row=>({...row,version:1,task_id:row.task_id||null,next_at:next(row.at,row.repeat,started),all_day:true,created:started-86400,updated:started-300}));
const history = [
  {key:'history-1',reminder_id:'preview-finished',repeat:'once',task_id:null,source:'independent',content:'出门前带好雨伞和钥匙',at:iso(started-3600),due:started-3600,status:'confirmed'},
  {key:'history-2',content:'饭后散步十分钟',at:iso(started-7200),due:started-7200,status:'unknown'},
  {key:'history-3',content:'提醒我给阳台的花浇水',at:iso(started-86400),due:started-86400,status:'missed'},
];
const operations = new Map();
function snapshot() {
  const now = Date.now()/1000, end = now+7*86400, events = [];
  for(const row of plans.filter(row=>row.state==='active')) {
    let due = next(row.at,row.repeat,now);
    while(due !== null && due < end) {
      events.push({key:`${row.id}:${due}`,reminder_id:row.id,at:iso(due),due,content:row.content,source:'independent',repeat:row.repeat,task_id:row.task_id,all_day:true});
      due = next(row.at,row.repeat,due);
    }
  }
  for(const [offset,content,source,task_id] of [[1800,'阅读二十分钟，记下一句喜欢的话','planning',102],[5400,'整理前端改版思路，稍后问问进展','followup',101]]) {
    const due = started+offset;
    if(due >= now) events.push({key:`${source}:${due}`,at:iso(due),due,content,source,task_id,kind:'start',all_day:source==='planning',blocked_by_window:false});
  }
  events.sort((left,right)=>left.due-right.due);
  const allEvents=events.filter((event,index)=>!event.reminder_id || events.findIndex(other=>other.reminder_id===event.reminder_id)===index);
  const todayStart=Date.parse(`${day(now)}T00:00:00+08:00`)/1000;
  return {plans:plans.map(row=>({...row,next_valid_at:next(row.at,row.repeat,now)})),
    reminder_states:plans.map(({id,version,state})=>({id,version,state})),events,all_events:allEvents,
    history:history.filter(event=>event.due>now-72*3600).map(event=>({...event,expires_at:iso(event.due+72*3600)})),days:7,
    server_now:iso(now),history_keep_seconds:72*3600,
    today_start:iso(todayStart),today_end:iso(todayStart+86400),
    plan_count:plans.filter(row=>row.state==='active').length+2,upcoming_count:events.length,
    today_count:events.filter(event=>day(event.due)===day(now)).length,timezone:'Asia/Shanghai',
    enabled:true,connected:true,active_window:'08:00–24:00',warning:'',planning_truncated:false};
}
const json = (res,body,status=200)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(body));};
const bootstrap = `<script>
localStorage.setItem('qi-token','${TOKEN}');localStorage.setItem('qi-visited','1');
const previewObserver=new MutationObserver(()=>{const tab=document.querySelector('[data-tab="reminders"]');if(tab){previewObserver.disconnect();tab.click();}});
previewObserver.observe(document.documentElement,{childList:true,subtree:true});
</script>`;
const server = http.createServer(async(req,res)=>{
  try {
    const url = new URL(req.url,'http://127.0.0.1');
    if(url.pathname==='/admin/' && url.searchParams.get('preview')==='reminders') {
      const html = await fs.readFile(path.join(__dirname,'../admin/index.html'),'utf8');
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
      return res.end(html.replace('<head>','<head>'+bootstrap).replace('</body>',
        '<div style="position:fixed;right:18px;bottom:14px;z-index:90;padding:6px 12px;background:var(--bg-card,#f9f2e5);border:1px solid var(--line,#bca477);border-radius:6px;font:12px sans-serif;pointer-events:none">本地预览 · 模拟数据 · 不发送QQ</div></body>'));
    }
    if(url.pathname.startsWith('/admin/api/qqbot/reminders')) {
      if(req.headers.authorization!==`Bearer ${TOKEN}`) return json(res,{error:'请使用本地预览令牌'},401);
      if(req.method==='GET') return json(res,snapshot());
      if(!['POST','PATCH'].includes(req.method)) return json(res,{error:'操作不支持'},405);
      const chunks=[];let size=0;
      for await(const chunk of req){size+=chunk.length;if(size>16384)return json(res,{error:'请求过长'},413);chunks.push(chunk);}
      const body=JSON.parse(Buffer.concat(chunks)),key=req.headers['idempotency-key'];
      if(!key)return json(res,{error:'缺少操作标识'},400);
      const signature=JSON.stringify([req.method,url.pathname,body]);
      if(operations.has(key)) {
        const old=operations.get(key);
        return old.signature===signature ? json(res,old.result) : json(res,{error:'操作标识已使用'},409);
      }
      let row=plans.find(row=>row.id===url.pathname.split('/')[5]);
      if(req.method==='PATCH' && !row)return json(res,{error:'提醒不存在'},404);
      if(row && row.version!==body.version)return json(res,{error:'提醒已改变，请刷新'},409);
      const now=Date.now()/1000;
      if(body.action) {
        if(!row || !['pause','resume','cancel'].includes(body.action))return json(res,{error:'操作无效'},400);
        const future=next(row.at,row.repeat,now);
        if(body.action==='resume' && future===null)return json(res,{error:'时间已过，请修改时间'},400);
        row.state={pause:'paused',resume:'active',cancel:'cancelled'}[body.action];
        if(body.action==='resume')row.next_at=future;
      } else {
        const at=Date.parse(body.at)/1000;
        const same=!!row && Date.parse(row.at)/1000===at && row.repeat===body.repeat;
        const invalid=(error,field)=>json(res,{error,error_code:'reminder_validation',details:{field}},400);
        if(typeof body.content!=='string' || !body.content.trim() || body.content.length>1000)return invalid('提醒内容须为1到1000字','content');
        if(!Number.isFinite(at))return invalid('提醒时间格式无效，请重新选择日期和时间','at');
        if(!['once','daily','weekly'].includes(body.repeat))return invalid('请选择单次、每天或每周的重复规则','repeat');
        if(!same && at<=now)return invalid('提醒时间已过去，请选择未来时间','at');
        if(!row){row={id:randomUUID(),version:0,source:'web',created:now,state:'active',all_day:true};plans.push(row);}
        Object.assign(row,{content:body.content.trim(),task_id:body.task_id??null});
        if(!same)Object.assign(row,{at:body.at,repeat:body.repeat,next_at:at,state:row.state==='paused'?'paused':'active'});
      }
      row.version++;row.updated=now;
      const result={ok:true,saved:true,reminder:structuredClone(row)};
      operations.set(key,{signature,result});
      return json(res,result);
    }
    return await planningHandler(req,res);
  } catch(error) {
    process.stderr.write(JSON.stringify({level:'error',operation:'reminder_preview_request',route:req.url,stack:error.stack})+'\n');
    if(!res.headersSent)return json(res,{error:'本地预览处理失败'},500);
    res.end();
  }
});
async function start() {
  const port=Number(process.argv[2]||8011);
  if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('预览端口无效');
  server.listen(port,'127.0.0.1');await once(server,'listening');
  process.stdout.write(JSON.stringify({level:'info',operation:'reminder_preview_ready',url:`http://127.0.0.1:${port}/admin/?preview=reminders#planning`})+'\n');
}
if(require.main===module)start().catch(error=>{process.stderr.write(JSON.stringify({level:'error',operation:'reminder_preview_start',stack:error.stack})+'\n');process.exitCode=1;});
module.exports={server,plans};
