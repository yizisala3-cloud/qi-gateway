// Optional explanations use native disclosures; the original node and IDs stay intact.
import { icon } from '../ui.js?v=20261029-qq-planning-r2';

const initializers = new WeakMap();

export function initHelpNotes(root = document) {
  if (initializers.has(root)) return initializers.get(root);
  const doc = root.ownerDocument || root;
  const relocated = new Map();
  const headingSelector = '.card-title, .plan-region-title, .section-title, .form-section-title, .memo-detail-title, h3';
  const fieldLabel = field => field && ([...field.children].find(node => node.tagName === 'LABEL')
    || field.querySelector(':scope > .help-note-label > label'));
  const findAnchor = note => {
    const selector = note.getAttribute('data-help-anchor');
    if (selector) return (note.closest('.modal, .card') || root).querySelector(selector);
    const target = doc.getElementById(note.getAttribute('data-help-for') || '');
    if (target && root.contains(target)) {
      return fieldLabel(target.closest('.field'))
        || target.closest('.kv')?.querySelector('.k')
        || target.querySelector('.card-title');
    }
    const label = note.closest('label');
    if (label) return label.parentElement.matches('.k') ? label.parentElement : label;
    const field = note.closest('.field');
    const ownLabel = fieldLabel(field);
    if (ownLabel) return ownLabel;
    const previous = note.previousElementSibling;
    if (previous?.matches('.field')) return fieldLabel(previous);
    if (previous?.matches(headingSelector + ', button')) return previous;
    const bodyField = note.closest('.body-field');
    if (bodyField) return bodyField.querySelector('.body-field-name');
    const region = note.closest('.plan-region-head');
    if (region) return region.querySelector('.plan-region-title');
    const card = note.closest('.card');
    const title = card?.querySelector('.card-title');
    const context = note.getAttribute('data-help-note');
    if (title && context && title.textContent.includes(context)) return title;
    if (previous?.matches('.kv')) return previous.querySelector('.k');
    if (title) return title;
    const modal = note.closest('.modal');
    if (modal) return modal.querySelector('.modal-head h3');
    return note.parentElement.querySelector('.memo-detail-title');
  };
  const headingFor = anchor => {
    if (anchor.parentElement.matches('.help-note-heading')) return anchor.parentElement;
    // Key/value rows and body meters keep their controls on the same line; help
    // text gets a full-width row below them when expanded.
    if (anchor.matches('.k, .body-field-name, .memo-detail-title')) {
      anchor.parentElement.classList.add('help-note-row');
      return anchor.parentElement;
    }
    if (anchor.matches(headingSelector) && anchor.tagName !== 'H3') {
      anchor.classList.add('help-note-heading');
      return anchor;
    }
    const heading = doc.createElement('div');
    heading.className = `help-note-heading ${anchor.tagName === 'H3' ? 'help-note-title' : 'help-note-label'}`;
    anchor.before(heading);
    heading.append(anchor);
    anchor.querySelectorAll('.char-count').forEach(counter => heading.append(counter));
    return heading;
  };
  const prepare = note => {
    if (note.closest('.help-note')) return;
    const anchor = findAnchor(note);
    // Every moved explanation remains owned by its original renderer, including
    // dynamically replaced type-specific fields and asynchronous setting panels.
    const origin = doc.createComment('help-note-source');
    note.before(origin);
    let heading = anchor && headingFor(anchor);
    if (!heading) {
      heading = doc.createElement('div');
      heading.className = 'help-note-heading help-note-caption';
      const caption = doc.createElement('span');
      caption.textContent = note.getAttribute('data-help-note') || '补充说明';
      origin.before(heading);
      heading.append(caption);
    }
    const existing = [...heading.children].find(node => node.matches('.help-note'));
    note.classList.add('help-note-content');
    if (existing) {
      existing.append(note);
      relocated.set(note, { origin, disclosure: existing });
      return;
    }
    const labelCopy = anchor?.cloneNode(true);
    labelCopy?.querySelectorAll('.req-mark, .char-count, [data-help-note]').forEach(node => node.remove());
    const context = note.getAttribute('data-help-note')
      || labelCopy?.textContent.trim()
      || '补充';
    const disclosure = doc.createElement('details');
    disclosure.className = 'help-note help-note-inline';
    const toggle = doc.createElement('summary');
    toggle.className = 'help-note-toggle';
    toggle.tabIndex = 0;
    toggle.setAttribute('aria-label', `${context}说明`);
    toggle.innerHTML = icon('info');
    // Keep a summary outside labels so opening help cannot activate a form field.
    if (anchor && heading !== anchor && heading.contains(anchor)) anchor.after(disclosure);
    else {
      const badge = [...heading.children].find(node => node.matches('.tag, .char-count'));
      if (badge) badge.before(disclosure);
      else heading.append(disclosure);
    }
    disclosure.append(toggle, note);
    relocated.set(note, { origin, disclosure });
  };
  const scan = node => {
    if (node.nodeType !== 1 && node.nodeType !== 9) return;
    if (node.matches?.('[data-help-note]')) prepare(node);
    node.querySelectorAll('[data-help-note]').forEach(prepare);
  };
  scan(root);
  const observer = new MutationObserver(mutations => {
    for (const [note, { origin, disclosure }] of relocated) {
      if (!root.contains(origin)) {
        note.remove();
        relocated.delete(note);
        if (!disclosure.querySelector('.help-note-content')) disclosure.remove();
      }
    }
    for (const mutation of mutations) mutation.addedNodes.forEach(scan);
  });
  observer.observe(root, { childList: true, subtree: true });
  const dispose = () => {
    observer.disconnect();
    for (const [note, { origin, disclosure }] of relocated) {
      if (root.contains(origin)) origin.replaceWith(note);
      else note.remove();
      disclosure.remove();
    }
    relocated.clear();
    initializers.delete(root);
  };
  initializers.set(root, dispose);
  return dispose;
}
