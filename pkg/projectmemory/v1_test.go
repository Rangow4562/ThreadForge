package projectmemory

import (
	"strings"
	"testing"
)

func TestApplicableRejectsUnsafePaths(t *testing.T) {
	record := Record{Applicability: Applicability{Paths: []string{"src/**"}}}
	for _, current := range []string{
		"src/../../secret",
		"../src/main.go",
		"/src/main.go",
		`C:\repo\src\main.go`,
		"src/" + strings.Repeat("a", 1021),
	} {
		if Applicable(record, []string{current}, nil) {
			t.Errorf("unsafe path %q matched src/**", current)
		}
	}
}

func TestApplicableMatchesWildcardPrefixBeforeRecursiveSuffix(t *testing.T) {
	record := Record{Applicability: Applicability{Paths: []string{"src/*/docs/**"}}}
	for _, current := range []string{"src/core/docs/readme.md", "src/core/docs/guides/setup.md"} {
		if !Applicable(record, []string{current}, nil) {
			t.Errorf("expected wildcard prefix before /** to match %q", current)
		}
	}
	if Applicable(record, []string{"src/core/tests/readme.md"}, nil) {
		t.Fatal("recursive wildcard pattern matched an unrelated directory")
	}
}

func TestValidPathPatternUsesSharedBounds(t *testing.T) {
	if !validPathPattern(strings.Repeat("a", 256)) {
		t.Fatal("expected the maximum-length applicability pattern to be valid")
	}
	if validPathPattern(strings.Repeat("a", 257)) {
		t.Fatal("accepted applicability pattern longer than the schema limit")
	}
	if validPathPattern("src/*a*a.go") {
		t.Fatal("accepted a path segment with multiple wildcard groups")
	}
}

func TestApplicableMatchesSafeRecursivePath(t *testing.T) {
	record := Record{Applicability: Applicability{Paths: []string{"src/**"}}}
	if !Applicable(record, []string{"src/pkg/main.go"}, nil) {
		t.Fatal("expected a safe repository-relative path to match src/**")
	}
}

func TestApplicableRejectsOversizedModuleScopes(t *testing.T) {
	record := Record{Applicability: Applicability{Modules: []string{"api"}}}
	modules := make([]string, 65)
	modules[0] = "api"
	for i := 1; i < len(modules); i++ {
		modules[i] = "module"
	}
	if Applicable(record, nil, modules) {
		t.Fatal("accepted a module scope larger than the schema limit")
	}
	if Applicable(record, nil, []string{"api", strings.Repeat("x", 129)}) {
		t.Fatal("accepted a module identifier longer than the schema limit")
	}
}
