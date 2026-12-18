"""Attribute cache counters only to a correlated, independently observed upstream leg."""


def report_usage(expected, native, normalized):
    for field in ("request", "route", "model", "account", "prefix_hash"):
        if not expected.get(field) or native.get(field) != expected[field]:
            return "mismatch", 0

    cached = native.get("cached_tokens")
    total = native.get("input_tokens")
    if type(total) is not int or total < 0:
        return "unknown", 0
    if type(cached) is not int or cached < 0:
        return "unknown", 0
    if type(normalized) is not int or normalized < 0:
        return "unknown", 0
    if cached > total or cached != normalized:
        return "conflict", 0
    return ("hit", cached) if cached else ("miss", 0)


def report_pair(raw, filtered):
    """Keep raw/filtered evidence separate; one upstream ID cannot prove both arms."""
    request = raw[1].get("request")
    if request and request == filtered[1].get("request"):
        return (("conflict", 0), ("conflict", 0))
    return report_usage(*raw), report_usage(*filtered)
