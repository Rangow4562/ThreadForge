import importlib.util
import json
import sys
from pathlib import Path

import pytest


ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = ROOT / "scripts" / "check_codeql_alerts.py"
SPEC = importlib.util.spec_from_file_location("threadforge_codeql_alert_gate", SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
codeql_gate = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = codeql_gate
SPEC.loader.exec_module(codeql_gate)


REF = "refs/pull/34/merge"
SHA = "a" * 40
ANALYSES = [
    {
        "category": category,
        "commit_sha": SHA,
        "ref": REF,
        "tool": {"name": "CodeQL"},
    }
    for category in sorted(codeql_gate.EXPECTED_CATEGORIES)
]


class StubAPI:
    def __init__(self, analyses, alerts):
        self.analyses = iter(analyses if analyses and isinstance(analyses[0], list) else [analyses])
        self.alerts = alerts
        self.analysis_calls = 0
        self.alert_calls = 0

    def list_analyses(self, ref):
        self.analysis_calls += 1
        return next(self.analyses)

    def list_open_alerts(self, ref):
        self.alert_calls += 1
        return self.alerts


class FakeResponse:
    def __init__(self, payload, headers=None):
        self._body = json.dumps(payload).encode("utf-8")
        self.headers = headers or {}

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def read(self, limit=-1):
        return self._body if limit < 0 else self._body[:limit]


def test_alert_gate_requires_all_four_languages_for_exact_ref_and_sha():
    api = StubAPI(ANALYSES, [])

    result = codeql_gate.run_alert_gate(api, ref=REF, commit_sha=SHA, sleep=lambda _: None)

    assert result == {
        "analysis_categories": sorted(codeql_gate.EXPECTED_CATEGORIES),
        "commit_sha": SHA,
        "open_high_critical_alerts": 0,
        "ref": REF,
    }
    assert api.analysis_calls == 1
    assert api.alert_calls == 1


def test_analysis_on_another_ref_or_sha_does_not_satisfy_coverage():
    wrong_ref = [dict(analysis, ref="refs/heads/main") for analysis in ANALYSES]
    assert codeql_gate.missing_analysis_categories(wrong_ref, ref=REF, commit_sha=SHA)

    wrong_sha = [dict(analysis, commit_sha="b" * 40) for analysis in ANALYSES]
    assert codeql_gate.missing_analysis_categories(wrong_sha, ref=REF, commit_sha=SHA)


def test_missing_language_analysis_retries_then_fails_closed():
    partial = ANALYSES[:-1]
    api = StubAPI([partial, partial], [])
    delays = []

    with pytest.raises(RuntimeError, match="CodeQL analyses are missing"):
        codeql_gate.run_alert_gate(
            api, ref=REF, commit_sha=SHA, attempts=2, sleep=delays.append
        )

    assert api.analysis_calls == 2
    assert api.alert_calls == 0
    assert delays == [codeql_gate.ANALYSIS_RETRY_DELAY_SECONDS]


@pytest.mark.parametrize("severity", ["high", "critical"])
def test_open_high_or_critical_alert_fails_gate(severity):
    alerts = [
        {
            "number": 4,
            "most_recent_instance": {"ref": REF},
            "rule": {"id": "js/test", "security_severity_level": severity},
        }
    ]
    api = StubAPI(ANALYSES, alerts)

    with pytest.raises(RuntimeError, match="open high/critical code-scanning alerts"):
        codeql_gate.run_alert_gate(api, ref=REF, commit_sha=SHA, sleep=lambda _: None)


def test_medium_alert_does_not_trip_high_critical_threshold():
    alerts = [
        {
            "number": 5,
            "most_recent_instance": {"ref": REF},
            "rule": {"id": "js/test", "security_severity_level": "medium"},
        }
    ]
    assert codeql_gate.blocking_alerts(alerts, ref=REF) == []


def test_mismatched_alert_ref_fails_closed():
    alerts = [
        {
            "number": 6,
            "most_recent_instance": {"ref": "refs/heads/main"},
            "rule": {"id": "js/test", "security_severity_level": "medium"},
        }
    ]
    with pytest.raises(ValueError, match="another ref"):
        codeql_gate.blocking_alerts(alerts, ref=REF)


def test_api_client_paginates_with_authenticated_github_only_requests():
    second_url = (
        "https://api.github.com/repos/acme/threadforge/code-scanning/analyses"
        "?ref=refs%2Fpull%2F34%2Fmerge&per_page=100&page=2"
    )
    responses = iter(
        [
            FakeResponse(ANALYSES[:2], {"Link": f'<{second_url}>; rel="next"'}),
            FakeResponse(ANALYSES[2:]),
        ]
    )
    requests = []

    def opener(request, *, timeout):
        requests.append(request)
        assert timeout == 20
        return next(responses)

    api = codeql_gate.GitHubCodeScanningAPI("acme/threadforge", "fixture-token", opener=opener)
    result = api.list_analyses(REF)

    assert len(result) == len(ANALYSES)
    assert len(requests) == 2
    assert requests[0].get_header("Authorization") == "Bearer fixture-token"
    assert requests[0].get_method() == "GET"
    assert "ref=refs%2Fpull%2F34%2Fmerge" in requests[0].full_url
    assert requests[1].full_url == second_url


def test_api_client_rejects_pagination_to_untrusted_host():
    response = FakeResponse([], {"Link": '<https://evil.example/page2>; rel="next"'})
    api = codeql_gate.GitHubCodeScanningAPI(
        "acme/threadforge", "fixture-token", opener=lambda *_args, **_kwargs: response
    )

    with pytest.raises(RuntimeError, match="unsafe URL"):
        api.list_analyses(REF)


@pytest.mark.parametrize("repository", ["", "owner", "owner/repo/extra", "owner/repo?x=y"])
def test_repository_slug_is_strictly_validated(repository):
    with pytest.raises(ValueError, match="owner/name"):
        codeql_gate.GitHubCodeScanningAPI(repository, "fixture-token")


def test_ref_and_commit_sha_are_validated_before_api_calls():
    api = StubAPI(ANALYSES, [])
    with pytest.raises(ValueError, match="supported Git ref"):
        codeql_gate.run_alert_gate(api, ref="https://attacker.example", commit_sha=SHA)
    with pytest.raises(ValueError, match="40-character"):
        codeql_gate.run_alert_gate(api, ref=REF, commit_sha="not-a-sha")
    assert api.analysis_calls == 0
