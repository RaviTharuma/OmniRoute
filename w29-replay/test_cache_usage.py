import unittest

from cache_usage import report_usage


class NativeDenominatorTest(unittest.TestCase):
    def test_native_cache_credit_requires_valid_input_count(self):
        expected = dict(request="fixture", route="responses", model="test",
                        account="anonymous", prefix_hash="fixture-prefix")
        for total, verdict in [(None, ("unknown", 0)), (True, ("unknown", 0)),
                               (-1, ("unknown", 0)), (64, ("conflict", 0)),
                               (4096, ("hit", 4096))]:
            with self.subTest(total=total):
                native = dict(expected, cached_tokens=4096)
                if total is not None:
                    native["input_tokens"] = total
                self.assertEqual(report_usage(expected, native, 4096), verdict)
