// Follow the shell's active route, including history and keyboard navigation.
// One shared plaque replaces the per-item picture only after it is positioned.
export function initSidebarBookmark() {
  const nav = document.getElementById('sidebar-nav');
  if (!nav || nav.hasAttribute('data-bookmark-initialized')) return;
  nav.setAttribute('data-bookmark-initialized', '');

  const marker = document.createElement('span');
  marker.className = 'sidebar-bookmark';
  marker.setAttribute('aria-hidden', 'true');
  marker.hidden = true;

  let frame = 0;
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(update);
  };
  function update() {
    frame = 0;
    const active = nav.querySelector('.nav-item.active');
    const target = active?.getBoundingClientRect();
    if (!target?.width || !target.height) {
      marker.hidden = true;
      nav.removeAttribute('data-bookmark-ready');
      return;
    }

    const bounds = nav.getBoundingClientRect();
    // Same image box as the original active::before inset:
    // top -6.5, right -12.5, bottom -9.5, left -13.5 CSS px.
    const x = target.left - bounds.left + nav.scrollLeft - 13.5;
    const y = target.top - bounds.top + nav.scrollTop - 6.5;
    marker.style.width = `${target.width + 26}px`;
    marker.style.height = `${target.height + 16}px`;
    marker.style.transform = `translate(${x}px, ${y}px)`;
    if (marker.parentNode !== nav) nav.prepend(marker);
    marker.hidden = false;
    nav.setAttribute('data-bookmark-ready', '');

    for (const item of nav.querySelectorAll('.nav-item')) {
      if (item === active) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    }
  }

  // Styles are deliberately excluded: moving the marker must not retrigger us.
  new MutationObserver(schedule).observe(nav, {
    childList: true, subtree: true, attributes: true, attributeFilter: ['class'],
  });
  new ResizeObserver(schedule).observe(nav);
  window.addEventListener('resize', schedule);
  document.fonts.ready.then(schedule);
  schedule();
}

initSidebarBookmark();
