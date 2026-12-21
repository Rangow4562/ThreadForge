#!/usr/bin/env python3
"""Read the config-byte digest from a bounded Docker-save archive."""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import re
import stat
import sys
import tarfile
import zlib
from pathlib import Path, PurePosixPath
from typing import Any


IMAGE_TAG_RE = re.compile(
    r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}(?::[A-Za-z0-9][A-Za-z0-9._-]{0,119})?$"
)
MAX_ARCHIVE_BYTES = 10 * 1024 * 1024 * 1024
MAX_ARCHIVE_MEMBERS = 100_000
MAX_ARCHIVE_EXPANDED_BYTES = 20 * 1024 * 1024 * 1024
MAX_MANIFEST_BYTES = 1024 * 1024
MAX_CONFIG_BYTES = 16 * 1024 * 1024


class DockerArchiveError(ValueError):
    """The Docker-save archive does not contain a bounded single image."""


def _strict_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise DockerArchiveError("Docker archive JSON has a duplicate object key")
        result[key] = value
    return result


def _reject_constant(value: str) -> None:
    raise DockerArchiveError(f"Docker archive JSON contains a non-standard number: {value}")


def _safe_archive_path(name: str, *, directory: bool = False) -> str:
    if not name or "\\" in name or "\x00" in name:
        raise DockerArchiveError("Docker archive has an unsafe member path")
    if directory and name.endswith("/"):
        name = name[:-1]
    path = PurePosixPath(name)
    if (
        path.is_absolute()
        or path.as_posix() != name
        or any(part in {"", ".", ".."} for part in path.parts)
    ):
        raise DockerArchiveError("Docker archive has an unsafe member path")
    return path.as_posix()


def _read_member(archive: tarfile.TarFile, member: tarfile.TarInfo, *, limit: int) -> bytes:
    if not member.isfile() or member.size < 0 or member.size > limit:
        raise DockerArchiveError("Docker archive metadata is not a bounded regular file")
    stream = archive.extractfile(member)
    if stream is None:
        raise DockerArchiveError("Docker archive metadata cannot be read")
    data = stream.read(limit + 1)
    if len(data) != member.size or len(data) > limit:
        raise DockerArchiveError("Docker archive metadata size is inconsistent")
    return data


def _sha256_member(archive: tarfile.TarFile, member: tarfile.TarInfo) -> str:
    if not member.isfile() or member.size < 0:
        raise DockerArchiveError("Docker archive layer is not a regular file")
    stream = archive.extractfile(member)
    if stream is None:
        raise DockerArchiveError("Docker archive layer cannot be read")
    digest = hashlib.sha256()
    remaining = member.size
    while remaining:
        chunk = stream.read(min(1024 * 1024, remaining))
        if not chunk:
            raise DockerArchiveError("Docker archive layer size is inconsistent")
        digest.update(chunk)
        remaining -= len(chunk)
    return digest.hexdigest()


def _sha256_gzip_member(
    archive: tarfile.TarFile,
    member: tarfile.TarInfo,
    *,
    limit: int,
) -> tuple[str, int]:
    if not member.isfile() or member.size < 0:
        raise DockerArchiveError("Docker archive layer is not a regular file")
    stream = archive.extractfile(member)
    if stream is None:
        raise DockerArchiveError("Docker archive layer cannot be read")
    digest = hashlib.sha256()
    expanded = 0
    try:
        with gzip.GzipFile(fileobj=stream, mode="rb") as decoded:
            while True:
                chunk = decoded.read(min(1024 * 1024, limit - expanded + 1))
                if not chunk:
                    break
                expanded += len(chunk)
                if expanded > limit:
                    raise DockerArchiveError("Docker archive layers exceed the expanded-size bound")
                digest.update(chunk)
    except (OSError, EOFError, zlib.error) as error:
        raise DockerArchiveError("Docker archive gzip layer is malformed") from error
    return digest.hexdigest(), expanded


def _member_starts_with_gzip(archive: tarfile.TarFile, member: tarfile.TarInfo) -> bool:
    stream = archive.extractfile(member)
    return stream is not None and stream.read(2) == b"\x1f\x8b"


def config_digest_from_archive(archive_path: Path, *, expected_tag: str) -> str:
    """Validate archive layer DiffIDs and return the referenced config SHA-256."""
    if not IMAGE_TAG_RE.fullmatch(expected_tag):
        raise DockerArchiveError("expected Docker image tag is invalid")
    flag = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
    try:
        info = archive_path.lstat()
    except OSError as error:
        raise DockerArchiveError("Docker archive is missing or unreadable") from error
    if (
        stat.S_ISLNK(info.st_mode)
        or bool(getattr(info, "st_file_attributes", 0) & flag)
        or not stat.S_ISREG(info.st_mode)
        or info.st_size <= 0
        or info.st_size > MAX_ARCHIVE_BYTES
    ):
        raise DockerArchiveError("Docker archive is not a bounded regular file")

    members: dict[str, tarfile.TarInfo] = {}
    expanded_bytes = 0
    try:
        with tarfile.open(archive_path, mode="r:") as archive:
            for index, member in enumerate(archive):
                if index >= MAX_ARCHIVE_MEMBERS:
                    raise DockerArchiveError("Docker archive contains too many members")
                name = _safe_archive_path(member.name, directory=member.isdir())
                if name in members or not (member.isfile() or member.isdir()):
                    raise DockerArchiveError("Docker archive has duplicate or non-regular members")
                if member.size < 0:
                    raise DockerArchiveError("Docker archive has a negative member size")
                expanded_bytes += member.size
                if expanded_bytes > MAX_ARCHIVE_EXPANDED_BYTES:
                    raise DockerArchiveError("Docker archive exceeds the expanded-size bound")
                members[name] = member

            manifest_member = members.get("manifest.json")
            if manifest_member is None:
                raise DockerArchiveError("Docker archive has no root manifest.json")
            try:
                manifest = json.loads(
                    _read_member(archive, manifest_member, limit=MAX_MANIFEST_BYTES),
                    object_pairs_hook=_strict_object,
                    parse_constant=_reject_constant,
                )
            except (UnicodeDecodeError, json.JSONDecodeError, RecursionError) as error:
                raise DockerArchiveError("Docker archive manifest is invalid JSON") from error
            if not isinstance(manifest, list) or len(manifest) != 1 or not isinstance(manifest[0], dict):
                raise DockerArchiveError("Docker archive must contain exactly one image")
            image = manifest[0]
            if image.get("RepoTags") != [expected_tag]:
                raise DockerArchiveError("Docker archive tag does not match the requested image")
            config_name = image.get("Config")
            layers = image.get("Layers")
            if not isinstance(config_name, str) or not isinstance(layers, list) or not layers or len(layers) > 1000:
                raise DockerArchiveError("Docker archive manifest has an invalid config or layer inventory")
            config_name = _safe_archive_path(config_name)
            config_member = members.get(config_name)
            if config_member is None:
                raise DockerArchiveError("Docker archive config is missing")
            config_bytes = _read_member(archive, config_member, limit=MAX_CONFIG_BYTES)
            config_digest = hashlib.sha256(config_bytes).hexdigest()
            if PurePosixPath(config_name).name not in {config_digest, f"{config_digest}.json"}:
                raise DockerArchiveError("Docker archive config filename does not match its bytes")
            try:
                config = json.loads(
                    config_bytes,
                    object_pairs_hook=_strict_object,
                    parse_constant=_reject_constant,
                )
            except (UnicodeDecodeError, json.JSONDecodeError, RecursionError) as error:
                raise DockerArchiveError("Docker image config is invalid JSON") from error
            if not isinstance(config, dict) or config.get("os") != "linux" or config.get("architecture") != "amd64":
                raise DockerArchiveError("Docker image config is not linux/amd64")
            rootfs = config.get("rootfs")
            diff_ids = rootfs.get("diff_ids") if isinstance(rootfs, dict) else None
            if (
                not isinstance(rootfs, dict)
                or rootfs.get("type") != "layers"
                or not isinstance(diff_ids, list)
                or len(diff_ids) != len(layers)
            ):
                raise DockerArchiveError("Docker image config has an invalid layer diff ID inventory")
            expanded_layer_bytes = 0
            for index, (layer, diff_id) in enumerate(zip(layers, diff_ids)):
                if not isinstance(layer, str):
                    raise DockerArchiveError("Docker archive manifest has an invalid layer path")
                layer_name = _safe_archive_path(layer)
                layer_member = members.get(layer_name)
                if layer_member is None:
                    raise DockerArchiveError("Docker archive manifest references a missing layer")
                if not layer_member.isfile():
                    raise DockerArchiveError("Docker archive layer is not a regular file")
                if not isinstance(diff_id, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", diff_id):
                    raise DockerArchiveError("Docker image config has an invalid layer diff ID")
                raw_digest = _sha256_member(archive, layer_member)
                path_parts = PurePosixPath(layer_name).parts
                if len(path_parts) >= 3 and path_parts[-3:-1] == ("blobs", "sha256"):
                    if path_parts[-1] not in {raw_digest, diff_id.removeprefix("sha256:")}:
                        raise DockerArchiveError("Docker archive layer bytes do not match their blob path digest")
                if f"sha256:{raw_digest}" == diff_id:
                    layer_expanded_bytes = layer_member.size
                elif _member_starts_with_gzip(archive, layer_member):
                    layer_digest, layer_expanded_bytes = _sha256_gzip_member(
                        archive,
                        layer_member,
                        limit=MAX_ARCHIVE_EXPANDED_BYTES - expanded_layer_bytes,
                    )
                    if f"sha256:{layer_digest}" != diff_id:
                        raise DockerArchiveError(
                            f"Docker archive layer {index} gzip digest sha256:{layer_digest} "
                            f"does not match image config diff ID {diff_id}"
                        )
                else:
                    raise DockerArchiveError(
                        f"Docker archive layer {index} digest sha256:{raw_digest} "
                        f"does not match image config diff ID {diff_id}"
                    )
                expanded_layer_bytes += layer_expanded_bytes
                if expanded_layer_bytes > MAX_ARCHIVE_EXPANDED_BYTES:
                    raise DockerArchiveError("Docker archive layers exceed the expanded-size bound")
    except (OSError, tarfile.TarError) as error:
        raise DockerArchiveError("Docker archive is malformed or unreadable") from error
    return f"sha256:{config_digest}"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", type=Path, required=True)
    parser.add_argument("--tag", required=True)
    arguments = parser.parse_args(argv)
    try:
        print(config_digest_from_archive(arguments.archive, expected_tag=arguments.tag))
    except (DockerArchiveError, OSError) as error:
        print(f"Engineering Docker archive inspection failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
