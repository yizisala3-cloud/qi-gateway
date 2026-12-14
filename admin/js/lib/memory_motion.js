// Presentation effects never own selection, request ordering, or persisted data.
import { icon } from '../ui.js?v=20261029-qq-planning-r2';
import { createPaperMotion } from './paper_motion.js?v=20261029-qq-planning-r2';

const ease = 'cubic-bezier(.2,.75,.25,1)';
const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function play(element, frames, options, effects) {
  if (!element?.isConnected || reduced() || typeof element.animate !== 'function') return null;
  const animation = element.animate(frames, { easing: ease, ...options });
  effects?.add(animation);
  const release = () => effects?.delete(animation);
  animation.addEventListener('finish', release, { once: true });
  animation.addEventListener('cancel', release, { once: true });
  return animation;
}

function settled(animation) {
  if (!animation || animation.playState === 'finished' || animation.playState === 'idle') return Promise.resolve();
  return new Promise(resolve => {
    animation.addEventListener('finish', resolve, { once: true });
    animation.addEventListener('cancel', resolve, { once: true });
  });
}

// This is called only after the server has accepted a memory write.
export async function acknowledgeMemorySave(button) {
  if (!button?.isConnected) return;
  button.classList.remove('memory-is-loading');
  button.removeAttribute('aria-busy');
  button.innerHTML = icon('check') + '已保存';
  button.classList.add('memory-is-success');
  await settled(play(button, [{ opacity: .7 }, { opacity: 1 }], { duration: 260 }));
}

export function createMemoryMotion(host, panel) {
  const paper = createPaperMotion(host);
  const effects = new Set();
  const details = new Map();
  const buttonStates = new Map();
  const timers = new Set();
  const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
  let disposed = false, frame = null, pageEffect = null, previousId = null, direction = 1;
  host.classList.add('memory-motion-ready');

  function cancelPage() {
    pageEffect?.cancel();
    pageEffect = null;
  }

  function beginDetail(id) {
    if (disposed) return;
    direction = previousId !== null && Number(id) < previousId ? -1 : 1;
    previousId = Number(id);
    cancelPage();
    if (panel.el.querySelector('.detail-title')?.textContent.trim()) {
      pageEffect = play(panel.body, [{ opacity: 1 }, { opacity: .45 }], { duration: 100, fill: 'forwards' }, effects);
    }
  }

  const originalRender = panel.render;
  panel.render = content => {
    cancelPage();
    originalRender(content);
    if (!disposed && content.title) {
      pageEffect = play(panel.body, [
        { opacity: .15, transform: `translateX(${direction * 8}px)` },
        { opacity: 1, transform: 'translateX(0)' },
      ], { duration: 250 }, effects);
    }
  };

  function renderList(list, html) {
    if (!disposed) paper.renderList(list, html);
  }

  function syncTabs() {
    if (disposed) return;
    const bar = host.querySelector('.subtabs');
    const active = bar?.querySelector('.subtab.active');
    if (!active) return;
    const x = `${active.offsetLeft}px`, width = `${active.offsetWidth}px`;
    if (bar.style.getPropertyValue('--memory-tab-x') !== x) bar.style.setProperty('--memory-tab-x', x);
    if (bar.style.getPropertyValue('--memory-tab-width') !== width) bar.style.setProperty('--memory-tab-width', width);
    bar.classList.add('memory-tabs-ready');
  }

  const resize = new ResizeObserver(() => {
    if (frame === null) frame = requestAnimationFrame(() => { frame = null; syncTabs(); });
    if (details.size) panel.refreshLayout();
  });
  resize.observe(host);

  function finishDetails(el, record, commit) {
    if (details.get(el) !== record) return;
    details.delete(el);
    resize.unobserve(el);
    if (commit) el.open = record.expanded;
    el.style.removeProperty('overflow');
    panel.refreshLayout();
  }

  function onSummary(event) {
    const summary = event.target.closest('.memory-more > summary');
    if (!summary || !host.contains(summary) || event.defaultPrevented || event.button > 0) return;
    event.preventDefault();
    const el = summary.parentElement;
    const old = details.get(el);
    const expanded = !(old ? old.expanded : el.open);
    const start = el.getBoundingClientRect().height;
    if (old) {
      details.delete(el);
      old.animation?.cancel();
    }
    el.open = true;
    const end = expanded ? el.offsetHeight : summary.offsetHeight + 2;
    if (reduced()) {
      resize.unobserve(el);
      el.style.removeProperty('overflow');
      el.open = expanded;
      panel.refreshLayout(); return;
    }
    el.style.overflow = 'hidden';
    const record = { expanded, animation: null };
    details.set(el, record);
    resize.observe(el);
    record.animation = play(el, [{ height: `${start}px` }, { height: `${end}px` }], { duration: 220 }, effects);
    if (!record.animation) { finishDetails(el, record, true); return; }
    record.animation.addEventListener('finish', () => finishDetails(el, record, true), { once: true });
    record.animation.addEventListener('cancel', () => finishDetails(el, record, false), { once: true });
  }
  host.addEventListener('click', onSummary);

  function busy(button) {
    if (!button?.isConnected || button.classList.contains('memory-is-loading')) return () => {};
    const previous = buttonStates.get(button);
    if (previous) {
      buttonStates.delete(button);
      button.classList.remove('memory-is-success');
      button.querySelector('.ico')?.remove();
      button.insertAdjacentHTML('afterbegin', previous.svg);
    }
    const record = { disabled: button.disabled, svg: button.querySelector('.ico')?.outerHTML || '' };
    buttonStates.set(button, record);
    button.disabled = true;
    button.classList.add('memory-is-loading');
    button.setAttribute('aria-busy', 'true');
    return success => {
      if (buttonStates.get(button) !== record) return;
      button.classList.remove('memory-is-loading');
      button.removeAttribute('aria-busy');
      button.disabled = record.disabled;
      if (!success || !button.isConnected || disposed) { buttonStates.delete(button); return; }
      button.querySelector('.ico')?.remove();
      button.insertAdjacentHTML('afterbegin', icon('check'));
      button.classList.add('memory-is-success');
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (buttonStates.get(button) !== record) return;
        buttonStates.delete(button);
        button.classList.remove('memory-is-success');
        button.querySelector('.ico')?.remove();
        button.insertAdjacentHTML('afterbegin', record.svg);
      }, 650);
      timers.add(timer);
    };
  }

  async function removeCard(card) {
    if (!disposed && card?.isConnected) paper.removeCard(card);
  }

  const preferenceChanged = () => {
    if (!preference.matches) return;
    cancelPage();
    for (const [el, record] of [...details]) {
      details.delete(el);
      record.animation?.cancel();
      resize.unobserve(el);
      el.open = record.expanded;
      el.style.removeProperty('overflow');
    }
    effects.forEach(animation => animation.cancel());
    effects.clear();
    panel.refreshLayout();
  };
  preference.addEventListener('change', preferenceChanged);

  return { renderList, syncTabs, beginDetail, cancelPage, busy, removeCard,
    dispose() {
      paper.dispose();
      disposed = true;
      preference.removeEventListener('change', preferenceChanged);
      host.removeEventListener('click', onSummary);
      resize.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
      effects.forEach(animation => animation.cancel());
      effects.clear();
      details.forEach((record, el) => { el.open = record.expanded; el.style.removeProperty('overflow'); });
      details.clear();
      timers.forEach(timer => clearTimeout(timer));
      timers.clear();
      buttonStates.forEach((record, button) => {
        button.disabled = record.disabled;
        button.classList.remove('memory-is-loading', 'memory-is-success');
        button.removeAttribute('aria-busy');
        button.querySelector('.ico')?.remove();
        button.insertAdjacentHTML('afterbegin', record.svg);
      });
      buttonStates.clear();
      panel.render = originalRender;
      host.classList.remove('memory-motion-ready');
    },
  };
}
