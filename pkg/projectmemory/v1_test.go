package projectmemory

import "testing"

func TestApplicableRejectsUnsafePaths(t *testing.T) {
	record := Record{Applicability: Applicability{Paths: []string{"src/**"}}}
	for _, current := range []string{
		"src/../../secret",
		"../src/main.go",
		"/src/main.go",
		`C:\repo\src\main.go`,
	} {
		if Applicable(record, []string{current}, nil) {
			t.Errorf("unsafe path %q matched src/**", current)
		}
	}
}

func TestApplicableMatchesSafeRecursivePath(t *testing.T) {
	record := Record{Applicability: Applicability{Paths: []string{"src/**"}}}
	if !Applicable(record, []string{"src/pkg/main.go"}, nil) {
		t.Fatal("expected a safe repository-relative path to match src/**")
	}
}
