#!/usr/bin/env python3
"""Fail closed unless the exact ref has complete CodeQL analysis and no high alerts."""

from __future__ import annotations

import json
import os
import re
import sys
import time
from collections.abc import Callable
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import Request, urlopen


API_ORIGIN = "https://api.github.com"
API_VERSION = "2022-11-28"
EXPECTED_CATEGORIES = frozenset(
    {
        "/language:actions",
        "/language:go",
        "/language:javascript-typescript",
        "/language:python",
    }
)
BLOCKING_SEVERITIES = frozenset({"high", "critical"})
MAX_API_PAGES = 100
MAX_RESPONSE_BYTES = 4 * 1024 * 1024
MAX_ANALYSIS_ATTEMPTS = 6
ANALYSIS_RETRY_DELAY_SECONDS = 10


def _repository_path(repository: str) -> str:
    parts = repository.split("/")
    if len(parts) != 2 or any(
        re.fullmatch(r"[A-Za-z0-9_.-]+", part) is None for part in parts
    ):
        raise ValueError("GITHUB_REPOSITORY must be an owner/name slug")
    return "/repos/" + "/".join(quote(part, safe="") for part in parts)


def _validate_ref_and_sha(ref: str, commit_sha: str) -> None:
    if not ref.startswith(("refs/heads/", "refs/tags/", "refs/pull/")):
        raise ValueError("GITHUB_REF is not a supported Git ref")
    if re.fullmatch(r"[0-9a-f]{40}", commit_sha) is None:
        raise ValueError("GITHUB_SHA must be a 40-character lowercase commit hash")


def missing_analysis_categories(
    analyses: list[dict[str, Any]], *, ref: str, commit_sha: str
) -> set[str]:
    """Return required CodeQL categories not uploaded for this exact ref and SHA."""
    found: set[str] = set()
    for analysis in analyses:
        if not isinstance(analysis, dict):
            raise ValueError("CodeQL analysis API returned a non-object entry")
        tool = analysis.get("tool")
        if isinstance(tool, dict) and tool.get("name") == "CodeQL":
            if analysis.get("ref") == ref and analysis.get("commit_sha") == commit_sha:
                category = analysis.get("category")
                if isinstance(category, str):
                    found.add(category)
    return set(EXPECTED_CATEGORIES - found)


def blocking_alerts(alerts: list[dict[str, Any]], *, ref: str) -> list[dict[str, Any]]:
    """Select open high/critical code-scanning alerts for the requested ref."""
    blocking: list[dict[str, Any]] = []
    for alert in alerts:
        if not isinstance(alert, dict):
            raise ValueError("Code-scanning alert API returned a non-object entry")
        instance = alert.get("most_recent_instance")
        if not isinstance(instance, dict) or instance.get("ref") != ref:
            raise ValueError("Code-scanning alert API returned an alert for another ref")
        rule = alert.get("rule")
        if not isinstance(rule, dict):
            raise ValueError("Code-scanning alert API returned an alert without a rule")
        if rule.get("security_severity_level") in BLOCKING_SEVERITIES:
            blocking.append(alert)
    return blocking


class GitHubCodeScanningAPI:
    """Minimal, read-only GitHub Code Scanning API client with bounded pagination."""

    def __init__(
        self,
        repository: str,
        token: str,
        *,
        opener: Callable[..., Any] = urlopen,
    ) -> None:
        if not token:
            raise ValueError("GITHUB_TOKEN is required to verify CodeQL results")
        self._repository_path = _repository_path(repository)
        self._token = token
        self._opener = opener

    def list_analyses(self, ref: str) -> list[dict[str, Any]]:
        return self._get_collection(
            "code-scanning/analyses", {"ref": ref, "per_page": "100"}
        )

    def list_open_alerts(self, ref: str) -> list[dict[str, Any]]:
        return self._get_collection(
            "code-scanning/alerts",
            {"state": "open", "ref": ref, "per_page": "100"},
        )

    def _get_collection(self, endpoint: str, params: dict[str, str]) -> list[dict[str, Any]]:
        url = f"{API_ORIGIN}{self._repository_path}/{endpoint}?{urlencode(params)}"
        entries: list[dict[str, Any]] = []
        seen_urls: set[str] = set()
        for _ in range(MAX_API_PAGES):
            if url in seen_urls:
                raise RuntimeError("GitHub API pagination repeated a page")
            seen_urls.add(url)
            self._validate_api_url(url)
            request = Request(
                url,
                headers={
                    "Accept": "application/vnd.github+json",
                    "Authorization": f"Bearer {self._token}",
                    "X-GitHub-Api-Version": API_VERSION,
                },
                method="GET",
            )
            try:
                with self._opener(request, timeout=20) as response:
                    body = response.read(MAX_RESPONSE_BYTES + 1)
                    link_header = response.headers.get("Link", "")
            except HTTPError as exc:
                raise RuntimeError(
                    f"GitHub Code Scanning API returned HTTP {exc.code}"
                ) from None
            except URLError as exc:
                raise RuntimeError(
                    f"GitHub Code Scanning API request failed: {exc.reason}"
                ) from None
            if len(body) > MAX_RESPONSE_BYTES:
                raise RuntimeError("GitHub Code Scanning API page exceeded the size limit")
            try:
                page = json.loads(body)
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise RuntimeError("GitHub Code Scanning API returned invalid JSON") from exc
            if not isinstance(page, list):
                raise RuntimeError("GitHub Code Scanning API returned a non-list page")
            entries.extend(page)
            url = self._next_url(link_header)
            if not url:
                return entries
        raise RuntimeError(f"GitHub Code Scanning API exceeded {MAX_API_PAGES} pages")

    @staticmethod
    def _next_url(link_header: str) -> str:
        for part in link_header.split(","):
            match = re.search(r"<([^>]+)>\s*;\s*rel=\"next\"", part)
            if match:
                return match.group(1)
        return ""

    @staticmethod
    def _validate_api_url(url: str) -> None:
        parsed = urlsplit(url)
        if (
            parsed.scheme != "https"
            or parsed.hostname != "api.github.com"
            or parsed.port not in (None, 443)
            or parsed.username is not None
            or parsed.password is not None
        ):
            raise RuntimeError("GitHub API pagination supplied an unsafe URL")


def run_alert_gate(
    api: GitHubCodeScanningAPI,
    *,
    ref: str,
    commit_sha: str,
    attempts: int = MAX_ANALYSIS_ATTEMPTS,
    sleep: Callable[[float], None] = time.sleep,
) -> dict[str, Any]:
    """Require four exact-SHA CodeQL analyses and zero open high/critical alerts."""
    _validate_ref_and_sha(ref, commit_sha)
    if attempts < 1:
        raise ValueError("analysis attempts must be at least one")

    missing = set(EXPECTED_CATEGORIES)
    for attempt in range(1, attempts + 1):
        analyses = api.list_analyses(ref)
        missing = missing_analysis_categories(analyses, ref=ref, commit_sha=commit_sha)
        if not missing:
            break
        if attempt < attempts:
            sleep(ANALYSIS_RETRY_DELAY_SECONDS)
    if missing:
        categories = ", ".join(sorted(missing))
        raise RuntimeError(
            f"CodeQL analyses are missing for the exact ref/SHA: {categories}"
        )

    alerts = api.list_open_alerts(ref)
    blocking = blocking_alerts(alerts, ref=ref)
    if blocking:
        by_severity: dict[str, int] = {}
        for alert in blocking:
            severity = alert["rule"]["security_severity_level"]
            by_severity[severity] = by_severity.get(severity, 0) + 1
        counts = ", ".join(f"{severity}={by_severity[severity]}" for severity in sorted(by_severity))
        raise RuntimeError(
            f"{len(blocking)} open high/critical code-scanning alerts remain for {ref} ({counts})"
        )
    return {
        "analysis_categories": sorted(EXPECTED_CATEGORIES),
        "commit_sha": commit_sha,
        "open_high_critical_alerts": 0,
        "ref": ref,
    }


def main() -> int:
    try:
        repository = os.environ["GITHUB_REPOSITORY"]
        ref = os.environ["GITHUB_REF"]
        commit_sha = os.environ["GITHUB_SHA"]
        token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN", "")
        result = run_alert_gate(
            GitHubCodeScanningAPI(repository, token), ref=ref, commit_sha=commit_sha
        )
    except (KeyError, ValueError, RuntimeError) as exc:
        print(f"CodeQL alert gate failed closed: {exc}", file=sys.stderr)
        return 1
    print(json.dumps({"schema_version": "threadforge.codeql-alert-gate.v1", **result}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
