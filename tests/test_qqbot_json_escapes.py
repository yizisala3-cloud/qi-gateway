"""Literal escape recovery through the real QQModel; no live model or QQ I/O."""
import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
import pytest

from gateway.config import cfg
from gateway.qqbot_model import QQModel, repair_matches
from tests import test_qqbot_media as media
from tests.test_qqbot_stability import bot, model_for, response, route


def envelope(field, value):
    result = {'send': True, 'text': '看到了', 'sticker_ids': []}
    if field == 'description':
        result['image_descriptions'] = [{'id': 'pic-1', 'description': value}]
    else:
        result['text'] = value
    return result


def history(field):
    return [{'role': 'user', 'content': '看看',
             **({'vision_ids': ['pic-1']} if field == 'description' else {})}]


def malformed_escape(result):
    # Only synthetic unknown escapes become malformed. Existing valid JSON
    # escapes, including doubled backslashes, are otherwise untouched.
    return json.dumps(result, ensure_ascii=False).replace(r'\\|', r'\|')


@pytest.mark.parametrize('field', ['text', 'description'])
def test_literal_escape_is_recovered_without_model_repair(route, field):
    expected = envelope(field, r'可见 A\|B，字面反斜杠保留')
    model, client = model_for([response(malformed_escape(expected)),
                              response(json.dumps(expected, ensure_ascii=False))])
    assert asyncio.run(model.generate(history(field), '看看')) == expected
    assert len(client.calls) == 1


@pytest.mark.parametrize('field', ['text', 'description'])
def test_canonical_literal_escape_repair_matches(field):
    expected = envelope(field, r'可见 A\|B')
    assert repair_matches(malformed_escape(expected), json.dumps(expected, ensure_ascii=True, indent=2))


@pytest.mark.parametrize('field', ['text', 'description'])
def test_quote_and_invalid_escape_repair_share_content_rules(route, field):
    expected = envelope(field, '他说"A\\|B"，操作尚未确认')
    raw = malformed_escape(expected).replace(r'\"', '"')
    model, client = model_for([response(raw), response(json.dumps(expected, ensure_ascii=True))])
    assert asyncio.run(model.generate(history(field), '看看')) == expected
    assert len(client.calls) == 2
    assert client.calls[-1]['tools'] == [] and client.calls[-1]['tool_choice'] == 'none'


@pytest.mark.parametrize('field', ['text', 'description'])
def test_valid_escapes_survive_mixed_literal_escape_recovery(route, field):
    value = 'A\\|B "引号" / \\ \n\t\r\b\f 中文 😀 ' + r'字面\n和\\|'
    expected = envelope(field, value)
    raw = json.dumps(expected, ensure_ascii=True).replace(r'A\\|B', r'A\|B')
    model, client = model_for([response(raw), response(json.dumps(expected))])
    assert asyncio.run(model.generate(history(field), '看看')) == expected
    assert len(client.calls) == 1


@pytest.mark.parametrize('escape', [r'\|', r'\q', r'\_', r'\(', r'\中', r'\😀', r'\x41'])
def test_unknown_escape_keeps_literal_content(route, escape):
    expected = envelope('text', 'before ' + escape + ' after')
    raw = json.dumps(expected, ensure_ascii=False).replace(json.dumps(escape, ensure_ascii=False)[1:-1], escape)
    model, client = model_for([response(raw), response(json.dumps(expected))])
    assert asyncio.run(model.generate([], 'hello')) == expected
    assert len(client.calls) == 1


@pytest.mark.parametrize('value', ['\\', r'\n', r'\\|', r'\\\|', 'a"},"send":false,"text":"b',
                                   'controls: \n\t\r\b\f / 中文 😀'])
def test_already_valid_json_is_unchanged(route, value):
    expected = envelope('text', value)
    model, client = model_for([response(json.dumps(expected, ensure_ascii=True))])
    assert asyncio.run(model.generate([], 'hello')) == expected
    assert len(client.calls) == 1


@pytest.mark.parametrize('count', range(1, 8))
def test_backslash_parity_keeps_string_boundaries_and_literal_count(route, count):
    raw = '{"text":"A' + '\\' * count + '|B","send":true,"sticker_ids":[]}'
    expected = envelope('text', 'A' + '\\' * ((count+1)//2) + '|B')
    model, client = model_for([response(raw), response(json.dumps(expected))])
    assert asyncio.run(model.generate([], 'hello')) == expected
    assert len(client.calls) == 1


@pytest.mark.parametrize('mutation', [
    lambda r: r.update(send=False),
    lambda r: r.update(sticker_ids=['other']),
    lambda r: r.update(text='操作已经保存'),
    lambda r: r.update(saved=True),
    lambda r: r.pop('sticker_ids'),
    lambda r: r['image_descriptions'][0].update(id='other'),
    lambda r: r['image_descriptions'][0].update(description='操作已确认'),
    lambda r: r['image_descriptions'][0].update(description=r'A|B "未确认"'),
])
def test_repair_rejects_field_control_and_content_changes(route, mutation):
    expected = envelope('description', 'A\\|B "未确认"')
    raw = malformed_escape(expected).replace(r'\"', '"')
    changed = json.loads(json.dumps(expected))
    mutation(changed)
    assert not repair_matches(raw, json.dumps(changed, ensure_ascii=False))
    model, client = model_for([response(raw), response(json.dumps(changed, ensure_ascii=False))])
    with pytest.raises(ValueError, match='invalid_json'):
        asyncio.run(model.generate(history('description'), '看看'))
    assert len(client.calls) == 2


@pytest.mark.parametrize('raw, candidate', [
    ('{"text":"A\\|B', '{"text":"A\\\\|B"}'),
    ('{"text":"A\\|B"', '{"text":"A\\\\|B"}'),
    ('{"text":"A\\u12"}', '{"text":"A\\\\u12"}'),
    ('{"text":"A\\uZZZZ"}', '{"text":"A\\\\uZZZZ"}'),
    ('{"text":"A\\\nB"}', '{"text":"A\\\\\\nB"}'),
    ('{"text":"A\\|B","send":t rue}', '{"text":"A\\\\|B","send":true}'),
    ('{"text":"A",\\"send":false}', '{"text":"A","send":false}'),
    ('{"text":"A","send":false,"text":"B""}', json.dumps({'text': 'A","send":false,"text":"B"'})),
])
def test_ambiguous_or_truncated_syntax_is_not_invented(route, raw, candidate):
    assert not repair_matches(raw, candidate)
    model, client = model_for([response(raw), response(candidate)])
    with pytest.raises(ValueError):
        asyncio.run(model.generate([], 'hello'))
    assert len(client.calls) == 2


@pytest.mark.parametrize('mutation', [
    lambda r: r.pop('image_descriptions'),
    lambda r: r.update(image_descriptions=[]),
    lambda r: r['image_descriptions'].append(r['image_descriptions'][0]),
    lambda r: r['image_descriptions'][0].update(id='unknown'),
    lambda r: r['image_descriptions'][0].update(description=' '),
    lambda r: r['image_descriptions'][0].update(description='x' * 501),
    lambda r: r['image_descriptions'][0].update(description=r'A\|B' + '\x00'),
    lambda r: r['image_descriptions'][0].update(description=r'A\|B base64,AAAA'),
    lambda r: r['image_descriptions'][0].update(description=r'A\|B base64://AAAA'),
    lambda r: r['image_descriptions'][0].update(extra='invented'),
])
def test_local_recovery_still_validates_image_descriptions(route, mutation):
    expected = envelope('text', r'A\|B')
    expected['image_descriptions'] = [{'id': 'pic-1', 'description': '画面'}]
    mutation(expected)
    model, client = model_for([response(malformed_escape(expected))])
    with pytest.raises(ValueError, match='invalid_image_descriptions'):
        asyncio.run(model.generate(history('description'), '看看'))
    assert len(client.calls) == 1


@pytest.mark.parametrize('size', [1, 500])
def test_image_description_length_edges_after_recovery(route, size):
    expected = envelope('text', r'A\|B')
    expected['image_descriptions'] = [{'id': 'pic-1', 'description': '图' * size}]
    model, client = model_for([response(malformed_escape(expected))])
    assert asyncio.run(model.generate(history('description'), '看看')) == expected
    assert len(client.calls) == 1


@pytest.mark.parametrize('finish', ['length', 'content_filter'])
def test_incomplete_output_is_rejected_before_escape_recovery(route, finish):
    model, client = model_for([response(malformed_escape(envelope('text', r'A\|B')), finish)])
    with pytest.raises(ValueError, match='incomplete_response'):
        asyncio.run(model.generate([], 'hello'))
    assert len(client.calls) == 1


@pytest.mark.parametrize('repair_ok', [True, False])
def test_tool_result_is_never_replayed_or_rewritten_by_format_repair(route, repair_ok):
    expected = envelope('text', '操作"未确认"，编号 A\\|B')
    raw = malformed_escape(expected).replace(r'\"', '"')
    call = {'id': 'once', 'type': 'function', 'function': {'name': 'reminder_save', 'arguments': '{}'}}
    repaired = dict(expected, **({} if repair_ok else {'text': '操作已保存'}))
    model, client = model_for([response(None, 'tool_calls', calls=[call]), response(raw),
                              response(json.dumps(repaired, ensure_ascii=False))])
    turn = SimpleNamespace(identity='reply:escape', instructions='', background=False,
        tools=[{'type': 'function', 'function': {'name': 'reminder_save'}}],
        call=AsyncMock(return_value={'ok': False, 'saved': False}), cancelled=False)
    if repair_ok:
        assert asyncio.run(model.generate([], 'hello', planning_turn=turn)) == expected
    else:
        with pytest.raises(ValueError, match='invalid_json'):
            asyncio.run(model.generate([], 'hello', planning_turn=turn))
    turn.call.assert_awaited_once_with('reminder_save', {})
    assert len(client.calls) == 3
    repair = client.calls[-1]
    assert repair['tools'] == [] and repair['tool_choice'] == 'none'
    assert [m['role'] for m in repair['messages']] == ['system', 'user']
    assert repair['messages'][1]['content'] == raw


def test_repair_uses_the_remaining_turn_budget(route):
    expected = envelope('text', '他说"A\\|B"')
    raw = malformed_escape(expected).replace(r'\"', '"')
    model, client = model_for([response(raw), response(json.dumps(expected))], delay=.08)
    with patch.object(cfg, 'UPSTREAM_READ_TIMEOUT', .13), pytest.raises(TimeoutError):
        asyncio.run(model.generate([], 'hello'))
    assert len(client.calls) == 2


@pytest.mark.parametrize('repaired_invalid', [True, False])
def test_repair_candidate_uses_the_same_literal_escape_parser(route, repaired_invalid):
    expected = envelope('text', '他说"A\\|B"')
    raw = malformed_escape(expected).replace(r'\"', '"')
    repaired = malformed_escape(expected) if repaired_invalid else json.dumps(expected)
    model, client = model_for([response(raw), response(repaired)])
    assert asyncio.run(model.generate([], 'hello')) == expected
    assert len(client.calls) == 2


@pytest.mark.parametrize('field', ['text', 'description'])
def test_repair_cannot_invent_missing_fields(route, field):
    expected = envelope(field, '他说"A\\|B"')
    raw = malformed_escape(expected).replace(r'\"', '"')
    # A syntax repair cannot add an absent protocol field, even a default.
    original = raw.replace('"sticker_ids": [], ', '') if field == 'description' else raw.replace(', "sticker_ids": []', '')
    model, client = model_for([response(original), response(json.dumps(expected))])
    with pytest.raises(ValueError, match='invalid_json'):
        asyncio.run(model.generate(history(field), '看看'))
    assert len(client.calls) == 2


@pytest.mark.parametrize('original,repaired', [
    (r'{"text":"line\nnext\|"}', r'{"text":"line\\nnext\\|"}'),
    (r'{"text":"tab\tnext\|"}', r'{"text":"tab next\\|"}'),
    (r'{"text":"A\\|B"}', r'{"text":"A|B"}'),
    (r'{"text":"A\uD800\|B"}', r'{"text":"A\\uD800\\|B"}'),
    (r'{"text":"A\|B","value":1.0}', r'{"text":"A\\|B","value":1}'),
    (r'{"te\|xt":"A"}', r'{"text":"A"}'),
])
def test_repair_does_not_erase_existing_escape_or_token_meaning(original, repaired):
    assert not repair_matches(original, repaired)


def test_repair_allows_escaped_keys_slashes_and_unicode_representations():
    assert repair_matches(r'{"te\u0078t":"A\|B \/ \u4e2d \ud83d\ude00"}',
                          json.dumps({'text': 'A\\|B / 中 😀'}, ensure_ascii=False))


def test_local_recovery_does_not_exceed_the_existing_document_bound(route):
    raw = '{"text":"ok","extra":"' + r'\|' * 7000 + '"}'
    assert len(raw) < 20000
    expected = json.dumps({'text': 'ok', 'extra': r'\|' * 7000})
    assert len(expected) > 20000 and not repair_matches(raw, expected)
    model, client = model_for([response(raw), response(expected)])
    with pytest.raises(ValueError, match='invalid_json'):
        asyncio.run(model.generate([], 'hello'))
    assert len(client.calls) == 2


def test_local_recovery_after_a_successful_tool_does_not_replay_it(route):
    expected = envelope('text', r'操作已保存，编号 A\|B')
    call = {'id': 'once', 'type': 'function', 'function': {'name': 'reminder_save', 'arguments': '{}'}}
    model, client = model_for([response(None, 'tool_calls', calls=[call]), response(malformed_escape(expected))])
    turn = SimpleNamespace(identity='reply:saved', instructions='', background=False, tools=[],
                           call=AsyncMock(return_value={'ok': True, 'saved': True}), cancelled=False)
    assert asyncio.run(model.generate([], 'hello', planning_turn=turn)) == expected
    turn.call.assert_awaited_once_with('reminder_save', {})
    assert len(client.calls) == 2


def test_invalid_escape_in_tool_arguments_is_still_rejected(route):
    call = {'id': 'invalid', 'type': 'function', 'function': {
        'name': 'reminder_save', 'arguments': r'{"content":"A\|B"}'}}
    model, client = model_for([response(None, 'tool_calls', calls=[call]), response('{"text":"未执行"}')])
    turn = SimpleNamespace(identity='reply:bad-args', instructions='', background=False, tools=[], call=AsyncMock())
    assert asyncio.run(model.generate([], 'hello', planning_turn=turn))['text'] == '未执行'
    turn.call.assert_not_awaited()
    assert json.loads(client.calls[-1]['messages'][-1]['content'])['saved'] is False


@pytest.mark.parametrize('proactive,reminder,send', [(True, False, False), (True, False, True), (False, True, True)])
def test_background_messages_keep_control_values_with_local_recovery(route, proactive, reminder, send):
    expected = dict(envelope('text', r'A\|B'), send=send)
    model, client = model_for([response(malformed_escape(expected))])
    assert asyncio.run(model.generate([], 'hello', proactive=proactive, reminder=reminder)) == expected
    assert len(client.calls) == 1


def test_plain_text_backslash_is_preserved(route):
    text = r'自然语言 A\|B 和 C:\temp'
    model, client = model_for([response(text)])
    assert asyncio.run(model.generate([], 'hello'))['text'] == text
    assert len(client.calls) == 1


@pytest.mark.parametrize('changed_claim', [True, False])
def test_runtime_keeps_saved_operation_warning_after_format_failure(route, bot, changed_claim):
    expected = envelope('text', '操作"已保存"，编号 A\\|B')
    raw = malformed_escape(expected).replace(r'\"', '"')
    call = {'id': 'once', 'type': 'function', 'function': {'name': 'reminder_save', 'arguments': '{}'}}
    candidate = json.dumps(dict(expected, text='已全部完成')) if changed_claim else '{broken'
    model, client = model_for([response(None, 'tool_calls', calls=[call]), response(raw), response(candidate)])
    bot.model = model
    async def save(name, arguments):
        turn.effects = True
        return {'ok': True, 'saved': True}
    turn = SimpleNamespace(identity='reply:effects', instructions='', background=False, tools=[],
                           call=AsyncMock(side_effect=save), effects=False, uncertain=False, cancelled=False)

    async def check():
        with patch.object(bot.planning, 'turn', return_value=turn):
            assert await bot.ingest(media.event([media.text('提醒我')]))
            await bot.reply_once()
            await bot.send_once()
            await bot.reply_once()
        turn.call.assert_awaited_once_with('reminder_save', {})
        assert len(client.calls) == 3 and len(bot.transport.sent) == 1
        assert bot.transport.sent[0] == [{'type': 'text', 'data': {
            'text': '部分待办或提醒操作已保存，但后续回复生成失败。请在待办页面核实具体结果，勿重复提交刚才的调整。'}}]

    asyncio.run(check())


@pytest.mark.parametrize('model_name', ['claude-synthetic', 'gemini-synthetic'])
@pytest.mark.parametrize('field', ['text', 'description'])
def test_real_http_adapter_keeps_route_and_needs_no_structured_output_parameter(model_name, field):
    expected = envelope(field, r'可见 A\|B')
    calls = []

    def http(request):
        calls.append(json.loads(request.content))
        return response(malformed_escape(expected))

    async def check():
        with patch('gateway.qqbot_model.model_config.resolve', return_value=SimpleNamespace(
                model=model_name, base_url='https://models.invalid/v1', api_key='local-test-key')):
            async with httpx.AsyncClient(transport=httpx.MockTransport(http)) as client:
                model = QQModel(client, None, SimpleNamespace(choices=lambda: []), context_builder=lambda *a, **kw: '')
                assert await model.generate(history(field), '看看') == expected

    asyncio.run(check())
    assert len(calls) == 1 and calls[0]['model'] == model_name
    assert 'response_format' not in calls[0]


def test_synthetic_image_recovery_reaches_reply_history_and_export(route, tmp_path):
    posts, exports = [], []
    reply_text, description = r'看到了 A\|B', r'图中可见 A\|B，其他文字不确定'

    def http(request):
        if request.method == 'GET':
            return httpx.Response(200, content=media.picture())
        body = json.loads(request.content)
        posts.append(body)
        result = envelope('text', reply_text)
        if len(posts) == 1:
            result['image_descriptions'] = [{'id': '1:1', 'description': description}]
        return response(malformed_escape(result))

    async def check():
        config = media.QQConfig(enabled=True, account_id='12345', owner_id='67890', assistant_id='test',
                               store_path=str(tmp_path / 'qq.sqlite'), debounce_seconds=0, timezone='UTC')
        wire = media.Wire()
        async with httpx.AsyncClient(transport=httpx.MockTransport(http)) as client:
            model = QQModel(client, config, media.StickerCatalog(), context_builder=lambda *a, **kw: '')
            runtime = media.QQRuntime(config, client, model=model, transport=wire, now=lambda: 100.0,
                exporter=lambda c, k, row: exports.append(dict(row)))
            runtime.activate()
            try:
                assert await runtime.ingest(media.event([media.text('看看'), media.image()]))
                await runtime.reply_once()
                await runtime.send_once()
                assert len(posts) == 1
                assert wire.sent == [[{'type': 'text', 'data': {'text': reply_text}}]]
                assert runtime.store.counts() == {'confirmed': 1}
                assert runtime.store.history()[0]['media_descriptions'] == [{'id': '1:1', 'description': description}]
                await runtime.export_once()
                assert any(description in row['content'] for row in exports)
                assert not any('base64' in row['content'] or 'qpic.cn' in row['content'] for row in exports)
                assert await runtime.ingest(media.event([media.text('再聊聊')], mid=2))
                await runtime.reply_once()
                assert len(posts) == 2
                assert any(description in m['content'] for m in posts[-1]['messages'] if m['role'] == 'user')
                assert all(isinstance(m['content'], str) for m in posts[-1]['messages'])
            finally:
                await runtime.stop()

    asyncio.run(check())
