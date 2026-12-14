// Local UI preview. Task creation/notes/completion mutate synthetic in-memory data only;
// never loads .env, connects to a database, or ships in Docker.
const http = require('node:http');
const { once } = require('node:events');
const { server: baseServer } = require('./preview_gateway_logs.cjs');
const baseHandler = baseServer.listeners('request')[0];
const TOKEN = 'local-log-preview';
const startedAt = Date.now();
const clock = minutes => new Date(startedAt + minutes * 60000).toISOString();
const cycleDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date(startedAt));

const examples = [
  { content: '整理网关前端改版思路，列出要调整的页面和控件', task_type: 'once',
    status: 'in_progress', estimated_minutes: 45, est_start: clock(-15),
    est_end: clock(30), actual_start: clock(-10) },
  { content: '阅读 20 分钟，记下今天最有启发的一句话', task_type: 'daily',
    status: 'pending', estimated_minutes: 20, est_start: clock(45), est_end: clock(65) },
  { content: '调整规划管理页的间距、按钮和卡片样式，检查长标题的显示效果', task_type: 'once',
    status: 'pending', estimated_minutes: 45, est_start: clock(75), est_end: clock(120),
    is_fixed: true, fixed_source: 'manual',
    window_start_at: clock(60), window_end_at: clock(150) },
  { content: '整理本周的笔记与备忘录', task_type: 'weekly', status: 'partial',
    estimated_minutes: 30, est_start: clock(135), est_end: clock(165),
    partial_note: '已整理工作笔记，生活记录还剩一半', actual_minutes: 15 },
  { content: '有空时挑一张新的桌面壁纸', task_type: 'idle', status: 'pending',
    estimated_minutes: 10 },
  { content: '把书桌收拾干净，归位散落的小物件', task_type: 'daily', status: 'deferred',
    estimated_minutes: 15, est_start: clock(-60), est_end: clock(-45) },
  { content: '散步并做一组肩颈拉伸', task_type: 'daily', status: 'completed',
    estimated_minutes: 25, est_start: clock(-110), est_end: clock(-85),
    actual_start: clock(-108), actual_end: clock(-82), actual_minutes: 26,
    actual_logged_seconds: 1560, actual_time_source: 'user', handled_at: clock(-82) },
];
const tasks = examples.map((row, index) => ({
  id: 101 + index, content: row.content, task_type: row.task_type, time_mode: 'duration',
  estimated_minutes: row.estimated_minutes, is_active: true, refresh_enabled: true,
  is_fixed: row.is_fixed || false, is_hollow: false, alarm_start: false, alarm_end: false,
  timer_minutes: null, weekdays: [0, 2, 4], target_date: cycleDate,
  has_generated_occurrence: true, created_at: clock(-1440), updated_at: clock(-60),
}));
const occurrences = examples.map((row, index) => ({
  id: 1001 + index, task_id: tasks[index].id, for_date: cycleDate, schedule_date: cycleDate,
  display_cycle_date: cycleDate, round_key: `preview-${index + 1}-${cycleDate}`,
  task_content: row.content, task_is_active: true, time_mode: 'duration',
  sort_order: index, is_hollow: false, is_limited: false, is_fixed: false,
  alarm_start: false, alarm_end: false, timer_minutes: null,
  est_start: null, est_end: null, actual_start: null, actual_end: null,
  actual_time_source: null, actual_logged_seconds: null, actual_minutes: null,
  partial_note: null, window_start_at: null, window_end_at: null,
  schedule_label: row.status === 'deferred' ? '落后' : '正常', source: 'local_preview',
  ...row,
}));
tasks[0].note = '先确定布局和交互，再逐项调整。完成后检查手机和桌面显示。';
occurrences[0].note = tasks[0].note;
tasks[1].note = '阅读后留下一个值得记住的想法。';
occurrences[1].note = tasks[1].note;
occurrences.push({ ...occurrences[1], id: 2002, status: 'completed',
  round_key: 'preview-previous-reading', note: '上次阅读的备注，后续修改时保留。',
  actual_minutes: 20, actual_logged_seconds: 1200 });
const creationKeys = new Map();
const completionKeys = new Map();
const memoTags = ['工作', '生活', '读书', '灵感', '待整理'].map((name, index) => ({
  id: index + 1, name, position: index,
}));
const memoLongContent = [
  '这是一篇用于检查阅读详情、长文排版和 Markdown 样式的测试备忘录。',
  '', '## 本轮想调整的地方', '',
  '- 看板卡片的标题、摘要与标签之间保持舒适间距。',
  '- 手机窄屏时，长标题和多个标签能够自然换行。',
  '- 阅读长文时，标题、引用和表格仍然清晰。',
  '', '> 先把想法记下来，再决定它属于哪一个标签。',
  '', '## 组件对照', '',
  '| 组件 | 需要观察的内容 |', '| --- | --- |',
  '| 标题 | 长标题的换行与行高 |', '| 标签 | 多标签时的间距 |',
  '| 正文 | 段落、列表和引用的节奏 |',
  '', '## 代码片段', '', '    const greeting = "你好，备忘录";',
  '    document.title = greeting;',
  ...Array.from({ length: 10 }, (_, index) => [
    '', `## 阅读片段 ${index + 1}`, '',
    '今天把零散的想法重新整理了一遍。记录不需要一开始就完整，有时候只是一句话，过几天回来看，才会长成一个更清晰的计划。',
    '', '试着给界面留一点呼吸的空间：内容多的时候有层次，内容少的时候也不显得空。常用的信息放在容易找到的地方，偶尔才看的细节留在阅读面板里。',
  ]).flat(),
  '', '**测试结束。** 这段长文只保存在本地预览数据中。',
].join('\n');
const memoEntries = [
  { title: '前端改版随手记', kind: 'pinned', tag_ids: [1, 4],
    content: '先让记录变得轻松，再慢慢整理。\n\n## 这次关注\n\n- 卡片间距与字体层级\n- 多标签和长标题\n- 阅读面板的正文排版' },
  { title: '每次改完页面的检查清单', kind: 'pinned', tag_ids: [1],
    content: '桌面和手机都看一遍，确认常用操作顺手。\n\n1. 看板与标签详情\n2. 搜索结果和空状态\n3. 长文、归档与回收站\n4. 深色与浅色主题' },
  { title: '一个特别长的备忘录标题：想看看文字超过一行以后，卡片高度、摘要、标签和右侧区域会怎样排列',
    tag_ids: [1], content: '这条专门观察长标题的显示效果。摘要也稍微长一点，让你能够一起检查文字换行、卡片高度以及左右内容的对齐情况。' },
  { title: '长文排版试读：把零散想法慢慢整理好', tag_ids: [1, 3], content: memoLongContent },
  { title: '一句话提醒', tag_ids: [1], content: '先完成，再打磨。' },
  { title: '本周界面观察', tag_ids: [1, 4],
    content: '试着把常用入口放近一点，把辅助说明写短一点。\n\n同一个板块超过五条时，去「查看全部」看看完整列表的效果。' },
  { title: '周末采购清单', kind: 'pinned', tag_ids: [2],
    content: '出门前看一眼，买完再慢慢补。\n\n- 牛奶、鸡蛋和燕麦\n- 番茄、蘑菇和生菜\n- 厨房纸与洗洁精\n\n**小提醒：** 带上购物袋。' },
  { title: '想做的一顿晚饭', tag_ids: [2, 4],
    content: '番茄蘑菇意面，加一份清爽的沙拉。\n\n先把酱汁小火煮浓，面条留一点面汤拌进去。饭后散步十分钟。' },
  { title: '散步时看到的东西', tag_ids: [2],
    content: '路边的树开始换颜色了。\n\n下次带相机，试着拍一组同一个路口在不同时间的光线。' },
  { title: '读书摘记：给注意力留一点余地', kind: 'pinned', tag_ids: [3],
    content: '把值得反复看的句子留下来，也写下自己的理解。\n\n> 一次只做一件事，给它足够的时间。\n\n**我的想法：** 不必把所有空隙都填满，休息也可以是计划的一部分。' },
  { title: null, tag_ids: [3, 4],
    content: '没有标题也能记下一段想法\n这一行作为摘要，观察无标题备忘录的展示。\n\n刚读完一段很喜欢的文字，先记住现在的感受，过几天再补上完整的读书笔记。' },
  { title: '一些还没成形的小点子', tag_ids: [4],
    content: '把备忘录做成一张可以随时展开的小书桌。\n\n- 用更轻的分隔线\n- 给长文留足阅读宽度\n- 标签多的时候也保持清爽' },
  { title: '暂时还不知道放哪里', tag_ids: [],
    content: '这条没有标签，用来查看「未分类」板块。\n\n有些内容先记下来就好，分类可以晚一点再说。' },
  { title: null, tag_ids: [], content: '记得给窗边的植物浇水。' },
  { title: '上周已经整理好的笔记', tag_ids: [1], status: 'archived',
    content: '这篇已经归档，留着以后查阅。\n\n用于查看归档列表中的标题、摘要和时间。' },
  { title: '读完的一本书', tag_ids: [3], status: 'archived',
    content: '读书笔记已经整理完成，先放进归档。\n\n喜欢的章节：第三章和最后一章。' },
  { title: '刚移入回收站的草稿', tag_ids: [4], status: 'deleted',
    content: '这是一条删除一小时前的测试草稿，用来检查剩余保留时间。', deleted_minutes: -60 },
  { title: '两天前删掉的临时清单', tag_ids: [2], status: 'deleted',
    content: '这条测试记录接近保留期限，用来对比回收站中的时间提示。', deleted_minutes: -2880 },
].map((row, index) => ({
  id: 301 + index, kind: 'note', status: 'active', content_version: 1,
  created_at: clock(-1440 - index * 180), updated_at: clock(-index * 35),
  archived_at: row.status === 'archived' ? clock(-index * 60) : null,
  deleted_at: row.status === 'deleted' ? clock(row.deleted_minutes) : null,
  ...row,
}));

function memoItem(entry, { detail = false, query = '' } = {}) {
  const lines = entry.content.split(/\r?\n/).map(line => line.trim().replace(/\s+/g, ' ')).filter(Boolean);
  const truncate = value => value.length > 120 ? value.slice(0, 120) + '…' : value;
  const matchIndex = entry.content.toLowerCase().indexOf(query);
  const fragment = query && matchIndex >= 0
    ? entry.content.slice(Math.max(0, matchIndex - 48), matchIndex + query.length + 48).replace(/\s+/g, ' ')
    : lines[0] || '';
  return {
    id: entry.id, kind: entry.kind, status: entry.status, title: entry.title,
    display_title: truncate(entry.title || lines[0] || ''),
    body_excerpt: truncate(lines[entry.title ? 0 : 1] || ''),
    tag_ids: entry.tag_ids, tags: memoTags.filter(tag => entry.tag_ids.includes(tag.id)),
    created_at: entry.created_at, updated_at: entry.updated_at,
    archived_at: entry.archived_at, deleted_at: entry.deleted_at,
    ...(query ? { match_fragment: fragment } : {}),
    ...(detail ? { content: entry.content, content_version: entry.content_version } : {}),
  };
}

function memoBoard() {
  const active = memoEntries.filter(entry => entry.status === 'active');
  const sections = [...memoTags, null].map(tag => {
    const members = active.filter(entry => tag ? entry.tag_ids.includes(tag.id) : !entry.tag_ids.length);
    const pinned = members.filter(entry => entry.kind === 'pinned');
    const notes = members.filter(entry => entry.kind === 'note')
      .sort((left, right) => right.created_at.localeCompare(left.created_at) || right.id - left.id);
    const items = [...pinned, ...notes].map(entry => memoItem(entry));
    return {
      tag, note_sort_mode: 'latest', items, preview: items.slice(0, 5),
      pinned_order: pinned.map(entry => entry.id), note_order: notes.map(entry => entry.id),
      pinned_count: pinned.length, note_count: notes.length,
    };
  }).filter(section => section.items.length);
  return { sections };
}

async function payloadOf(request) {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('请求必须是对象');
  if (payload.note != null && typeof payload.note !== 'string') {
    throw new Error('备注须为文本');
  }
  return payload;
}

function json(response, body, status = 200) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(body));
}

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname.startsWith('/admin/api/planning/') || url.pathname.startsWith('/admin/api/memo/')) {
      if (request.headers.authorization !== `Bearer ${TOKEN}`) {
        return json(response, { error: '请使用本地预览令牌' }, 401);
      }
      const commandMatch = url.pathname.match(/^\/admin\/api\/planning\/occurrences\/(\d+)\/command$/);
      if (commandMatch && request.method === 'POST') {
        let payload;
        try { payload = await payloadOf(request); }
        catch (error) { return json(response, { error: error.message }, 400); }
        if (payload.status !== 'completed' || typeof payload.request_key !== 'string' || !payload.request_key.trim()) {
          return json(response, { error: '此预览仅支持带请求标识的完成操作' }, 400);
        }
        const identity = JSON.stringify([commandMatch[1], payload.status, payload.actual_logged_duration || '']);
        const prior = completionKeys.get(payload.request_key);
        if (prior) return prior.identity === identity ? json(response, prior.receipt)
          : json(response, { error: '同一请求标识不能用于不同操作' }, 409);
        const occurrence = occurrences.find(row => row.id === Number(commandMatch[1]));
        if (!occurrence) return json(response, { error: '测试待办不存在' }, 404);
        if (!['pending', 'in_progress', 'partial', 'deferred'].includes(occurrence.status)) {
          return json(response, { error: '测试待办已经结束' }, 409);
        }
        const duration = payload.actual_logged_duration;
        let seconds = null;
        if (duration != null && duration !== '') {
          const match = typeof duration === 'string' && duration.trim().match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
          seconds = /^\d+$/.test(duration) ? Number(duration) * 60
            : match && match[0] ? Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0) : NaN;
          if (!Number.isSafeInteger(seconds) || seconds <= 0) {
            return json(response, { error: '测试耗时请填写分钟数或 1h30m 形式的正时长' }, 400);
          }
        }
        const now = new Date().toISOString();
        Object.assign(occurrence, { status: 'completed', actual_end: now, closed_at: now,
          handled_at: now, updated_at: now, actual_logged_seconds: seconds,
          actual_minutes: seconds == null ? null : seconds / 60,
          actual_time_source: seconds == null ? null : 'user' });
        const receipt = { occurrences: [structuredClone(occurrence)], preview: true };
        completionKeys.set(payload.request_key, { identity, receipt });
        return json(response, receipt);
      }
      const taskMatch = url.pathname.match(/^\/admin\/api\/planning\/tasks\/(\d+)$/);
      if (taskMatch) {
        const task = tasks.find(row => row.id === Number(taskMatch[1]));
        if (!task) return json(response, { error: '测试待办不存在' }, 404);
        if (request.method === 'GET') return json(response, task);
        if (request.method === 'PATCH') {
          let payload;
          try { payload = await payloadOf(request); }
          catch (error) { return json(response, { error: error.message }, 400); }
          if (!Object.hasOwn(payload, 'note')) return json(response, { error: '此预览仅支持编辑备注' }, 405);
          task.note = payload.note?.trim() || null;
          for (const row of occurrences) {
            if (row.task_id === task.id && ['pending', 'in_progress', 'deferred', 'partial'].includes(row.status)) row.note = task.note;
          }
          return json(response, task);
        }
      }
      if (request.method === 'POST' && url.pathname === '/admin/api/planning/tasks') {
        let payload;
        try { payload = await payloadOf(request); }
        catch (error) { return json(response, { error: error.message }, 400); }
        if (!payload.content?.trim()) return json(response, { error: '请填写内容' }, 400);
        const key = request.headers['idempotency-key'];
        if (key && creationKeys.has(key)) return json(response, creationKeys.get(key), 201);
        const id = Math.max(...tasks.map(row => row.id)) + 1;
        const task = { ...tasks[0], ...payload, id, note: payload.note?.trim() || null,
          task_type: payload.task_type || 'daily', estimated_minutes: Number(payload.estimated_minutes) || 30,
          created_at: clock(0), updated_at: clock(0) };
        tasks.push(task);
        occurrences.push({ ...occurrences[1], ...task, id: id + 1000, task_id: id,
          task_content: task.content, status: 'pending', round_key: `preview-created-${id}`,
          sort_order: id, actual_start: null, actual_end: null, actual_minutes: null,
          actual_logged_seconds: null, partial_note: null, est_start: null, est_end: null });
        if (key) creationKeys.set(key, task);
        return json(response, task, 201);
      }
      if (request.method !== 'GET') {
        return json(response, { error: '本地预览中的测试数据仅供查看，暂不支持保存修改' }, 405);
      }
      if (url.pathname === '/admin/api/planning/today') {
        return json(response, {
          cycle_date: cycleDate, now: new Date().toISOString(),
          progress: occurrences.filter(row => ['pending', 'in_progress', 'partial'].includes(row.status)),
          attention: occurrences.filter(row => row.status === 'deferred'),
          done: occurrences.filter(row => row.status === 'completed'), conflicts: [],
          recompute: { enabled: false, pending: false, wait_minutes: 5 },
        });
      }
      if (url.pathname === '/admin/api/planning/tasks') return json(response, tasks);
      if (url.pathname === '/admin/api/planning/occurrences') {
        return json(response, occurrences.filter(row => ['task_type', 'status', 'schedule_date']
          .every(key => !url.searchParams.get(key) || row[key] === url.searchParams.get(key))));
      }
      if (url.pathname === '/admin/api/planning/cycle') return json(response, {
        refresh_boundary_time: '06:00', daily_refresh_enabled: true,
        auto_recompute_enabled: false, auto_recompute_wait_minutes: 5, pending_boundary: null,
      });
      if (url.pathname === '/admin/api/memo/tags') return json(response, memoTags);
      if (url.pathname === '/admin/api/memo/board') return json(response, memoBoard());
      if (url.pathname === '/admin/api/memo/entries') {
        const status = url.searchParams.get('status') || 'active';
        const query = (url.searchParams.get('q') || '').trim().toLowerCase();
        if (!['active', 'archived', 'deleted'].includes(status) || (query && status !== 'active')) {
          return json(response, { error: '备忘录筛选条件不合法' }, 400);
        }
        const timeKey = status === 'archived' ? 'archived_at' : status === 'deleted' ? 'deleted_at' : 'updated_at';
        const rows = memoEntries.filter(entry => entry.status === status
          && (status !== 'deleted' || Date.parse(entry.deleted_at) > Date.now() - 72 * 3600000)
          && (!query || `${entry.title || ''}\n${entry.content}`.toLowerCase().includes(query)));
        rows.sort((left, right) => (query
          ? Number((right.title || '').toLowerCase().includes(query)) - Number((left.title || '').toLowerCase().includes(query))
          : 0) || right[query ? 'created_at' : timeKey].localeCompare(left[query ? 'created_at' : timeKey])
          || right.id - left.id);
        return json(response, rows.map(entry => memoItem(entry, { query })));
      }
      const memoMatch = url.pathname.match(/^\/admin\/api\/memo\/entries\/(\d+)$/);
      if (memoMatch) {
        const entry = memoEntries.find(row => row.id === Number(memoMatch[1]));
        if (!entry || (entry.status === 'deleted' && Date.parse(entry.deleted_at) <= Date.now() - 72 * 3600000)) {
          return json(response, { error: '测试备忘录不存在' }, 404);
        }
        return json(response, memoItem(entry, { detail: true }));
      }
      return json(response, { error: '此预览没有对应的测试记录' }, 404);
    }
    return await baseHandler(request, response);
  } catch (error) {
    process.stderr.write(JSON.stringify({ level: 'error', operation: 'planning_preview_request',
      method: request.method, route: request.url, stack: error.stack }) + '\n');
    if (!response.headersSent) return json(response, { error: '本地规划预览读取失败' }, 500);
    response.end();
  }
});
server.on('error', error => {
  process.stderr.write(JSON.stringify({ level: 'error', operation: 'planning_preview_server',
    stack: error.stack }) + '\n');
  process.exitCode = 1;
});

async function start() {
  const port = Number(process.argv[2] || 8000);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid preview port');
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  process.stdout.write(JSON.stringify({ level: 'info', operation: 'planning_preview_ready',
    url: `http://127.0.0.1:${port}/admin/`, sample_tasks: tasks.length }) + '\n');
}
if (require.main === module) start().catch(error => {
  process.stderr.write(JSON.stringify({ level: 'error', operation: 'planning_preview_start',
    stack: error.stack }) + '\n');
  process.exitCode = 1;
});
module.exports = { server };
