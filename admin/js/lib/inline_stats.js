export function setInlineStat(element, value) {
  if (!element || element.textContent === value) return;
  const changed = !element.hidden && element.textContent !== '' && value !== '';
  element.textContent = value;
  element.hidden = value === '';
  if (changed && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    element.animate?.([{ opacity: 0.68 }, { opacity: 1 }], { duration: 180, easing: 'ease-out' });
  }
}

export function bindCharacterCount(textarea, output, limitHint) {
  const update = () => {
    const value = textarea.value;
    output.textContent = `${[...value].length}字`;
    if (limitHint) {
      const remaining = textarea.maxLength - value.length;
      limitHint.hidden = remaining > 1000;
      limitHint.textContent = remaining > 0 ? `接近上限 · 还可输入 ${remaining} 个字符` : '已达正文上限';
    }
  };
  textarea.addEventListener('input', (event) => { if (!event.isComposing) update(); });
  textarea.addEventListener('compositionend', update);
  update();
  return update;
}
