package cli

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/threadforge-ai/threadforge/internal/migrate"
	"github.com/threadforge-ai/threadforge/internal/store"
	"github.com/threadforge-ai/threadforge/pkg/migrationcoverage"
)

func TestBeaconOpenCodeManagedPluginMigrationReadback(t *testing.T) {
	root := filepath.Join(t.TempDir(), "project")
	plugin := filepath.Join(root, ".opencode", "plugins", "beacon.ts")
	if err := os.MkdirAll(filepath.Dir(plugin), 0o700); err != nil {
		t.Fatal("create synthetic Beacon OpenCode plugin directory")
	}
	contents := "// beacon-managed-opencode-plugin:v1\nconst config = 'private-plugin-source';\n"
	if err := os.WriteFile(plugin, []byte(contents), 0o600); err != nil {
		t.Fatal("write synthetic Beacon OpenCode plugin")
	}

	readback := runConfiguredMigrationSourceReadback(t, migrate.Beacon, root)
	if readback.Snapshot.Summary.RecordsImported != 1 || readback.Verification.CutoverAuthorized {
		t.Fatalf("OpenCode plugin migration receipt did not reconcile as review-only: %#v", readback)
	}
	records, err := migrate.ReadSnapshotRecords(readback.ManifestPath, readback.Snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 1 || records[0].Type != "beacon_opencode_plugin_presence" || records[0].Scope != "local_pending_review" {
		t.Fatalf("unexpected OpenCode plugin migration record: %#v", records)
	}
	if strings.Contains(string(records[0].Payload), "private-plugin-source") ||
		strings.Contains(string(records[0].Payload), "plugins/beacon.ts") {
		t.Fatalf("normalized OpenCode record retained source content or local path: %s", records[0].Payload)
	}
}

func TestBeaconClineManagedPluginMigrationReadback(t *testing.T) {
	root := filepath.Join(t.TempDir(), "project")
	plugin := filepath.Join(root, ".cline", "plugins", "beacon.ts")
	if err := os.MkdirAll(filepath.Dir(plugin), 0o700); err != nil {
		t.Fatal("create synthetic Beacon Cline plugin directory")
	}
	contents := "// beacon-managed-cline-plugin:v1\nconst config = 'private-cline-plugin-source';\n"
	if err := os.WriteFile(plugin, []byte(contents), 0o600); err != nil {
		t.Fatal("write synthetic Beacon Cline plugin")
	}

	readback := runConfiguredMigrationSourceReadback(t, migrate.Beacon, root)
	if readback.Snapshot.Summary.RecordsImported != 1 || readback.Verification.CutoverAuthorized {
		t.Fatalf("Cline plugin migration receipt did not reconcile as review-only: %#v", readback)
	}
	clineFamilyFound := false
	for _, format := range readback.Coverage.Formats {
		if format.ID == "beacon.cline-plugin" && format.Files == 1 && format.RecordsImported == 1 {
			clineFamilyFound = true
		}
	}
	if !clineFamilyFound {
		t.Fatalf("Cline plugin was not reconciled in its distinct coverage family: %#v", readback.Coverage.Formats)
	}
	records, err := migrate.ReadSnapshotRecords(readback.ManifestPath, readback.Snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 1 || records[0].Type != "beacon_cline_plugin_presence" || records[0].Scope != "local_pending_review" {
		t.Fatalf("unexpected Cline plugin migration record: %#v", records)
	}
	if strings.Contains(string(records[0].Payload), "private-cline-plugin-source") ||
		strings.Contains(string(records[0].Payload), ".cline/plugins/beacon.ts") {
		t.Fatalf("normalized Cline record retained source content or local path: %s", records[0].Payload)
	}
}

func TestRRSISyntheticTrialMigrationReadback(t *testing.T) {
	root := filepath.Join(t.TempDir(), "rrsi")
	resultPath := filepath.Join(root, "runs", "coding", "jobs", "base", "task-1__trialhash", "result.json")
	if err := os.MkdirAll(filepath.Dir(resultPath), 0o700); err != nil {
		t.Fatal("create synthetic RRSI source directory")
	}
	result := `{"task_name":"terminal-bench/task-1","verifier_result":{"rewards":{"reward":0.5}},"agent_result":{"n_input_tokens":11,"n_output_tokens":7,"metadata":{"n_episodes":2,"private_note":"raw-trial-content-marker"}},"exception_info":null,"transcript":"raw-trial-content-marker","local_path":"C:/Users/private/trial"}`
	if err := os.WriteFile(resultPath, []byte(result), 0o600); err != nil {
		t.Fatal("write synthetic RRSI trial source")
	}
	trajectoryPath := filepath.Join(root, "runs", "coding", "jobs", "base", "task-1__trialhash", "agent", "trajectory.json")
	if err := os.MkdirAll(filepath.Dir(trajectoryPath), 0o700); err != nil {
		t.Fatal("create synthetic RRSI trajectory directory")
	}
	trajectory := `{"steps":[{"source":"assistant","message":"raw-trajectory-private-marker","tool_calls":[{"name":"private-tool","arguments":{"secret":"private-argument"}}],"observation":{"results":[{"content":"private-result"}]}}]}`
	if err := os.WriteFile(trajectoryPath, []byte(trajectory), 0o600); err != nil {
		t.Fatal("write synthetic RRSI trajectory source")
	}
	deliverables := map[string]string{
		"runs/coding/jobs/base/task-1__trialhash/agent/recording.cast": "{\"version\":2}\n[0.1,\"o\",\"private-terminal-output\"]\n",
		"runs/workspace/jobs/work/s0/area__task/output/report.md":      "private-workspace-deliverable",
		"runs/eng/jobs/candidate/task-a/t2/payload.py":                 "PAYLOAD = 'private-engineering-payload'\n",
	}
	for relative, content := range deliverables {
		path := filepath.Join(root, filepath.FromSlash(relative))
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatalf("create synthetic RRSI deliverable directory: %v", err)
		}
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatalf("write synthetic RRSI deliverable: %v", err)
		}
	}
	readback := runConfiguredMigrationSourceReadback(t, migrate.RRSI, root)
	if readback.Snapshot.Summary.FilesScanned != 5 || readback.Snapshot.Summary.FilesUnsupported != 0 ||
		readback.Snapshot.Summary.RecordsImported != 5 ||
		readback.Verification.Status != "reconciled" || readback.Verification.CutoverAuthorized {
		t.Fatalf("RRSI trial, trajectory, and deliverable CLI migration receipt did not reconcile as review-only: %#v", readback)
	}
	records, err := migrate.ReadSnapshotRecords(readback.ManifestPath, readback.Snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 5 {
		t.Fatalf("RRSI trial, trajectory, and deliverable CLI record count = %d, want 5", len(records))
	}
	expectedDeliverableFamilies := map[string]bool{
		"rrsi.coding-terminal-recording": false,
		"rrsi.workspace-deliverable":     false,
		"rrsi.engineering-payload":       false,
	}
	for _, format := range readback.Coverage.Formats {
		if _, expected := expectedDeliverableFamilies[format.ID]; expected {
			if format.Files != 1 || format.RecordsImported != 1 {
				t.Errorf("RRSI deliverable coverage did not reconcile for %s: %#v", format.ID, format)
			}
			expectedDeliverableFamilies[format.ID] = true
		}
	}
	for family, found := range expectedDeliverableFamilies {
		if !found {
			t.Errorf("RRSI migration coverage omitted deliverable family %s", family)
		}
	}
	foundTrajectory := false
	deliverablesFound := map[string]bool{}
	for _, record := range records {
		if record.Type == "rrsi_trajectory_summary" {
			foundTrajectory = true
			if strings.Contains(string(record.Payload), "raw-trajectory-private-marker") ||
				strings.Contains(string(record.Payload), "private-tool") || strings.Contains(string(record.Payload), "private-result") {
				t.Fatalf("RRSI trajectory CLI snapshot retained trace content: %s", record.Payload)
			}
		}
		if record.Type == "rrsi_deliverable_summary" {
			var summary struct {
				RecordKind              string `json:"record_kind"`
				ContentImported         bool   `json:"content_imported"`
				HumanReviewRequired     bool   `json:"human_review_required"`
				ExecutionAuthorized     bool   `json:"execution_authorized"`
				CutoverEvidenceEligible bool   `json:"cutover_evidence_eligible"`
			}
			if err := json.Unmarshal(record.Payload, &summary); err != nil {
				t.Fatal(err)
			}
			if summary.ContentImported || !summary.HumanReviewRequired || summary.ExecutionAuthorized || summary.CutoverEvidenceEligible {
				t.Fatalf("RRSI CLI deliverable receipt violated review-only boundary: %#v", summary)
			}
			deliverablesFound[summary.RecordKind] = true
			for _, private := range []string{"private-terminal-output", "private-workspace-deliverable", "private-engineering-payload", "recording.cast", "report.md", "payload.py"} {
				if strings.Contains(string(record.Payload), private) || strings.Contains(record.SourcePath, private) {
					t.Fatalf("RRSI CLI deliverable receipt retained private content or source identity %q: %#v", private, record)
				}
			}
		}
	}
	if !foundTrajectory {
		t.Fatal("RRSI trajectory CLI snapshot omitted its structure-only record")
	}
	for _, kind := range []string{"coding_terminal_recording", "workspace_deliverable", "engineering_payload"} {
		if !deliverablesFound[kind] {
			t.Errorf("RRSI CLI snapshot omitted deliverable receipt %q", kind)
		}
	}
}

func TestRRSICustomRunsRootMigrationReadback(t *testing.T) {
	root := filepath.Join(t.TempDir(), "custom-rrsi-output")
	resultPath := filepath.Join(root, "coding", "jobs", "base", "task-1__trialhash", "result.json")
	if err := os.MkdirAll(filepath.Dir(resultPath), 0o700); err != nil {
		t.Fatal("create custom RRSI runs-root fixture directory")
	}
	result := `{"task_name":"terminal-bench/task-1","verifier_result":{"rewards":{"reward":0.5}},"agent_result":{"n_input_tokens":11,"n_output_tokens":7,"metadata":{"n_episodes":2,"private_note":"raw-trial-content-marker"}},"exception_info":null,"transcript":"raw-trial-content-marker","local_path":"C:/Users/private/trial"}`
	if err := os.WriteFile(resultPath, []byte(result), 0o600); err != nil {
		t.Fatal("write custom RRSI trial fixture")
	}

	readback := runConfiguredMigrationSourceReadback(t, migrate.RRSI, root)
	if readback.Snapshot.Summary.FilesScanned != 1 || readback.Snapshot.Summary.FilesUnsupported != 0 ||
		readback.Snapshot.Summary.RecordsImported != 1 || readback.Verification.Status != "reconciled" ||
		readback.Verification.CutoverAuthorized || readback.Coverage.UnconvertedFiles != 0 {
		t.Fatalf("custom RRSI --runs root lifecycle did not reconcile as review-only: %#v", readback)
	}
	records, err := migrate.ReadSnapshotRecords(readback.ManifestPath, readback.Snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 1 || records[0].Type != "rrsi_trial_artifact" || records[0].Scope != "local_pending_review" {
		t.Fatalf("custom RRSI --runs root produced an unexpected record: %#v", records)
	}
	for _, private := range []string{"raw-trial-content-marker", "C:/Users/private/trial", "result.json"} {
		if strings.Contains(string(records[0].Payload), private) || strings.Contains(records[0].SourcePath, private) {
			t.Fatalf("custom RRSI migration leaked source content or filename %q: %#v", private, records[0])
		}
	}
}

func TestRRSICriticSummaryMigrationReadback(t *testing.T) {
	root := filepath.Join(t.TempDir(), "rrsi-critic")
	fixtures := map[string]string{
		"runs/coding/r0/A/critic_a1.json": `{"verdict":"reject","reasons":["private-critic-reason"],"risk_notes":["private-critic-risk"]}`,
		"runs/workspace/r2/b/critic.json": `{"verdict":"accept","reasons":[],"risk_notes":[]}`,
		"runs/eng/r3/H/critic_a2.json":    `{"verdict":"reject","reasons":["private-final-reason"],"risk_notes":[]}`,
	}
	for relative, contents := range fixtures {
		path := filepath.Join(root, filepath.FromSlash(relative))
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatalf("create synthetic RRSI critic directory: %v", err)
		}
		if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
			t.Fatalf("write synthetic RRSI critic artifact: %v", err)
		}
	}

	readback := runConfiguredMigrationSourceReadback(t, migrate.RRSI, root)
	if readback.Snapshot.Summary.FilesScanned != 3 || readback.Snapshot.Summary.FilesUnsupported != 0 ||
		readback.Snapshot.Summary.RecordsImported != 3 || readback.Verification.Status != "reconciled" ||
		readback.Verification.CutoverAuthorized || readback.Coverage.UnconvertedFiles != 0 {
		t.Fatalf("RRSI critic migration did not reconcile as review-only: %#v", readback)
	}
	criticFamilyFound := false
	for _, format := range readback.Coverage.Formats {
		if format.ID == "rrsi.critic-verdict" {
			criticFamilyFound = format.Files == 3 && format.RecordsFound == 3 && format.RecordsImported == 3
		}
	}
	if !criticFamilyFound {
		t.Fatalf("RRSI critic coverage did not reconcile its source family: %#v", readback.Coverage.Formats)
	}
	records, err := migrate.ReadSnapshotRecords(readback.ManifestPath, readback.Snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 3 {
		t.Fatalf("RRSI critic summary count = %d, want 3", len(records))
	}
	for _, record := range records {
		var summary struct {
			Verdict                 string `json:"verdict"`
			HumanReviewRequired     bool   `json:"human_review_required"`
			SelectionAccepted       bool   `json:"selection_accepted"`
			ExecutionAuthorized     bool   `json:"execution_authorized"`
			CutoverEvidenceEligible bool   `json:"cutover_evidence_eligible"`
		}
		if record.Type != "rrsi_critic_summary" || record.Scope != "local_pending_review" ||
			strings.Contains(record.SourcePath, "runs/") || strings.Contains(record.SourcePath, "critic_a") ||
			strings.Contains(record.SourcePath, ".json") {
			t.Fatalf("RRSI critic summary retained a raw source identity or unsafe scope: %#v", record)
		}
		if err := json.Unmarshal(record.Payload, &summary); err != nil {
			t.Fatal(err)
		}
		if (summary.Verdict != "accept" && summary.Verdict != "reject") || !summary.HumanReviewRequired ||
			summary.SelectionAccepted || summary.ExecutionAuthorized || summary.CutoverEvidenceEligible {
			t.Fatalf("RRSI critic receipt crossed its human-review boundary: %#v", summary)
		}
		for _, private := range []string{"private-critic-reason", "private-critic-risk", "private-final-reason"} {
			if strings.Contains(string(record.Payload), private) {
				t.Fatalf("RRSI critic summary retained model-generated prose %q: %s", private, record.Payload)
			}
		}
	}
}

func TestRRSISmokeOutcomeMigrationReadback(t *testing.T) {
	root := filepath.Join(t.TempDir(), "rrsi-smoke")
	fixtures := map[string]string{
		"runs/coding/r0/A/smoke.json":    `{"ok":false,"stage":"smoke_run","private-task-id":"private-smoke-error","missing_trials":"0/1"}`,
		"runs/workspace/r1/B/smoke.json": `{"ok":true,"stage":"smoke_run","n":2}`,
		"runs/eng/r2/C/smoke.json":       `{"ok":false,"stage":"run","smoke_ids":["private-eng-task"],"missing":1,"total_passes":2,"n_trials":4,"pass_rate":0.5,"mean_combined_score":0.25,"valid_rate":0.75,"no_payload_rate":0.25}`,
	}
	for relative, contents := range fixtures {
		path := filepath.Join(root, filepath.FromSlash(relative))
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatalf("create synthetic RRSI smoke directory: %v", err)
		}
		if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
			t.Fatalf("write synthetic RRSI smoke artifact: %v", err)
		}
	}
	readback := runConfiguredMigrationSourceReadback(t, migrate.RRSI, root)
	if readback.Snapshot.Summary.FilesScanned != 3 || readback.Snapshot.Summary.FilesUnsupported != 0 ||
		readback.Snapshot.Summary.RecordsImported != 3 || readback.Verification.Status != "reconciled" ||
		readback.Verification.CutoverAuthorized || readback.Coverage.UnconvertedFiles != 0 {
		t.Fatalf("RRSI smoke migration did not reconcile as review-only: %#v", readback)
	}
	smokeFamilyFound := false
	for _, format := range readback.Coverage.Formats {
		if format.ID == "rrsi.smoke-outcome" {
			smokeFamilyFound = format.Files == 3 && format.RecordsFound == 3 && format.RecordsImported == 3
		}
	}
	if !smokeFamilyFound {
		t.Fatalf("RRSI smoke coverage did not reconcile its source family: %#v", readback.Coverage.Formats)
	}
	records, err := migrate.ReadSnapshotRecords(readback.ManifestPath, readback.Snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 3 {
		t.Fatalf("RRSI smoke summary count = %d, want 3", len(records))
	}
	for _, record := range records {
		if record.Type != "rrsi_smoke_summary" || record.Scope != "local_pending_review" ||
			strings.Contains(record.SourcePath, "runs/") || strings.Contains(record.SourcePath, "smoke.json") {
			t.Fatalf("RRSI smoke summary retained source identity or unsafe scope: %#v", record)
		}
		for _, private := range []string{"private-task-id", "private-smoke-error", "private-eng-task", "no_payload_rate"} {
			if strings.Contains(string(record.Payload), private) {
				t.Fatalf("RRSI smoke receipt retained source detail %q: %s", private, record.Payload)
			}
		}
		var boundary struct {
			ProducerReportedOK      bool `json:"producer_reported_ok"`
			HumanReviewRequired     bool `json:"human_review_required"`
			SelectionAccepted       bool `json:"selection_accepted"`
			ExecutionAuthorized     bool `json:"execution_authorized"`
			CutoverEvidenceEligible bool `json:"cutover_evidence_eligible"`
		}
		if err := json.Unmarshal(record.Payload, &boundary); err != nil {
			t.Fatal(err)
		}
		if !boundary.HumanReviewRequired || boundary.SelectionAccepted || boundary.ExecutionAuthorized || boundary.CutoverEvidenceEligible {
			t.Fatalf("RRSI smoke record crossed its review boundary: %#v", boundary)
		}
	}
}

func TestRRSIPrepStateMigrationReadback(t *testing.T) {
	root := filepath.Join(t.TempDir(), "rrsi-prep")
	edit := `{"id":"C1","component":"skill","hypothesis":"private-hypothesis","targets_mode":"private-target","predicted_affected":["private-task-id"],"retroactive_check":"private-counterfactual","mechanism":"private-edit-mechanism"}`
	fixtures := map[string]string{
		"runs/coding/r0/A/prep.json":    `{"commit":"a1b2c3d","branch":"coding/r0A","edits":[` + edit + `],"diff_path":"C:\\private\\repo\\runs\\coding\\r0\\A\\diff.patch","mechanism":"private-candidate-mechanism"}`,
		"runs/workspace/r1/B/prep.json": `{"gate_failure":"no_proposal","detail":"private-no-proposal-diagnostic","edits":[],"diff_path":null}`,
		"runs/eng/r2/C/prep.json":       `{"gate_failure":"critic_reject","detail":"private-critic-diagnostic","edits":[` + edit + `],"diff_path":"/private/repo/diff.patch"}`,
		"runs/coding/r3/D/prep.json":    `{"gate_failure":"smoke_fail","detail":"private-smoke-diagnostic","edits":[` + edit + `],"diff_path":"/private/repo/diff.patch"}`,
	}
	for relative, contents := range fixtures {
		path := filepath.Join(root, filepath.FromSlash(relative))
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatalf("create synthetic RRSI prep directory: %v", err)
		}
		if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
			t.Fatalf("write synthetic RRSI prep artifact: %v", err)
		}
	}
	readback := runConfiguredMigrationSourceReadback(t, migrate.RRSI, root)
	if readback.Snapshot.Summary.FilesScanned != 4 || readback.Snapshot.Summary.FilesUnsupported != 0 ||
		readback.Snapshot.Summary.RecordsImported != 4 || readback.Verification.Status != "reconciled" ||
		readback.Verification.CutoverAuthorized || readback.Coverage.UnconvertedFiles != 0 {
		t.Fatalf("RRSI prep migration did not reconcile as review-only: %#v", readback)
	}
	prepFamilyFound := false
	for _, format := range readback.Coverage.Formats {
		if format.ID == "rrsi.prep-state" {
			prepFamilyFound = format.Files == 4 && format.RecordsFound == 4 && format.RecordsImported == 4
		}
	}
	if !prepFamilyFound {
		t.Fatalf("RRSI prep coverage did not reconcile its source family: %#v", readback.Coverage.Formats)
	}
	records, err := migrate.ReadSnapshotRecords(readback.ManifestPath, readback.Snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 4 {
		t.Fatalf("RRSI prep summary count = %d, want 4", len(records))
	}
	for _, record := range records {
		if record.Type != "rrsi_prep_summary" || record.Scope != "local_pending_review" ||
			strings.Contains(record.SourcePath, "runs/") || strings.Contains(record.SourcePath, "prep.json") {
			t.Fatalf("RRSI prep summary retained a raw identity or unsafe scope: %#v", record)
		}
		for _, private := range []string{
			"a1b2c3d", "coding/r0A", "private/repo", "diff.patch", "private-hypothesis", "private-target",
			"private-task-id", "private-counterfactual", "private-edit-mechanism", "private-candidate-mechanism",
			"private-no-proposal-diagnostic", "private-critic-diagnostic", "private-smoke-diagnostic",
		} {
			if strings.Contains(string(record.Payload), private) {
				t.Fatalf("RRSI prep summary retained private content %q: %s", private, record.Payload)
			}
		}
		var boundary struct {
			CommitPresent           bool   `json:"commit_present"`
			GateFailure             string `json:"gate_failure"`
			HumanReviewRequired     bool   `json:"human_review_required"`
			SelectionAccepted       bool   `json:"selection_accepted"`
			ExecutionAuthorized     bool   `json:"execution_authorized"`
			CutoverEvidenceEligible bool   `json:"cutover_evidence_eligible"`
		}
		if err := json.Unmarshal(record.Payload, &boundary); err != nil {
			t.Fatal(err)
		}
		if !boundary.HumanReviewRequired || boundary.SelectionAccepted || boundary.ExecutionAuthorized || boundary.CutoverEvidenceEligible {
			t.Fatalf("RRSI prep summary crossed its review boundary: %#v", boundary)
		}
		if boundary.GateFailure == "" && !boundary.CommitPresent || boundary.GateFailure != "" && boundary.CommitPresent {
			t.Fatalf("RRSI prep receipt misrepresented candidate commit state: %#v", boundary)
		}
	}
}

func TestRRSIRoundDirectivesMigrationReadback(t *testing.T) {
	root := filepath.Join(t.TempDir(), "rrsi-directives")
	path := filepath.Join(root, "runs", "coding", "r0", "directives.json")
	contents := `{"t":0,"b_t":2,"sigma_t":1,"tried":["prompt","skill"],"explore":{"sigma":1,"untried":["control_flow","config","output_plumbing","context_mgmt","client_tool","memory","subagent"],"m_draft":1,"text":"private proposer instruction"},"prune_set":[{"component":"prompt","recent_best_gain":null,"accepted_edits_in_incumbent":[{"t":0,"edit_id":"private-edit-id","hypothesis":"private-hypothesis","delta_S":null}]}],"delta":0.02,"S_star":0.5}`
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatalf("create synthetic RRSI directives directory: %v", err)
	}
	if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
		t.Fatalf("write synthetic RRSI directives: %v", err)
	}
	readback := runConfiguredMigrationSourceReadback(t, migrate.RRSI, root)
	if readback.Snapshot.Summary.FilesScanned != 1 || readback.Snapshot.Summary.FilesUnsupported != 0 ||
		readback.Snapshot.Summary.RecordsImported != 1 || readback.Verification.Status != "reconciled" ||
		readback.Verification.CutoverAuthorized || readback.Coverage.UnconvertedFiles != 0 {
		t.Fatalf("RRSI round directives did not reconcile as review-only: %#v", readback)
	}
	familyFound := false
	for _, format := range readback.Coverage.Formats {
		if format.ID == "rrsi.round-directives" {
			familyFound = format.Files == 1 && format.RecordsFound == 1 && format.RecordsImported == 1
		}
	}
	if !familyFound {
		t.Fatalf("RRSI round-directives coverage did not reconcile: %#v", readback.Coverage.Formats)
	}
	records, err := migrate.ReadSnapshotRecords(readback.ManifestPath, readback.Snapshot)
	if err != nil || len(records) != 1 {
		t.Fatalf("read RRSI directives summary records: count=%d err=%v", len(records), err)
	}
	record := records[0]
	if record.Type != "rrsi_round_directives" || record.Scope != "local_pending_review" ||
		strings.Contains(record.SourcePath, "runs/") || strings.Contains(record.SourcePath, "directives.json") {
		t.Fatalf("RRSI directives summary retained a raw identity or unsafe scope: %#v", record)
	}
	for _, private := range []string{"private proposer instruction", "private-edit-id", "private-hypothesis"} {
		if strings.Contains(string(record.Payload), private) {
			t.Fatalf("RRSI directives summary retained private content %q: %s", private, record.Payload)
		}
	}
	var boundary struct {
		HumanReviewRequired     bool `json:"human_review_required"`
		ExecutionAuthorized     bool `json:"execution_authorized"`
		CutoverEvidenceEligible bool `json:"cutover_evidence_eligible"`
	}
	if err := json.Unmarshal(record.Payload, &boundary); err != nil {
		t.Fatal(err)
	}
	if !boundary.HumanReviewRequired || boundary.ExecutionAuthorized || boundary.CutoverEvidenceEligible {
		t.Fatalf("RRSI directives summary crossed its review boundary: %#v", boundary)
	}
}

func TestRRSIAnalysisReportMigrationReadback(t *testing.T) {
	root := filepath.Join(t.TempDir(), "rrsi-analysis")
	report := `{"failure_modes":[{"mode":"tool_state_loss","n_tasks":2,"affected_tasks":["private-task-a","private-task-b"],"description":"private failure description","needed_instead":"private correction","representative_evidence":[{"task_id":"private-task-a","where":"private/file.py:8","quote":"private evidence quote"}]}],"capability_gaps":[{"gap":"missing_observation","n_tasks":1,"affected_tasks":["private-task-c"],"description":"private gap description","representative_evidence":[]}],"success_habits":[{"habit":"verify_before_commit","n_tasks":3,"description":"private success description","risk_if_broken":"private regression risk"}],"n_digests":4}`
	global := `{"failure_modes":[{"mode":"tool_state_loss","n_tasks":2,"affected_tasks":["private-task-a"],"description":"private failure description","needed_instead":"private correction","representative_evidence":[]}],"success_habits":[{"habit":"verify_before_commit","n_tasks":3,"description":"private success description","risk_if_broken":"private regression risk"}]}`
	fixtures := map[string]string{
		"runs/coding/r0/analysis_report.json": report,
		"runs/workspace/global_analysis.json": global,
	}
	for relative, contents := range fixtures {
		path := filepath.Join(root, filepath.FromSlash(relative))
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatalf("create synthetic RRSI analysis directory: %v", err)
		}
		if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
			t.Fatalf("write synthetic RRSI analysis: %v", err)
		}
	}
	readback := runConfiguredMigrationSourceReadback(t, migrate.RRSI, root)
	if readback.Snapshot.Summary.FilesScanned != 2 || readback.Snapshot.Summary.FilesUnsupported != 0 ||
		readback.Snapshot.Summary.RecordsImported != 2 || readback.Verification.Status != "reconciled" ||
		readback.Verification.CutoverAuthorized || readback.Coverage.UnconvertedFiles != 0 {
		t.Fatalf("RRSI analysis artifacts did not reconcile as review-only: %#v", readback)
	}
	families := map[string]bool{"rrsi.analysis-report": false, "rrsi.global-analysis": false}
	for _, format := range readback.Coverage.Formats {
		if _, exists := families[format.ID]; exists {
			families[format.ID] = format.Files == 1 && format.RecordsFound == 1 && format.RecordsImported == 1
		}
	}
	for family, found := range families {
		if !found {
			t.Fatalf("RRSI analysis coverage family %s did not reconcile: %#v", family, readback.Coverage.Formats)
		}
	}
	records, err := migrate.ReadSnapshotRecords(readback.ManifestPath, readback.Snapshot)
	if err != nil || len(records) != 2 {
		t.Fatalf("read RRSI analysis summaries: count=%d err=%v", len(records), err)
	}
	for _, record := range records {
		if record.Type != "rrsi_analysis_summary" || record.Scope != "local_pending_review" ||
			strings.Contains(record.SourcePath, "runs/") || strings.Contains(record.SourcePath, ".json") {
			t.Fatalf("RRSI analysis summary retained a raw identity or unsafe scope: %#v", record)
		}
		for _, private := range []string{
			"tool_state_loss", "missing_observation", "verify_before_commit", "private-task-a", "private/file.py",
			"private evidence quote", "private failure description", "private correction", "private success description",
		} {
			if strings.Contains(string(record.Payload), private) {
				t.Fatalf("RRSI analysis summary retained model/task content %q: %s", private, record.Payload)
			}
		}
		var boundary struct {
			HumanReviewRequired     bool `json:"human_review_required"`
			ExecutionAuthorized     bool `json:"execution_authorized"`
			CutoverEvidenceEligible bool `json:"cutover_evidence_eligible"`
		}
		if err := json.Unmarshal(record.Payload, &boundary); err != nil {
			t.Fatal(err)
		}
		if !boundary.HumanReviewRequired || boundary.ExecutionAuthorized || boundary.CutoverEvidenceEligible {
			t.Fatalf("RRSI analysis summary crossed its review boundary: %#v", boundary)
		}
	}
}

func TestRRSIAggregateEvaluationReportsMigrationReadback(t *testing.T) {
	root := filepath.Join(t.TempDir(), "rrsi-evaluations")
	fixtures := map[string]string{
		"coding":    `{"job":"base","k":2,"S":0.5,"C":150,"n_expected":2,"missing":0,"extra":{"total_passes":1,"n_trials":2,"pass_rate":0.5,"total_cost_usd":0.375,"cost_usd_records":2,"cost_usd_complete":true,"cost_usd_source":"harbor_agent_result_cost_usd_v1"},"per_task":{"task-01":{"rewards":[1,0],"weights":[1,1],"tokens":[100,200],"missing":0,"extra":{"passes":1,"trial_cost_usd":[0.125,0.25],"trial_dirs":["C:/Users/private/raw-trial"]}}}}`,
		"workspace": `{"job":"base","k":2,"S":0.8333333333333334,"C":150,"n_expected":2,"missing":0,"extra":{"criteria_passed":5,"criteria_total":6,"all_pass_tasks":0,"criterion_rate":0.8333333333333334},"per_task":{"task-01":{"rewards":[0.5,1],"weights":[2,4],"tokens":[100,200],"missing":0,"extra":{}}}}`,
		"eng":       `{"job":"base","k":2,"S":0.5,"C":150,"n_expected":2,"missing":0,"extra":{"total_passes":1,"n_trials":2,"pass_rate":0.5,"mean_combined_score":0.6,"valid_rate":0.95,"no_payload_rate":0,"total_cost_usd":null,"cost_usd_records":1,"cost_usd_complete":false,"cost_usd_source":"openrouter_account_usage_cost_v1"},"per_task":{"task-01":{"rewards":[1,0],"weights":[1,1],"tokens":[100,200],"missing":0,"extra":{"combined_scores":[0.7,0.5],"valid":[1,0.9],"no_payload":[0,0],"trial_cost_usd":[0.125,null]}}}}`,
	}
	for domain, contents := range fixtures {
		file := filepath.Join(root, "runs", domain, "jobs", "base", "eval.json")
		if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
			t.Fatal("create synthetic RRSI evaluation directory")
		}
		if err := os.WriteFile(file, []byte(contents), 0o600); err != nil {
			t.Fatal("write synthetic RRSI evaluation report")
		}
	}

	readback := runConfiguredMigrationSourceReadback(t, migrate.RRSI, root)
	if readback.Snapshot.Summary.FilesScanned != 3 || readback.Snapshot.Summary.RecordsImported != 3 ||
		readback.Verification.Status != "reconciled" || readback.Verification.CutoverAuthorized {
		t.Fatalf("aggregate RRSI migration receipt did not reconcile: %#v", readback)
	}
	records, err := migrate.ReadSnapshotRecords(readback.ManifestPath, readback.Snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 3 {
		t.Fatalf("normalized RRSI evaluation record count = %d, want 3", len(records))
	}
	type normalizedEvaluation struct {
		SchemaVersion string             `json:"schema_version"`
		Domain        string             `json:"domain"`
		Score         float64            `json:"score"`
		MeanTokens    float64            `json:"mean_tokens"`
		Expected      int                `json:"expected_trials"`
		Missing       int                `json:"missing_trials"`
		Metrics       map[string]float64 `json:"metrics"`
		USDCost       struct {
			SourceReported bool     `json:"source_reported"`
			Source         *string  `json:"source"`
			TotalUSD       *float64 `json:"total_usd"`
			Records        int      `json:"records"`
			Expected       int      `json:"expected_records"`
			Complete       bool     `json:"complete"`
		} `json:"usd_cost"`
		PerTask map[string]struct {
			Metrics struct {
				TrialCostUSD []*float64 `json:"trial_cost_usd"`
			} `json:"metrics"`
		} `json:"per_task"`
	}
	type expectedUSD struct {
		sourceReported bool
		totalUSD       *float64
		records        int
		complete       bool
		source         *string
	}
	want := map[string]struct {
		score   float64
		metrics map[string]float64
		usd     expectedUSD
	}{
		"coding":    {0.5, map[string]float64{"pass_rate": 0.5, "total_passes": 1}, expectedUSD{true, floatPtr(0.375), 2, true, stringPtr("harbor_agent_result_cost_usd_v1")}},
		"workspace": {5.0 / 6.0, map[string]float64{"criterion_rate": 5.0 / 6.0, "criteria_passed": 5, "criteria_total": 6}, expectedUSD{false, nil, 0, false, nil}},
		"eng":       {0.5, map[string]float64{"pass_rate": 0.5, "mean_combined_score": 0.6, "valid_rate": 0.95, "no_payload_rate": 0}, expectedUSD{true, nil, 1, false, stringPtr("openrouter_account_usage_cost_v1")}},
	}
	seen := map[string]bool{}
	for _, record := range records {
		if record.Type != "rrsi_evaluation_result" || record.Scope != "local_pending_review" {
			t.Fatalf("aggregate result became active or changed type: %#v", record)
		}
		var payload normalizedEvaluation
		if err := json.Unmarshal(record.Payload, &payload); err != nil {
			t.Fatal(err)
		}
		expected, ok := want[payload.Domain]
		if !ok || seen[payload.Domain] || payload.SchemaVersion != "threadforge.rrsi-evaluation.v1" ||
			math.Abs(payload.Score-expected.score) > 1e-9 || payload.Expected != 2 || payload.Missing != 0 || payload.MeanTokens != 150 {
			t.Fatalf("RRSI evaluation identity/aggregate did not replay: %#v", payload)
		}
		if payload.USDCost.SourceReported != expected.usd.sourceReported || payload.USDCost.Records != expected.usd.records ||
			payload.USDCost.Expected != 2 || payload.USDCost.Complete != expected.usd.complete ||
			!sameOptionalFloat(payload.USDCost.TotalUSD, expected.usd.totalUSD) ||
			!sameOptionalStringPointer(payload.USDCost.Source, expected.usd.source) {
			t.Fatalf("RRSI %s USD cost coverage did not reconcile: %#v", payload.Domain, payload.USDCost)
		}
		if payload.Domain == "coding" {
			costs := payload.PerTask["task-01"].Metrics.TrialCostUSD
			if len(costs) != 2 || costs[0] == nil || *costs[0] != 0.125 || costs[1] == nil || *costs[1] != 0.25 {
				t.Fatalf("coding per-trial USD costs did not survive migration: %#v", costs)
			}
		}
		if payload.Domain == "eng" {
			costs := payload.PerTask["task-01"].Metrics.TrialCostUSD
			if len(costs) != 2 || costs[0] == nil || *costs[0] != 0.125 || costs[1] != nil {
				t.Fatalf("partial engineering USD costs did not survive migration: %#v", costs)
			}
		}
		for key, value := range expected.metrics {
			if math.Abs(payload.Metrics[key]-value) > 1e-9 {
				t.Fatalf("RRSI %s metric %s = %v, want %v", payload.Domain, key, payload.Metrics[key], value)
			}
		}
		if strings.Contains(string(record.Payload), "C:/Users/private") || strings.Contains(string(record.Payload), "trial_dirs") {
			t.Fatalf("RRSI aggregate snapshot retained local trial paths: %s", record.Payload)
		}
		seen[payload.Domain] = true
	}
	if len(seen) != 3 {
		t.Fatalf("RRSI aggregate domains did not reconcile: %#v", seen)
	}
}

func floatPtr(value float64) *float64 { return &value }

func stringPtr(value string) *string { return &value }

func sameOptionalFloat(left, right *float64) bool {
	if left == nil || right == nil {
		return left == nil && right == nil
	}
	return math.Abs(*left-*right) < 1e-12
}

func sameOptionalStringPointer(left, right *string) bool {
	if left == nil || right == nil {
		return left == nil && right == nil
	}
	return *left == *right
}

func TestMancodeSyntheticProjectTeamMigrationReadback(t *testing.T) {
	root := filepath.Join(t.TempDir(), ".mancode")
	actorID := strings.Repeat("0", 25) + "1"
	privacyExclusions := map[string]any{
		"schemaVersion": 1,
		"revision":      2,
		"workspaceId":   actorID,
		"entries": []any{map[string]any{
			"kind": "confirmed_decision", "relativePath": "shared/memory/decisions/" + actorID + ".json",
			"entityDigest": "sha256:" + strings.Repeat("b", 64),
		}},
		"lastOperationId": actorID,
		"updatedAt":       "2026-10-08T10:00:00Z",
	}
	canonicalExclusions, err := json.Marshal(privacyExclusions)
	if err != nil {
		t.Fatal("canonicalize synthetic Mancode privacy exclusions")
	}
	privacyExclusionsDigest := sha256.Sum256(canonicalExclusions)
	privacyExclusionsDigestText := "sha256:" + hex.EncodeToString(privacyExclusionsDigest[:])
	privacyExclusionsJSON, err := json.Marshal(privacyExclusions)
	if err != nil {
		t.Fatal("encode synthetic Mancode privacy exclusions")
	}
	fixtures := []struct {
		path string
		json string
	}{
		{"schema.json", `{"manifestVersion":3,"layoutVersion":3,"epoch":"` + actorID + `","activationState":"v3_active","minReaderVersion":"0.6.5","minWriterVersion":"0.6.5","activatedAt":"2026-10-08T10:00:00Z","legacyBaseline":null,"managedAdapters":{"codex":"0.1.0"},"lastOperationId":"` + actorID + `","workflowPolicyDefaults":{"planning":1},"privacyPolicy":{"revision":1,"digest":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}`},
		{"shared/context/project.json", `{"schemaVersion":1,"revision":2,"trust":"detected","profile":{"version":"1.0","projectKind":"web","languages":["TypeScript"],"frameworks":["private-framework"],"sourceRoots":["src"],"manifests":["package.json"],"availableValidation":["private-command"],"uiAssets":"detected","browserAutomation":"available","confidence":"high"},"uiLibrary":"private-ui","detectedAt":"2026-10-08T10:00:00Z","lastOperationId":"` + actorID + `"}`},
		{"shared/context/glossary.json", `{"schemaVersion":1,"revision":1,"entries":[{"term":"Migration record","definition":"An imported item awaiting Threadforge review.","aliases":["review record"],"sourceTaskRef":{"namespace":"shared","taskId":"` + actorID + `"},"confirmedAt":"2026-10-08T10:00:00Z"}]}`},
		{"shared/context/design-policy.json", `{"schemaVersion":1,"revision":1,"enabled":true,"preset":"preserve","iconPolicy":"existing-first","emojiPolicy":"forbid-as-interface-icon","motionPolicy":"minimal","browserValidation":"when-available","lastOperationId":"` + actorID + `","updatedAt":"2026-10-08T10:00:00Z"}`},
		{"shared/context/privacy-policy.json", `{"schemaVersion":1,"revision":1,"workspaceId":"` + actorID + `","enabled":true,"rulesetVersion":"mancode-sensitive-text:1","enabledRuleIds":["email-address"],"targets":["shared_write","context_output"],"exclusions":{"revision":2,"digest":"` + privacyExclusionsDigestText + `"},"lastOperationId":"` + actorID + `","updatedAt":"2026-10-08T10:00:00Z"}`},
		{"shared/context/privacy-exclusions.json", string(privacyExclusionsJSON)},
		{"shared/config.json", `{"schemaVersion":1,"revision":1,"workspaceId":"` + actorID + `","transport":{"mode":"local","epoch":2},"updatedAt":"2026-10-08T10:00:00Z"}`},
		{"shared/team/policy.json", `{"schemaVersion":1,"revision":4,"workspaceId":"` + actorID + `","policy":"auto","recentDays":30,"defaultVisibility":"local","shareConfirmedDecisions":false,"retention":{"localRawArtifactDays":0,"localCacheDays":14,"completedSessionDays":30},"lastOperationId":"` + actorID + `","updatedAt":"2026-10-08T10:00:00Z"}`},
		{"shared/team/actors/" + actorID + ".json", `{"schemaVersion":1,"actorId":"` + actorID + `","displayName":"Fixture reviewer","joinedAt":"2026-10-08T10:00:00Z","updatedAt":"2026-10-08T12:00:00Z"}`},
		{"shared/team/events/" + actorID + ".json", `{"schemaVersion":1,"eventId":"` + actorID + `","eventType":"team_policy_updated","operationId":"` + actorID + `","entityRef":{"kind":"team_policy","id":"` + actorID + `"},"taskRef":null,"actorId":"` + actorID + `","taskRevision":null,"createdAt":"2026-10-08T12:00:00Z"}`},
		{"local/actor.json", `{"schemaVersion":1,"actorId":"` + actorID + `","displayName":"Local reviewer","createdAt":"2026-10-07T10:00:00Z","updatedAt":"2026-10-08T12:00:00Z"}`},
		{"shared/memory/decisions/" + actorID + ".json", `{"schemaVersion":1,"decisionId":"` + actorID + `","title":"Keep migration review-only","statement":"Imported decisions remain advisory until reviewed by Threadforge.","taskRef":null,"confirmedByActorId":"` + actorID + `","confirmedAt":"2026-10-08T10:00:00Z","operationId":"` + actorID + `","authorization":{"schemaVersion":1,"action":"confirmed_decision_publish","actorId":"` + actorID + `","sessionId":"` + actorID + `","trustBoundary":"repo-collaborators","decisionDigest":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","authorizedAt":"2026-10-08T10:00:00Z"}}`},
	}
	for _, fixture := range fixtures {
		path := filepath.Join(root, filepath.FromSlash(fixture.path))
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal("create synthetic Mancode source directory")
		}
		if err := os.WriteFile(path, []byte(fixture.json), 0o600); err != nil {
			t.Fatal("write synthetic Mancode source record")
		}
	}
	runConfiguredMigrationSourceReadback(t, migrate.Mancode, root)
}

func TestConfiguredMigrationSourceReadback(t *testing.T) {
	sources := []struct {
		product migrate.Product
		env     string
	}{
		{product: migrate.Beacon, env: "THREADFORGE_BEACON_SOURCE"},
		{product: migrate.Mancode, env: "THREADFORGE_MANCODE_SOURCE"},
		{product: migrate.AnyJev, env: "THREADFORGE_ANYJEV_SOURCE"},
		{product: migrate.RRSI, env: "THREADFORGE_RRSI_SOURCE"},
	}
	configured := false
	for _, source := range sources {
		root := os.Getenv(source.env)
		if root == "" {
			continue
		}
		configured = true
		t.Run(string(source.product), func(t *testing.T) {
			runConfiguredMigrationSourceReadback(t, source.product, root)
		})
	}
	if !configured {
		t.Skip("set a THREADFORGE_<PRODUCT>_SOURCE variable to run an actual-source migration round trip")
	}
}

type migrationSourceReadbackResult struct {
	Snapshot     migrate.Manifest
	ManifestPath string
	Verification migrationVerification
	Coverage     migrationcoverage.Report
}

// Full independent-backup verification can be I/O-bound on large real checkouts.
const migrationReadbackInterruptionTimeout = 20 * time.Minute

const migrationReadbackChildTestTimeout = "25m"

func runConfiguredMigrationSourceReadback(t *testing.T, product migrate.Product, sourceRoot string) migrationSourceReadbackResult {
	t.Helper()
	absoluteRoot, err := filepath.Abs(sourceRoot)
	if err != nil {
		t.Fatal("resolve configured migration source")
	}
	info, err := os.Stat(absoluteRoot)
	if err != nil || !info.IsDir() {
		t.Fatalf("configured %s migration source is not a readable directory", product)
	}
	home := t.TempDir()
	t.Setenv("THREADFORGE_HOME", home)
	t.Setenv("THREADFORGE_DB", "")
	t.Setenv("THREADFORGE_TRACE_FILE", "")
	databasePath := filepath.Join(home, "threadforge.sqlite")

	var inspected migrate.Manifest
	runMigrationJSON(t, &inspected, "migrate", "inspect", "--product", string(product), "--root", absoluteRoot)
	if inspected.Summary.FilesScanned == 0 || inspected.Summary.RecordsImported == 0 {
		t.Fatalf("configured %s source has no eligible migration records", product)
	}
	if inspected.Summary.FilesUnsupported != 0 || inspected.Summary.RecordsRejected != 0 {
		t.Fatalf("configured %s source has unsupported or rejected data: files=%d records=%d",
			product, inspected.Summary.FilesUnsupported, inspected.Summary.RecordsRejected)
	}

	var snapshot migrate.Manifest
	runMigrationJSON(t, &snapshot, "migrate", "snapshot", "--product", string(product), "--root", absoluteRoot)
	if snapshot.SourceFingerprint != inspected.SourceFingerprint || snapshot.Summary != inspected.Summary ||
		snapshot.ID != inspected.ID {
		t.Fatalf("configured %s source changed between inspect and snapshot", product)
	}
	manifestPath := filepath.Join(home, "migrations", "snapshots", string(product), snapshot.SourceFingerprint, "manifest.json")
	if _, err := os.Stat(manifestPath); err != nil {
		t.Fatalf("private %s migration snapshot was not created", product)
	}
	backupRoot := filepath.Join(home, "source-backup", string(product))
	copyMigrationSourceTree(t, absoluteRoot, backupRoot)
	var coverage migrationcoverage.Report
	runMigrationJSON(t, &coverage, "migrate", "coverage", "--manifest", manifestPath)
	if err := migrationcoverage.Validate(coverage); err != nil {
		t.Fatalf("configured %s source produced invalid format coverage: %v", product, err)
	}
	if coverage.SourceFingerprint != snapshot.SourceFingerprint || coverage.FilesScanned != snapshot.Summary.FilesScanned ||
		coverage.RecordsFound != snapshot.Summary.RecordsFound || coverage.RecordsImported != snapshot.Summary.RecordsImported ||
		coverage.CredentialExcludedRecords != snapshot.Summary.RecordsCredentialBlocked ||
		coverage.RejectedRecords != snapshot.Summary.RecordsRejected || coverage.UnclassifiedFiles != 0 ||
		coverage.UnsupportedFiles != 0 || coverage.UnconvertedFiles != 0 || coverage.RejectedRecords != 0 {
		t.Fatalf("configured %s source format coverage failed source reconciliation: %#v", product, coverage)
	}
	populatedFormats := make([]string, 0, len(coverage.Formats))
	unconvertedFormats := make([]string, 0)
	for _, format := range coverage.Formats {
		if format.Files > 0 {
			populatedFormats = append(populatedFormats, fmt.Sprintf("%s=%d", format.ID, format.Files))
		}
		if format.UnconvertedFiles > 0 {
			unconvertedFormats = append(unconvertedFormats, fmt.Sprintf("%s=%d", format.ID, format.UnconvertedFiles))
		}
	}
	t.Logf("source format coverage: product=%s files=%d unconverted_files=%d unconverted_families=%s formats=%s",
		product, coverage.FilesScanned, coverage.UnconvertedFiles, strings.Join(unconvertedFormats, ","), strings.Join(populatedFormats, ","))
	interruptMigrationApplyAndVerifyAtomicRecovery(t, snapshot.ID, manifestPath, backupRoot, databasePath)
	t.Logf("process-interruption recovery verified: product=%s records=%d", product, snapshot.Summary.RecordsImported)

	var applied struct {
		Receipt        store.MigrationReceipt `json:"receipt"`
		AlreadyApplied bool                   `json:"already_applied"`
		Scope          string                 `json:"scope"`
		Backup         struct {
			Status string `json:"status"`
		} `json:"source_backup_verification"`
	}
	runMigrationJSON(t, &applied, "migrate", "apply", "--manifest", manifestPath, "--backup-root", backupRoot, "--db", databasePath)
	if applied.AlreadyApplied || applied.Scope != "local_pending_review" || applied.Receipt.Status != "applied" ||
		applied.Backup.Status != "verified" ||
		applied.Receipt.ImportedCount != snapshot.Summary.RecordsImported ||
		applied.Receipt.ExcludedCount != snapshot.Summary.RecordsCredentialBlocked+snapshot.Summary.RecordsRejected {
		t.Fatalf("configured %s migration receipt did not reconcile to its snapshot", product)
	}
	var reapplied struct {
		Receipt        store.MigrationReceipt `json:"receipt"`
		AlreadyApplied bool                   `json:"already_applied"`
		Scope          string                 `json:"scope"`
	}
	runMigrationJSON(t, &reapplied, "migrate", "apply", "--manifest", manifestPath, "--backup-root", backupRoot, "--db", databasePath)
	if !reapplied.AlreadyApplied || reapplied.Receipt.ImportedCount != applied.Receipt.ImportedCount {
		t.Fatalf("configured %s migration apply is not idempotent", product)
	}

	var verification migrationVerification
	runMigrationJSON(t, &verification, "migrate", "verify", "--manifest", manifestPath, "--db", databasePath)
	if verification.Status != "reconciled" || verification.ActualState != "applied" ||
		verification.SnapshotRecordCount != snapshot.Summary.RecordsImported ||
		verification.StagedRecordCount != snapshot.Summary.RecordsImported ||
		verification.ExcludedRecordCount != snapshot.Summary.RecordsCredentialBlocked+snapshot.Summary.RecordsRejected ||
		verification.CutoverAuthorized || len(verification.Mismatches) != 0 {
		t.Fatalf("configured %s migration readback did not reconcile: status=%q state=%q snapshot=%d staged=%d excluded=%d cutover=%t mismatches=%v",
			product, verification.Status, verification.ActualState, verification.SnapshotRecordCount,
			verification.StagedRecordCount, verification.ExcludedRecordCount, verification.CutoverAuthorized, verification.Mismatches)
	}
	var rollbackReceipt store.MigrationReceipt
	runMigrationJSON(t, &rollbackReceipt, "migrate", "rollback", "--id", snapshot.ID,
		"--reason", "source-backed migration rollback rehearsal", "--db", databasePath)
	if rollbackReceipt.Status != "rolled_back" {
		t.Fatalf("configured %s migration rollback did not report a rolled-back receipt", product)
	}
	var rollbackVerification migrationVerification
	runMigrationJSON(t, &rollbackVerification, "migrate", "verify", "--manifest", manifestPath,
		"--expect", "rolled_back", "--db", databasePath)
	if rollbackVerification.Status != "rollback_reconciled" || rollbackVerification.ActualState != "rolled_back" ||
		rollbackVerification.SnapshotRecordCount != snapshot.Summary.RecordsImported ||
		rollbackVerification.StagedRecordCount != 0 ||
		rollbackVerification.ExcludedRecordCount != snapshot.Summary.RecordsCredentialBlocked+snapshot.Summary.RecordsRejected ||
		rollbackVerification.CutoverAuthorized || len(rollbackVerification.Mismatches) != 0 {
		t.Fatalf("configured %s rollback did not reconcile to an empty staged set: status=%q state=%q snapshot=%d staged=%d excluded=%d cutover=%t mismatches=%v",
			product, rollbackVerification.Status, rollbackVerification.ActualState,
			rollbackVerification.SnapshotRecordCount, rollbackVerification.StagedRecordCount,
			rollbackVerification.ExcludedRecordCount, rollbackVerification.CutoverAuthorized,
			rollbackVerification.Mismatches)
	}
	var after migrate.Manifest
	runMigrationJSON(t, &after, "migrate", "inspect", "--product", string(product), "--root", absoluteRoot)
	if after.SourceFingerprint != snapshot.SourceFingerprint {
		t.Fatalf("configured %s migration source changed during readback", product)
	}
	t.Logf("reconciled migration apply and rollback: product=%s files=%d ready=%d credential_path_exclusions=%d records=%d source_bytes=%d",
		product, snapshot.Summary.FilesScanned, snapshot.Summary.FilesReady,
		snapshot.Summary.FilesCredentialBlocked, snapshot.Summary.RecordsImported, snapshot.Summary.TotalSourceBytes)
	return migrationSourceReadbackResult{Snapshot: snapshot, ManifestPath: manifestPath, Verification: verification, Coverage: coverage}
}

func interruptMigrationApplyAndVerifyAtomicRecovery(t *testing.T, migrationID, manifestPath, backupRoot, databasePath string) {
	t.Helper()
	command := exec.Command(
		os.Args[0],
		"-test.run=^TestMigrateApplyCLICrashChild$",
		"-test.timeout="+migrationReadbackChildTestTimeout,
	)
	command.Env = append(os.Environ(),
		"THREADFORGE_MIGRATION_CLI_CRASH_HELPER=1",
		"THREADFORGE_MIGRATION_CLI_MANIFEST="+manifestPath,
		"THREADFORGE_MIGRATION_CLI_DB="+databasePath,
		"THREADFORGE_MIGRATION_CLI_BACKUP="+backupRoot,
	)
	stdout, err := command.StdoutPipe()
	if err != nil {
		t.Fatal("open migration interruption helper output")
	}
	var stderr bytes.Buffer
	command.Stderr = &stderr
	if err := command.Start(); err != nil {
		t.Fatalf("start migration interruption helper: %v", err)
	}
	ready := make(chan error, 1)
	go func() {
		scanner := bufio.NewScanner(stdout)
		var childOutput strings.Builder
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "MIGRATION_PROGRESS_READY" {
				ready <- nil
				return
			}
			if childOutput.Len() < 8192 {
				_, _ = fmt.Fprintf(&childOutput, "%s\n", line)
			}
		}
		if err := scanner.Err(); err != nil {
			ready <- fmt.Errorf("read migration helper output: %w; stdout=%s", err, childOutput.String())
			return
		}
		ready <- fmt.Errorf("migration CLI exited before staging its first row; stdout=%s", childOutput.String())
	}()
	select {
	case err := <-ready:
		if err != nil {
			_ = command.Process.Kill()
			waitErr := command.Wait()
			t.Fatalf("migration %s missed its interruption point: %v; child_wait=%v; stderr=%s", migrationID, err, waitErr, stderr.String())
		}
	case <-time.After(migrationReadbackInterruptionTimeout):
		_ = command.Process.Kill()
		_ = command.Wait()
		t.Fatalf("migration %s did not reach its interruption point; stderr=%s", migrationID, stderr.String())
	}
	waitForMigrationCrashHelperExit(t, command)

	database, err := store.Open(databasePath)
	if err != nil {
		t.Fatalf("reopen store after %s process death: %v", migrationID, err)
	}
	if _, err := database.GetMigration(t.Context(), migrationID); !errors.Is(err, store.ErrMigrationNotFound) {
		_ = database.Close()
		t.Fatalf("%s process death left a migration receipt: %v", migrationID, err)
	}
	if records, count, err := database.ListMigrationRecords(t.Context(), migrationID, 10, 0); err != nil || count != 0 || len(records) != 0 {
		_ = database.Close()
		t.Fatalf("%s process death left partial staged records=%#v count=%d error=%v", migrationID, records, count, err)
	}
	if err := database.Close(); err != nil {
		t.Fatalf("close store after %s process death: %v", migrationID, err)
	}
}

func copyMigrationSourceTree(t *testing.T, sourceRoot, backupRoot string) {
	t.Helper()
	rootInfo, err := os.Stat(sourceRoot)
	if err != nil {
		t.Fatalf("stat migration source root: %v", err)
	}
	if err := os.MkdirAll(backupRoot, rootInfo.Mode().Perm()); err != nil {
		t.Fatalf("create isolated migration backup: %v", err)
	}
	if err := os.Chmod(backupRoot, rootInfo.Mode().Perm()); err != nil {
		t.Fatalf("preserve migration source root mode: %v", err)
	}
	err = filepath.WalkDir(sourceRoot, func(sourcePath string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		info, err := entry.Info()
		if err != nil || info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("test source tree contains an unreadable or linked path")
		}
		relative, err := filepath.Rel(sourceRoot, sourcePath)
		if err != nil {
			return err
		}
		if relative == "." {
			return nil
		}
		destination := filepath.Join(backupRoot, relative)
		if info.IsDir() {
			if err := os.MkdirAll(destination, info.Mode().Perm()); err != nil {
				return err
			}
			return os.Chmod(destination, info.Mode().Perm())
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("test source tree contains a non-regular path")
		}
		if err := os.MkdirAll(filepath.Dir(destination), 0o700); err != nil {
			return err
		}
		input, err := os.Open(sourcePath)
		if err != nil {
			return err
		}
		output, err := os.OpenFile(destination, os.O_CREATE|os.O_EXCL|os.O_WRONLY, info.Mode().Perm())
		if err != nil {
			_ = input.Close()
			return err
		}
		_, copyErr := io.Copy(output, input)
		inputErr := input.Close()
		outputErr := output.Close()
		if copyErr != nil {
			return copyErr
		}
		if inputErr != nil {
			return inputErr
		}
		if outputErr != nil {
			return outputErr
		}
		return os.Chmod(destination, info.Mode().Perm())
	})
	if err != nil {
		t.Fatalf("make isolated migration backup fixture: %v", err)
	}
}

func runMigrationJSON(t *testing.T, target any, args ...string) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	if code := Run(args, &stdout, &stderr); code != 0 {
		if len(args) >= 2 && args[0] == "migrate" && (args[1] == "apply" || args[1] == "backup-verify") {
			t.Fatalf("migration command %q failed with exit code %d: %s", args[:2], code, strings.TrimSpace(stderr.String()))
		}
		t.Fatalf("migration command %q failed with exit code %d", args[:2], code)
	}
	if err := json.Unmarshal(stdout.Bytes(), target); err != nil {
		t.Fatalf("migration command %q returned an invalid receipt", args[:2])
	}
}
