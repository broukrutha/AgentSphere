from core.state import RESET, reset_or_append, reset_or_sum


def test_append_concatenates():
    assert reset_or_append(["a"], ["b", "c"]) == ["a", "b", "c"]
    assert reset_or_append(None, ["x"]) == ["x"]


def test_append_reset_replaces_previous_run():
    assert reset_or_append(["old", "older"], [RESET, "new"]) == ["new"]
    assert reset_or_append(["old"], [RESET]) == []


def test_sum_adds_and_resets():
    assert reset_or_sum(5, 3) == 8
    assert reset_or_sum(None, 4) == 4
    assert reset_or_sum(100, (RESET, 7)) == 7
