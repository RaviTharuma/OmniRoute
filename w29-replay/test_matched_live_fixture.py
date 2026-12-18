import importlib
import contextlib
import io
import json
import unittest
from unittest.mock import patch

replay = importlib.import_module('pre-ingestion')


class MatchedFixtureTest(unittest.TestCase):
    def test_every_request_differs_only_by_progress_rows(self):
        raw = list(replay.build_requests('seed', 'raw'))
        filtered = list(replay.build_requests('seed', 'filtered'))
        self.assertEqual(len(raw), 8)
        self.assertEqual(len(filtered), 8)
        for turn, (a, b) in enumerate(zip(raw, filtered), 1):
            self.assertEqual(a[-1]['content'].splitlines()[-1], f'RESULT W29-CHECK-{turn}')
            self.assertEqual(b[-1]['content'], f'RESULT W29-CHECK-{turn}')
            for item in a:
                if item['role'] == 'tool':
                    item['content'] = item['content'].splitlines()[-1]
            self.assertEqual(a, b)

    def test_paired_run_rejects_wrong_answers_without_rewriting_history(self):
        for wrong_turns in (set(), {4, 5, 7}):
            with self.subTest(wrong_turns=wrong_turns):
                requests = []

                def reply(request, timeout):
                    body = json.loads(request.data)
                    requests.append(body)
                    turn = (len(requests) - 1) % 8 + 1
                    text = f'W29-CHECK-{turn}'
                    if len(requests) > 8 and turn in wrong_turns:
                        text = 'WRONG'
                    response = io.BytesIO(json.dumps({
                        'choices': [{'message': {'content': text}}],
                    }).encode())
                    response.headers = {}
                    return response

                with patch.dict(replay.os.environ, {
                    'OMNIROUTE_OPENCODE_API_KEY': 'synthetic',
                    'W29_FIXTURE_SEED': 'matched',
                }, clear=True), patch.object(replay.sys, 'argv', [
                    '', 'https://fixture.invalid', 'gpt-luna', 'paired',
                ]), patch.object(replay.urllib.request, 'build_opener') as opener, \
                        contextlib.redirect_stdout(io.StringIO()):
                    opener.return_value.open.side_effect = reply
                    if wrong_turns:
                        with self.assertRaises(AssertionError) as failure:
                            replay.main()
                        self.assertEqual(failure.exception.args[0], {'raw': 8, 'filtered': 5})
                    else:
                        self.assertEqual(replay.main(), 0)

                self.assertEqual(len(requests), 16)
                for raw, filtered in zip(requests[:8], requests[8:]):
                    for message in raw['messages']:
                        if message['role'] == 'tool':
                            message['content'] = message['content'].splitlines()[-1]
                    self.assertEqual(raw['messages'], filtered['messages'])
                    self.assertNotIn('WRONG', [m.get('content') for m in filtered['messages']])
