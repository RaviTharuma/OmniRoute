import importlib
import unittest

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
