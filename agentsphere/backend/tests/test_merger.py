import asyncio

from core.merger import run_merger

FENCE = "```"


def merge(state):
    return asyncio.run(run_merger(state)).artifact


def test_code_files_prose_and_context_only_agents():
    coder = f"### app.py\n{FENCE}python\nprint('hi')\n{FENCE}\n\n### static/style.css\n{FENCE}css\nbody{{}}\n{FENCE}"
    artifact = merge({
        "specialist_name": ["memory_archivist", "coder", "strategist"],
        "specialist_output": ["old notes", coder, "# Plan\n\n- step one"],
    })
    assert f"### app.py\n{FENCE}python\nprint('hi')\n{FENCE}" in artifact
    assert "### static/style.css" in artifact
    assert "### strategist.md" in artifact
    assert "old notes" not in artifact  # memory_archivist is context only


def test_skipped_and_empty_outputs_produce_placeholder():
    artifact = merge({
        "specialist_name": ["coder"],
        "specialist_output": ["[Skipped — denied by reviewer before execution]"],
    })
    assert "### output.md" in artifact


def test_duplicate_names_in_one_run_are_both_kept():
    a = f"### index.html\n{FENCE}html\n<p>a</p>\n{FENCE}"
    b = f"### index.html\n{FENCE}html\n<p>b</p>\n{FENCE}"
    artifact = merge({"specialist_name": ["coder", "designer_architect"], "specialist_output": [a, b]})
    assert "### index.html" in artifact
    assert "### index_v2.html" in artifact


def test_unlabeled_code_block_gets_a_guessed_name():
    artifact = merge({
        "specialist_name": ["coder"],
        "specialist_output": [f"{FENCE}python\nx = 1\n{FENCE}"],
    })
    assert "### main.py" in artifact


def test_modifier_mode_keeps_untouched_files_and_replaces_revised_ones():
    base = (
        f"### app.py\n{FENCE}python\nold()\n{FENCE}\n\n"
        f"### README.md\n{FENCE}markdown\nkeep me\n{FENCE}"
    )
    revised = f"### app.py\n{FENCE}python\nnew()\n{FENCE}"
    artifact = merge({
        "mode": "modifier",
        "base_artifact": base,
        "specialist_name": ["coder"],
        "specialist_output": [revised],
    })
    assert "new()" in artifact and "old()" not in artifact
    assert "keep me" in artifact


def test_markdown_inner_fences_are_softened():
    prose = f"Use this:\n\n{FENCE}bash\nnpm run dev\n{FENCE}\n"
    artifact = merge({"specialist_name": ["communications"], "specialist_output": [prose]})
    body = artifact.split(f"{FENCE}markdown\n", 1)[1]
    assert "~~~bash" in body
    # Only the closing fence of the outer block remains as backticks.
    assert body.count(FENCE) == 1


def test_unclosed_code_block_is_flagged_truncated():
    result = asyncio.run(run_merger({
        "specialist_name": ["coder"],
        "specialist_output": [f"### a.py\n{FENCE}python\nprint(1)"],
    }))
    assert result.truncated is True
