package cli

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestMigrateSnapshotRefusesEmptySourceRoot(t *testing.T) {
	home := t.TempDir()
	t.Setenv("THREADFORGE_HOME", home)
	sourceRoot := t.TempDir()

	var inspectOut, inspectErr bytes.Buffer
	if code := Run([]string{"migrate", "inspect", "--product", "rrsi", "--root", sourceRoot}, &inspectOut, &inspectErr); code != 0 {
		t.Fatalf("read-only empty-source inspect code=%d stdout=%q stderr=%q", code, inspectOut.String(), inspectErr.String())
	}
	var inspected struct {
		Summary struct {
			FilesScanned int `json:"files_scanned"`
		} `json:"summary"`
	}
	if err := json.Unmarshal(inspectOut.Bytes(), &inspected); err != nil {
		t.Fatal(err)
	}
	if inspected.Summary.FilesScanned != 0 {
		t.Fatalf("empty-source inspect reported %d files", inspected.Summary.FilesScanned)
	}

	var snapshotOut, snapshotErr bytes.Buffer
	code := Run([]string{"migrate", "snapshot", "--product", "rrsi", "--root", sourceRoot}, &snapshotOut, &snapshotErr)
	if code == 0 || !strings.Contains(snapshotErr.String(), "no eligible source files") || snapshotOut.Len() != 0 {
		t.Fatalf("empty-source snapshot code=%d stdout=%q stderr=%q", code, snapshotOut.String(), snapshotErr.String())
	}
	if _, err := os.Stat(filepath.Join(home, "migrations")); !os.IsNotExist(err) {
		t.Fatalf("refused empty-source snapshot created local migration state: %v", err)
	}
}
