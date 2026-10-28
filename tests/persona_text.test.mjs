import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const source = await readFile(new URL('../admin/js/lib/persona_text.js', import.meta.url), 'utf8');
const { preservePersonaText } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));

class Textarea extends EventTarget {
  get value() { return this.text; }
  set value(value) { this.text = value.replace(/\r\n?/g, '\n'); }
  edit(value) { this.value = value; this.dispatchEvent(new Event('input')); }
}

for (const original of ['\n正文\n  ', '\n\n\n正文\n  ', '\r\n正文\r\n  ',
  '\r正文\r', '\r\n第一行\n正文\r尾行\r\n  ', '\n</textarea><script>text</script>\r\n正文  ']) {
  test('unchanged and middle edit keep source newlines: ' + JSON.stringify(original), () => {
    const textarea = new Textarea();
    const editor = preservePersonaText(textarea, original);
    assert.equal(editor.read(), original);
    assert.equal(textarea.value, original.replace(/\r\n?/g, '\n'));
    textarea.edit(textarea.value.replace('正文', '修改正文'));
    assert.equal(editor.read(), original.replace('正文', '修改正文'));
    textarea.edit(original);
    assert.equal(editor.read(), original);
  });
}

test('separate edits preserve mixed existing newlines and spaces', () => {
  const original = '\r\n甲\n乙\r丙\r\n丁  ';
  const textarea = new Textarea();
  const editor = preservePersonaText(textarea, original);
  textarea.edit(textarea.value.replace('甲', '甲修改'));
  textarea.edit(textarea.value.replace('丙', '丙修改'));
  assert.equal(editor.read(), original.replace('甲', '甲修改').replace('丙', '丙修改'));
});

test('inserted lines follow the original CRLF style', () => {
  const textarea = new Textarea();
  const editor = preservePersonaText(textarea, '第一行\r\n第二行');
  textarea.edit('第一行\n新增行\n第二行');
  assert.equal(editor.read(), '第一行\r\n新增行\r\n第二行');
});

test('undo restores the exact original even after every newline was removed', () => {
  const textarea = new Textarea();
  const editor = preservePersonaText(textarea, '\r\n正文');
  textarea.edit('正文');
  assert.equal(editor.read(), '正文');
  textarea.edit('\n正文');
  assert.equal(editor.read(), '\r\n正文');
});

test('explicitly adopting a fresh document resets its source representation', () => {
  const textarea = new Textarea();
  const editor = preservePersonaText(textarea, '\r\n旧正文');
  textarea.edit('local draft');
  editor.replace('\n\n最新正文\r\n  ');
  assert.equal(editor.read(), '\n\n最新正文\r\n  ');
  textarea.edit(textarea.value.replace('最新', '修改'));
  assert.equal(editor.read(), '\n\n修改正文\r\n  ');
});
