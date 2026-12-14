// Small paper interactions using vendored MIT AutoAnimate and VanillaTilt.
import autoAnimate, { getTransitionSizes } from '../../assets/vendor/auto-animate-0.10.0.js';
import VanillaTilt from '../../assets/vendor/vanilla-tilt-1.8.1.js';

class PaperCardTilt extends VanillaTilt {
  onMouseEnter() {
    // Let the browser repaint the text at the current scale as the pointer moves.
    this.updateElementPosition();
    this.setTransition();
  }

  reset() {
    if (!this.element) return;
    this.onMouseEnter();
    this.element.style.transform = '';
  }
}

export function cardKey(el) {
  if (el.matches('.plan-item[data-occ]')) return `occ:${el.dataset.occ}`;
  if (el.matches('.plan-item[data-occ-all]')) return `history:${el.dataset.occAll}`;
  if (el.matches('.plan-item[data-task]')) return `task:${el.dataset.task}`;
  if (el.matches('.mem-card[data-id][data-act]')) return `${el.dataset.act}:${el.dataset.id}`;
  return null;
}

export function createPaperMotion(host) {
  if (getComputedStyle(host).getPropertyValue?.('--paper-motion-enabled').trim() !== '1'
      || typeof window.matchMedia !== 'function' || typeof MutationObserver !== 'function') {
    return { renderList(list, html) { if (list) list.innerHTML = html; },
      celebrateCompletion() {}, removeCard(card) { card?.remove(); }, dispose() {} };
  }
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const mouse = window.matchMedia('(hover: hover) and (pointer: fine)');
  const lists = new Map(), tilts = new Map(), celebrations = new Set();
  const ease = 'cubic-bezier(.2,.75,.25,1)';
  let disposed = false, scanFrame = 0, resumeFrame = 0;
  const enabled = () => !disposed && !reduced.matches && !document.hidden
    && getComputedStyle(host).getPropertyValue('--paper-motion-enabled').trim() === '1';
  const dragging = () => !!host.querySelector('.reordering, .is-dragging') || document.body.classList.contains('memo-dragging');

  function clearCelebrations() { celebrations.forEach(clean => clean()); }
  function syncMotion() {
    scanFrame = 0;
    const canTilt = enabled() && mouse.matches;
    for (const [card, tilt] of tilts) {
      if (!canTilt || !host.contains(card)) {
        tilt.destroy();
        card.classList.remove('paper-card-lift');
        tilts.delete(card);
      }
    }
    for (const [list, controller] of lists) {
      if (!host.contains(list)) { controller.destroy(); lists.delete(list); }
    }
    if (!canTilt) return;
    host.querySelectorAll('.mem-card[data-act="open-mem"], .mem-card[data-act="open-req"]').forEach(card => {
      if (tilts.has(card)) return;
      const tilt = new PaperCardTilt(card, {
        max: 1.6, perspective: 1500, scale: 1.006, speed: 350, glare: false, gyroscope: false,
      });
      tilts.set(card, tilt);
      card.classList.add('paper-card-lift');
    });
  }
  function scheduleScan() { if (!disposed && !scanFrame) scanFrame = requestAnimationFrame(syncMotion); }
  const observer = new MutationObserver(scheduleScan);
  observer.observe(host, { childList: true, subtree: true });

  function renderList(list, html, { skip = false } = {}) {
    if (disposed || !list?.isConnected) return;
    const template = document.createElement('template');
    template.innerHTML = html;
    const incoming = [...template.content.children];
    const slots = [...list.children].filter(el => el.classList.contains('paper-completion-slot'));
    const before = new Map([...list.children].map(el => [cardKey(el), el]).filter(([key]) => key));
    const controller = lists.get(list);
    if (skip || !enabled()) controller?.disable(); else controller?.enable();
    if ((!before.size && !list.querySelector('.paper-completion-slot')) || !incoming.every(el => cardKey(el))) {
      list.replaceChildren(...slots, ...incoming);
    } else {
      const keys = new Set(incoming.map(cardKey));
      for (const el of [...list.children]) if (!el.classList.contains('paper-completion-slot') && !keys.has(cardKey(el))) el.remove();
      let cursor = list.firstElementChild;
      for (const fresh of incoming) {
        while (cursor?.classList.contains('paper-completion-slot')) cursor = cursor.nextElementSibling;
        const el = before.get(cardKey(fresh)) || fresh;
        if (el !== fresh) {
          if (el.innerHTML !== fresh.innerHTML) el.innerHTML = fresh.innerHTML;
          el.className = fresh.className;
          if (tilts.has(el)) el.classList.add('paper-card-lift');
          for (const attr of fresh.attributes) {
            if (!['class', 'style'].includes(attr.name)) el.setAttribute(attr.name, attr.value);
          }
        }
        if (el !== cursor) list.insertBefore(el, cursor);
        cursor = el.nextElementSibling;
      }
    }
    if (!controller && incoming.some(cardKey) && enabled()) {
      try {
        const motion = autoAnimate(list, (el, action, previous, next) => {
          if (action === 'remove') {
            // AutoAnimate normally reinserts outgoing DOM. Remove immediately:
            // business queries and drag sorting must never see an expired row.
            el.remove();
            return [new KeyframeEffect(el, [{ opacity: 0 }, { opacity: 0 }], { duration: 0 }), { styleReset: false }];
          }
          let frames = [{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'translateY(0)' }];
          if (action === 'remain') {
            const base = el.style.transform || '';
            frames = [{ transform: `translate(${previous.left - next.left}px,${previous.top - next.top}px) ${base}`.trim() },
              { transform: base || 'translate(0,0)' }];
            const [w0, w1, h0, h1] = getTransitionSizes(el, previous, next);
            if (w0 !== w1) { frames[0].width = `${w0}px`; frames[1].width = `${w1}px`; }
            if (h0 !== h1) { frames[0].height = `${h0}px`; frames[1].height = `${h1}px`; }
          }
          return new KeyframeEffect(el, frames, { duration: enabled() && !skip && !dragging() ? 260 : 0, easing: ease });
        });
        lists.set(list, motion);
        if (skip) motion.disable();
      } catch (error) {
        console.warn({ location: 'paper_motion.list', message: error.message, stack: error.stack });
      }
    }
    scheduleScan();
  }

  function celebrateCompletion(card) {
    if (!enabled() || !card?.isConnected || !host.contains(card)) return;
    const bounds = card.getBoundingClientRect();
    if (bounds.bottom < 0 || bounds.top > innerHeight || !bounds.width) return;
    let layer, slot;
    try {
      clearCelebrations();
      layer = document.createElement('div');
      layer.className = 'paper-completion';
      layer.setAttribute('aria-hidden', 'true'); layer.inert = true;
      Object.assign(layer.style, { left: `${bounds.left}px`, top: `${bounds.top}px`, width: `${bounds.width}px`, height: `${bounds.height}px` });
      const shadow = layer.attachShadow({ mode: 'closed' });
      const style = document.createElement('style');
      style.textContent = [...document.styleSheets].filter(sheet => !sheet.disabled)
        .map(sheet => [...sheet.cssRules].map(rule => rule.cssText).join('\n')).join('\n')
        + '\n.plan-item{height:100%;margin:0!important;opacity:1!important;background:var(--paper-solid)!important}.plan-item-title{color:var(--green-ink)}';
      const theme = document.createElement('html');
      theme.dataset.theme = document.documentElement.dataset.theme;
      const copy = card.cloneNode(true);
      copy.style.transform = 'none'; copy.classList.remove('is-dragging');
      const handle = copy.querySelector('.plan-handle');
      const check = '<svg class="paper-complete-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12.5 9 17 20 6"/></svg>';
      if (handle) handle.innerHTML = check;
      const badge = copy.querySelector('.tag-row .tag');
      if (badge) { badge.textContent = '已完成'; badge.className = 'tag tag-green paper-complete-stamp'; }
      theme.append(copy); shadow.append(style, theme); document.body.append(layer);
      const animations = [];
      const draw = (path, delay) => {
        const length = path.getTotalLength();
        path.style.strokeDasharray = `${length}`;
        animations.push(path.animate([{ strokeDashoffset: length }, { strokeDashoffset: 0 }],
          { duration: 400, delay, easing: ease, fill: 'backwards' }));
      };
      const checkPath = copy.querySelector('.paper-complete-check path');
      if (checkPath) draw(checkPath, 0);
      const title = copy.querySelector('.plan-item-title');
      if (title) {
        const range = document.createRange(); range.selectNodeContents(title);
        const box = copy.getBoundingClientRect();
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.classList.add('paper-complete-lines');
        svg.setAttribute('viewBox', `0 0 ${box.width} ${box.height}`);
        [...range.getClientRects()].filter(rect => rect.width > 1).forEach((rect, i) => {
          const path = document.createElementNS(svg.namespaceURI, 'path');
          const x = rect.left - box.left, y = rect.top - box.top + rect.height * .53, w = rect.width;
          path.setAttribute('d', `M${x} ${y} Q${x + w / 2} ${y - 1.4} ${x + w} ${y + .3}`);
          svg.append(path); draw(path, 160 + i * 90);
        });
        copy.append(svg);
      }
      if (badge) animations.push(badge.animate([
        { opacity: 0, transform: 'scale(1.45) rotate(-9deg)' },
        { opacity: 1, transform: 'scale(.96) rotate(-3deg)', offset: .8 },
        { opacity: 1, transform: 'scale(1) rotate(-3deg)' },
      ], { duration: 350, delay: 320, easing: ease, fill: 'backwards' }));
      // Keep only an inert presentation spacer in the list. Business selectors
      // stop seeing the completed row immediately; remaining cards move after
      // the ink/stamp has finished rather than showing through the old card.
      slot = document.createElement('div');
      slot.className = 'paper-completion-slot'; slot.setAttribute('aria-hidden', 'true'); slot.inert = true;
      const cardStyle = getComputedStyle(card);
      Object.assign(slot.style, { height: `${bounds.height}px`, margin: cardStyle.margin, flexShrink: '0' });
      card.replaceWith(slot);
      animations.push(layer.animate([
        { opacity: 1, transform: 'translateY(0)' },
        { opacity: 1, transform: 'translateY(-3px)', offset: .75 },
        { opacity: 0, transform: 'translateY(-9px)' },
      ], { duration: 1150, easing: 'linear' }));
      const clean = () => { animations.forEach(animation => animation.cancel()); layer.remove(); slot.remove(); celebrations.delete(clean); };
      celebrations.add(clean);
      Promise.allSettled(animations.map(animation => animation.finished)).then(clean);
    } catch (error) {
      layer?.remove(); slot?.remove();
      console.warn({ location: 'paper_motion.complete', message: error.message, stack: error.stack });
    }
  }

  function suspend() {
    clearCelebrations();
    lists.forEach(controller => controller.disable());
    cancelAnimationFrame(resumeFrame);
    resumeFrame = requestAnimationFrame(() => {
      if (enabled() && !dragging()) lists.forEach(controller => controller.enable());
    });
  }
  function preferenceChanged() { suspend(); scheduleScan(); }
  host.addEventListener('pointerdown', suspend, true);
  host.addEventListener('pointerup', suspend, true);
  host.addEventListener('keydown', suspend, true);
  window.addEventListener('resize', preferenceChanged, { passive: true });
  window.addEventListener('scroll', clearCelebrations, { passive: true, capture: true });
  document.addEventListener('visibilitychange', preferenceChanged);
  reduced.addEventListener('change', preferenceChanged);
  mouse.addEventListener('change', preferenceChanged);
  scheduleScan();
  return { renderList, celebrateCompletion, removeCard: card => { if (host.contains(card)) card.remove(); },
    dispose() {
      disposed = true; observer.disconnect(); clearCelebrations();
      cancelAnimationFrame(scanFrame); cancelAnimationFrame(resumeFrame);
      lists.forEach(controller => controller.destroy()); lists.clear();
      for (const [card, tilt] of tilts) {
        tilt.destroy();
        card.classList.remove('paper-card-lift');
      }
      tilts.clear();
      host.removeEventListener('pointerdown', suspend, true); host.removeEventListener('pointerup', suspend, true);
      host.removeEventListener('keydown', suspend, true);
      window.removeEventListener('resize', preferenceChanged); document.removeEventListener('visibilitychange', preferenceChanged);
      window.removeEventListener('scroll', clearCelebrations, true);
      reduced.removeEventListener('change', preferenceChanged);
      mouse.removeEventListener('change', preferenceChanged);
    },
  };
}
