from __future__ import annotations

import gzip
import json
import hashlib
import importlib.util
import io
import re
import shutil
import subprocess
import tarfile
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator

from threadforge_domains.workspace.security import valid_pinned_image

REPOSITORY_ROOT = Path(__file__).resolve().parents[2]
IMAGE_ROOT = REPOSITORY_ROOT / "containers" / "engineering"
SHA256 = "a" * 64


def _docker_save_archive(
    path: Path,
    *,
    tag: str,
    legacy: bool = False,
    layer_data: bytes = b"layer data",
    diff_id_data: bytes | None = None,
    stored_layer_data: bytes | None = None,
    layer_path_digest: str | None = None,
) -> str:
    expected_diff_id_data = layer_data if diff_id_data is None else diff_id_data
    archive_layer_data = layer_data if stored_layer_data is None else stored_layer_data
    config = {
        "architecture": "amd64",
        "os": "linux",
        "config": {"User": "65532:65532"},
        "rootfs": {
            "type": "layers",
            "diff_ids": [f"sha256:{hashlib.sha256(expected_diff_id_data).hexdigest()}"],
        },
    }
    config_bytes = json.dumps(config, separators=(",", ":")).encode()
    digest = hashlib.sha256(config_bytes).hexdigest()
    layer_digest = layer_path_digest or hashlib.sha256(archive_layer_data).hexdigest()
    config_name = f"{digest}.json" if legacy else f"blobs/sha256/{digest}"
    layer_name = "layer.tar" if legacy else f"blobs/sha256/{layer_digest}"
    manifest = [{"Config": config_name, "RepoTags": [tag], "Layers": [layer_name]}]
    with tarfile.open(path, mode="w") as archive:
        if not legacy:
            for name in ("blobs/", "blobs/sha256/"):
                directory = tarfile.TarInfo(name)
                directory.type = tarfile.DIRTYPE
                directory.mode = 0o755
                directory.mtime = 0
                archive.addfile(directory)
        for name, data in {
            "manifest.json": json.dumps(manifest).encode(),
            config_name: config_bytes,
            layer_name: archive_layer_data,
        }.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = 0o644
            info.mtime = 0
            archive.addfile(info, io.BytesIO(data))
    return f"sha256:{digest}"


def _load_archive_inspector():
    path = REPOSITORY_ROOT / "scripts" / "engineering_docker_archive.py"
    spec = importlib.util.spec_from_file_location("threadforge_engineering_docker_archive", path)
    if spec is None or spec.loader is None:
        raise RuntimeError("could not load Engineering Docker archive inspector")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _assert_hash_locked_requirements(path: Path, *, minimum_packages: int) -> set[str]:
    entries: dict[str, int] = {}
    current: str | None = None
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line or line.startswith("#"):
            continue
        if not line.startswith(" "):
            match = re.fullmatch(r"([A-Za-z0-9_.-]+)==([^\\\s]+) \\", line)
            assert match, f"unlocked or unexpected requirement line in {path.name}"
            current = match.group(1).lower().replace("_", "-").replace(".", "-")
            assert current not in entries
            entries[current] = 0
            continue
        assert current is not None
        fields = line.strip().split()
        assert len(fields) in {1, 2} and (len(fields) == 1 or fields[1] == "\\")
        assert fields[0].startswith("--hash=sha256:")
        assert re.fullmatch(r"[0-9a-f]{64}", fields[0].removeprefix("--hash=sha256:"))
        entries[current] += 1
    assert len(entries) >= minimum_packages
    assert all(count > 0 for count in entries.values())
    return set(entries)


def test_engineering_image_inputs_are_digest_pinned_and_hash_locked():
    base_image = (IMAGE_ROOT / "base-image.txt").read_text(encoding="utf-8").strip()
    assert re.fullmatch(
        r"python:3\.12\.[0-9]+-slim-bookworm@sha256:[0-9a-f]{64}", base_image,
    )

    runtime_packages = _assert_hash_locked_requirements(
        IMAGE_ROOT / "requirements-linux-x86_64-py312.lock", minimum_packages=100,
    )
    runtime_lock = (IMAGE_ROOT / "requirements-linux-x86_64-py312.lock").read_text(
        encoding="utf-8"
    )
    opentelemetry_version = re.search(
        r"(?m)^opentelemetry-api==([0-9]+(?:\.[0-9]+){2}) \\$", runtime_lock
    )
    assert opentelemetry_version is not None
    assert tuple(map(int, opentelemetry_version.group(1).split("."))) >= (1, 45, 2)
    assert "opentelemetry-api>=1.45.2,<2" in (
        IMAGE_ROOT / "constraints.txt"
    ).read_text(encoding="utf-8")
    build_packages = _assert_hash_locked_requirements(
        IMAGE_ROOT / "build-requirements.lock", minimum_packages=3,
    )
    assert {
        "datadog-api-client",
        "fastmcp",
        "litellm",
        "mcp",
        "opentelemetry-api",
        "pymupdf",
        "uvicorn",
    } <= runtime_packages
    assert {"setuptools", "wheel"} <= build_packages

    dockerfile = (IMAGE_ROOT / "Dockerfile").read_text(encoding="utf-8")
    assert dockerfile.count("FROM ${THREADFORGE_PYTHON_BASE_IMAGE}") == 2
    assert "--require-hashes" in dockerfile
    assert "USER 65532:65532" in dockerfile
    assert "RUN chmod 0555 /opt/threadforge" in dockerfile
    assert "chmod -R" not in dockerfile
    assert "LITELLM_LOCAL_MODEL_COST_MAP=True" in dockerfile
    assert "/opt/threadforge/archipelago/runner/agents/models.py" in dockerfile
    assert "/opt/threadforge/archipelago/harness_eng/main.py" in dockerfile

    build_script = (IMAGE_ROOT / "build.ps1").read_text(encoding="utf-8")
    assert "--build-context \"threadforge-python=" in build_script
    assert "--build-context \"threadforge-workspace=" in build_script
    assert "--build-context \"threadforge-archipelago=" in build_script
    assert "--load" in build_script
    assert "--push" not in build_script

    python_context_ignore = (REPOSITORY_ROOT / "python" / ".dockerignore").read_text(
        encoding="utf-8"
    )
    assert "**" in python_context_ignore
    assert "!threadforge_domains/**" in python_context_ignore
    assert "threadforge_domains/workspace/runtime/**" in python_context_ignore
    assert "**/__pycache__/**" in python_context_ignore


def test_runtime_pin_schema_accepts_registry_digest_and_local_image_id():
    schema = json.loads(
        (REPOSITORY_ROOT / "schema" / "engineering-runtime-pin-v1.schema.json")
        .read_text(encoding="utf-8")
    )
    validator = Draft202012Validator(schema)
    pin = {
        "schema_version": "threadforge.engineering-runtime-pin.v1",
        "rrsi_source_revision": "be50316e1db05914068a973f322770ef08ed7ba1",
        "evaluator_source_revision": "b" * 40,
        "benchmark_tree_sha256": SHA256,
        "evaluator_tree_sha256": SHA256,
        "task_count": 1,
        "task_ids_sha256": SHA256,
        "execution_image": f"sha256:{SHA256}",
        "benchmark_license": "Apache-2.0",
        "evaluator_license": "Apache-2.0",
        "license_review_id": "review-1",
    }
    validator.validate(pin)
    assert valid_pinned_image(pin["execution_image"])

    pin["execution_image"] = f"registry.example/threadforge/engineering@sha256:{SHA256}"
    validator.validate(pin)
    assert valid_pinned_image(pin["execution_image"])

    pin["execution_image"] = "threadforge/engineering:latest"
    assert not validator.is_valid(pin)
    assert not valid_pinned_image(pin["execution_image"])


def test_image_build_receipt_schema_is_immutable_and_data_free():
    schema = json.loads(
        (REPOSITORY_ROOT / "schema" / "engineering-image-build-v1.schema.json")
        .read_text(encoding="utf-8")
    )
    receipt = {
        "schema_version": "threadforge.engineering-image-build.v1",
        "platform": "linux/amd64",
        "image_id": f"sha256:{SHA256}",
        "tag": "threadforge-engineering:local",
        "base_image": (IMAGE_ROOT / "base-image.txt").read_text(encoding="utf-8").strip(),
        "runtime_requirements_sha256": SHA256,
        "build_requirements_sha256": SHA256,
        "benchmark_data_included": False,
        "evaluator_included": False,
    }
    Draft202012Validator(schema).validate(receipt)
    receipt["evaluator_included"] = True
    assert not Draft202012Validator(schema).is_valid(receipt)


def test_image_build_receipt_v2_schema_binds_local_id_and_config_digest_separately():
    schema = json.loads(
        (REPOSITORY_ROOT / "schema" / "engineering-image-build-v2.schema.json")
        .read_text(encoding="utf-8")
    )
    receipt = {
        "schema_version": "threadforge.engineering-image-build.v2",
        "platform": "linux/amd64",
        "image_id": f"sha256:{'b' * 64}",
        "image_config_digest": f"sha256:{'a' * 64}",
        "tag": "threadforge-engineering:local",
        "base_image": (IMAGE_ROOT / "base-image.txt").read_text(encoding="utf-8").strip(),
        "runtime_requirements_sha256": SHA256,
        "build_requirements_sha256": SHA256,
        "benchmark_data_included": False,
        "evaluator_included": False,
    }
    Draft202012Validator(schema).validate(receipt)
    receipt["image_config_digest"] = "mutable-tag"
    assert not Draft202012Validator(schema).is_valid(receipt)


def test_engineering_build_uses_archive_digest_not_buildx_metadata():
    build_script = (IMAGE_ROOT / "build.ps1").read_text(encoding="utf-8")

    assert "--load" in build_script
    assert "docker --context default save --output $archiveTemporaryPath $Tag" in build_script
    assert "engineering_docker_archive.py" in build_script
    assert "--metadata-file" not in build_script
    assert "--push" not in build_script


def test_docker_archive_inspector_derives_config_digest_from_tagged_image(tmp_path):
    inspector = _load_archive_inspector()
    archive = tmp_path / "image.docker.tar"
    expected_tag = "threadforge-engineering:local"
    expected_digest = _docker_save_archive(archive, tag=expected_tag)

    assert inspector.config_digest_from_archive(archive, expected_tag=expected_tag) == expected_digest
    with pytest.raises(inspector.DockerArchiveError, match="tag does not match"):
        inspector.config_digest_from_archive(archive, expected_tag="threadforge-engineering:other")


def test_docker_archive_inspector_rejects_layer_bytes_not_bound_by_config(tmp_path):
    inspector = _load_archive_inspector()
    archive = tmp_path / "tampered-layer.docker.tar"
    tag = "threadforge-engineering:tampered"
    _docker_save_archive(
        archive,
        tag=tag,
        layer_data=b"changed after image config creation",
        diff_id_data=b"layer data",
    )

    with pytest.raises(inspector.DockerArchiveError, match="diff ID"):
        inspector.config_digest_from_archive(archive, expected_tag=tag)


@pytest.mark.parametrize("path_digest_source", ["stored-bytes", "diff-id"])
def test_docker_archive_inspector_validates_gzip_layer_diff_id(tmp_path, path_digest_source):
    inspector = _load_archive_inspector()
    archive = tmp_path / "gzip-layer.docker.tar"
    tag = "threadforge-engineering:gzip"
    layer_data = b"layer data"
    layer_path_digest = (
        hashlib.sha256(layer_data).hexdigest()
        if path_digest_source == "diff-id"
        else None
    )
    expected_digest = _docker_save_archive(
        archive,
        tag=tag,
        layer_data=layer_data,
        stored_layer_data=gzip.compress(layer_data, mtime=0),
        layer_path_digest=layer_path_digest,
    )

    assert inspector.config_digest_from_archive(archive, expected_tag=tag) == expected_digest


def test_docker_archive_inspector_retains_legacy_digest_json_compatibility(tmp_path):
    inspector = _load_archive_inspector()
    archive = tmp_path / "legacy-image.docker.tar"
    tag = "threadforge-engineering:legacy"
    expected_digest = _docker_save_archive(archive, tag=tag, legacy=True)

    assert inspector.config_digest_from_archive(archive, expected_tag=tag) == expected_digest


def test_docker_archive_inspector_rejects_unsafe_members(tmp_path):
    inspector = _load_archive_inspector()
    archive_path = tmp_path / "unsafe.docker.tar"
    with tarfile.open(archive_path, mode="w") as archive:
        member = tarfile.TarInfo("../outside")
        member.size = 1
        archive.addfile(member, io.BytesIO(b"x"))

    with pytest.raises(inspector.DockerArchiveError, match="unsafe member path"):
        inspector.config_digest_from_archive(
            archive_path, expected_tag="threadforge-engineering:local"
        )


@pytest.mark.parametrize("target", ["manifest", "config"])
def test_docker_archive_inspector_normalizes_json_recursion_errors(
    tmp_path, target, monkeypatch
):
    inspector = _load_archive_inspector()
    archive_path = tmp_path / f"deep-{target}.docker.tar"
    tag = "threadforge-engineering:deep"
    depth = 2_000
    nested = b"[" * depth + b"0" + b"]" * depth
    if target == "manifest":
        members = {"manifest.json": nested}
    else:
        config_bytes = (
            b'{"architecture":"amd64","os":"linux","nested":'
            + nested
            + b"}"
        )
        config_name = f"{hashlib.sha256(config_bytes).hexdigest()}.json"
        manifest = [{"Config": config_name, "RepoTags": [tag], "Layers": ["layer.tar"]}]
        members = {
            "manifest.json": json.dumps(manifest).encode(),
            config_name: config_bytes,
            "layer.tar": b"layer",
        }

    recursion_payload = (
        members["manifest.json"] if target == "manifest" else config_bytes
    )
    with tarfile.open(archive_path, mode="w") as archive:
        for name, data in members.items():
            member = tarfile.TarInfo(name)
            member.size = len(data)
            archive.addfile(member, io.BytesIO(data))

    original_loads = inspector.json.loads

    def raise_recursion_error_for_target(data, *args, **kwargs):
        if data == recursion_payload:
            raise RecursionError("synthetic JSON nesting limit")
        return original_loads(data, *args, **kwargs)

    monkeypatch.setattr(inspector.json, "loads", raise_recursion_error_for_target)
    with pytest.raises(inspector.DockerArchiveError, match="invalid JSON"):
        inspector.config_digest_from_archive(archive_path, expected_tag=tag)


def test_powershell_build_script_binds_digest_from_saved_archive_and_cleans_temp(tmp_path):
    powershell = shutil.which("pwsh")
    if powershell is None:
        pytest.skip("PowerShell Core is unavailable")

    image_id = f"sha256:{'b' * 64}"
    tag = "threadforge-engineering:local"
    archive_fixture = tmp_path / "fixture.docker.tar"
    config_digest = _docker_save_archive(archive_fixture, tag=tag)
    archive_capture = tmp_path / "archive-path.txt"
    explicit_archive = tmp_path / "preserved.docker.tar"
    smoke_script = tmp_path / "mock-engineering-build.ps1"

    def ps_literal(value: str) -> str:
        return "'" + value.replace("'", "''") + "'"

    smoke_script.write_text(
        f"""
$ErrorActionPreference = 'Stop'
$archiveCapture = {ps_literal(str(archive_capture))}
$archiveFixture = {ps_literal(str(archive_fixture))}
$explicitArchive = {ps_literal(str(explicit_archive))}
$failedArchive = {ps_literal(str(tmp_path / 'failed.docker.tar'))}
$buildScript = {ps_literal(str(IMAGE_ROOT / 'build.ps1'))}
function docker {{
    $call = @($args)
    if ($call[0] -eq '--context' -and $call[2] -eq 'context') {{
        $global:LASTEXITCODE = 0
        return 'unix://mock-docker.sock'
    }}
    if ($call[0] -eq 'buildx' -and $call[1] -eq 'version') {{
        $global:LASTEXITCODE = 0
        return
    }}
    if ($call[0] -eq '--context' -and $call[2] -eq 'buildx' -and $call[3] -eq 'build') {{
        $global:LASTEXITCODE = 0
        return
    }}
    if ($call[0] -eq '--context' -and $call[2] -eq 'save' -and $call[3] -eq '--output') {{
        $archivePath = [string]$call[4]
        Copy-Item -LiteralPath $archiveFixture -Destination $archivePath
        if ($call[5] -eq 'threadforge-engineering:wrong') {{
            [IO.File]::WriteAllText($failedArchive, 'concurrent-output-owner')
        }}
        [IO.File]::WriteAllText($archiveCapture, $archivePath)
        $global:LASTEXITCODE = 0
        return
    }}
    if ($call[0] -eq '--context' -and $call[2] -eq 'image' -and $call[3] -eq 'inspect') {{
        $global:LASTEXITCODE = 0
        return '{image_id}'
    }}
    throw 'Unexpected Docker invocation.'
}}
$receiptLines = & $buildScript -Tag {ps_literal(tag)} -ArchivePath $explicitArchive
if ($LASTEXITCODE -ne 0) {{ throw 'Mocked build command returned a failure code.' }}
$receipt = $receiptLines | ConvertFrom-Json -ErrorAction Stop
if ($receipt.schema_version -ne 'threadforge.engineering-image-build.v2') {{ throw 'Unexpected build receipt version.' }}
if ($receipt.image_id -ne '{image_id}' -or $receipt.image_config_digest -ne '{config_digest}') {{ throw 'Build identities were not preserved separately.' }}
if (-not (Test-Path -LiteralPath $explicitArchive -PathType Leaf)) {{ throw 'Requested Docker archive was not preserved.' }}
 $failureMessage = $null
try {{
    & $buildScript -Tag 'threadforge-engineering:wrong' -ArchivePath $failedArchive | Out-Null
    throw 'Mismatched archive tag was unexpectedly accepted.'
}} catch {{
    if ($_.Exception.Message -eq 'Mismatched archive tag was unexpectedly accepted.') {{ throw }}
    $failureMessage = $_.Exception.Message
}}
if ($failureMessage -ne 'Could not derive the Engineering image config digest from the Docker archive.') {{ throw "Unexpected failure message: $failureMessage" }}
if (-not (Test-Path -LiteralPath $failedArchive -PathType Leaf)) {{ throw 'Concurrent archive output was deleted after verification failed.' }}
if ((Get-Content -LiteralPath $failedArchive -Raw) -ne 'concurrent-output-owner') {{ throw 'Concurrent archive output was overwritten.' }}
$tempReceiptLines = & $buildScript -Tag {ps_literal(tag)}
if ($LASTEXITCODE -ne 0) {{ throw 'Mocked temporary archive build returned a failure code.' }}
$tempArchive = Get-Content -LiteralPath $archiveCapture -Raw
if (Test-Path -LiteralPath $tempArchive) {{ throw 'Temporary Docker archive was not removed.' }}
$receiptLines
""",
        encoding="utf-8",
        newline="\n",
    )
    result = subprocess.run(
        [powershell, "-NoProfile", "-File", str(smoke_script)],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )

    assert result.returncode == 0, result.stderr or result.stdout
    receipt = json.loads(result.stdout.strip())
    assert receipt["schema_version"] == "threadforge.engineering-image-build.v2"
    assert receipt["image_id"] == image_id
    assert receipt["image_config_digest"] == config_digest
