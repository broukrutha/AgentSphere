from core.state import RESET, reset_or_append, reset_or_sum


def test_append_concatenates():
    assert reset_or_append(["a"], ["b", "c"]) == ["a", "b", "c"]
    assert reset_or_append(None, ["x"]) == ["x"]
    assert reset_or_append(["a"], None) == ["a"]


def test_append_reset_requires_tuple():
    assert reset_or_append(["old", "older"], (RESET, ["new"])) == ["new"]
    assert reset_or_append(["old"], (RESET, [])) == []
    # Plain list starting with the sentinel string must NOT wipe existing state.
    assert reset_or_append(["old"], [RESET, "literal"]) == ["old", RESET, "literal"]
    assert reset_or_append(["old"], [RESET]) == ["old", RESET]


def test_sum_adds_and_resets():
    assert reset_or_sum(5, 3) == 8
    assert reset_or_sum(None, 4) == 4
    assert reset_or_sum(5, None) == 5
    assert reset_or_sum(100, (RESET, 7)) == 7
