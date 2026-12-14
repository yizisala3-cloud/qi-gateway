// Independent decorative layer. The original divider assets and positioning
// remain owned by header_divider.js; no application data or controls are touched.
export function initHeaderPetals() {
  const rule = document.querySelector('.page-head-rule');
  if (!rule || rule.querySelector('.header-petals')) return;

  const layer = document.createElement('div');
  layer.className = 'header-petals';
  layer.setAttribute('aria-hidden', 'true');
  layer.innerHTML = Array.from({ length: 4 }, (_, index) =>
    `<span class="header-petal-flight header-petal-flight--${index + 1}"><span class="header-petal-sprite"></span></span>`,
  ).join('');
  rule.appendChild(layer);

  let inView = false;
  const pause = () => {
    layer.toggleAttribute('data-paused', document.hidden || !inView);
  };
  pause();
  const observer = new IntersectionObserver(entries => {
    inView = entries[0].isIntersecting;
    pause();
  });
  observer.observe(rule);
  document.addEventListener('visibilitychange', pause);

  const asset = '/admin/assets/ornaments/wisteria-petals-v1.png';
  const image = new Image();
  image.onload = () => { layer.dataset.ready = 'true'; };
  image.onerror = () => {
    observer.disconnect();
    document.removeEventListener('visibilitychange', pause);
    layer.remove();
    console.warn({ location: 'header_petals.initHeaderPetals', asset,
      message: 'Decorative petals unavailable; keeping the original divider.',
      stack: new Error('Petal sprite failed to load').stack });
  };
  image.src = asset;
}

initHeaderPetals();
