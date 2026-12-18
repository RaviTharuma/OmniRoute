"""Regression tests for the paired raw/filtered replay checker.

Builds synthetic paired requests that vary ONLY in whether one-time
pre-ingestion filtering dropped required facts, then verifies exact-answer
retention, byte savings and the cache-credit attribution in cache_usage.py.
Everything is offline: no gateway, account or credential operations. This is
not a live cache claim.
"""

import copy
import hashlib
import json
import unittest

from cache_usage import report_pair, report_usage
from replay_harness import exact_answer_sender, replay_turns


def make_history(turns, filtered):
    """Eight synthetic append-only turns, differing only in whether each tool
    result keeps its 250 progress lines (raw) or only the RESULT line
    (filtered)."""
    history = [{"role": "system", "content": "Return the final RESULT line."}]
    raw_bytes = filtered_bytes = 0
    for turn in range(1, turns + 1):
        expected = f"W29-CHECK-{turn}"
        progress = "".join(f"progress row {row}\n" for row in range(1, 251))
        body = ("" if filtered else progress) + f"RESULT {expected}"
        call_id = f"call_w29_{turn:02}"
        history.extend([
            {"role": "user", "content": f"Run synthetic check {turn} and report its result."},
            {"role": "assistant", "content": None, "tool_calls": [
                {"id": call_id, "type": "function",
                 "function": {"name": "run_check", "arguments": json.dumps({"turn": turn})}}]},
            {"role": "tool", "tool_call_id": call_id, "content": body},
        ])
    serialized = [json.dumps(item, ensure_ascii=False) for item in history]
    byte_len = sum(len(s.encode()) for s in serialized)
    return history, byte_len


def replay(history):
    """Replaying the model's required lookup: for each turn, the answer is
    exact iff the turn's RESULT line is present in the saved tool content.
    This derives outcomes from actual replayed content, not hardcoded
    expectations."""
    answers = []
    for item in history:
        if item["role"] != "tool":
            continue
        turn = len(answers) + 1
        answers.append(f"RESULT W29-CHECK-{turn}" in item["content"])
    return answers


def drop_facts(history, turns):
    """Simulate a filter regression that drops the required RESULT line for
    the given turns, producing a mutated copy of the history."""
    mutated = copy.deepcopy(history)
    count = 0
    for item in mutated:
        if item["role"] != "tool":
            continue
        count += 1
        if count in turns:
            item["content"] = item["content"].replace(f"RESULT W29-CHECK-{count}", "RESULT lost")
    return mutated


def native_leg(attempt, prefix, cached, total):
    return dict(request=f"attempt-{attempt}", response=f"terminal-{attempt}",
                route="synthetic-route", model="synthetic-model",
                account="synthetic-account",
                prefix_hash=hashlib.sha256(prefix.encode()).hexdigest(),
                prefix_length=len(prefix.encode()),
                cached_tokens=cached, input_tokens=total)


class PairedFilteringTest(unittest.TestCase):
    def setUp(self):
        self.raw_history, self.raw_bytes = make_history(8, filtered=False)
        self.filtered_history, self.filtered_bytes = make_history(8, filtered=True)

    def test_pairs_vary_only_in_filtering(self):
        """The two arms must differ only in tool content bytes."""
        self.assertEqual(len(self.raw_history), len(self.filtered_history))
        diffs = 0
        for raw_item, filtered_item in zip(self.raw_history, self.filtered_history):
            if raw_item != filtered_item:
                self.assertEqual(raw_item["role"], "tool")
                self.assertEqual(raw_item["tool_call_id"], filtered_item["tool_call_id"])
                self.assertTrue(filtered_item["content"].startswith("RESULT "))
                diffs += 1
        self.assertEqual(diffs, 8, "exactly the eight tool results should differ")

    def test_byte_savings_exact(self):
        progress_bytes_per_turn = sum(len(f"progress row {row}\n".encode()) for row in range(1, 251))
        expected_saving = 8 * progress_bytes_per_turn
        difference = self.raw_bytes - self.filtered_bytes
        # JSON serialization escapes each newline to two bytes, so the exact
        # regression anchor adds one byte per dropped progress line.
        self.assertEqual(difference, expected_saving + 8 * 250)
        saving_pct = 100 * (1 - self.filtered_bytes / self.raw_bytes)
        # Regression anchor: measured 2026-12-17 fresh-seed run, ~43.8% input-token
        # reduction; byte-level saving on the tool payload is much higher.
        self.assertGreater(saving_pct, 80.0)

    def test_exact_answer_retention_full(self):
        """Filtering that keeps every RESULT line retains all exact answers —
        scored through the shared replay harness and its model surrogate."""
        for history in (self.raw_history, self.filtered_history):
            result = replay_turns(history, exact_answer_sender)
            expected = [f"W29-CHECK-{turn}" for turn in range(1, 9)]
            self.assertEqual(result["answers"], expected, "8/8 exact answers retained")
            self.assertTrue(result["prefix_ok"])

    def test_exact_answer_regression_dropped_required_facts(self):
        """Dropping required facts must regress exact answers — the regression
        the checker exists to catch, measured by the harness."""
        mutated = drop_facts(self.filtered_history, {3, 7})
        result = replay_turns(mutated, exact_answer_sender)
        exact = sum(answer == f"W29-CHECK-{turn}"
                    for turn, answer in enumerate(result["answers"], 1))
        self.assertEqual(exact, 6, "6/8 exact answers — two dropped required facts")
        self.assertNotEqual(result["answers"][2], "W29-CHECK-3")
        self.assertNotEqual(result["answers"][6], "W29-CHECK-7")
        # The same mutation applied to the raw arm also loses those answers:
        # a filter that drops required facts regresses retention regardless
        # of how much context it kept.
        raw_mutated = replay_turns(drop_facts(self.raw_history, {3, 7}), exact_answer_sender)
        exact_raw = sum(answer == f"W29-CHECK-{turn}"
                        for turn, answer in enumerate(raw_mutated["answers"], 1))
        self.assertEqual(exact_raw, 6)

    def test_mismatched_outputs_detected(self):
        """A sender returning stale/wrong output must lose exact answers in
        the harness scoring — mismatched outputs are never counted exact."""
        expected = [f"W29-CHECK-{turn}" for turn in range(1, 9)]

        def stale_sender(messages, turn):
            if turn == 5:
                return "W29-CHECK-4"  # regressed: echoes previous line
            return exact_answer_sender(messages, turn)

        result = replay_turns(self.filtered_history, stale_sender)
        exact = sum(answer == expected[turn - 1]
                    for turn, answer in enumerate(result["answers"], 1))
        self.assertEqual(exact, 7, "one mismatched output must lose exactly one exact answer")
        self.assertEqual(result["answers"][4], "W29-CHECK-4")

    def test_client_prefix_invariant(self):
        """Append-only invariant exercised through the shared harness: for
        intact histories the invariant holds at every step in both arms."""
        for history in (self.raw_history, self.filtered_history):
            result = replay_turns(history, exact_answer_sender)
            self.assertTrue(result["prefix_ok"], f"violations at {result['violations']}")

    def test_filtering_rewriting_old_history_breaks_invariant(self):
        """Regression guard: a filter or compression engine that rewrites a
        previously saved item mid-stream — the failure mode lite/standard
        engines were caught in — must surface as a prefix violation in the
        shared harness itself."""

        def compress_first_tool(built):
            for entry in built:
                if entry["role"] == "tool":
                    entry["content"] = "compressed"
                    break

        history, _ = make_history(2, filtered=True)
        result = replay_turns(history, exact_answer_sender,
                              transforms=[(4, compress_first_tool)])
        self.assertFalse(result["prefix_ok"])
        self.assertEqual(result["violations"], [4],
                         "the rewrite at step 4 must be detected at step 4")
        # Control: identical history without the transform stays clean.
        clean = replay_turns(history, exact_answer_sender)
        self.assertTrue(clean["prefix_ok"])

    def test_cache_credit_distinct_paired_legs(self):
        """Correlated, distinct legs with matching counters earn credit per arm."""
        prefix = json.dumps(self.raw_history[:3], ensure_ascii=False)
        raw = (native_leg("raw", prefix, 0, 8192), native_leg("raw", prefix, 4096, 8192), 4096)
        filtered = (native_leg("filtered", prefix, 0, 8192), native_leg("filtered", prefix, 4096, 8192), 4096)
        self.assertEqual(report_pair(raw, filtered), (("hit", 4096), ("hit", 4096)))

    def test_cache_credit_regressions_no_false_credit(self):
        """Reused upstream IDs, mismatched attribution or invalid counters must
        never earn credit — regression for inflated cache claims."""
        prefix = json.dumps(self.raw_history[:3], ensure_ascii=False)
        good_raw = (native_leg("raw", prefix, 0, 8192), native_leg("raw", prefix, 4096, 8192), 4096)
        # Reused upstream request ID across arms: one leg cannot prove both.
        bad_expected = dict(native_leg("filtered", prefix, 0, 8192))
        bad_native = dict(native_leg("filtered", prefix, 0, 8192),
                          cached_tokens=4096, input_tokens=8192)
        bad_expected["request"] = bad_native["request"] = good_raw[1]["request"]
        verdicts = report_pair(good_raw, (bad_expected, bad_native, 4096))
        self.assertEqual(verdicts[0][0], "conflict")
        self.assertEqual(verdicts[1][0], "conflict")
        self.assertEqual([credit for _, credit in verdicts], [0, 0])
        # cached > input is a conflict.
        over = report_usage(native_leg("x", prefix, 0, 100),
                            dict(native_leg("x", prefix, 0, 100), cached_tokens=200, input_tokens=100), 200)
        self.assertEqual(over[0], "conflict")
        # Missing native input is unknown, never a hit.
        expected_leg = native_leg("x", prefix, 0, 8192)
        native_missing = dict(expected_leg, cached_tokens=4096)
        del native_missing["input_tokens"]
        missing = report_usage(expected_leg, native_missing, 4096)
        self.assertEqual(missing, ("unknown", 0))


if __name__ == "__main__":
    unittest.main()
