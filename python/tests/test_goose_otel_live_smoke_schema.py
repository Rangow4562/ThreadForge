import json
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator
from jsonschema.exceptions import ValidationError


SCHEMA = Path(__file__).resolve().parents[2] / "schema" / "goose-otel-live-smoke-v1.schema.json"


def test_goose_otel_live_smoke_contract_is_content_free_and_non_authorizing():
    schema = json.loads(SCHEMA.read_text(encoding="utf-8"))
    validator = Draft202012Validator(schema)
    result = {
        "schema_version": "threadforge.goose-otel-live-smoke.v1",
        "goose_version": "1.64.0",
        "provider": "loopback-only-fixture",
        "provider_chat_requests": 2,
        "normalized_goose_otlp_events": 16,
        "goose_response_verified": True,
        "config_install_verified": True,
        "config_update_verified": True,
        "goose_config_load_verified": True,
        "telemetry_delivery_verified": True,
        "config_uninstall_verified": True,
        "real_model_invocations": 0,
        "prompt_or_trace_content_in_report": False,
        "execution_authorized": False,
        "cutover_evidence_eligible": False,
        "temporary_workspace_removed": True,
    }
    validator.validate(result)
    with pytest.raises(ValidationError):
        validator.validate({**result, "goose_response_verified": False})
    with pytest.raises(ValidationError):
        validator.validate({**result, "prompt_or_trace_content_in_report": True})
    with pytest.raises(ValidationError):
        validator.validate({**result, "execution_authorized": True})
    with pytest.raises(ValidationError):
        validator.validate({**result, "cutover_evidence_eligible": True})
    with pytest.raises(ValidationError):
        validator.validate({**result, "trace_path": "C:/private/events.jsonl"})
    with pytest.raises(ValidationError):
        validator.validate({**result, "normalized_goose_otlp_events": 0})
