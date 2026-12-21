import io
import zipfile

import pytest
from fastapi import HTTPException

from api.deploy import DeploymentFile, build_deployment_zip


def _zip(*pairs):
    return build_deployment_zip([DeploymentFile(path=p, content=c) for p, c in pairs])


def test_builds_a_deterministic_archive():
    data, names = _zip(("src/app.py", "print(1)"), ("README.md", "# hi"))
    assert names == ["src/app.py", "README.md"]
    archive = zipfile.ZipFile(io.BytesIO(data))
    assert archive.read("src/app.py") == b"print(1)"
    info = archive.getinfo("src/app.py")
    assert info.date_time == (1980, 1, 1, 0, 0, 0)
    assert (info.external_attr >> 16) == 0o644
    again, _ = _zip(("src/app.py", "print(1)"), ("README.md", "# hi"))
    assert again == data


@pytest.mark.parametrize("path", ["../evil.sh", "/etc/cron.d/x", "a/../../b", "C:\\x.bat", "con.txt"])
def test_zip_slip_paths_are_rejected(path):
    with pytest.raises(HTTPException) as err:
        _zip((path, "x"))
    assert err.value.status_code == 400


def test_case_insensitive_duplicates_are_rejected():
    with pytest.raises(HTTPException) as err:
        _zip(("App.py", "1"), ("app.py", "2"))
    assert err.value.status_code == 400


def test_file_and_directory_with_same_name_conflict():
    with pytest.raises(HTTPException):
        _zip(("docs", "1"), ("docs/a.md", "2"))
    with pytest.raises(HTTPException):
        _zip(("docs/a.md", "2"), ("docs", "1"))


def test_size_limits(monkeypatch):
    monkeypatch.setenv("EXPORT_MAX_FILE_BYTES", "10")
    with pytest.raises(HTTPException) as err:
        _zip(("big.txt", "x" * 11))
    assert err.value.status_code == 413

    monkeypatch.setenv("EXPORT_MAX_FILE_BYTES", "100")
    monkeypatch.setenv("EXPORT_MAX_TOTAL_BYTES", "15")
    with pytest.raises(HTTPException) as err:
        _zip(("a.txt", "x" * 10), ("b.txt", "x" * 10))
    assert err.value.status_code == 413
