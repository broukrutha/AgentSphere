import ipaddress

import pytest

from core import security
from core.common import AgentExecutionError


# ---------------------------------------------------------------------------
# Workspace ids
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("value", ["ws_1", "abc-DEF_123", "a" * 128])
def test_valid_workspace_ids(value):
    assert security.is_valid_workspace_id(value)


@pytest.mark.parametrize("value", ["", "a" * 129, "../etc", "a/b", "a b", "ws;drop", "ws%2e", None, 42, "é"])
def test_invalid_workspace_ids(value):
    assert not security.is_valid_workspace_id(value)


# ---------------------------------------------------------------------------
# Relative paths (export / merger file names)
# ---------------------------------------------------------------------------
@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("main.py", "main.py"),
        ("src/app/page.tsx", "src/app/page.tsx"),
        ("src\\lib\\util.ts", "src/lib/util.ts"),
        ("./README.md", "README.md"),
    ],
)
def test_safe_relative_path_accepts(raw, expected):
    assert security.safe_relative_path(raw) == expected


@pytest.mark.parametrize(
    "raw",
    [
        "",
        "/etc/passwd",
        "\\\\server\\share\\x",
        "../secret.txt",
        "a/../../b",
        "C:/Windows/win.ini",
        "c:evil.txt",
        "nul.txt",
        "CON",
        "dir/aux.js",
        "name.",
        "dir /x.txt",
        "bad\x00name",
        "bad\nname",
        "a/" * 20 + "x.txt",
        "x" * 300,
    ],
)
def test_safe_relative_path_rejects(raw):
    with pytest.raises(ValueError):
        security.safe_relative_path(raw)


# ---------------------------------------------------------------------------
# Auth helpers
# ---------------------------------------------------------------------------
def test_auth_disabled_by_default():
    assert not security.auth_enabled()
    assert security.websocket_authorized({}, [])


def test_websocket_token_from_subprotocol_and_header(monkeypatch):
    monkeypatch.setenv("AGENTSPHERE_API_KEY", "s3cret-value")
    assert security.auth_enabled()
    assert security.websocket_authorized({}, ["agentsphere", "bearer.s3cret-value"])
    assert security.websocket_authorized({"authorization": "Bearer s3cret-value"}, [])
    assert not security.websocket_authorized({}, ["agentsphere", "bearer.wrong"])
    assert not security.websocket_authorized({}, [])


@pytest.mark.parametrize(
    ("origin", "allowed"),
    [
        (None, True),  # non-browser clients send no Origin
        ("http://localhost:3000", True),
        ("http://127.0.0.1:3000", True),
        ("https://evil.example", False),
        ("null", False),
    ],
)
def test_origin_allowed_defaults(origin, allowed):
    assert security.origin_allowed(origin) is allowed


def test_origin_wildcard(monkeypatch):
    monkeypatch.setenv("ALLOWED_ORIGINS", "*")
    assert security.origin_allowed("https://anything.example")


# ---------------------------------------------------------------------------
# MCP configuration
# ---------------------------------------------------------------------------
@pytest.mark.parametrize(
    "name", ["DATABASE_URL", "GROQ_API_KEY", "AWS_SECRET_ACCESS_KEY", "AGENTSPHERE_API_KEY", "PGPASSWORD"]
)
def test_sensitive_env_vars_are_refused(name):
    assert security.env_var_problem(name)


def test_ordinary_env_var_is_allowed():
    assert security.env_var_problem("GITHUB_TOKEN") is None


def test_env_var_allowlist(monkeypatch):
    monkeypatch.setenv("MCP_ENV_ALLOWLIST", "ONLY_THIS")
    assert security.env_var_problem("ONLY_THIS") is None
    assert security.env_var_problem("GITHUB_TOKEN")


def test_invalid_env_var_name():
    assert security.env_var_problem("BAD-NAME")


@pytest.mark.parametrize(
    "ip",
    ["169.254.169.254", "0.0.0.0", "224.0.0.1", "fe80::1"],  # noqa: S104 - test data
)
def test_always_blocked_ips(ip, monkeypatch):
    monkeypatch.setenv("MCP_ALLOW_PRIVATE_NETWORK", "true")
    assert security._ip_problem(ipaddress.ip_address(ip))


@pytest.mark.parametrize("ip", ["127.0.0.1", "10.0.0.5", "192.168.1.1", "::1"])
def test_private_ips_blocked_unless_opted_in(ip, monkeypatch):
    assert security._ip_problem(ipaddress.ip_address(ip))
    monkeypatch.setenv("MCP_ALLOW_PRIVATE_NETWORK", "true")
    assert security._ip_problem(ipaddress.ip_address(ip)) is None


def _fake_resolver(mapping):
    async def _resolve(host, port):
        if host not in mapping:
            raise OSError("no such host")
        return mapping[host]

    return _resolve


async def test_url_problem(monkeypatch):
    monkeypatch.setattr(
        security,
        "_resolve",
        _fake_resolver(
            {
                "mcp.example.com": ["93.184.216.34"],
                "internal.example.com": ["10.1.2.3"],
                "metadata.example.com": ["169.254.169.254"],
                "localhost": ["127.0.0.1"],
            }
        ),
    )
    assert await security.url_problem("https://mcp.example.com/mcp") is None
    assert await security.url_problem("http://mcp.example.com/mcp")  # https required for public hosts
    assert await security.url_problem("https://internal.example.com/mcp")
    assert await security.url_problem("https://metadata.example.com/")
    assert await security.url_problem("https://user:pw@mcp.example.com/")
    assert await security.url_problem("ftp://mcp.example.com/")
    assert await security.url_problem("https://unknown.example.com/")
    assert await security.url_problem("")
    assert await security.url_problem(None)
    # Local development servers can be allowed explicitly, over plain http.
    assert await security.url_problem("http://localhost:8080/mcp")
    monkeypatch.setenv("MCP_ALLOW_PRIVATE_NETWORK", "true")
    assert await security.url_problem("http://localhost:8080/mcp") is None


async def test_stdio_requires_opt_in_and_allowlisted_command(monkeypatch):
    cfg = {"name": "files", "transport": "stdio", "command": "npx", "args": ["-y", "pkg"]}
    problems = await security.mcp_config_problems(cfg)
    assert any("MCP_ALLOW_STDIO" in p for p in problems)

    monkeypatch.setenv("MCP_ALLOW_STDIO", "true")
    assert await security.mcp_config_problems(cfg) == []

    for command in ("bash", "/usr/bin/npx", "npx; rm -rf /", "../npx"):
        assert await security.mcp_config_problems({**cfg, "command": command}), command


async def test_mcp_config_rejects_bad_shapes(monkeypatch):
    monkeypatch.setenv("MCP_ALLOW_STDIO", "true")
    base = {"name": "files", "transport": "stdio", "command": "npx"}
    assert await security.mcp_config_problems({**base, "transport": "carrier-pigeon"})
    assert await security.mcp_config_problems({**base, "name": "bad name!"})
    assert await security.mcp_config_problems({**base, "args": ["x"] * 100})
    assert await security.mcp_config_problems({**base, "args": ["x" * 5000]})
    assert await security.mcp_config_problems({**base, "env_vars": ["DATABASE_URL"]})
    assert await security.mcp_config_problems({**base, "env_vars": ["V"] * 40})


async def test_http_server_auth_env_must_not_be_sensitive(monkeypatch):
    monkeypatch.setattr(security, "_resolve", _fake_resolver({"mcp.example.com": ["93.184.216.34"]}))
    cfg = {"name": "remote", "transport": "http", "url": "https://mcp.example.com/mcp"}
    assert await security.mcp_config_problems(cfg) == []
    assert await security.mcp_config_problems({**cfg, "auth_env": "GROQ_API_KEY"})
    assert await security.mcp_config_problems({**cfg, "auth_env": "MY_MCP_TOKEN"}) == []


# ---------------------------------------------------------------------------
# Error redaction
# ---------------------------------------------------------------------------
def test_public_error_hides_internal_details():
    message = security.public_error(
        RuntimeError("connection to postgresql://admin:hunter2@db failed"), context="test"
    )
    assert "hunter2" not in message
    assert "postgresql" not in message
    assert "ref" in message


def test_public_error_keeps_agent_messages():
    message = security.public_error(AgentExecutionError("GROQ_API_KEY is not set."), context="test")
    assert "GROQ_API_KEY is not set." in message


def test_public_error_can_expose_details_for_debugging(monkeypatch):
    monkeypatch.setenv("EXPOSE_ERROR_DETAILS", "true")
    assert "boom" in security.public_error(RuntimeError("boom"), context="test")
