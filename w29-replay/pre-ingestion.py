"""Compare raw vs once-filtered synthetic tool output, not an RTK implementation."""
import datetime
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


def main():
    base, model, mode = sys.argv[1:]
    if urllib.parse.urlsplit(base).scheme != 'https' or mode not in {'raw', 'filtered'}:
        raise SystemExit('Expected HTTPS and raw or filtered')
    key = os.environ['OMNIROUTE_OPENCODE_API_KEY']
    opener = urllib.request.build_opener(NoRedirect())
    session = uuid.uuid4().hex
    # A fresh cache key alone does not prevent reuse of a previously sent prefix.
    rng = random.Random(os.environ.get('W29_FIXTURE_SEED', session) + ':' + mode)
    fixture = '\n'.join(rng.randbytes(32).hex() for _ in range(180))
    history = [{'role': 'system', 'content': (
        'Return just the code in the final RESULT line of the last tool response. '
        'Do not call tools or explain. Synthetic reference:\n' + fixture)}]
    tool = {'type': 'function', 'function': {'name': 'run_check', 'parameters': {
        'type': 'object', 'properties': {'turn': {'type': 'integer'}}, 'required': ['turn']}}}
    previous = []
    for turn in range(1, 9):
        expected = f'W29-CHECK-{turn}'
        stdout = subprocess.check_output(['seq', '1', '250'], text=True)
        stdout = ''.join(f'progress row {row}\n' for row in stdout.splitlines())
        result = f'RESULT {expected}'
        call_id = f'call_w29_{turn:02}'
        history.extend([
            {'role': 'user', 'content': f'Run synthetic check {turn} and report its result.'},
            {'role': 'assistant', 'content': None, 'tool_calls': [{'id': call_id, 'type': 'function',
                'function': {'name': 'run_check', 'arguments': json.dumps({'turn': turn})}}]},
            {'role': 'tool', 'tool_call_id': call_id, 'content': (stdout if mode == 'raw' else '') + result},
        ])
        serialized, prefix_ok = check_append_only(history, previous)
        assert prefix_ok
        previous = serialized
        payload = json.dumps(dict(model=model, messages=history, tools=[tool], tool_choice='none',
                                  prompt_cache_key=session, max_tokens=128)).encode()
        request = urllib.request.Request(base.rstrip('/') + '/chat/completions', payload, {
            'Authorization': f'Bearer {key}', 'Content-Type': 'application/json', 'x-session-id': session})
        try:
            with opener.open(request, timeout=55) as response:
                data = json.load(response)
        except urllib.error.HTTPError as error:
            print(f'{mode} turn={turn} HTTP {error.code}', flush=True)
            return 1
        except (OSError, ValueError) as error:
            print(f'{mode} turn={turn} {type(error).__name__}', flush=True)
            return 1
        if not data.get('choices'):
            print(f'{mode} turn={turn} missing choices', flush=True)
            return 1
        text = data['choices'][0]['message'].get('content') or ''
        usage = data.get('usage') or {}
        cached = (usage.get('prompt_tokens_details') or {}).get('cached_tokens')
        print(datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds'),
              f'{mode} turn={turn} prompt={usage.get("prompt_tokens")} cached={cached} '
              f'exact={text.strip() == expected} prefix=exact', flush=True)
        history.append({'role': 'assistant', 'content': text})
    return 0


if __name__ == '__main__':
    sys.exit(main())
