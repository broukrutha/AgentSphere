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


# --- Audit regression tests -----------------------------------------------------------

def test_render_uses_longest_backtick_run_without_mutating_code():
    py = f'def doc():\n    return """\n{FENCE}\nexample\n{FENCE}\n"""'
    artifact = merge({
        "specialist_name": ["coder"],
        "specialist_output": [f"### a.py\n````python\n{py}\n````"],
    })
    # Outer fence must be 4 backticks while inner Python literal keeps 3 backticks untouched.
    assert "````python\n" in artifact
    assert artifact.rstrip().endswith("\n````")
    assert f'\n{FENCE}\nexample\n{FENCE}\n' in artifact


def test_parse_blocks_handles_nested_unlabeled_fences_and_bare_cr():
    md = (
        f"### GUIDE.md\r{FENCE}markdown\rIntro\r{FENCE}\rplain sample\r{FENCE}\rOutro\r{FENCE}"
    )
    artifact = merge({"specialist_name": ["communications"], "specialist_output": [md]})
    assert "### GUIDE.md" in artifact
    assert "plain sample" in artifact and "Outro" in artifact


def test_malicious_and_invalid_paths_are_dropped_not_fallback_to_main_py():
    out = "\n\n".join([
        f"### ../../evil.py\n{FENCE}python\nboom()\n{FENCE}",
        f"### /etc/passwd\n{FENCE}text\nroot\n{FENCE}",
        f"### C:\\evil.py\n{FENCE}python\nwin()\n{FENCE}",
        f"### bad.py.\n{FENCE}python\ntrail()\n{FENCE}",
        f"### good.py\n{FENCE}python\nok()\n{FENCE}",
    ])
    artifact = merge({"specialist_name": ["coder"], "specialist_output": [out]})
    assert "good.py" in artifact and "ok()" in artifact
    assert "main.py" not in artifact
    assert "file.txt" not in artifact
    assert "boom()" not in artifact and "root" not in artifact and "win()" not in artifact and "trail()" not in artifact


def test_heading_regex_supports_extensionless_dotfiles_plus_and_bold():
    from core.merger import _HEADING_RE, _clean_name, _unique_name

    assert _HEADING_RE.match("### Dockerfile").group(1) == "Dockerfile"
    assert _HEADING_RE.match("### docker/Makefile").group(1) == "docker/Makefile"
    assert _HEADING_RE.match("### .env").group(1) == ".env"
    assert _HEADING_RE.match("### .gitignore").group(1) == ".gitignore"
    assert _HEADING_RE.match("### **`src/main.c++`**").group(1) == "src/main.c++"
    assert _HEADING_RE.match("### **README**").group(1) == "README"
    assert _clean_name("foo/./bar.py") == "foo/bar.py"
    assert _clean_name("foo/ /bar.py") is None
    assert _clean_name("foo /bar.py") is None
    assert _clean_name("app.py\x00.txt") is None
    assert _clean_name("a" * 241) is None

    assert _unique_name(".env", {".env"}) == ".env_v2"
    assert _unique_name("v1.0/Dockerfile", {"v1.0/dockerfile"}) == "v1.0/Dockerfile_v2"
    assert _unique_name("v1.0/app.py", {"v1.0/app.py"}) == "v1.0/app_v2.py"


def test_non_code_agent_preserves_prose_and_flags_unclosed_fallback():
    mixed = f"Review notes here.\n\n### patch.py\n{FENCE}python\nx = 1\n{FENCE}"
    artifact = merge({"specialist_name": ["qa_reviewer"], "specialist_output": [mixed]})
    assert "### qa_reviewer.md" in artifact and "Review notes here." in artifact
    assert "### patch.py" in artifact and "x = 1" in artifact

    # Unclosed unlabeled fence on non-code agent still sets truncated=True
    res = asyncio.run(run_merger({
        "specialist_name": ["strategist"],
        "specialist_output": [f"Notes:\n{FENCE}python\nincomplete()"],
    }))
    assert res.truncated is True
    assert "### strategist.md" in res.artifact


def test_skip_marker_exact_match_and_zip_longest():
    legit = merge({
        "specialist_name": ["strategist", "coder"],
        "specialist_output": ["[Skipped items report]\nDetails here."],
    })
    assert "### strategist.md" in legit and "Details here." in legit


def test_modifier_preserves_prose_only_base_and_enforces_size_limit():
    artifact = merge({
        "mode": "modifier",
        "base_artifact": "Existing prose plan.",
        "specialist_name": ["coder"],
        "specialist_output": [f"### app.py\n{FENCE}python\nx = 1\n{FENCE}"],
    })
    assert "Existing prose plan." in artifact and "### app.py" in artifact

    huge = "a" * 5_000_001
    res = merge({
        "specialist_name": ["coder"],
        "specialist_output": [f"### huge.txt\n{FENCE}text\n{huge}\n{FENCE}"],
    })
    assert "### output.md" in res and "huge.txt" not in res
