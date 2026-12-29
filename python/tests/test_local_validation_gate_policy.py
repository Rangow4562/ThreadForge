from pathlib import Path


REPOSITORY_ROOT = Path(__file__).resolve().parents[2]
PLAYWRIGHT_CONFIG_PATH = (
    REPOSITORY_ROOT / "adapters" / "browser-extension" / "playwright.config.ts"
)


def test_local_browser_replay_uses_ci_retry_count() -> None:
    script = (REPOSITORY_ROOT / "test.ps1").read_text(encoding="utf-8")
    playwright_config = PLAYWRIGHT_CONFIG_PATH.read_text(encoding="utf-8")

    replay_gate = script.split(
        "Invoke-Check -Label 'Chromium browser extension replay tests'", 1
    )[1].split("-WorkingDirectory $BrowserExtensionRoot", 1)[0]

    assert "'--retries=1'" in replay_gate
    assert "retries: process.env.CI ? 1 : 0" in playwright_config
