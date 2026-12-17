import importlib.util
import json
import subprocess
import sys
from pathlib import Path

import jsonschema
import pytest


SCRIPT_PATH = Path(__file__).resolve().parents[2] / "scripts" / "verify_published_release.py"
SCRIPT_SPEC = importlib.util.spec_from_file_location("threadforge_published_release", SCRIPT_PATH)
if SCRIPT_SPEC is None or SCRIPT_SPEC.loader is None:
    raise RuntimeError("could not load the published-release verifier")
VERIFIER = importlib.util.module_from_spec(SCRIPT_SPEC)
sys.modules[SCRIPT_SPEC.name] = VERIFIER
SCRIPT_SPEC.loader.exec_module(VERIFIER)

RESOLVER_PATH = SCRIPT_PATH.with_name("resolve_published_release_candidate.py")
RESOLVER_SPEC = importlib.util.spec_from_file_location("threadforge_release_candidate_resolver", RESOLVER_PATH)
if RESOLVER_SPEC is None or RESOLVER_SPEC.loader is None:
    raise RuntimeError("could not load the release-candidate resolver")
RESOLVER = importlib.util.module_from_spec(RESOLVER_SPEC)
sys.modules[RESOLVER_SPEC.name] = RESOLVER
RESOLVER_SPEC.loader.exec_module(RESOLVER)


VERSION = "1.2.3"
TAG = f"v{VERSION}"
SOURCE_COMMIT = "a" * 40


def candidate_bundle(root: Path) -> dict[str, bytes]:
    root.mkdir()
    files = {"checksums.txt": b"synthetic checksums\n"}
    files.update({f"candidate-payload-{index:02}.bin": f"payload {index}\n".encode() for index in range(27)})
    for name, content in files.items():
        (root / name).write_bytes(content)
    return files


class FakeGitHub:
    def __init__(self, bundle: Path, files: dict[str, bytes]):
        self.bundle = bundle
        self.files = files
        self.assets = list(files)
        self.download_files = dict(files)
        self.download_extras: dict[str, bytes] = {}
        self.download_overrides: dict[str, bytes] = {}
        self.release_commit = SOURCE_COMMIT
        self.is_draft = False
        self.is_prerelease = False
        self.candidate_succeeds = True
        self.candidate_stderr = (
            "release-candidate verification failed: candidate bundle does not contain exactly the documented payload set"
        )
        self.commands: list[list[str]] = []

    def run(self, command, **kwargs):
        assert kwargs["capture_output"] is True
        assert kwargs["text"] is True
        assert kwargs["check"] is False
        self.commands.append(command)
        completed = subprocess.CompletedProcess(command, 0, stdout="", stderr="")
        if len(command) > 1 and Path(command[1]).name == "verify_release_candidate.py":
            completed.returncode = 0 if self.candidate_succeeds else 1
            if not self.candidate_succeeds:
                completed.stderr = self.candidate_stderr
            return completed
        if command[1:3] == ["release", "view"]:
            completed.stdout = json.dumps({
                "tagName": TAG,
                "isDraft": self.is_draft,
                "isPrerelease": self.is_prerelease,
                "assets": [{"name": name} for name in self.assets],
            })
            return completed
        if command[1] == "api":
            completed.stdout = json.dumps({"sha": self.release_commit})
            return completed
        if command[1:3] == ["release", "download"]:
            destination = Path(command[command.index("--dir") + 1])
            for name, content in (self.download_files | self.download_extras).items():
                (destination / name).write_bytes(self.download_overrides.get(name, content))
            return completed
        raise AssertionError(f"unexpected command: {command}")


def verify(bundle: Path, fake: FakeGitHub, *, require_draft: bool = False):
    verifier = VERIFIER.verify_draft_release if require_draft else VERIFIER.verify_published_release
    return verifier(
        bundle_dir=bundle,
        version=VERSION,
        source_commit=SOURCE_COMMIT,
        repository="example/threadforge",
        gh="gh-test",
        run=fake.run,
    )


def test_published_release_requires_provenance_tag_binding_and_exact_asset_bytes(tmp_path):
    bundle = tmp_path / "candidate"
    files = candidate_bundle(bundle)
    fake = FakeGitHub(bundle, files)

    result = verify(bundle, fake)

    assert result == {
        "schema": "threadforge.published-release-verification.v1",
        "repository": "example/threadforge",
        "tag": TAG,
        "source_commit": SOURCE_COMMIT,
        "candidate_provenance_verified": True,
        "tag_commit_matches_candidate": True,
        "public_assets_match_candidate": True,
        "asset_count": 28,
        "payload_count": 27,
        "license_review_required": True,
        "release_clearance": False,
        "release_authorized": False,
    }
    candidate_command = fake.commands[0]
    assert candidate_command[candidate_command.index("--source-ref") + 1] == f"refs/tags/{TAG}"
    assert all("shell" not in str(command).lower() for command in fake.commands)


def test_draft_preflight_requires_candidate_provenance_and_exact_uploaded_assets(tmp_path):
    bundle = tmp_path / "candidate"
    files = candidate_bundle(bundle)
    fake = FakeGitHub(bundle, files)
    fake.is_draft = True

    result = verify(bundle, fake, require_draft=True)

    assert result == {
        "schema": "threadforge.draft-release-verification.v1",
        "repository": "example/threadforge",
        "tag": TAG,
        "source_commit": SOURCE_COMMIT,
        "candidate_provenance_verified": True,
        "tag_commit_matches_candidate": True,
        "draft_release": True,
        "draft_assets_match_candidate": True,
        "prepublication_check_only": True,
        "asset_count": 28,
        "payload_count": 27,
        "license_review_required": True,
        "release_clearance": False,
        "release_authorized": False,
        "publish_authorized": False,
    }
    schema_path = SCRIPT_PATH.parents[1] / "schema" / "draft-release-verification-v1.schema.json"
    schema = json.loads(schema_path.read_text(encoding="utf-8"))
    validator = jsonschema.validators.validator_for(schema)(schema)
    validator.validate(result)
    for unsafe in (
        {**result, "publish_authorized": True},
        {**result, "release_authorized": True},
        {**result, "unexpected": "private-field"},
    ):
        with pytest.raises(jsonschema.ValidationError):
            validator.validate(unsafe)
    assert any(command[1:3] == ["release", "download"] for command in fake.commands)
    assert not any(command[1:3] in (["release", "edit"], ["release", "upload"]) for command in fake.commands)


def test_rejects_public_asset_with_different_bytes(tmp_path):
    bundle = tmp_path / "candidate"
    files = candidate_bundle(bundle)
    fake = FakeGitHub(bundle, files)
    fake.download_overrides["candidate-payload-03.bin"] = b"tampered\n"

    with pytest.raises(VERIFIER.PublishedReleaseVerificationError, match="byte differences=1"):
        verify(bundle, fake)


def test_reports_metadata_and_download_inventory_differences_with_common_asset_hashes(tmp_path):
    bundle = tmp_path / "candidate"
    files = candidate_bundle(bundle)
    fake = FakeGitHub(bundle, files)
    fake.assets.pop()
    fake.assets.append("unverified-extra.zip")
    fake.download_files.pop("candidate-payload-02.bin")
    fake.download_extras["unverified-extra.zip"] = b"unverified\n"
    fake.download_overrides["candidate-payload-03.bin"] = b"tampered\n"

    with pytest.raises(
        VERIFIER.PublishedReleaseVerificationError,
        match=r"metadata missing=1, metadata extra=1, download missing=1, download extra=1, byte differences=1",
    ):
        verify(bundle, fake)
    assert any(command[1:3] == ["release", "download"] for command in fake.commands)


def test_rejects_duplicate_public_asset_names_before_download(tmp_path):
    bundle = tmp_path / "candidate"
    files = candidate_bundle(bundle)
    fake = FakeGitHub(bundle, files)
    fake.assets.append(fake.assets[0])

    with pytest.raises(VERIFIER.PublishedReleaseVerificationError, match="duplicate asset names"):
        verify(bundle, fake)
    assert not any(command[1:3] == ["release", "download"] for command in fake.commands)


def test_rejects_tag_pointing_at_a_different_commit(tmp_path):
    bundle = tmp_path / "candidate"
    files = candidate_bundle(bundle)
    fake = FakeGitHub(bundle, files)
    fake.release_commit = "b" * 40

    with pytest.raises(VERIFIER.PublishedReleaseVerificationError, match="source commit"):
        verify(bundle, fake)
    assert not any(command[1:3] == ["release", "download"] for command in fake.commands)


@pytest.mark.parametrize("state", ["draft", "prerelease"])
def test_rejects_unpublished_or_prerelease_release(tmp_path, state):
    bundle = tmp_path / state
    files = candidate_bundle(bundle)
    fake = FakeGitHub(bundle, files)
    setattr(fake, "is_draft" if state == "draft" else "is_prerelease", True)

    with pytest.raises(VERIFIER.PublishedReleaseVerificationError, match="draft, prerelease"):
        verify(bundle, fake)


@pytest.mark.parametrize("state", ["published", "prerelease"])
def test_draft_preflight_rejects_non_draft_or_prerelease_release(tmp_path, state):
    bundle = tmp_path / state
    files = candidate_bundle(bundle)
    fake = FakeGitHub(bundle, files)
    if state == "prerelease":
        fake.is_draft = True
        fake.is_prerelease = True

    with pytest.raises(VERIFIER.PublishedReleaseVerificationError, match="not a draft, prerelease"):
        verify(bundle, fake, require_draft=True)


def test_draft_preflight_rejects_asset_mutation(tmp_path):
    bundle = tmp_path / "candidate"
    files = candidate_bundle(bundle)
    fake = FakeGitHub(bundle, files)
    fake.is_draft = True
    fake.download_overrides["candidate-payload-03.bin"] = b"changed-after-upload\n"

    with pytest.raises(VERIFIER.PublishedReleaseVerificationError, match="byte differences=1"):
        verify(bundle, fake, require_draft=True)


def test_cli_draft_flag_selects_non_authorizing_preflight(tmp_path, monkeypatch, capsys):
    calls = {}

    def verify_draft(**kwargs):
        calls.update(kwargs)
        return {
            "schema": "threadforge.draft-release-verification.v1",
            "publish_authorized": False,
        }

    monkeypatch.setattr(VERIFIER, "verify_draft_release", verify_draft)
    code = VERIFIER.main(
        [
            "--bundle-dir", str(tmp_path / "candidate"),
            "--version", VERSION,
            "--source-commit", SOURCE_COMMIT,
            "--require-draft",
        ]
    )

    assert code == 0
    assert calls["version"] == VERSION
    assert calls["source_commit"] == SOURCE_COMMIT
    assert json.loads(capsys.readouterr().out)["publish_authorized"] is False


def test_candidate_provenance_failure_stops_before_public_release_queries(tmp_path):
    bundle = tmp_path / "candidate"
    files = candidate_bundle(bundle)
    fake = FakeGitHub(bundle, files)
    fake.candidate_succeeds = False

    with pytest.raises(
        VERIFIER.PublishedReleaseVerificationError,
        match="candidate bundle does not contain exactly the documented payload set",
    ):
        verify(bundle, fake)
    assert len(fake.commands) == 1


def test_candidate_provenance_failure_reports_safe_asset_filename(tmp_path):
    bundle = tmp_path / "candidate"
    files = candidate_bundle(bundle)
    fake = FakeGitHub(bundle, files)
    fake.candidate_succeeds = False
    fake.candidate_stderr = (
        "release-candidate verification failed: GitHub attestation verification failed for "
        "threadforge_0.5.0_linux_amd64.tar.gz"
    )

    with pytest.raises(VERIFIER.PublishedReleaseVerificationError) as error:
        verify(bundle, fake)

    assert str(error.value) == (
        "release-candidate provenance verification failed: GitHub attestation verification failed for "
        "threadforge_0.5.0_linux_amd64.tar.gz"
    )


def test_candidate_provenance_failure_does_not_echo_unsafe_subprocess_output(tmp_path):
    bundle = tmp_path / "candidate"
    files = candidate_bundle(bundle)
    fake = FakeGitHub(bundle, files)
    fake.candidate_succeeds = False
    fake.candidate_stderr = "release-candidate verification failed: token gho_abc123 at C:/private/path"

    with pytest.raises(VERIFIER.PublishedReleaseVerificationError) as error:
        verify(bundle, fake)

    assert str(error.value) == "release-candidate provenance verification command failed"
    assert "gho_abc123" not in str(error.value)


@pytest.mark.parametrize(
    ("version", "source_commit", "repository"),
    [("v1.2.3", SOURCE_COMMIT, "example/threadforge"), (VERSION, "A" * 40, "example/threadforge"), (VERSION, SOURCE_COMMIT, "../threadforge")],
)
def test_rejects_unsafe_release_identity_before_running_commands(tmp_path, version, source_commit, repository):
    bundle = tmp_path / "candidate"
    files = candidate_bundle(bundle)
    fake = FakeGitHub(bundle, files)

    with pytest.raises(VERIFIER.PublishedReleaseVerificationError):
        VERIFIER.verify_published_release(
            bundle_dir=bundle,
            version=version,
            source_commit=source_commit,
            repository=repository,
            run=fake.run,
        )
    assert fake.commands == []


def test_rejects_link_in_downloaded_asset_directory(tmp_path, monkeypatch):
    bundle = tmp_path / "candidate"
    files = candidate_bundle(bundle)
    fake = FakeGitHub(bundle, files)
    original_run = fake.run

    def run_with_link(command, **kwargs):
        result = original_run(command, **kwargs)
        if command[1:3] == ["release", "download"]:
            destination = Path(command[command.index("--dir") + 1])
            linked = destination / "linked.bin"
            try:
                linked.symlink_to(destination / "checksums.txt")
            except OSError:
                pytest.skip("Windows policy does not allow creating a file symlink")
        return result

    with pytest.raises(VERIFIER.PublishedReleaseVerificationError, match="asset names|contains a link"):
        VERIFIER.verify_published_release(
            bundle_dir=bundle,
            version=VERSION,
            source_commit=SOURCE_COMMIT,
            repository="example/threadforge",
            run=run_with_link,
        )


def test_candidate_bundle_retention_covers_delayed_post_publication_verification():
    workflow_path = SCRIPT_PATH.parents[1] / ".github" / "workflows" / "threadforge-tests.yml"
    workflow = workflow_path.read_text(encoding="utf-8")
    marker = "      - name: Upload complete release-candidate bundle\n"
    assert marker in workflow
    upload = workflow.split(marker, 1)[1].split("\n  license-review-index:\n", 1)[0]

    assert "name: threadforge-release-candidate-${{ steps.release.outputs.version }}" in upload
    assert "retention-days: 90" in upload


def test_candidate_resolution_requires_exact_successful_tag_push():
    runs = [
        {
            "databaseId": 100,
            "headSha": SOURCE_COMMIT,
            "headBranch": TAG,
            "event": "push",
            "status": "completed",
            "conclusion": "success",
            "createdAt": "2026-12-10T10:00:00Z",
        },
        {
            "databaseId": 101,
            "headSha": "b" * 40,
            "headBranch": TAG,
            "event": "push",
            "status": "completed",
            "conclusion": "success",
            "createdAt": "2026-12-12T10:00:00Z",
        },
        {
            "databaseId": 102,
            "headSha": SOURCE_COMMIT,
            "headBranch": "main",
            "event": "push",
            "status": "completed",
            "conclusion": "success",
            "createdAt": "2026-12-13T10:00:00Z",
        },
        {
            "databaseId": 103,
            "headSha": SOURCE_COMMIT,
            "headBranch": TAG,
            "event": "push",
            "status": "completed",
            "conclusion": "failure",
            "createdAt": "2026-12-14T10:00:00Z",
        },
        {
            "databaseId": 104,
            "headSha": SOURCE_COMMIT,
            "headBranch": TAG,
            "event": "push",
            "status": "completed",
            "conclusion": "success",
            "createdAt": "2026-12-11T10:00:00Z",
        },
    ]

    assert RESOLVER.select_candidate_run(runs, tag=TAG, source_commit=SOURCE_COMMIT) == 104


def test_candidate_resolution_prefers_the_exact_run_artifact(tmp_path):
    output_root = tmp_path / "runner-temp"
    output_root.mkdir()
    commands = []
    runs = [{
        "databaseId": 104,
        "headSha": SOURCE_COMMIT,
        "headBranch": TAG,
        "event": "push",
        "status": "completed",
        "conclusion": "success",
        "createdAt": "2026-12-11T10:00:00Z",
    }]

    def run(command, **kwargs):
        commands.append(command)
        if command[1:3] == ["run", "list"]:
            return subprocess.CompletedProcess(command, 0, json.dumps(runs), "")
        if command[1:3] == ["run", "download"]:
            destination = Path(command[command.index("--dir") + 1])
            (destination / "checksums.txt").write_text("attested candidate\n", encoding="utf-8")
            return subprocess.CompletedProcess(command, 0, "", "")
        raise AssertionError(f"unexpected GitHub command: {command}")

    result = RESOLVER.resolve_candidate_bundle(
        repository="example/threadforge",
        tag=TAG,
        version=VERSION,
        source_commit=SOURCE_COMMIT,
        output_root=output_root,
        run=run,
    )

    assert result == {
        "candidate_run_id": 104,
        "directory": str(output_root / "threadforge-release-candidate-artifact"),
        "source": "actions-artifact",
    }
    assert len(commands) == 2
    assert commands[1][3] == "104"
    assert not any(command[1:3] == ["release", "download"] for command in commands)


@pytest.mark.parametrize("artifact_failure", ["download-error", "empty-artifact", "timeout"])
def test_candidate_resolution_falls_back_to_release_assets_when_artifact_is_unavailable(tmp_path, artifact_failure):
    output_root = tmp_path / "runner-temp"
    output_root.mkdir()
    commands = []
    runs = [{
        "databaseId": 104,
        "headSha": SOURCE_COMMIT,
        "headBranch": TAG,
        "event": "push",
        "status": "completed",
        "conclusion": "success",
        "createdAt": "2026-12-11T10:00:00Z",
    }]

    def run(command, **kwargs):
        commands.append(command)
        if command[1:3] == ["run", "list"]:
            return subprocess.CompletedProcess(command, 0, json.dumps(runs), "")
        if command[1:3] == ["run", "download"]:
            if artifact_failure == "timeout":
                raise subprocess.TimeoutExpired(command, timeout=RESOLVER.BUNDLE_DOWNLOAD_TIMEOUT_SECONDS)
            status = 1 if artifact_failure == "download-error" else 0
            return subprocess.CompletedProcess(command, status, "", "artifact unavailable")
        if command[1:3] == ["release", "download"]:
            destination = Path(command[command.index("--dir") + 1])
            (destination / "checksums.txt").write_text("published candidate input\n", encoding="utf-8")
            return subprocess.CompletedProcess(command, 0, "", "")
        raise AssertionError(f"unexpected GitHub command: {command}")

    result = RESOLVER.resolve_candidate_bundle(
        repository="example/threadforge",
        tag=TAG,
        version=VERSION,
        source_commit=SOURCE_COMMIT,
        output_root=output_root,
        run=run,
    )

    release_dir = output_root / "threadforge-published-release-assets"
    assert result == {
        "candidate_run_id": 104,
        "directory": str(release_dir),
        "source": "published-release-assets",
    }
    assert (release_dir / "checksums.txt").is_file()
    assert [command[1:3] for command in commands] == [["run", "list"], ["run", "download"], ["release", "download"]]


def test_candidate_resolution_fails_closed_when_both_download_sources_are_unavailable(tmp_path):
    output_root = tmp_path / "runner-temp"
    output_root.mkdir()
    runs = [{
        "databaseId": 104,
        "headSha": SOURCE_COMMIT,
        "headBranch": TAG,
        "event": "push",
        "status": "completed",
        "conclusion": "success",
        "createdAt": "2026-12-11T10:00:00Z",
    }]

    def run(command, **kwargs):
        if command[1:3] == ["run", "list"]:
            return subprocess.CompletedProcess(command, 0, json.dumps(runs), "")
        return subprocess.CompletedProcess(command, 1, "", "credential gho_private")

    with pytest.raises(RESOLVER.CandidateBundleResolutionError, match="exact candidate artifact and published release assets are unavailable"):
        RESOLVER.resolve_candidate_bundle(
            repository="example/threadforge",
            tag=TAG,
            version=VERSION,
            source_commit=SOURCE_COMMIT,
            output_root=output_root,
            run=run,
        )


def test_candidate_resolution_rejects_no_exact_success_before_download(tmp_path):
    output_root = tmp_path / "runner-temp"
    output_root.mkdir()
    commands = []

    def run(command, **kwargs):
        commands.append(command)
        return subprocess.CompletedProcess(command, 0, "[]", "")

    with pytest.raises(RESOLVER.CandidateBundleResolutionError, match="no successful candidate run"):
        RESOLVER.resolve_candidate_bundle(
            repository="example/threadforge",
            tag=TAG,
            version=VERSION,
            source_commit=SOURCE_COMMIT,
            output_root=output_root,
            run=run,
        )
    assert len(commands) == 1


def test_candidate_resolution_rejects_unsafe_identity_before_commands(tmp_path):
    output_root = tmp_path / "runner-temp"
    output_root.mkdir()
    commands = []

    def run(command, **kwargs):
        commands.append(command)
        return subprocess.CompletedProcess(command, 0, "[]", "")

    with pytest.raises(RESOLVER.CandidateBundleResolutionError, match="repository"):
        RESOLVER.resolve_candidate_bundle(
            repository="../threadforge",
            tag=TAG,
            version=VERSION,
            source_commit=SOURCE_COMMIT,
            output_root=output_root,
            run=run,
        )
    assert commands == []


def test_post_publication_workflow_wires_tested_candidate_resolver_to_provenance_verifier():
    workflow_path = SCRIPT_PATH.parents[1] / ".github" / "workflows" / "threadforge-published-release-verification.yml"
    workflow = workflow_path.read_text(encoding="utf-8")
    download_step = workflow.split("      - name: Download the exact tag candidate bundle\n", 1)[1].split(
        "\n      - name: Verify published assets against candidate provenance", 1
    )[0]
    verify_step = workflow.split("      - name: Verify published assets against candidate provenance\n", 1)[1]

    assert "scripts/resolve_published_release_candidate.py" in download_step
    assert "--source-commit \"$SOURCE_COMMIT\"" in download_step
    assert "CANDIDATE_SOURCE: ${{ steps.candidate.outputs.source }}" in verify_step
    assert '--bundle-dir "$CANDIDATE_DIR"' in verify_step
    assert "CANDIDATE_DIR: ${{ steps.candidate.outputs.directory }}" in verify_step
