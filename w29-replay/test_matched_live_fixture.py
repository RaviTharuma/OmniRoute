import importlib
import copy
import contextlib
import io
import json
import unittest
from unittest.mock import patch

replay = importlib.import_module('pre-ingestion')


class MatchedFixtureTest(unittest.TestCase):
    def test_explain_turn_four_using_only_independent_redacted_evidence(self):
        from replay_harness import diagnose_turn

        answers = replay.expected_answers('matched')[:4]
        raw = list(replay.build_requests('matched', 'raw'))[3]
        filtered = list(replay.build_requests('matched', 'filtered'))[3]
        dropped = copy.deepcopy(filtered)
        dropped.remove([item for item in dropped if item['role'] == 'tool'][1])
        for case, exact, answer_matches_expected, received, expected in (
            ('raw control', True, True, raw, ('exact', None)),
            ('filtered control', True, True, filtered, ('exact', None)),
            ('false negative', False, True, filtered, ('scorer_error', None)),
            ('false positive', True, False, filtered, ('scorer_error', None)),
            ('dropped middle result', False, False, dropped, ('missing_context', 2)),
            ('wrong answer', False, False, filtered, ('wrong_answer_intact_context', None)),
            ('historical receipt', False, None, None, ('unknown', 'answer_matches_expected')),
            ('answer only', False, False, None, ('unknown', 'received_structure')),
        ):
            with self.subTest(case=case):
                structure = replay.count_structure(received, answers) if received else None
                self.assertEqual(diagnose_turn(exact, answer_matches_expected, structure), expected)

    def test_turn_four_checks_ordered_result_identity_not_just_count(self):
        answers = replay.expected_answers('matched')[:4]
        for mode in ('raw', 'filtered'):
            history = list(replay.build_requests('matched', mode))[3]
            for case, expected in (
                ('intact', (4, 4, None)), ('drop', (3, 1, 2)),
                ('duplicate', (4, 3, 2)), ('reorder_ids', (4, 2, 2)),
            ):
                with self.subTest(mode=mode, case=case):
                    request = copy.deepcopy(history)
                    results = [item for item in request if item['role'] == 'tool']
                    if case == 'drop':
                        request.remove(results[1])
                    elif case == 'duplicate':
                        results[1].update(results[0])
                    elif case == 'reorder_ids':
                        results[1]['tool_call_id'], results[2]['tool_call_id'] = (
                            results[2]['tool_call_id'], results[1]['tool_call_id'])
                    structure = replay.count_structure(request, answers)
                    self.assertEqual((structure['tool_results'], structure['matched_results'],
                                      structure['first_differing_turn']), expected)

    def test_turn_four_counts_detect_missing_result_without_exposing_it(self):
        answers = replay.expected_answers('matched')[:4]
        history = list(replay.build_requests('matched', 'filtered'))[3]
        self.assertEqual(replay.count_structure(history, answers), {
            'messages': 16, 'tool_calls': 4, 'tool_results': 4,
            'progress_rows': [125] * 4, 'required_results': 4,
            'final_result_present': True,
            'matched_results': 4, 'first_differing_turn': None,
        })
        history[-1]['content'] = history[-1]['content'].rsplit('\n', 1)[0]
        self.assertEqual(replay.count_structure(history, answers), {
            'messages': 16, 'tool_calls': 4, 'tool_results': 4,
            'progress_rows': [125] * 4, 'required_results': 3,
            'final_result_present': False,
            'matched_results': 3, 'first_differing_turn': 4,
        })

    def test_turn_number_guess_cannot_pass_without_reading_tool_output(self):
        def reply(request, timeout):
            body = json.loads(request.data)
            turn = sum(item['role'] == 'tool' for item in body['messages'])
            response = io.BytesIO(json.dumps({
                'choices': [{'message': {'content': f'W29-CHECK-{turn}'}}],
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
            with self.assertRaises(AssertionError) as failure:
                replay.main()
            self.assertEqual(failure.exception.args[0], {'raw': 0, 'filtered': 0})

    def test_every_request_differs_only_by_progress_rows(self):
        raw = list(replay.build_requests('seed', 'raw'))
        filtered = list(replay.build_requests('seed', 'filtered'))
        self.assertEqual(len(raw), 8)
        self.assertEqual(len(filtered), 8)
        facts = [item[-1]['content'].splitlines()[-1] for item in filtered]
        self.assertEqual(len(set(facts)), 8)
        self.assertTrue(set(facts).isdisjoint(
            item[-1]['content'].splitlines()[-1] for item in replay.build_requests('other seed', 'filtered')))
        for turn, (a, b) in enumerate(zip(raw, filtered), 1):
            self.assertEqual(a[-1]['content'].splitlines()[-1], facts[turn - 1])
            self.assertTrue(facts[turn - 1].startswith('RESULT W29-CHECK-'))
            for item in a:
                if item['role'] == 'tool':
                    item['content'] = '\n'.join(item['content'].splitlines()[125:])
            self.assertEqual(a, b)
            self.assertEqual(b[-1]['content'].splitlines()[:-1],
                             [f'progress row {row}' for row in range(126, 251)])

    def test_paired_run_rejects_wrong_answers_without_rewriting_history(self):
        for wrong_turns in (set(), {4, 5, 7}):
            with self.subTest(wrong_turns=wrong_turns):
                requests = []

                def reply(request, timeout):
                    body = json.loads(request.data)
                    requests.append(body)
                    turn = (len(requests) - 1) % 8 + 1
                    text = body['messages'][-1]['content'].splitlines()[-1].removeprefix('RESULT ')
                    if len(requests) > 8 and turn in wrong_turns:
                        if turn == 4:
                            text = replay.expected_answers('matched')[0]
                        elif turn == 5:
                            text = f'RESULT {text}'
                        else:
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
                        contextlib.redirect_stdout(io.StringIO()) as receipt:
                    opener.return_value.open.side_effect = reply
                    if wrong_turns:
                        with self.assertRaises(AssertionError) as failure:
                            replay.main()
                        self.assertEqual(failure.exception.args[0], {'raw': 8, 'filtered': 5})
                        lines = receipt.getvalue().splitlines()
                        for turn, classification in ((4, 'stale_turn_1'), (5, 'extra_text'), (7, 'other')):
                            line = next(line for line in lines if f'filtered turn={turn} ' in line)
                            self.assertIn(f'answer_class={classification}', line)
                            structure = json.loads(line.split(' structure=', 1)[1])
                            self.assertEqual(structure['required_results'], turn)
                            self.assertTrue(structure['final_result_present'])
                            self.assertEqual(structure['matched_results'], turn)
                            self.assertIsNone(structure['first_differing_turn'])
                            self.assertNotIn(replay.expected_answers('matched')[0], line)
                    else:
                        self.assertEqual(replay.main(), 0)

                self.assertEqual(len(requests), 16)
                for raw, filtered in zip(requests[:8], requests[8:]):
                    for message in raw['messages']:
                        if message['role'] == 'tool':
                            message['content'] = '\n'.join(message['content'].splitlines()[125:])
                    self.assertEqual(raw['messages'], filtered['messages'])
                    self.assertNotIn('WRONG', [m.get('content') for m in filtered['messages']])
