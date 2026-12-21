from core.state import RESET, reset_or_append, reset_or_sum


def test_append_concatenates():
    assert reset_or_append(["a"], ["b", "c"]) == ["a", "b", "c"]


def test_append_handles_missing_existing():
    assert reset_or_append(None, ["x"]) == ["x"]


def test_reset_replaces_list_and_drops_sentinel():
    assert reset_or_append(["old", "older"], [RESET, "fresh"]) == ["fresh"]
    assert reset_or_append(["old"], [RESET]) == []


def test_empty_update_keeps_existing():
    assert reset_or_append(["keep"], []) == ["keep"]


def test_sum_adds_plain_ints():
    assert reset_or_sum(5, 7) == 12
    assert reset_or_sum(None, 3) == 3


def test_sum_reset_tuple_replaces_total():
    assert reset_or_sum(999, (RESET, 4)) == 4
    assert reset_or_sum(999, (RESET, 0)) == 0
