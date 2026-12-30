import json
from pathlib import Path

import pytest
from jsonschema.exceptions import ValidationError
from jsonschema.validators import validator_for


SCHEMA_PATH = Path(__file__).resolve().parents[2] / "schema" / "dashboard-progress-v1.schema.json"


def test_dashboard_progress_contract_is_project_scoped_and_bounded():
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    validator = validator_for(schema)(schema)
    response = {
        "schema_version": "threadforge.dashboard-progress.v1",
        "project_id": "repo:example",
        "tasks": {
            "total": 1,
            "open": 0,
            "in_progress": 1,
            "blocked": 0,
            "completed": 0,
            "abandoned": 0,
        },
        "recent_tasks": [
            {
                "id": "task-1",
                "title": "Review migration",
                "status": "in_progress",
                "requirements_state": "finalized",
                "updated_at": "2026-12-30T12:00:00Z",
                "next_action": "Check the verified manifest",
            }
        ],
    }
    validator.validate(response)

    for invalid in (
        {**response, "objective": "private task objective"},
        {**response, "recent_tasks": response["recent_tasks"] * 9},
        {**response, "recent_tasks": [{**response["recent_tasks"][0], "status": "released"}]},
        {**response, "recent_tasks": [{**response["recent_tasks"][0], "acceptance_criteria": ["private"]}]},
        {**response, "project_id": ""},
        {**response, "project_id": "x" * 257},
    ):
        with pytest.raises(ValidationError):
            validator.validate(invalid)
