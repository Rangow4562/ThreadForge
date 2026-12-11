#!/usr/bin/env python3
"""Resolve a tag's exact successful build and obtain its candidate bundle.

Prefer the retained Actions artifact. If it is missing or unreadable, use the
published release files as the candidate input; the caller must still verify
the complete inventory and every source-bound attestation before comparison.
"""

from __future__ import annotations

import argparse
import json
import re
import stat
import subprocess
import sys
from datetime import datetime
from pathlib import Path
from typing import Any, Callable


VERSION_RE = re.compile(r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$")
COMMIT_RE = re.compile(r"^[0-9a-f]{40}$")
REPOSITORY_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
RUN_LIST_MAX_BYTES = 1024 * 1024
RUN_LIST_TIMEOUT_SECONDS = 60
BUNDLE_DOWNLOAD_TIMEOUT_SECONDS = 1800


class CandidateBundleResolutionError(ValueError):
    """The exact release candidate inputs cannot be obtained safely."""


def _strict_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise CandidateBundleResolutionError("GitHub returned ambiguous workflow-run JSON")
        result[key] = value
    return result


def _created_at(value: Any) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        result = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return result if result.tzinfo is not None else None


def select_candidate_run(document: Any, *, tag: str, source_commit: str) -> int:
    """Select the newest successful push for exactly this tag and commit."""
    if not isinstance(document, list):
        raise CandidateBundleResolutionError("GitHub returned an invalid workflow-run inventory")

    candidates: list[tuple[datetime, int]] = []
    for item in document:
        if not isinstance(item, dict):
            continue
        if (
            item.get("headBranch") != tag
            or item.get("headSha") != source_commit
            or item.get("event") != "push"
            or item.get("status") != "completed"
            or item.get("conclusion") != "success"
        ):
            continue
        run_id = item.get("databaseId")
        created_at = _created_at(item.get("createdAt"))
        if isinstance(run_id, bool) or not isinstance(run_id, int) or run_id <= 0 or created_at is None:
            continue
        candidates.append((created_at, run_id))

    if not candidates:
        raise CandidateBundleResolutionError("no successful candidate run exists for the exact release tag and commit")
    return max(candidates)[1]


def _is_link_or_reparse(path: Path) -> bool:
    try:
        info = path.lstat()
    except OSError:
        return True
    reparse_flag = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, "st_file_attributes", 0) & reparse_flag)


def _prepare_directory(path: Path) -> None:
    if _is_link_or_reparse(path):
        # A missing path also returns true above; only permit that case.
        if path.exists() or path.is_symlink():
            raise CandidateBundleResolutionError("candidate output path already exists or is unsafe")
    try:
        path.mkdir(mode=0o700)
    except OSError as error:
        raise CandidateBundleResolutionError("candidate output directory cannot be created") from error


def _has_downloaded_entries(path: Path) -> bool:
    try:
        return next(path.iterdir(), None) is not None
    except OSError:
        return False


def _invoke(
    command: list[str],
    *,
    run: Callable[..., subprocess.CompletedProcess[str]],
    timeout_seconds: int,
) -> subprocess.CompletedProcess[str]:
    try:
        return run(
            command,
            capture_output=True,
            text=True,
            check=False,
            timeout=timeout_seconds,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise CandidateBundleResolutionError("GitHub candidate files could not be obtained") from error


def resolve_candidate_bundle(
    *,
    repository: str,
    tag: str,
    version: str,
    source_commit: str,
    output_root: Path,
    gh: str = "gh",
    run: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run,
) -> dict[str, Any]:
    """Download the exact candidate artifact, or securely fall back to release assets."""
    if not VERSION_RE.fullmatch(version) or tag != f"v{version}":
        raise CandidateBundleResolutionError("release tag and stable version do not match")
    if not COMMIT_RE.fullmatch(source_commit):
        raise CandidateBundleResolutionError("source commit must be a full lowercase SHA-1")
    if not REPOSITORY_RE.fullmatch(repository) or any(part in {".", ".."} for part in repository.split("/")):
        raise CandidateBundleResolutionError("repository must use owner/name form")
    if not isinstance(gh, str) or not gh or any(char in gh for char in "\r\n\x00"):
        raise CandidateBundleResolutionError("GitHub CLI executable is invalid")

    root = Path(output_root)
    if _is_link_or_reparse(root) or not root.is_dir():
        raise CandidateBundleResolutionError("candidate output root is missing or unsafe")
    if any(char in str(root) for char in "\r\n\x00"):
        raise CandidateBundleResolutionError("candidate output root is invalid")

    run_list = _invoke(
        [
            gh,
            "run",
            "list",
            "--repo",
            repository,
            "--workflow",
            "threadforge-tests.yml",
            "--commit",
            source_commit,
            "--event",
            "push",
            "--limit",
            "100",
            "--json",
            "databaseId,headSha,headBranch,event,status,conclusion,createdAt",
        ],
        run=run,
        timeout_seconds=RUN_LIST_TIMEOUT_SECONDS,
    )
    if (
        run_list.returncode != 0
        or not isinstance(run_list.stdout, str)
        or len(run_list.stdout.encode("utf-8")) > RUN_LIST_MAX_BYTES
    ):
        raise CandidateBundleResolutionError("GitHub workflow runs could not be queried")
    try:
        document = json.loads(run_list.stdout, object_pairs_hook=_strict_object)
    except (json.JSONDecodeError, CandidateBundleResolutionError) as error:
        raise CandidateBundleResolutionError("GitHub returned invalid workflow-run data") from error
    candidate_run_id = select_candidate_run(document, tag=tag, source_commit=source_commit)

    artifact_dir = root / "threadforge-release-candidate-artifact"
    _prepare_directory(artifact_dir)
    try:
        artifact_download = _invoke(
            [
                gh,
                "run",
                "download",
                str(candidate_run_id),
                "--repo",
                repository,
                "--name",
                f"threadforge-release-candidate-{version}",
                "--dir",
                str(artifact_dir),
            ],
            run=run,
            timeout_seconds=BUNDLE_DOWNLOAD_TIMEOUT_SECONDS,
        )
    except CandidateBundleResolutionError:
        artifact_download = None
    if artifact_download is not None and artifact_download.returncode == 0 and _has_downloaded_entries(artifact_dir):
        return {"candidate_run_id": candidate_run_id, "directory": str(artifact_dir), "source": "actions-artifact"}

    release_dir = root / "threadforge-published-release-assets"
    _prepare_directory(release_dir)
    release_download = _invoke(
        [gh, "release", "download", tag, "--repo", repository, "--dir", str(release_dir)],
        run=run,
        timeout_seconds=BUNDLE_DOWNLOAD_TIMEOUT_SECONDS,
    )
    if release_download.returncode != 0 or not _has_downloaded_entries(release_dir):
        raise CandidateBundleResolutionError("exact candidate artifact and published release assets are unavailable")
    return {"candidate_run_id": candidate_run_id, "directory": str(release_dir), "source": "published-release-assets"}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True, help="GitHub repository owner/name")
    parser.add_argument("--tag", required=True, help="Stable tag, for example v1.2.3")
    parser.add_argument("--version", required=True, help="Stable version without the leading v")
    parser.add_argument("--source-commit", required=True, help="Full source commit SHA-1")
    parser.add_argument("--output-root", type=Path, required=True, help="Existing temporary directory for downloads")
    parser.add_argument("--gh", default="gh", help="GitHub CLI executable")
    arguments = parser.parse_args(argv)
    try:
        result = resolve_candidate_bundle(
            repository=arguments.repo,
            tag=arguments.tag,
            version=arguments.version,
            source_commit=arguments.source_commit,
            output_root=arguments.output_root,
            gh=arguments.gh,
        )
    except CandidateBundleResolutionError as error:
        print(f"candidate bundle resolution failed: {error}", file=sys.stderr)
        return 1
    print(json.dumps(result, sort_keys=True, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
