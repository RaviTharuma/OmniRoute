import json
import unittest
from pathlib import Path

from cache_usage import report_pair, report_usage


class CacheUsageTest(unittest.TestCase):
    def test_duplicate_request_across_arms(self):
        expected = dict(request="synthetic-duplicate", route="route-a", model="model-a",
                        account="account-a", prefix_hash="prefix-a")
        raw = (expected, expected | {"cached_tokens": 90, "input_tokens": 100}, 90)
        filtered = (expected, expected | {"cached_tokens": 80, "input_tokens": 100}, 80)
        self.assertEqual(report_pair(raw, filtered), (("conflict", 0), ("conflict", 0)))
        other = expected | {"request": "synthetic-distinct"}
        self.assertEqual(report_pair(raw, (other, other | {"cached_tokens": 80, "input_tokens": 100}, 80)),
                         (("hit", 90), ("hit", 80)))

    def test_synthetic_usage(self):
        fixture = json.loads(Path(__file__).with_name("cache-usage-fixture.json").read_text())
        expected = fixture["expected"]
        for case in fixture["cases"]:
            with self.subTest(case=case["name"]):
                native = expected | {"input_tokens": 100} | case["native"]
                self.assertEqual(
                    report_usage(expected, native, case["normalized"]),
                    (case["result"], case["credited"]),
                )


if __name__ == "__main__":
    unittest.main()
