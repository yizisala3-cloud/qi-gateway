// pages/persona.js - 人设与规则：人设 / 用户资料 / 互动规则
import { esc, gw } from '../api.js?v=20261029-qq-planning-r2';
import { loading, tag, toast, modal, delegate, icon } from '../ui.js?v=20261029-qq-planning-r2';
import { createMemoryBrowser } from './_memory_browser.js?v=20261029-qq-planning-r2';
import { preservePersonaText } from '../lib/persona_text.js?v=20261028-persona-fixes-r1';
import { bindCharacterCount } from '../lib/inline_stats.js?v=20261029-qq-planning-r2';

const VIEW_TABS = [
  { key: 'persona', label: '人设' },
  { key: 'profile', label: '用户资料' },
  { key: 'rule', label: '互动规则' },
];

export default {
  view: 'persona',
  browser: null,

  async mount(root, params = {}) {
    this.mountToken = Symbol('persona-mount');
    this.loadGeneration = 0;
    this.editorOpening = false;
    this.root = root;
    this.browser = null;
    const initial = { persona: 'persona', profile: 'profile', rule: 'rule' }[params.tab] || 'persona';
    this.renderShell(initial);
    this.removeDelegation = delegate(this.root, {
      tab: async (el) => {
        this.renderShell(el.dataset.tab);
        await this.renderView();
      },
      edit: (el) => this.openChannelEditor(el.dataset.channel, el.dataset.profile),
      'edit-channel': (el) => this.openChannelEditor(el.dataset.channel, el.dataset.profile),
      'add-channel': (el) => this.openChannelEditor(el.dataset.channel, null, true),
      'activate-channel': (el) => this.activatePersona(el.dataset.channel, el.dataset.profile, el.dataset.version),
      'reload-persona': () => this.renderView(),
    });
    await this.renderView();
  },

  renderShell(view) {
    this.browser?.destroy();
    this.browser = null;
    this.view = view;
    this.root.innerHTML = `
      <div class="toolbar" style="margin-bottom:14px">
        <div class="tabs" role="tablist">
          ${VIEW_TABS.map((t) => `<button class="tab ${this.view === t.key ? 'active' : ''}" data-act="tab" data-tab="${t.key}">${t.label}</button>`).join('')}
        </div>
      </div>
      <div id="persona-view"></div>`;
  },

  async renderView() {
    const host = this.root.querySelector('#persona-view');
    if (this.view === 'persona') {
      this.browser = null;
      host.classList.remove('page-with-detail');
      await this.renderPersonaList(host);
    } else {
      this.browser = createMemoryBrowser({
        host,
        lockedType: this.view === 'profile' ? 'profile' : 'interaction_rule',
        showTypeFilter: false,
        defaultView: 'library',
      });
      await this.browser.mount();
    }
  },

  /* ----- 人设 ----- */
  async renderPersonaList(host) {
    const token = this.mountToken;
    const generation = ++this.loadGeneration;
    host.innerHTML = loading();
    const channels = ['default', 'qq', 'sky'];
    const results = await Promise.allSettled(channels.map(channel => gw('/admin/api/persona/channels/' + channel)));
    if (token !== this.mountToken || generation !== this.loadGeneration
        || this.view !== 'persona' || this.root.querySelector('#persona-view') !== host) return;
    host.innerHTML = channels.map((channel, index) => this.renderChannelCard(channel, results[index])).join('');
  },

  validChannelPersona(value, channel) {
    return value?.channel === channel && typeof value.content === 'string'
      && typeof value.updated_at === 'string' && !!value.updated_at
      && Array.isArray(value.profiles) && value.profiles.length > 0
      && value.profiles.filter(p => p.id === value.active_id).length === 1;
  },

  renderChannelCard(channel, result) {
    const name = { default: '默认人设', qq: 'QQBot 人设', sky: '光遇人设' }[channel];
    const doc = result.status === 'fulfilled' ? result.value : null;
    if (!this.validChannelPersona(doc, channel)) {
      const error = result.status === 'rejected' ? result.reason.message : '未收到有效的人设数据。';
      return '<div class="mem-card" data-persona-channel="' + channel + '"><div class="mem-title">' + name
        + '</div><p role="alert">读取失败：' + esc(error)
        + '</p><button class="btn btn-secondary btn-sm" data-act="reload-persona">重新读取</button></div>';
    }
    return '<section data-persona-group="' + channel + '" class="mt16"><div class="toolbar"><strong>' + name
      + '</strong><span class="grow"></span><button class="btn btn-primary btn-sm" data-act="add-channel" data-channel="' + channel
      + '">新增人设</button></div>' + doc.profiles.map(p => {
        const active = p.id === doc.active_id;
        return '<div class="mem-card" data-persona-channel="' + channel + '" data-profile-id="' + esc(p.id)
          + '" style="cursor:default"><div class="card-top"><div class="card-main"><div class="mem-title">'
          + esc(p.name) + ' ' + tag(active ? '启用中' : '已停用', active ? 'green' : 'muted')
          + '</div><div class="mem-snippet">' + esc(p.content.slice(0, 200) || '暂无提示词内容')
          + '</div><div class="card-meta">' + name + ' · 更新于 ' + esc(fmtUpdatedAt(doc.updated_at))
          + '</div></div><div class="card-side"><button class="btn btn-secondary btn-sm" data-act="activate-channel" data-channel="'
          + channel + '" data-profile="' + esc(p.id) + '" data-version="' + esc(doc.updated_at)
          + '" ' + (active || !p.content.trim() ? 'disabled' : '') + '>' + (active ? '启用中' : '启用')
          + '</button><button class="btn btn-secondary btn-sm" data-act="' + (channel === 'default' ? 'edit' : 'edit-channel')
          + '" data-channel="' + channel + '" data-profile="' + esc(p.id) + '">' + icon('edit') + '编辑</button></div></div></div>';
      }).join('') + '</section>';
  },

  async activatePersona(channel, profileId, version) {
    if (this.activating || this.editorOpening || this.editorClose) return;
    this.activating = true;
    const token = this.mountToken;
    this.root.querySelectorAll('[data-act="activate-channel"]').forEach(el => { el.disabled = true; });
    try {
      await gw('/admin/api/persona/channels/' + channel + '/' + encodeURIComponent(profileId) + '/activate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ updated_at: version }),
      });
      if (token === this.mountToken) toast('已切换启用的人设');
    } catch (error) {
      if (token === this.mountToken) toast('切换未能确认：' + error.message + '，正在重新读取。', 'err');
    } finally {
      this.activating = false;
      if (token === this.mountToken && this.view === 'persona') await this.renderView();
    }
  },

  async openChannelEditor(channel, profileId = null, creating = false) {
    if (!['default', 'qq', 'sky'].includes(channel) || this.editorOpening || this.editorClose) return;
    const token = this.mountToken;
    const host = this.root.querySelector('#persona-view');
    this.editorOpening = true;
    let p;
    try {
      p = await gw('/admin/api/persona/channels/' + channel + (!creating && profileId ? '?profile_id=' + encodeURIComponent(profileId) : ''));
      if (!this.validChannelPersona(p, channel)) throw new Error('未收到有效的人设数据');
    } catch (error) {
      if (token === this.mountToken && this.view === 'persona') toast(`人设读取失败：${error.message}`, 'err');
      return;
    } finally {
      if (token === this.mountToken) this.editorOpening = false;
    }
    if (token !== this.mountToken || this.view !== 'persona' || this.root.querySelector('#persona-view') !== host) return;
    let saving = false;
    let isNew = creating;
    profileId = creating ? crypto.randomUUID() : p.profile_id;
    if (creating) p = { ...p, profile_id: profileId, name: '', content: '' };
    const channelName = { default: '默认', qq: 'QQBot', sky: '光遇' }[channel];
    const textareaId = channel === 'default' ? 'ed-content' : 'channel-persona-content';
    const { root, close } = modal({
      title: `${creating ? '新增' : '编辑'}${channelName}人设`,
      body: `<div class="field"><label for="persona-name">人设名称</label><input id="persona-name" maxlength="200"></div>
        <div class="field"><label for="${textareaId}">提示词内容</label><textarea id="${textareaId}" rows="16"></textarea></div>
        <p class="muted text-sm" data-help-note="人设生效范围">${creating ? '新建后默认停用，填写正文后可启用。' : '仅当这份人设启用时用于' + channelName + '后续的新回复。'}</p>
        <p class="text-sm" id="channel-persona-error" role="alert"></p>
        <div id="channel-persona-recovery" hidden>
          <button class="btn btn-secondary btn-sm" data-reload>重新读取（保留草稿）</button>
          <div id="channel-persona-conflict" hidden>
            <p class="text-sm">已保存的内容有其他修改。当前草稿已保留，请核对后选择。</p>
            <p class="text-sm" id="channel-persona-latest-name"></p><div class="field"><label for="channel-persona-latest">最新已保存内容</label><textarea id="channel-persona-latest" rows="6" readonly></textarea></div>
            <button class="btn btn-secondary btn-sm" data-use-latest>使用最新内容（替换当前草稿）</button>
            <button class="btn btn-secondary btn-sm" data-overwrite>用当前草稿覆盖此版本</button>
          </div>
        </div>`,
      footer: '<span class="inline-stat inline-stat-small persona-content-count" data-content-count></span><button class="btn btn-secondary" data-cancel>取消</button><button class="btn btn-primary" data-save>保存</button>',
      onMaskClose: () => { if (!saving) close(); },
      onDismiss: () => { if (this.editorClose === close) this.editorClose = null; },
    });
    this.editorClose = close;
    const textarea = root.querySelector('#' + textareaId);
    const nameInput = root.querySelector('#persona-name');
    nameInput.value = p.name;
    const text = preservePersonaText(textarea, p.content);
    const updateCharacterCount = bindCharacterCount(textarea, root.querySelector('[data-content-count]'));
    const feedback = root.querySelector('#channel-persona-error');
    const recovery = root.querySelector('#channel-persona-recovery');
    const conflictPanel = root.querySelector('#channel-persona-conflict');
    let pendingAttempt = null;
    let needsRecheck = false;
    let conflict = null;
    const setBusy = value => {
      saving = value;
      root.querySelectorAll('button').forEach(el => { el.disabled = value; });
      textarea.disabled = value;
      nameInput.disabled = value;
    };
    const clearRecovery = () => {
      pendingAttempt = null;
      needsRecheck = false;
      conflict = null;
      recovery.hidden = true;
      conflictPanel.hidden = true;
    };
    const recheck = async () => {
      if (saving) return false;
      setBusy(true);
      try {
        const document = await gw('/admin/api/persona/channels/' + channel);
        const profile = document.profiles?.find(item => item.id === profileId);
        const latest = profile ? { ...document, profile_id: profile.id, name: profile.name, content: profile.content }
          : { ...document, profile_id: profileId, name: '', content: '' };
        if (!root.isConnected) return false;
        if (!this.validChannelPersona(latest, channel)) throw new Error('未收到有效的人设数据');
        if (!profile && !isNew) throw new Error('这份人设已不存在，请保留草稿后重新读取');
        const unchanged = (!profile && isNew) || (latest.content === p.content && latest.name === p.name);
        const ownSave = pendingAttempt?.mayHaveCommitted && profile && latest.content === pendingAttempt.content
          && latest.name === pendingAttempt.name;
        if (unchanged || ownSave) {
          p = latest;
          isNew = !profile;
          clearRecovery();
          feedback.textContent = ownSave ? '已核对上次保存成功，当前草稿已保留，可以继续保存。'
            : '已核对当前版本，草稿已保留，可以继续保存。';
          return true;
        }
        conflict = latest;
        needsRecheck = true;
        recovery.hidden = false;
        conflictPanel.hidden = false;
        root.querySelector('#channel-persona-latest').value = latest.content;
        root.querySelector('#channel-persona-latest-name').textContent = '人设名称：' + latest.name;
        feedback.textContent = '检测到其他版本，当前草稿已保留。请核对最新内容后选择如何继续。';
        return false;
      } catch (error) {
        if (root.isConnected) feedback.textContent = `重新读取失败：${error.message}（草稿已保留）`;
        return false;
      } finally {
        setBusy(false);
      }
    };
    root.querySelector('[data-cancel]').onclick = () => { if (!saving) close(); };
    root.querySelector('[data-reload]').onclick = recheck;
    root.querySelector('[data-use-latest]').onclick = () => {
      if (saving || !conflict) return;
      p = conflict;
      isNew = false;
      nameInput.value = p.name;
      text.replace(p.content);
      updateCharacterCount();
      clearRecovery();
      feedback.textContent = '已使用最新内容替换当前草稿，可继续编辑。';
    };
    root.querySelector('[data-overwrite]').onclick = async () => {
      if (saving || !conflict) return;
      // The explicit choice targets this reviewed version only. A newer save
      // still fails the server's compare-and-swap and needs another decision.
      p = conflict;
      isNew = false;
      clearRecovery();
      await root.querySelector('[data-save]').onclick();
    };
    root.querySelector('[data-save]').onclick = async () => {
      if (saving) return;
      if (needsRecheck && !await recheck()) return;
      if (!root.isConnected) return;
      const content = text.read();
      const name = nameInput.value.trim();
      if (!name || name.length > 200 || content.length > 100000 || (!isNew && p.active_id === profileId && !content.trim())) {
        feedback.textContent = '名称必填且最多200字；正文最多100000字，启用中的正文不能为空。';
        return;
      }
      setBusy(true);
      feedback.textContent = '';
      const attempt = { content, name, updated_at: p.updated_at, mayHaveCommitted: false };
      try {
        const saved = await gw(`/admin/api/persona/channels/${channel}`, {
          method: isNew ? 'POST' : 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ profile_id: profileId, name, content, updated_at: p.updated_at }),
        });
        if (!this.validChannelPersona(saved, channel) || saved.profile_id !== profileId || saved.content !== content || saved.name !== name) {
          throw new Error('保存结果未能确认，请保留草稿后重新读取');
        }
        close();
        if (token === this.mountToken && this.view === 'persona') {
          toast(`${channelName}人设已保存${isNew ? '（默认停用）' : ''}`);
          await this.renderView();
        }
      } catch (error) {
        attempt.mayHaveCommitted = error.resultUnknown || !error.status || error.status >= 500;
        pendingAttempt = attempt;
        needsRecheck = true;
        recovery.hidden = false;
        conflict = null;
        conflictPanel.hidden = true;
        if (root.isConnected) feedback.textContent = error.resultUnknown
          ? '保存结果未能确认，草稿已保留。可重新读取核对，或再次保存时先核对。'
          : `保存未完成：${error.message}（草稿已保留，可重新读取核对）`;
      } finally {
        setBusy(false);
      }
    };
  },

  unmount() {
    this.mountToken = null;
    this.editorClose?.();
    this.browser?.destroy();
    this.browser = null;
    this.removeDelegation?.();
  },
};

function fmtUpdatedAt(value) {
  if (!value) return '-';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString('zh-CN', { hour12: false });
}
