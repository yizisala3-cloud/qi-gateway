// Keep source newlines even though textarea.value exposes LF-normalized text.
export function preservePersonaText(textarea, source) {
  let raw = source;
  let normalized = source.replace(/\r\n?/g, '\n');
  let original = source;
  let originalNormalized = normalized;
  textarea.value = source;

  function rawOffset(offset) {
    let cursor = 0;
    for (let count = 0; count < offset; count++) {
      cursor += raw[cursor] === '\r' && raw[cursor + 1] === '\n' ? 2 : 1;
    }
    return cursor;
  }

  function read() {
    const next = textarea.value;
    if (next === normalized) return raw;
    if (next === originalNormalized) {
      raw = original;
      normalized = next;
      return raw;
    }
    let start = 0;
    while (start < normalized.length && start < next.length && normalized[start] === next[start]) start++;
    let end = normalized.length;
    let nextEnd = next.length;
    while (end > start && nextEnd > start && normalized[end - 1] === next[nextEnd - 1]) {
      end--; nextEnd--;
    }
    const from = rawOffset(start);
    const to = rawOffset(end);
    const replacedBreaks = raw.slice(from, to).match(/\r\n|\r|\n/g) || [];
    const preferredBreak = (raw.match(/\r\n|\r|\n/) || original.match(/\r\n|\r|\n/) || ['\n'])[0];
    let index = 0;
    const inserted = next.slice(start, nextEnd).replace(/\n/g, () => replacedBreaks[index++] || preferredBreak);
    raw = raw.slice(0, from) + inserted + raw.slice(to);
    normalized = next;
    return raw;
  }

  // Track each actual edit, preserving untouched mixed line endings around it.
  textarea.addEventListener('input', read);
  return {
    read,
    replace(content) {
      raw = content;
      normalized = content.replace(/\r\n?/g, '\n');
      original = content;
      originalNormalized = normalized;
      textarea.value = content;
    },
  };
}
