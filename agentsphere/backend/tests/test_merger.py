import re

from core.merger import run_merger


def _files(artifact: str) -> dict[str, str]:
    """Parse the merger output back into {name: body}."""
    out = {}
    for match in re.finditer(r"^### (\S+)\n```[^\n]*\n(.*?)\n```$", artifact, re.S | re.M):
        out[match.group(1)] = match.group(2)
    return out


async def _merge(**state):
    result = await run_merger(state)
    return result.artifact


async def test_code_blocks_become_named_files():
    artifact = await _merge(
        specialist_name=["coder"],
        specialist_output=[
            "### app/main.py\n```python\nprint('hi')\n```\n\n### README.md\n```markdown\n# Hi\n```"
        ],
    )
    files = _files(artifact)
    assert files["app/main.py"] == "print('hi')"
    assert "README.md" in files


async def test_prose_agents_become_markdown_documents():
    artifact = await _merge(specialist_name=["strategist"], specialist_output=["# Plan\n\n- step one"])
    files = _files(artifact)
    assert list(files) == ["strategist.md"]
    assert "- step one" in files["strategist.md"]


async def test_traversal_file_names_are_never_emitted():
    artifact = await _merge(
        specialist_name=["coder"],
        specialist_output=[
            "### ../../etc/passwd\n```text\nroot\n```\n\n### /abs/path.py\n```python\nx = 1\n```"
        ],
    )
    for name in _files(artifact):
        assert not name.startswith("/")
        assert ".." not in name.split("/")


async def test_duplicate_names_from_two_agents_are_kept_apart():
    block = "### main.py\n```python\nprint({})\n```"
    artifact = await _merge(
        specialist_name=["coder", "designer_architect"],
        specialist_output=[block.format(1), block.format(2)],
    )
    bodies = sorted(_files(artifact).values())
    assert "print(1)" in bodies[0] or "print(1)" in bodies[1]
    assert any("print(2)" in b for b in bodies)


async def test_skipped_and_empty_outputs_are_ignored():
    artifact = await _merge(
        specialist_name=["coder", "strategist"],
        specialist_output=["[Skipped — denied by reviewer before execution]", ""],
    )
    # Only the placeholder note remains; no agent file is produced.
    assert list(_files(artifact)) == ["output.md"]


async def test_markdown_fences_cannot_break_out_of_the_document():
    artifact = await _merge(
        specialist_name=["strategist"],
        specialist_output=["Use this:\n\n```bash\nrm -rf build\n```\n\nDone."],
    )
    files = _files(artifact)
    assert "~~~bash" in files["strategist.md"]


async def test_modifier_mode_keeps_untouched_files():
    base = "### a.py\n```python\nA = 1\n```\n\n### b.py\n```python\nB = 1\n```"
    artifact = await _merge(
        mode="modifier",
        base_artifact=base,
        specialist_name=["coder"],
        specialist_output=["### b.py\n```python\nB = 2\n```"],
    )
    files = _files(artifact)
    assert files["a.py"] == "A = 1"
    assert files["b.py"] == "B = 2"
