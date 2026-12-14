// A short directional entrance for the new content. The paper frame and flower
// divider stay still; no overlay, duplicate form, or delayed request is needed.
export function initPageTransition() {
  const content = document.getElementById('content');
  const rule = content?.querySelector('.page-head-rule');
  const root = document.getElementById('page-root');
  if (!content || !rule || !root || content.hasAttribute('data-page-transition-initialized')) return;
  content.setAttribute('data-page-transition-initialized', '');

  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let displayedKey = rule.dataset.page || null;
  let animations = [];
  const stop = () => {
    for (const animation of animations) animation.cancel();
    animations = [];
    content.removeAttribute('data-page-transition');
  };

  function enter(previousKey, nextKey) {
    stop();
    if (reducedMotion.matches || document.hidden || !content.clientWidth || !root.animate) return;
    try {
      const keys = [...document.querySelectorAll('#sidebar-nav .nav-item')].map(item => item.dataset.key);
      const backwards = keys.indexOf(nextKey) < keys.indexOf(previousKey);
      const distance = (innerWidth <= 768 ? 10 : 18) * (backwards ? -1 : 1);
      const header = content.querySelector('.page-head');
      content.dataset.pageTransition = nextKey;
      if (header) animations.push(header.animate([
        { opacity: .65, transform: `translateX(${distance * .6}px)` },
        { opacity: 1, transform: 'translateX(0px)' },
      ], { duration: 260, easing: 'cubic-bezier(.16, 1, .3, 1)' }));
      const bodyAnimation = root.animate([
        { opacity: .55, transform: `translateX(${distance}px)` },
        { opacity: 1, transform: 'translateX(0px)' },
      ], { duration: 340, delay: 25, fill: 'backwards', easing: 'cubic-bezier(.16, 1, .3, 1)' });
      animations.push(bodyAnimation);
      bodyAnimation.onfinish = () => {
        if (animations.includes(bodyAnimation)) stop();
      };
    } catch (error) {
      stop();
      console.warn({ location: 'page_transition.enter', previousKey, nextKey,
        message: error.message, stack: error.stack });
    }
  }

  new MutationObserver(stop).observe(rule, { attributes: true, attributeFilter: ['data-page'] });
  document.addEventListener('qi-page-ready', event => {
    const nextKey = event.detail?.key;
    if (!nextKey || nextKey !== rule.dataset.page) return;
    const previousKey = displayedKey;
    displayedKey = nextKey;
    if (previousKey && previousKey !== nextKey) enter(previousKey, nextKey);
  });
  // Stop before any new control or fixed-position panel receives interaction.
  document.addEventListener('pointerdown', stop, { capture: true, passive: true });
  document.addEventListener('keydown', stop, { capture: true });
  window.addEventListener('resize', stop, { passive: true });
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); });
  reducedMotion.addEventListener('change', () => { if (reducedMotion.matches) stop(); });
}

initPageTransition();
