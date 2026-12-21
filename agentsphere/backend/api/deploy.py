"""Deploy / code export: validate generated files and package them as a ZIP,
returned to the browser or uploaded to S3."""

import asyncio
import io
import re
import zipfile

from fastapi import APIRouter, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field

from core import config
from core.logs import get_logger
from core.security import WORKSPACE_ID_PATTERN, new_error_id, safe_relative_path

router = APIRouter(tags=["deploy"])
log = get_logger("api.deploy")

DESTINATION_PATTERN = r"^[A-Za-z0-9_-]{1,80}$"
# Fixed timestamp: identical inputs produce byte-identical archives.
_ZIP_DATE = (1980, 1, 1, 0, 0, 0)


class DeploymentFile(BaseModel):
    path: str = Field(min_length=1, max_length=240)
    content: str


class DeploymentRequest(BaseModel):
    workspace_id: str = Field(pattern=WORKSPACE_ID_PATTERN, max_length=128)
    destination: str = Field(pattern=DESTINATION_PATTERN)
    files: list[DeploymentFile] = Field(min_length=1, max_length=500)


def build_deployment_zip(files: list[DeploymentFile]) -> tuple[bytes, list[str]]:
    """Validate every path (zip-slip) and size, then build the archive."""
    seen: set[str] = set()
    dirs: set[str] = set()
    total_size = 0
    max_file, max_total = config.export_max_file_bytes(), config.export_max_total_bytes()
    safe_files: list[tuple[str, bytes]] = []
    for item in files:
        try:
            path = safe_relative_path(item.path)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        data = item.content.encode("utf-8")
        if len(data) > max_file:
            raise HTTPException(status_code=413, detail=f"Artifact file is too large: {path}")
        total_size += len(data)
        if total_size > max_total:
            raise HTTPException(
                status_code=413,
                detail=f"Selected artifact exceeds the {max_total // 1_000_000} MB package limit.",
            )
        # Case-insensitive: "App.py" and "app.py" would overwrite each other
        # when extracted on macOS / Windows.
        key = path.lower()
        if key in seen or key in dirs:
            raise HTTPException(status_code=400, detail=f"Duplicate artifact path: {path}")
        parents = {"/".join(key.split("/")[:i]) for i in range(1, key.count("/") + 1)}
        if parents & seen:
            # "a" as a file and "a/b.txt" cannot both exist once extracted.
            raise HTTPException(status_code=400, detail=f"Artifact path conflicts with a file: {path}")
        seen.add(key)
        dirs.update(parents)
        safe_files.append((path, data))

    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for path, data in safe_files:
            info = zipfile.ZipInfo(path, date_time=_ZIP_DATE)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16  # regular file, never executable/symlink
            archive.writestr(info, data)
    return output.getvalue(), [path for path, _ in safe_files]


def _upload_to_s3(bucket: str, key: str, body: bytes, destination: str, count: int) -> None:
    import boto3  # optional dependency path; imported lazily

    boto3.client("s3").put_object(
        Bucket=bucket,
        Key=key,
        Body=body,
        ContentType="application/zip",
        Metadata={"destination": destination, "file-count": str(count)},
    )


@router.post("/deploy/export")
async def deploy_export(payload: DeploymentRequest):
    """Without S3 configuration the zip is returned directly, which keeps
    local development safe without writing generated artifacts to the
    server filesystem."""
    zip_bytes, paths = build_deployment_zip(payload.files)
    bucket = config.s3_bucket()
    if bucket:
        # workspace_id and destination are pattern-validated, so the key
        # cannot contain "..", "/" or other separators.
        object_key = f"{config.s3_prefix()}/{payload.workspace_id}/{payload.destination}.zip".lstrip("/")
        try:
            await asyncio.to_thread(
                _upload_to_s3, bucket, object_key, zip_bytes, payload.destination, len(paths)
            )
        except ImportError as exc:
            raise HTTPException(
                status_code=503, detail="S3 is configured but boto3 is not installed on the backend."
            ) from exc
        except Exception as exc:
            error_id = new_error_id()
            log.error("S3 upload failed (ref %s)", error_id, exc_info=exc)
            raise HTTPException(status_code=502, detail=f"S3 upload failed (ref {error_id}).") from exc
        return {"mode": "s3", "bucket": bucket, "key": object_key, "files": paths}

    if not re.fullmatch(DESTINATION_PATTERN, payload.destination):  # defence in depth
        raise HTTPException(status_code=400, detail="Invalid destination.")
    return Response(
        content=zip_bytes,
        media_type="application/zip",
        headers={
            "Content-Disposition": f'attachment; filename="agentsphere-{payload.destination}.zip"',
            "X-AgentSphere-Export-Files": str(len(paths)),
        },
    )
