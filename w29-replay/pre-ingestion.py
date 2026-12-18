"""Compare raw vs once-filtered synthetic tool output, not an RTK implementation."""
import datetime
import copy
from itertools import zip_longest
import json
import os
import random
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid

try:
    # Shared replay assertion, factored out for the offline regression tests.
    # Same directory import; falls back to a local copy when vendored alone.
    from replay_harness import check_append_only
except ImportError:  # pragma: no cover - standalone vendored copy
    def check_append_only(built, frozen):
        serialized = [json.dumps(entry, ensure_ascii=False) for entry in built]
        return serialized, serialized[:len(frozen)] == frozen


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def expected_answers(seed):
    rng = random.Random(f'{seed}:results')
    return [f'W29-CHECK-{rng.randbytes(8).hex()}' for _ in range(8)]


def tool_call_id(turn):
    return f'call_w29_{turn:02}'


def build_requests(seed, mode):
    rng = random.Random(seed)
    fixture = '\n'.join(rng.randbytes(32).hex() for _ in range(180))
    history = [{'role': 'system', 'content': (
        'Return just the code in the final RESULT line of the last tool response. '
        'Do not call tools or explain. Synthetic reference:\n' + fixture)}]
    previous = []
    for turn, expected in enumerate(expected_answers(seed), 1):
        stdout = subprocess.check_output(['seq', '1', '250'], text=True)
        rows = stdout.splitlines()
        if mode == 'filtered':
            rows = rows[125:]
        stdout = ''.join(f'progress row {row}\n' for row in rows)
        result = f'RESULT {expected}'
        call_id = tool_call_id(turn)
        history.extend([
            {'role': 'user', 'content': f'Run synthetic check {turn} and report its result.'},
            {'role': 'assistant', 'content': None, 'tool_calls': [{'id': call_id, 'type': 'function',
                'function': {'name': 'run_check', 'arguments': json.dumps({'turn': turn})}}]},
            {'role': 'tool', 'tool_call_id': call_id, 'content': stdout + result},
        ])
        serialized, prefix_ok = check_append_only(history, previous)
        assert prefix_ok
        previous = serialized
        yield copy.deepcopy(history)
        # Canonical history avoids feeding different model errors into the next pair.
        history.append({'role': 'assistant', 'content': expected})


def count_structure(history, answers):
    tools = [item for item in history if item['role'] == 'tool']
    results = [item['content'].splitlines() for item in tools]
    required = [f'RESULT {answer}' for answer in answers]
    observed = [(item.get('tool_call_id'), lines[-1:]) for item, lines in zip(tools, results)]
    expected = [(tool_call_id(turn), [fact]) for turn, fact in enumerate(required, 1)]
    matches = [actual == wanted for actual, wanted in zip_longest(observed, expected)]
    return {
        'messages': len(history),
        'tool_calls': sum(len(item.get('tool_calls', [])) for item in history),
        'tool_results': len(results),
        'progress_rows': [sum(line.startswith('progress row ') for line in lines) for lines in results],
        'required_results': sum(lines[-1:] == [fact] for lines, fact in zip(results, required)),
        'matched_results': sum(matches),
        'first_differing_turn': next((turn for turn, match in enumerate(matches, 1) if not match), None),
        'final_result_present': bool(required and results and
                                     history[-1]['role'] == 'tool' and results[-1][-1:] == required[-1:]),
    }


def main():
    base, model, mode = sys.argv[1:]
    if urllib.parse.urlsplit(base).scheme != 'https' or mode not in {'raw', 'filtered', 'paired'}:
        raise SystemExit('Expected HTTPS and raw, filtered or paired')
    seed = os.environ.get('W29_FIXTURE_SEED', uuid.uuid4().hex)
    print(f'fixture_seed={seed}', flush=True)
    arms = {name: list(build_requests(seed, name)) for name in ('raw', 'filtered')}
    progress = ''.join(f'progress row {row}\n' for row in range(1, 126))
    for raw, filtered in zip(arms['raw'], arms['filtered']):
        normalized = copy.deepcopy(raw)
        for item in normalized:
            if item['role'] == 'tool':
                assert item['content'].startswith(progress)
                item['content'] = item['content'].removeprefix(progress)
        assert normalized == filtered, 'paired inputs differ beyond progress rows'
    key = os.environ['OMNIROUTE_OPENCODE_API_KEY']
    opener = urllib.request.build_opener(NoRedirect())
    tool = {'type': 'function', 'function': {'name': 'run_check', 'parameters': {
        'type': 'object', 'properties': {'turn': {'type': 'integer'}}, 'required': ['turn']}}}
    modes = ('raw', 'filtered') if mode == 'paired' else (mode,)
    exact_counts = {}
    answers = expected_answers(seed)
    for mode in modes:
        session = uuid.uuid4().hex
        exact_counts[mode] = 0
        for turn, (history, expected) in enumerate(zip(arms[mode], answers), 1):
            counts = count_structure(history, answers[:turn])
            structure = json.dumps(counts, separators=(',', ':'))
            assert counts['first_differing_turn'] is None, f'{mode} turn={turn} context mismatch {structure}'
            payload = json.dumps(dict(model=model, messages=history, tools=[tool], tool_choice='none',
                                      prompt_cache_key=session, max_tokens=128)).encode()
            request = urllib.request.Request(base.rstrip('/') + '/chat/completions', payload, {
                'Authorization': f'Bearer {key}', 'Content-Type': 'application/json', 'x-session-id': session})
            try:
                with opener.open(request, timeout=55) as response:
                    data = json.load(response)
                    request_id = response.headers.get('x-request-id')
            except urllib.error.HTTPError as error:
                print(f'{mode} turn={turn} HTTP {error.code} structure={structure}', flush=True)
                return 1
            except (OSError, ValueError) as error:
                print(f'{mode} turn={turn} {type(error).__name__} structure={structure}', flush=True)
                return 1
            if not data.get('choices'):
                print(f'{mode} turn={turn} missing choices structure={structure}', flush=True)
                return 1
            text = data['choices'][0]['message'].get('content') or ''
            usage = data.get('usage') or {}
            cached = (usage.get('prompt_tokens_details') or {}).get('cached_tokens')
            exact = text.strip() == expected
            exact_counts[mode] += exact
            if exact:
                answer_class = 'exact'
            elif text.strip() in answers[:turn - 1]:
                answer_class = f'stale_turn_{answers.index(text.strip()) + 1}'
            elif expected in text:
                answer_class = 'extra_text'
            elif not text.strip():
                answer_class = 'empty'
            else:
                answer_class = 'other'
            print(datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds'),
                  f'{mode} turn={turn} prompt={usage.get("prompt_tokens")} cached={cached} '
                  f'exact={exact} prefix=exact bytes={len(payload)} '
                  f'gateway_request_id={request_id} response_id={data.get("id")} '
                  f'answer_class={answer_class} structure={structure}', flush=True)
    assert all(count == 8 for count in exact_counts.values()), exact_counts
    return 0


if __name__ == '__main__':
    sys.exit(main())
