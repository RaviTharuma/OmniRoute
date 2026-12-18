"""Shared append-only replay harness, factored out of pre-ingestion.py's
history handling so tests exercise the real thing rather than reimplementing
the invariant. Everything is offline: the sender callback decides what a
"model" would answer for each turn."""

import json


def replay_turns(history_steps, sender, transforms=()):
    """Replay an append-only conversation.

    history_steps: list of items in final order. Each replay step sends the
    serialization of every item appended so far and must find the previous
    serialization byte-identical as a strict prefix — the same assertion the
    live pre-ingestion.py replay makes (serialized[:len(previous)] ==
    previous).

    sender(messages_payload, turn) -> reply text for that turn.

    transforms: optional list of (step_index, fn) pairs. After appending the
    item at step_index, fn(built) may rewrite items already in the history —
    modeling a compression engine or filter that mutates previously saved
    content. The prefix assertion runs after the transform, so any rewrite
    of earlier bytes surfaces as a violation, exactly what the checker is
    meant to catch.

    Returns dict with keys:
      answers:    list of reply strings, one per user turn
      prefix_ok:  True if the append-only invariant held at every step
      violations: list of step indexes where earlier bytes changed
    """
    import copy

    transform_map = dict(transforms)
    built = []
    frozen = []
    answers = []
    violations = []
    for index, item in enumerate(history_steps):
        built.append(copy.deepcopy(item))
        if index in transform_map:
            transform_map[index](built)
        serialized = [json.dumps(entry, ensure_ascii=False) for entry in built]
        if serialized[:len(frozen)] != frozen:
            violations.append(index)
        frozen = serialized
        if item["role"] == "tool":
            answers.append(sender(list(built), len(answers) + 1))
    return {"answers": answers, "prefix_ok": not violations, "violations": violations}


def exact_answer_sender(messages, _turn):
    """Model surrogate: answers with the RESULT line of the most recent tool
    message, exactly as the system prompt demands. If filtering dropped the
    required fact, the answer is wrong — this is how dropped facts regress
    exact answers in the real replay."""
    for item in reversed(messages):
        if item["role"] == "tool":
            for line in reversed(item["content"].splitlines()):
                if line.startswith("RESULT "):
                    return line.split(" ", 1)[1]
    return ""
