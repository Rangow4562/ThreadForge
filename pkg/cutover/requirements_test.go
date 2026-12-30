package cutover

import (
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

var documentedSourceRow = regexp.MustCompile("^\\|\\s*`([^`]+\\.mdx)`\\s*\\|")
var documentedMancodeTargetRow = regexp.MustCompile("^\\|\\s*`(mancode/[^`]+)`\\s*\\|")

func TestGoCrossBuildMatrixMatchesReleaseTargetsAndRequiredGate(t *testing.T) {
	type target struct {
		GOOS   string `yaml:"goos"`
		GOARCH string `yaml:"goarch"`
	}
	type job struct {
		Strategy struct {
			Matrix struct {
				Include []target `yaml:"include"`
			} `yaml:"matrix"`
		} `yaml:"strategy"`
		Permissions map[string]string `yaml:"permissions"`
		Env         map[string]string `yaml:"env"`
		Needs       []string          `yaml:"needs"`
		Steps       []struct {
			Uses string            `yaml:"uses"`
			Env  map[string]string `yaml:"env"`
		} `yaml:"steps"`
	}
	var workflow struct {
		Jobs map[string]job `yaml:"jobs"`
	}
	data := readRepositoryDocument(t, filepath.Join("..", "..", ".github", "workflows", "threadforge-tests.yml"))
	if err := yaml.Unmarshal(data, &workflow); err != nil {
		t.Fatalf("parse threadforge-tests.yml: %v", err)
	}

	releaseTargets := workflow.Jobs["release-candidate"].Strategy.Matrix.Include
	crossBuild := workflow.Jobs["go-cross-build"]
	if len(releaseTargets) == 0 || len(crossBuild.Strategy.Matrix.Include) == 0 {
		t.Fatal("release-candidate and go-cross-build target matrices must both be explicit")
	}
	targetSet := func(name string, targets []target) map[string]struct{} {
		t.Helper()
		result := make(map[string]struct{}, len(targets))
		for _, item := range targets {
			key := item.GOOS + "/" + item.GOARCH
			if item.GOOS == "" || item.GOARCH == "" {
				t.Errorf("%s contains an incomplete target: %#v", name, item)
			}
			if _, exists := result[key]; exists {
				t.Errorf("%s contains duplicate target %q", name, key)
			}
			result[key] = struct{}{}
		}
		return result
	}
	releaseSet := targetSet("release-candidate", releaseTargets)
	crossSet := targetSet("go-cross-build", crossBuild.Strategy.Matrix.Include)
	if len(releaseSet) != len(crossSet) {
		t.Errorf("cross-build targets %v do not match release targets %v", crossSet, releaseSet)
	}
	for key := range releaseSet {
		if _, ok := crossSet[key]; !ok {
			t.Errorf("release target %q is missing from the required cross-build matrix", key)
		}
	}
	for key := range crossSet {
		if _, ok := releaseSet[key]; !ok {
			t.Errorf("cross-build target %q is not a release target", key)
		}
	}
	if crossBuild.Env["CGO_ENABLED"] != "0" {
		t.Errorf("cross-build must set CGO_ENABLED=0, got %q", crossBuild.Env["CGO_ENABLED"])
	}
	if crossBuild.Permissions["contents"] != "read" || crossBuild.Permissions["id-token"] != "" || crossBuild.Permissions["attestations"] != "" {
		t.Errorf("cross-build must have read-only source permission and no attestation permissions: %#v", crossBuild.Permissions)
	}
	for _, step := range crossBuild.Steps {
		if strings.Contains(step.Uses, "actions/upload-artifact") || strings.Contains(step.Uses, "actions/attest") {
			t.Errorf("build-only cross-build must not upload or attest artifacts: %q", step.Uses)
		}
	}
	gate := workflow.Jobs["required-ci"]
	if !contains(gate.Needs, "go-cross-build") {
		t.Error("required-ci does not wait for go-cross-build")
	}
	gateChecksCrossBuild := false
	for _, step := range gate.Steps {
		if step.Env["GO_CROSS_BUILD_RESULT"] == "${{ needs.go-cross-build.result }}" {
			gateChecksCrossBuild = true
		}
	}
	if !gateChecksCrossBuild {
		t.Error("required-ci does not inspect go-cross-build result")
	}
}

var parityRowRequirements = map[string][]string{
	"Beacon Elastic forwarding":                   {"beacon.forwarding.elasticsearch"},
	"Beacon Datadog forwarding":                   {"beacon.forwarding.datadog"},
	"Beacon Sumo Logic forwarding":                {"beacon.forwarding.sumo"},
	"Beacon Rapid7 InsightIDR forwarding":         {"beacon.forwarding.rapid7"},
	"Beacon Wazuh forwarding":                     {"beacon.forwarding.wazuh"},
	"Beacon Microsoft Sentinel forwarding":        {"beacon.forwarding.sentinel"},
	"Beacon capture":                              {"beacon.capture"},
	"Beacon endpoint":                             {"beacon.endpoint"},
	"Beacon security":                             {"beacon.security"},
	"Beacon memory":                               {"beacon.memory"},
	"GitHub Copilot CLI memory access":            {"beacon.adapter.github-copilot-cli-memory"},
	"Aider approved procedure access":             {"harness.aider.approved-procedure"},
	"Beacon session handoff":                      {"beacon.session-handoff"},
	"Mancode continuity":                          {"mancode.continuity"},
	"Mancode task plans":                          {"mancode.task-plans"},
	"Mancode governance":                          {"mancode.governance"},
	"Mancode project views":                       {"mancode.project-views"},
	"AnyJev":                                      {"anyjev"},
	"AnyJev serving benchmark":                    {"anyjev.serving-benchmark"},
	"AnyJev artifact lifecycle":                   {"anyjev.artifact-lifecycle"},
	"AnyJev paraphrase and listing-order studies": {"anyjev.paraphrase-order"},
	"AnyJev per-item evaluation dumps":            {"anyjev.per-item-dumps"},
	"AnyJev universal studies":                    {"anyjev.universal-studies"},
	"AnyJev 2048 and Minesweeper demos":           {"anyjev.game-demos"},
	"AnyJev Jev-mode demos":                       {"anyjev.jev-mode-demos"},
	"RRSI":                                        {"rrsi.core"},
	"RRSI domains":                                {"rrsi.domain.coding", "rrsi.domain.agentic-workspace", "rrsi.domain.engineering-design"},
	"DeepSeek Harness":                            {"beacon.adapter.deepseek-harness"},
	"Migration framework":                         {"migration.framework"},
	"Migration acceptance":                        {"migration.acceptance"},
	"AnyJev binary distillation caches":           {"anyjev.binary-distillation"},
	"Unified acceptance":                          {"unified.acceptance"},
}

func TestRequiredSourcesMatchDocumentedSourceMatrices(t *testing.T) {
	data := readRepositoryDocument(t, filepath.Join("..", "..", "docs", "source-matrix.md"))
	beacon := matrixIDs(t, data, "## Beacon documented runtime sources", documentedSourceRow, "beacon/", ".mdx")
	mancode := matrixIDs(t, data, "## Mancode documented bootstrap targets", documentedMancodeTargetRow, "", "")

	required := make(map[string]struct{}, len(RequiredSources))
	for _, id := range RequiredSources {
		if _, exists := required[id]; exists {
			t.Errorf("RequiredSources contains duplicate ID %q", id)
		}
		required[id] = struct{}{}
	}
	assertSameIDs(t, "Beacon source matrix", beacon, prefixedIDs(required, "beacon/"))
	assertSameIDs(t, "Mancode bootstrap matrix", mancode, prefixedIDs(required, "mancode/"))
}

func TestFeatureParityRowsMapToCutoverRequirements(t *testing.T) {
	data := readRepositoryDocument(t, filepath.Join("..", "..", "docs", "feature-parity.md"))
	rows := featureParityRows(data)
	if len(rows) == 0 {
		t.Fatal("feature-parity.md product-area table was not found")
	}

	required := make(map[string]struct{}, len(RequiredFeatures))
	for _, id := range RequiredFeatures {
		if _, exists := required[id]; exists {
			t.Errorf("RequiredFeatures contains duplicate ID %q", id)
		}
		required[id] = struct{}{}
	}
	covered := make(map[string]struct{}, len(required))
	owners := make(map[string]string, len(required))
	for _, row := range rows {
		ids, ok := parityRowRequirements[row]
		if !ok {
			t.Errorf("feature parity row %q has no cutover requirement mapping", row)
			continue
		}
		for _, id := range ids {
			if _, ok := required[id]; !ok {
				t.Errorf("feature parity row %q maps to non-required ID %q", row, id)
			}
			if previous, ok := owners[id]; ok && previous != row {
				t.Errorf("feature parity rows %q and %q share requirement ID %q; each row must be gated independently", previous, row, id)
			}
			owners[id] = row
			covered[id] = struct{}{}
		}
	}
	for row := range parityRowRequirements {
		if !contains(rows, row) {
			t.Errorf("cutover mapping for feature parity row %q is stale", row)
		}
	}
	for _, id := range RequiredFeatures {
		if id == "release.license-review" || id == "release.product-name-clearance" { // external legal evidence is tracked by docs/license-audit.md and docs/cutover.md
			continue
		}
		if _, ok := covered[id]; !ok {
			t.Errorf("required feature %q is not represented in the feature parity table", id)
		}
	}
}

func TestAcceptanceRowsDocumentCurrentEvidenceSchema(t *testing.T) {
	data := readRepositoryDocument(t, filepath.Join("..", "..", "docs", "feature-parity.md"))
	for _, rowName := range []string{"Migration acceptance", "Unified acceptance"} {
		found := false
		for _, line := range strings.Split(string(data), "\n") {
			if !strings.HasPrefix(strings.TrimSpace(line), "| "+rowName+" |") {
				continue
			}
			if !strings.Contains(line, SchemaVersion) {
				t.Fatalf("%s row must describe current evidence schema %q: %s", rowName, SchemaVersion, line)
			}
			found = true
			break
		}
		if !found {
			t.Fatalf("%s row was not found in docs/feature-parity.md", rowName)
		}
	}
}

func TestCutoverApprovalDocumentationUsesCurrentEvidenceSchema(t *testing.T) {
	data := readRepositoryDocument(t, filepath.Join("..", "..", "docs", "cutover.md"))
	version := strings.TrimPrefix(SchemaVersion, "threadforge.cutover-evidence.")
	marker := "Evidence " + version + " accepts release-manager, security-reviewer, license-reviewer, and product-name-reviewer approvals"
	if !strings.Contains(string(data), marker) {
		t.Fatalf("cutover approval documentation must describe current evidence schema %q", SchemaVersion)
	}
}

func TestReleaseCandidateWorkflowCannotPublishPublicReleases(t *testing.T) {
	data := readRepositoryDocument(t, filepath.Join("..", "..", ".github", "workflows", "threadforge-tests.yml"))
	var document yaml.Node
	if err := yaml.Unmarshal(data, &document); err != nil {
		t.Fatalf("parse release-candidate workflow: %v", err)
	}
	if len(document.Content) != 1 {
		t.Fatal("release-candidate workflow must contain one YAML document")
	}
	root := document.Content[0]
	triggers := workflowYAMLValue(root, "on")
	if triggers == nil || triggers.Kind != yaml.MappingNode {
		t.Fatal("release-candidate workflow trigger map is missing")
	}
	for index := 0; index+1 < len(triggers.Content); index += 2 {
		trigger := strings.ToLower(triggers.Content[index].Value)
		if trigger == "release" {
			t.Fatal("release-candidate workflow must not run as a public-release publisher")
		}
	}

	permissions := workflowYAMLValue(root, "permissions")
	if permissions == nil || workflowYAMLScalar(permissions, "contents") != "read" {
		t.Fatal("workflow-wide GITHUB_TOKEN contents permission must remain read-only")
	}
	jobs := workflowYAMLValue(root, "jobs")
	if jobs == nil || jobs.Kind != yaml.MappingNode {
		t.Fatal("release-candidate workflow jobs are missing")
	}
	for _, jobName := range []string{"release-source-policy", "python-license-evidence", "release-candidate", "release-candidate-bundle", "engineering-runtime-sbom"} {
		job := workflowYAMLValue(jobs, jobName)
		jobPermissions := workflowYAMLValue(job, "permissions")
		if job == nil || jobPermissions == nil || workflowYAMLScalar(jobPermissions, "contents") != "read" {
			t.Errorf("candidate job %q must explicitly keep repository contents read-only", jobName)
		}
	}

	sourcePolicy := workflowYAMLValue(jobs, "release-source-policy")
	sourceSteps := workflowYAMLValue(sourcePolicy, "steps")
	if sourceSteps == nil || sourceSteps.Kind != yaml.SequenceNode {
		t.Fatal("release source policy steps are missing")
	}
	var sourceCheck string
	for _, step := range sourceSteps.Content {
		if workflowYAMLScalar(step, "name") == "enforce tag ancestry and main-only rehearsal policy" {
			sourceCheck = workflowYAMLScalar(step, "run")
			break
		}
	}
	if sourceCheck != "bash scripts/verify_release_source.sh" {
		t.Fatalf("release source policy must execute its separately tested verifier, got %q", sourceCheck)
	}

	for _, jobName := range []string{
		"python-license-evidence",
		"release-candidate",
		"release-candidate-bundle",
		"engineering-runtime-sbom",
		"browser-extension-candidate",
	} {
		job := workflowYAMLValue(jobs, jobName)
		condition := workflowYAMLScalar(job, "if")
		if !strings.Contains(condition, "github.ref == 'refs/heads/main'") {
			t.Errorf("release job %q must only run a workflow_dispatch rehearsal from main", jobName)
		}
		needs := workflowYAMLValue(job, "needs")
		dependsOnPolicy := false
		if needs != nil && needs.Kind == yaml.SequenceNode {
			for _, need := range needs.Content {
				dependsOnPolicy = dependsOnPolicy || need.Value == "release-source-policy"
			}
		}
		if !dependsOnPolicy {
			t.Errorf("release job %q must wait for the release-source-policy gate", jobName)
		}
	}

	sbomActions := 0
	browserSBOMActions := 0
	uploadActions := 0
	var inspect func(*yaml.Node, string)
	inspect = func(node *yaml.Node, currentJob string) {
		if node == nil {
			return
		}
		if node.Kind == yaml.MappingNode {
			for index := 0; index+1 < len(node.Content); index += 2 {
				key, value := node.Content[index].Value, node.Content[index+1]
				switch key {
				case "jobs":
					if value.Kind == yaml.MappingNode {
						for jobIndex := 0; jobIndex+1 < len(value.Content); jobIndex += 2 {
							inspect(value.Content[jobIndex+1], value.Content[jobIndex].Value)
						}
					}
					continue
				case "permissions":
					if currentJob != "codeql" {
						inspectWorkflowPermissions(t, value)
					}
				case "uses":
					action := strings.ToLower(value.Value)
					if strings.Contains(action, "release") {
						t.Errorf("workflow must not use a public release-publishing action: %s", value.Value)
					}
					if strings.HasPrefix(action, "anchore/sbom-action@") {
						sbomActions++
						configuration := workflowYAMLValue(node, "with")
						target := workflowYAMLScalar(configuration, "path")
						if target == "adapters/browser-extension/dist" ||
							target == "adapters/browser-extension/dist-firefox" {
							browserSBOMActions++
						}
						if workflowYAMLScalar(configuration, "upload-release-assets") != "false" ||
							workflowYAMLScalar(configuration, "upload-artifact") != "false" {
							t.Error("candidate SBOM generation must not upload to a public release or secondary artifact")
						}
					}
					if strings.HasPrefix(action, "actions/upload-artifact@") {
						uploadActions++
					}
				case "run":
					script := strings.ToLower(value.Value)
					for _, forbidden := range []string{
						"gh release ", "gh api", "createrelease", "uploadreleaseasset", "/releases/tags/",
					} {
						if strings.Contains(script, forbidden) {
							t.Errorf("workflow shell steps must not publish GitHub releases (found %q)", forbidden)
						}
					}
				}
				if strings.Contains(strings.ToLower(value.Value), "${{ secrets.") {
					t.Error("release-candidate workflow must not consume publisher secrets")
				}
				inspect(value, currentJob)
			}
			return
		}
		for _, child := range node.Content {
			inspect(child, currentJob)
		}
	}
	inspect(root, "")
	if sbomActions != 5 {
		t.Errorf(
			"expected five non-publishing SBOM action configurations (three existing plus two browser targets), got %d",
			sbomActions,
		)
	}
	if browserSBOMActions != 2 {
		t.Errorf("expected non-publishing SBOM scans for both browser targets, got %d", browserSBOMActions)
	}
	if uploadActions == 0 {
		t.Error("release candidates must remain available as temporary workflow artifacts")
	}
}

func TestReleaseSourcePolicyScript(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("release source policy script is executed by the Ubuntu release-source-policy job")
	}
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("bash is unavailable")
	}
	repositoryRoot, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	script := filepath.Join(repositoryRoot, "scripts", "verify_release_source.sh")
	temporaryRoot := t.TempDir()
	origin := filepath.Join(temporaryRoot, "origin.git")
	repository := filepath.Join(temporaryRoot, "repository")
	runReleasePolicyGit(t, temporaryRoot, "init", "--bare", "--initial-branch=main", origin)
	runReleasePolicyGit(t, temporaryRoot, "init", "--initial-branch=main", repository)
	runReleasePolicyGit(t, repository, "config", "user.name", "Threadforge Release Policy Test")
	runReleasePolicyGit(t, repository, "config", "user.email", "release-policy-test@example.invalid")
	if err := os.WriteFile(filepath.Join(repository, "source.txt"), []byte("main source\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runReleasePolicyGit(t, repository, "add", "source.txt")
	runReleasePolicyGit(t, repository, "commit", "-m", "main source")
	runReleasePolicyGit(t, repository, "remote", "add", "origin", origin)
	runReleasePolicyGit(t, repository, "push", "-u", "origin", "main")
	mainSHA := runReleasePolicyGit(t, repository, "rev-parse", "HEAD")

	if output, err := runReleaseSourcePolicy(bash, script, repository, "workflow_dispatch", "refs/heads/main", mainSHA); err != nil {
		t.Fatalf("main rehearsal was rejected: %v: %s", err, output)
	}
	if output, err := runReleaseSourcePolicy(bash, script, repository, "push", "refs/tags/v1.2.3", mainSHA); err != nil {
		t.Fatalf("tagged main commit was rejected: %v: %s", err, output)
	}

	runReleasePolicyGit(t, repository, "checkout", "-b", "feature/unmerged")
	if err := os.WriteFile(filepath.Join(repository, "feature.txt"), []byte("feature source\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runReleasePolicyGit(t, repository, "add", "feature.txt")
	runReleasePolicyGit(t, repository, "commit", "-m", "unmerged feature")
	featureSHA := runReleasePolicyGit(t, repository, "rev-parse", "HEAD")
	if output, err := runReleaseSourcePolicy(bash, script, repository, "workflow_dispatch", "refs/heads/feature/unmerged", featureSHA); err == nil || !strings.Contains(output, "must be dispatched from refs/heads/main") {
		t.Fatalf("feature-branch rehearsal should be rejected, err=%v output=%q", err, output)
	}
	if output, err := runReleaseSourcePolicy(bash, script, repository, "push", "refs/tags/v1.2.4", featureSHA); err == nil || !strings.Contains(output, "not reachable from origin/main") {
		t.Fatalf("tag on unmerged feature commit should be rejected, err=%v output=%q", err, output)
	}
	if output, err := runReleaseSourcePolicy(bash, script, repository, "workflow_dispatch", "refs/heads/feature/unmerged", mainSHA); err == nil || !strings.Contains(output, "does not match GITHUB_SHA") {
		t.Fatalf("mismatched checked-out SHA should be rejected, err=%v output=%q", err, output)
	}
}

func runReleasePolicyGit(t *testing.T, directory string, args ...string) string {
	t.Helper()
	command := exec.Command("git", args...)
	command.Dir = directory
	output, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v: %s", args, err, output)
	}
	return strings.TrimSpace(string(output))
}

func runReleaseSourcePolicy(bash, script, directory, event, ref, sha string) (string, error) {
	command := exec.Command(bash, script)
	command.Dir = directory
	command.Env = releasePolicyEnvironment(os.Environ(), map[string]string{
		"GITHUB_EVENT_NAME": event,
		"GITHUB_REF":        ref,
		"GITHUB_SHA":        sha,
	})
	output, err := command.CombinedOutput()
	return string(output), err
}

func releasePolicyEnvironment(environment []string, overrides map[string]string) []string {
	result := make([]string, 0, len(environment)+len(overrides))
	for _, variable := range environment {
		key, _, _ := strings.Cut(variable, "=")
		if _, overridden := overrides[key]; !overridden {
			result = append(result, variable)
		}
	}
	for key, value := range overrides {
		result = append(result, key+"="+value)
	}
	return result
}

func TestEngineeringRuntimeSBOMJobIsNonPublishingAndGated(t *testing.T) {
	data := readRepositoryDocument(t, filepath.Join("..", "..", ".github", "workflows", "threadforge-tests.yml"))
	var document yaml.Node
	if err := yaml.Unmarshal(data, &document); err != nil {
		t.Fatalf("parse Engineering runtime SBOM workflow: %v", err)
	}
	root := document.Content[0]
	jobs := workflowYAMLValue(root, "jobs")
	job := workflowYAMLValue(jobs, "engineering-runtime-sbom")
	if job == nil {
		t.Fatal("Engineering runtime SBOM job is missing")
	}
	needs := workflowYAMLValue(job, "needs")
	if needs == nil || needs.Kind != yaml.SequenceNode {
		t.Fatal("Engineering runtime SBOM job must depend on test and release-evidence jobs")
	}
	needValues := map[string]bool{}
	for _, item := range needs.Content {
		needValues[item.Value] = true
	}
	for _, required := range []string{"test", "elasticsearch-local-stack", "python-license-evidence"} {
		if !needValues[required] {
			t.Errorf("Engineering runtime SBOM job must depend on %q", required)
		}
	}
	condition := strings.ToLower(workflowYAMLScalar(job, "if"))
	if !strings.Contains(condition, "github.event_name == 'push'") || !strings.Contains(condition, "github.event_name == 'workflow_dispatch'") {
		t.Error("Engineering runtime image evidence must run only for tagged candidates or explicit release rehearsals")
	}
	permissions := workflowYAMLValue(job, "permissions")
	permissionValues := map[string]string{}
	if permissions != nil && permissions.Kind == yaml.MappingNode {
		for index := 0; index+1 < len(permissions.Content); index += 2 {
			permissionValues[permissions.Content[index].Value] = permissions.Content[index+1].Value
		}
	}
	if len(permissionValues) != 3 || permissionValues["contents"] != "read" || permissionValues["id-token"] != "write" || permissionValues["attestations"] != "write" {
		t.Errorf("Engineering image evidence must have only read contents and attestation permissions, got %#v", permissionValues)
	}
	steps := workflowYAMLValue(job, "steps")
	if steps == nil || steps.Kind != yaml.SequenceNode {
		t.Fatal("Engineering runtime SBOM steps are missing")
	}
	buildFound, scanFound, bindingFound, verificationFound, uploadFound := false, false, false, false, false
	attestationActions := 0
	for _, step := range steps.Content {
		uses := workflowYAMLScalar(step, "uses")
		if strings.HasPrefix(uses, "actions/attest@") {
			attestationActions++
			with := workflowYAMLValue(step, "with")
			subjectPath := workflowYAMLValue(with, "subject-path")
			if subjectPath == nil || subjectPath.Kind != yaml.ScalarNode || strings.Contains(subjectPath.Value, "\n") {
				t.Error("each Engineering runtime provenance statement must have a single file subject")
			}
		}
		if strings.HasPrefix(uses, "anchore/sbom-action@") {
			with := workflowYAMLValue(step, "with")
			if workflowYAMLScalar(with, "upload-release-assets") != "false" || workflowYAMLScalar(with, "upload-artifact") != "false" {
				t.Error("Engineering image SBOM action must not publish or upload its own artifact")
			}
			scanFound = true
		}
		if strings.HasPrefix(uses, "actions/upload-artifact@") {
			with := workflowYAMLValue(step, "with")
			if workflowYAMLScalar(with, "retention-days") != "14" || workflowYAMLScalar(with, "compression-level") != "0" {
				t.Error("Engineering image bundle must be a short-lived, uncompressed workflow artifact")
			}
			uploadFound = true
		}
		run := strings.ToLower(workflowYAMLScalar(step, "run"))
		buildFound = buildFound || strings.Contains(run, "containers/engineering/build.ps1")
		bindingFound = bindingFound || strings.Contains(run, "scripts/build_engineering_runtime_sbom_binding.py")
		verificationFound = verificationFound || strings.Contains(run, "scripts/verify_engineering_runtime_sbom.py")
		if strings.Contains(run, "gh release create") || strings.Contains(run, "gh release upload") || strings.Contains(run, "gh api -x post") {
			t.Error("Engineering runtime SBOM job must not publish a GitHub release")
		}
	}
	if !buildFound || !scanFound || !bindingFound || !verificationFound || !uploadFound {
		t.Errorf("Engineering runtime SBOM job is missing required build/scan/binding/verification/upload steps: build=%t scan=%t bind=%t verify=%t upload=%t", buildFound, scanFound, bindingFound, verificationFound, uploadFound)
	}
	if attestationActions != 5 {
		t.Errorf("Engineering runtime evidence must attest four payloads individually and bind one archive to its SBOM; got %d attestations", attestationActions)
	}
}

func TestRequiredCIGateIncludesFullPythonOptionalExtrasMatrix(t *testing.T) {
	data := readRepositoryDocument(t, filepath.Join("..", "..", ".github", "workflows", "threadforge-tests.yml"))
	var document yaml.Node
	if err := yaml.Unmarshal(data, &document); err != nil {
		t.Fatalf("parse Threadforge test workflow: %v", err)
	}
	root := document.Content[0]
	jobs := workflowYAMLValue(root, "jobs")
	allExtras := workflowYAMLValue(jobs, "python-all-extras")
	if allExtras == nil {
		t.Fatal("required Python all-extras job is missing")
	}
	if workflowYAMLValue(allExtras, "if") != nil {
		t.Error("Python all-extras validation must not be conditionally skipped")
	}
	if workflowYAMLScalar(workflowYAMLValue(allExtras, "env"), "GOTOOLCHAIN") != "local" {
		t.Error("Python all-extras job must use the Go version pinned by go.mod")
	}

	strategy := workflowYAMLValue(allExtras, "strategy")
	matrix := workflowYAMLValue(strategy, "matrix")
	if workflowYAMLScalar(strategy, "max-parallel") != "2" {
		t.Error("non-macOS Python all-extras matrix must retain two-way parallelism")
	}
	for key, expected := range map[string][]string{
		"os":     {"ubuntu-latest", "windows-latest"},
		"python": {"3.11", "3.12", "3.13", "3.14"},
	} {
		actual := workflowYAMLValue(matrix, key)
		if actual == nil || actual.Kind != yaml.SequenceNode {
			t.Errorf("Python all-extras matrix %q is missing or not a sequence", key)
			continue
		}
		values := make([]string, 0, len(actual.Content))
		for _, item := range actual.Content {
			values = append(values, item.Value)
		}
		if len(values) != len(expected) {
			t.Errorf("Python all-extras matrix %q = %v, want %v", key, values, expected)
			continue
		}
		for index := range expected {
			if values[index] != expected[index] {
				t.Errorf("Python all-extras matrix %q = %v, want %v", key, values, expected)
				break
			}
		}
	}

	permissions := workflowYAMLValue(allExtras, "permissions")
	if permissions == nil || permissions.Kind != yaml.MappingNode || workflowYAMLScalar(permissions, "contents") != "read" || len(permissions.Content) != 2 {
		t.Errorf("Python all-extras job must have only contents:read permission")
	}

	expectedExtras := map[string]bool{
		"test": true, "decisions": true, "hf": true, "serving": true,
		"typed-data": true, "evolution": true, "workspace": true,
	}
	extraPattern := regexp.MustCompile(`--extra\s+([^\s]+)`)
	var syncExtras, testExtras map[string]bool
	steps := workflowYAMLValue(allExtras, "steps")
	if steps == nil || steps.Kind != yaml.SequenceNode {
		t.Fatal("Python all-extras job has no steps")
	}
	goSetupFound := false
	for _, step := range steps.Content {
		name := workflowYAMLScalar(step, "name")
		run := workflowYAMLScalar(step, "run")
		if name == "set up go from go.mod" {
			goSetupFound = true
			if workflowYAMLScalar(step, "uses") != "actions/setup-go@b7ad1dad31e06c5925ef5d2fc7ad053ef454303e" ||
				workflowYAMLScalar(workflowYAMLValue(step, "with"), "go-version-file") != "go.mod" {
				t.Error("Python all-extras job must install the repository-pinned Go toolchain")
			}
		}
		if strings.Contains(name, "set up locked all-extras") {
			if !strings.Contains(run, "uv sync --locked") {
				t.Error("all-extras environment step must use uv sync --locked")
			}
			syncExtras = matchesToSet(extraPattern.FindAllStringSubmatch(run, -1))
		}
		if strings.Contains(name, "run full python suite") {
			if !strings.Contains(run, "uv run --locked") || !strings.Contains(run, "python -m pytest -q") {
				t.Error("all-extras suite must run pytest through the locked environment")
			}
			testExtras = matchesToSet(extraPattern.FindAllStringSubmatch(run, -1))
		}
	}
	if !goSetupFound {
		t.Error("Python all-extras job must install Go for the Go-license evidence tests")
	}
	if !sameStringSet(syncExtras, expectedExtras) {
		t.Errorf("all-extras environment selects %v, want %v", syncExtras, expectedExtras)
	}
	if !sameStringSet(testExtras, expectedExtras) {
		t.Errorf("all-extras test selects %v, want %v", testExtras, expectedExtras)
	}

	macAllExtras := workflowYAMLValue(jobs, "python-all-extras-macos")
	if macAllExtras == nil {
		t.Fatal("single-runner macOS Python all-extras job is missing")
	}
	if workflowYAMLValue(macAllExtras, "if") != nil {
		t.Error("macOS Python all-extras validation must not be conditionally skipped")
	}
	if workflowYAMLScalar(macAllExtras, "runs-on") != "macos-latest" ||
		workflowYAMLScalar(workflowYAMLValue(macAllExtras, "env"), "GOTOOLCHAIN") != "local" {
		t.Error("macOS Python all-extras job must use macos-latest and the Go version pinned by go.mod")
	}
	macStrategy := workflowYAMLValue(macAllExtras, "strategy")
	if macStrategy != nil {
		t.Error("macOS Python all-extras profiles must share one runner instead of a job matrix")
	}
	if workflowYAMLScalar(macAllExtras, "timeout-minutes") != "180" {
		t.Error("single-runner macOS all-extras validation must allow time for all four Python profiles")
	}
	macPermissions := workflowYAMLValue(macAllExtras, "permissions")
	if macPermissions == nil || macPermissions.Kind != yaml.MappingNode || workflowYAMLScalar(macPermissions, "contents") != "read" || len(macPermissions.Content) != 2 {
		t.Error("macOS Python all-extras job must have only contents:read permission")
	}
	macSteps := workflowYAMLValue(macAllExtras, "steps")
	if macSteps == nil || macSteps.Kind != yaml.SequenceNode {
		t.Fatal("macOS Python all-extras job has no steps")
	}
	macGoSetupFound := false
	macPythonSetupFound := false
	macUVSetupFound := false
	macPythonVersions := make(map[string]bool)
	macPythonSuites := make(map[string]bool)
	wantMacPythonVersions := map[string]bool{"3.11": true, "3.12": true, "3.13": true, "3.14": true}
	for _, step := range macSteps.Content {
		name := workflowYAMLScalar(step, "name")
		run := workflowYAMLScalar(step, "run")
		if name == "set up go from go.mod" {
			macGoSetupFound = workflowYAMLScalar(step, "uses") == "actions/setup-go@b7ad1dad31e06c5925ef5d2fc7ad053ef454303e" &&
				workflowYAMLScalar(workflowYAMLValue(step, "with"), "go-version-file") == "go.mod"
		}
		if name == "set up all supported python versions" {
			macPythonSetupFound = workflowYAMLScalar(step, "uses") == "actions/setup-python@5fda3b95a4ea91299a34e894583c3862153e4b97"
			for _, version := range strings.Fields(workflowYAMLScalar(workflowYAMLValue(step, "with"), "python-version")) {
				macPythonVersions[version] = true
			}
		}
		if name == "set up pinned uv and validate the lock" {
			macUVSetupFound = strings.Contains(run, "uv==0.11.7") && strings.Contains(run, "uv lock --check")
		}
		for _, version := range []string{"3.11", "3.12", "3.13", "3.14"} {
			if name != "run python "+version+" full all-extras suite" {
				continue
			}
			macPythonSuites[version] = true
			if !strings.Contains(run, "uv sync --locked --python "+version) ||
				!strings.Contains(run, "uv run --locked --python "+version) ||
				!strings.Contains(run, "python -m pytest -q") ||
				!strings.Contains(run, "sys.version_info[:2] == ("+strings.Replace(version, ".", ", ", 1)+")") ||
				!strings.Contains(run, `rm -rf "$uv_project_environment"`) {
				t.Errorf("macOS Python %s suite must verify the interpreter, sync locked extras, run pytest, and clean its temporary environment", version)
			}
			if !sameStringSet(matchesToSet(extraPattern.FindAllStringSubmatch(run, -1)), expectedExtras) {
				t.Errorf("macOS Python %s suite must select every declared extra", version)
			}
			stepEnv := workflowYAMLValue(step, "env")
			if workflowYAMLScalar(stepEnv, "THREADFORGE_REQUIRE_ENGINEERING_GATEWAY_HTTP") != "1" ||
				workflowYAMLScalar(stepEnv, "UV_PROJECT_ENVIRONMENT") != "${{ runner.temp }}/threadforge-python-macos-"+version {
				t.Errorf("macOS Python %s suite must require the Engineering gateway integration and isolate its temporary environment", version)
			}
		}
	}
	if !macGoSetupFound || !macPythonSetupFound || !macUVSetupFound {
		t.Errorf("macOS all-extras single-runner prerequisites missing: go=%t python=%t uv-lock=%t", macGoSetupFound, macPythonSetupFound, macUVSetupFound)
	}
	if !sameStringSet(macPythonVersions, wantMacPythonVersions) {
		t.Errorf("macOS setup-python profiles = %v, want all supported versions", macPythonVersions)
	}
	if !sameStringSet(macPythonSuites, wantMacPythonVersions) {
		t.Errorf("macOS all-extras suite profiles = %v, want all supported versions", macPythonSuites)
	}

	nodeAudit := workflowYAMLValue(jobs, "node-vulnerability-audit")
	if nodeAudit == nil {
		t.Fatal("required Node dependency audit job is missing")
	}
	if workflowYAMLValue(nodeAudit, "if") != nil {
		t.Error("Node dependency audit must not be conditionally skipped")
	}
	nodePermissions := workflowYAMLValue(nodeAudit, "permissions")
	if nodePermissions == nil || nodePermissions.Kind != yaml.MappingNode || workflowYAMLScalar(nodePermissions, "contents") != "read" || len(nodePermissions.Content) != 2 {
		t.Error("Node dependency audit must have only contents:read permission")
	}
	nodeAuditSteps := workflowYAMLValue(nodeAudit, "steps")
	if nodeAuditSteps == nil || nodeAuditSteps.Kind != yaml.SequenceNode {
		t.Fatal("Node dependency audit job has no steps")
	}
	nodeStrategy := workflowYAMLValue(nodeAudit, "strategy")
	nodeMatrix := workflowYAMLValue(nodeStrategy, "matrix")
	if workflowYAMLScalar(nodeStrategy, "fail-fast") != "false" {
		t.Error("Node audit matrix must continue auditing both lockfiles if one audit fails")
	}
	nodeIncludes := workflowYAMLValue(nodeMatrix, "include")
	if nodeIncludes == nil || nodeIncludes.Kind != yaml.SequenceNode {
		t.Fatal("Node dependency audit matrix has no include list")
	}
	nodeAuditDirectories := map[string]bool{}
	for _, entry := range nodeIncludes.Content {
		nodeAuditDirectories[workflowYAMLScalar(entry, "directory")] = true
	}
	if !sameStringSet(nodeAuditDirectories, map[string]bool{"adapters": true, "adapters/browser-extension": true}) {
		t.Errorf("Node audit matrix directories = %v, want both npm lockfile roots", nodeAuditDirectories)
	}
	npmAuditCommands := 0
	for _, step := range nodeAuditSteps.Content {
		if strings.Contains(workflowYAMLScalar(step, "run"), "npm audit --audit-level=low") {
			npmAuditCommands++
		}
	}
	if npmAuditCommands != 1 {
		t.Errorf("Node dependency audit matrix must run one low-threshold audit per npm lockfile, got %d audit commands", npmAuditCommands)
	}

	testJob := workflowYAMLValue(jobs, "test")
	testSteps := workflowYAMLValue(testJob, "steps")
	if testSteps == nil || testSteps.Kind != yaml.SequenceNode {
		t.Fatal("required test matrix has no steps")
	}
	for _, step := range testSteps.Content {
		if strings.Contains(workflowYAMLScalar(step, "run"), "npm audit") {
			t.Error("Node vulnerability audits must not short-circuit the cross-platform functional test matrix")
		}
	}

	gate := workflowYAMLValue(jobs, "required-ci")
	needs := workflowYAMLValue(gate, "needs")
	if needs == nil || needs.Kind != yaml.SequenceNode {
		t.Fatal("Required CI gate must declare its dependencies")
	}
	gateNeedsExtras := false
	gateNeedsMacExtras := false
	gateNeedsCodeQL := false
	gateNeedsNodeAudit := false
	for _, item := range needs.Content {
		gateNeedsExtras = gateNeedsExtras || item.Value == "python-all-extras"
		gateNeedsMacExtras = gateNeedsMacExtras || item.Value == "python-all-extras-macos"
		gateNeedsCodeQL = gateNeedsCodeQL || item.Value == "codeql"
		gateNeedsNodeAudit = gateNeedsNodeAudit || item.Value == "node-vulnerability-audit"
	}
	if !gateNeedsExtras {
		t.Error("Required CI gate must depend on the Python all-extras job")
	}
	if !gateNeedsMacExtras {
		t.Error("Required CI gate must depend on the single-runner macOS Python all-extras job")
	}
	if !gateNeedsCodeQL {
		t.Error("Required CI gate must depend on CodeQL security analysis")
	}
	if !gateNeedsNodeAudit {
		t.Error("Required CI gate must depend on the Node dependency audit")
	}
	for _, jobID := range []string{
		"python-license-evidence",
		"release-candidate",
		"browser-extension-candidate",
		"engineering-runtime-sbom",
	} {
		job := workflowYAMLValue(jobs, jobID)
		jobNeeds := workflowYAMLValue(job, "needs")
		jobNeedsNodeAudit := false
		if jobNeeds != nil && jobNeeds.Kind == yaml.SequenceNode {
			for _, item := range jobNeeds.Content {
				jobNeedsNodeAudit = jobNeedsNodeAudit || item.Value == "node-vulnerability-audit"
			}
		}
		if !jobNeedsNodeAudit {
			t.Errorf("release job %q must require the Node vulnerability audit", jobID)
		}
	}
	gateSteps := workflowYAMLValue(gate, "steps")
	if gateSteps == nil || gateSteps.Kind != yaml.SequenceNode || len(gateSteps.Content) == 0 {
		t.Fatal("Required CI gate must have a result-check step")
	}
	env := workflowYAMLValue(gateSteps.Content[0], "env")
	if !strings.Contains(workflowYAMLScalar(env, "PYTHON_EXTRAS_RESULT"), "needs.python-all-extras.result") {
		t.Error("Required CI gate must consume the all-extras job result")
	}
	if !strings.Contains(workflowYAMLScalar(env, "PYTHON_EXTRAS_MAC_RESULT"), "needs.python-all-extras-macos.result") {
		t.Error("Required CI gate must consume the macOS all-extras job result")
	}
	if !strings.Contains(workflowYAMLScalar(env, "CODEQL_RESULT"), "needs.codeql.result") {
		t.Error("Required CI gate must consume the CodeQL result")
	}
	if !strings.Contains(workflowYAMLScalar(env, "NODE_AUDIT_RESULT"), "needs.node-vulnerability-audit.result") {
		t.Error("Required CI gate must consume the Node audit result")
	}
	run := workflowYAMLScalar(gateSteps.Content[0], "run")
	if !strings.Contains(run, `"$python_extras_result" != "success"`) {
		t.Error("Required CI gate must fail when the all-extras job does not succeed")
	}
	if !strings.Contains(run, `"$python_extras_mac_result" != "success"`) {
		t.Error("Required CI gate must fail when the macOS all-extras job does not succeed")
	}
	if !strings.Contains(run, `"$codeql_result" != "success"`) {
		t.Error("Required CI gate must fail when CodeQL does not succeed")
	}
	if !strings.Contains(run, `"$node_audit_result" != "success"`) {
		t.Error("Required CI gate must fail when the Node vulnerability audit does not succeed")
	}
}

func TestCodeQLScansSupportedLanguagesWithLeastPrivilegeAndReleaseGating(t *testing.T) {
	data := readRepositoryDocument(t, filepath.Join("..", "..", ".github", "workflows", "threadforge-tests.yml"))
	var document yaml.Node
	if err := yaml.Unmarshal(data, &document); err != nil {
		t.Fatalf("parse Threadforge test workflow: %v", err)
	}
	jobs := workflowYAMLValue(document.Content[0], "jobs")
	codeql := workflowYAMLValue(jobs, "codeql")
	if codeql == nil {
		t.Fatal("CodeQL security analysis job is missing")
	}
	permissions := workflowYAMLValue(codeql, "permissions")
	if workflowYAMLScalar(permissions, "contents") != "read" ||
		workflowYAMLScalar(permissions, "actions") != "read" ||
		workflowYAMLScalar(permissions, "security-events") != "write" {
		t.Errorf("unexpected CodeQL job permissions: %v", permissions)
	}

	strategy := workflowYAMLValue(codeql, "strategy")
	matrix := workflowYAMLValue(strategy, "matrix")
	include := workflowYAMLValue(matrix, "include")
	if include == nil || include.Kind != yaml.SequenceNode {
		t.Fatal("CodeQL language matrix is missing")
	}
	languages := make(map[string]string)
	for _, item := range include.Content {
		languages[workflowYAMLScalar(item, "language")] = workflowYAMLScalar(item, "build-mode")
	}
	wantLanguages := map[string]string{
		"actions":               "none",
		"go":                    "autobuild",
		"javascript-typescript": "none",
		"python":                "none",
	}
	if len(languages) != len(wantLanguages) {
		t.Errorf("CodeQL language count = %d, want %d", len(languages), len(wantLanguages))
	}
	for language, buildMode := range wantLanguages {
		if languages[language] != buildMode {
			t.Errorf("CodeQL build mode for %q = %q, want %q", language, languages[language], buildMode)
		}
	}

	steps := workflowYAMLValue(codeql, "steps")
	if steps == nil || steps.Kind != yaml.SequenceNode {
		t.Fatal("CodeQL job steps are missing")
	}
	initFound, analyzeFound := false, false
	for _, step := range steps.Content {
		uses := workflowYAMLScalar(step, "uses")
		if strings.HasPrefix(uses, "github/codeql-action/init@819595899d1cfe1cc8699600736abce75d59edb3") {
			initFound = true
			with := workflowYAMLValue(step, "with")
			if workflowYAMLScalar(with, "languages") != "${{ matrix.language }}" ||
				workflowYAMLScalar(with, "build-mode") != "${{ matrix.build-mode }}" ||
				workflowYAMLScalar(with, "queries") != "+security-extended" {
				t.Error("CodeQL init must analyze the selected language with extended security queries")
			}
		}
		if strings.HasPrefix(uses, "github/codeql-action/analyze@819595899d1cfe1cc8699600736abce75d59edb3") {
			analyzeFound = true
			with := workflowYAMLValue(step, "with")
			if workflowYAMLScalar(with, "upload") == "" || !strings.Contains(workflowYAMLScalar(with, "upload"), "'never'") {
				t.Error("CodeQL must avoid SARIF upload from forked pull requests")
			}
		}
	}
	if !initFound || !analyzeFound {
		t.Errorf("CodeQL init/analyze actions missing: init=%t analyze=%t", initFound, analyzeFound)
	}

	for _, jobName := range []string{"python-license-evidence", "release-candidate", "browser-extension-candidate", "engineering-runtime-sbom"} {
		job := workflowYAMLValue(jobs, jobName)
		needs := workflowYAMLValue(job, "needs")
		found := false
		if needs != nil && needs.Kind == yaml.SequenceNode {
			for _, need := range needs.Content {
				found = found || need.Value == "codeql"
			}
		}
		if !found {
			t.Errorf("release/evidence job %q must wait for CodeQL", jobName)
		}
	}
}

func TestRepositoryCITriggersCoverPullRequestsMainAndVersionTags(t *testing.T) {
	data := readRepositoryDocument(t, filepath.Join("..", "..", ".github", "workflows", "threadforge-tests.yml"))
	var document yaml.Node
	if err := yaml.Unmarshal(data, &document); err != nil {
		t.Fatalf("parse Threadforge test workflow: %v", err)
	}
	triggers := workflowYAMLValue(document.Content[0], "on")
	if triggers == nil || triggers.Kind != yaml.MappingNode {
		t.Fatal("Threadforge test workflow triggers are missing")
	}
	if workflowYAMLValue(triggers, "pull_request") == nil {
		t.Error("Threadforge CI must run for pull requests")
	}
	if workflowYAMLValue(triggers, "workflow_dispatch") == nil {
		t.Error("Threadforge CI must support manual dispatch")
	}
	push := workflowYAMLValue(triggers, "push")
	for key, expected := range map[string][]string{
		"branches": {"main"},
		"tags":     {"v*"},
	} {
		actual := workflowYAMLValue(push, key)
		if actual == nil || actual.Kind != yaml.SequenceNode || len(actual.Content) != len(expected) {
			t.Errorf("push.%s must be restricted to %v", key, expected)
			continue
		}
		for index, value := range expected {
			if actual.Content[index].Value != value {
				t.Errorf("push.%s = %q, want %q", key, actual.Content[index].Value, value)
			}
		}
	}
}

func matchesToSet(matches [][]string) map[string]bool {
	result := make(map[string]bool, len(matches))
	for _, match := range matches {
		if len(match) > 1 {
			result[match[1]] = true
		}
	}
	return result
}

func sameStringSet(left, right map[string]bool) bool {
	if len(left) != len(right) {
		return false
	}
	for value := range right {
		if !left[value] {
			return false
		}
	}
	return true
}

func TestBrowserReplayProbesChromiumBeforeInstallingLinuxPackages(t *testing.T) {
	data := readRepositoryDocument(t, filepath.Join("..", "..", ".github", "workflows", "threadforge-tests.yml"))
	var document yaml.Node
	if err := yaml.Unmarshal(data, &document); err != nil {
		t.Fatalf("parse browser replay workflow: %v", err)
	}
	job := workflowYAMLValue(workflowYAMLValue(document.Content[0], "jobs"), "test")
	steps := workflowYAMLValue(job, "steps")
	if steps == nil || steps.Kind != yaml.SequenceNode {
		t.Fatal("cross-platform test steps are missing")
	}
	for _, step := range steps.Content {
		if workflowYAMLScalar(step, "name") != "install playwright chromium and linux dependencies" {
			continue
		}
		run := workflowYAMLScalar(step, "run")
		installBrowser := strings.Index(run, "npx playwright install chromium")
		probeRuntime := strings.Index(run, "chromium.launch")
		installSystemDeps := strings.Index(run, "npx playwright install-deps chromium")
		if installBrowser < 0 || probeRuntime < 0 || installSystemDeps < 0 || installBrowser > probeRuntime || probeRuntime > installSystemDeps {
			t.Fatal("Linux browser setup must install Chromium, probe a real launch, then conditionally install system dependencies")
		}
		return
	}
	t.Fatal("Linux Chromium setup step is missing")
}

func TestPublishedReleaseVerificationWorkflowIsReadOnly(t *testing.T) {
	data := readRepositoryDocument(t, filepath.Join("..", "..", ".github", "workflows", "threadforge-published-release-verification.yml"))
	var document yaml.Node
	if err := yaml.Unmarshal(data, &document); err != nil {
		t.Fatalf("parse published-release verification workflow: %v", err)
	}
	if len(document.Content) != 1 {
		t.Fatal("published-release verification workflow must contain one YAML document")
	}
	root := document.Content[0]
	triggers := workflowYAMLValue(root, "on")
	releaseEvent := workflowYAMLValue(triggers, "release")
	types := workflowYAMLValue(releaseEvent, "types")
	if types == nil || types.Kind != yaml.SequenceNode || len(types.Content) != 1 || types.Content[0].Value != "published" {
		t.Fatal("published-release verifier must run only after a release is published")
	}
	dispatch := workflowYAMLValue(triggers, "workflow_dispatch")
	versionInput := workflowYAMLValue(workflowYAMLValue(dispatch, "inputs"), "version")
	if versionInput == nil || workflowYAMLScalar(versionInput, "required") != "true" {
		t.Fatal("manual verification must require a release version")
	}

	assertReadOnlyReleasePermissions(t, workflowYAMLValue(root, "permissions"))
	jobs := workflowYAMLValue(root, "jobs")
	job := workflowYAMLValue(jobs, "verify")
	if job == nil {
		t.Fatal("published-release verification job is missing")
	}
	assertReadOnlyReleasePermissions(t, workflowYAMLValue(job, "permissions"))
	if workflowYAMLScalar(job, "timeout-minutes") != "120" {
		t.Error("published-release verification must have a bounded 120-minute timeout")
	}
	env := workflowYAMLValue(job, "env")
	if workflowYAMLScalar(env, "GH_TOKEN") != "${{ github.token }}" {
		t.Error("published-release verifier must use only the read-scoped GitHub token")
	}

	steps := workflowYAMLValue(job, "steps")
	if steps == nil || steps.Kind != yaml.SequenceNode {
		t.Fatal("published-release verification steps are missing")
	}
	usesCount := 0
	verifyCommandFound := false
	candidateResolverFound := false
	verifierUsesCandidateBundle := false
	var inspect func(*yaml.Node)
	inspect = func(node *yaml.Node) {
		if node == nil {
			return
		}
		if node.Kind == yaml.MappingNode {
			for index := 0; index+1 < len(node.Content); index += 2 {
				key, value := node.Content[index].Value, node.Content[index+1]
				switch key {
				case "uses":
					usesCount++
					if !regexp.MustCompile(`^actions/(checkout|setup-python)@[0-9a-f]{40}$`).MatchString(value.Value) {
						t.Errorf("published-release verifier must use only pinned read-only setup actions, got %q", value.Value)
					}
					if strings.HasPrefix(value.Value, "actions/checkout@") {
						checkoutWith := workflowYAMLValue(node, "with")
						if workflowYAMLScalar(checkoutWith, "ref") != "main" || workflowYAMLScalar(checkoutWith, "persist-credentials") != "false" {
							t.Error("published-release verifier must check out main tooling without persisting credentials")
						}
					}
				case "run":
					script := strings.ToLower(value.Value)
					if strings.Contains(script, "scripts/resolve_published_release_candidate.py") &&
						strings.Contains(script, "--repo \"$github_repository\"") &&
						strings.Contains(script, "--tag \"$release_tag\"") &&
						strings.Contains(script, "--version \"$release_version\"") &&
						strings.Contains(script, "--source-commit \"$source_commit\"") &&
						strings.Contains(script, "--output-root \"$runner_temp\"") {
						candidateResolverFound = true
					}
					if strings.Contains(script, "scripts/verify_published_release.py") {
						verifyCommandFound = true
						verifierUsesCandidateBundle = strings.Contains(script, "--bundle-dir \"$candidate_dir\"")
					}
					for _, forbidden := range []string{
						"gh release create", "gh release upload", "gh release edit", "gh release delete",
						"--method post", "--method patch", "--method put", "--method delete",
						"gh api -x post", "gh api -x patch", "gh api -x put", "gh api -x delete",
					} {
						if strings.Contains(script, forbidden) {
							t.Errorf("post-publication verifier workflow must not mutate GitHub state (found %q)", forbidden)
						}
					}
				}
				if strings.Contains(strings.ToLower(value.Value), "${{ secrets.") {
					t.Error("published-release verifier must not consume publisher secrets")
				}
				inspect(value)
			}
			return
		}
		for _, child := range node.Content {
			inspect(child)
		}
	}
	inspect(root)
	resolverData := readRepositoryDocument(t, filepath.Join("..", "..", "scripts", "resolve_published_release_candidate.py"))
	resolver := strings.Join(strings.Fields(strings.ToLower(string(resolverData))), " ")
	for _, required := range []string{
		`item.get("headbranch") != tag`,
		`item.get("headsha") != source_commit`,
		`item.get("event") != "push"`,
		`item.get("status") != "completed"`,
		`item.get("conclusion") != "success"`,
		`gh, "run", "download",`,
		`"release", "download", tag`,
		`"source": "actions-artifact"`,
		`"source": "published-release-assets"`,
	} {
		if !strings.Contains(resolver, required) {
			t.Errorf("candidate resolver must preserve exact tag-run, artifact, and published-asset binding %q", required)
		}
	}
	for _, forbidden := range []string{
		`"release", "create"`, `"release", "upload"`, `"release", "edit"`, `"release", "delete"`,
		`"--method", "post"`, `"--method", "patch"`, `"--method", "put"`, `"--method", "delete"`,
	} {
		if strings.Contains(resolver, forbidden) {
			t.Errorf("candidate resolver must not mutate GitHub state (found %q)", forbidden)
		}
	}
	if usesCount != 2 {
		t.Errorf("expected only checkout and Python setup actions, got %d actions", usesCount)
	}
	if !candidateResolverFound || !verifierUsesCandidateBundle || !verifyCommandFound {
		t.Error("workflow must resolve a tag-bound candidate bundle, pass it to the provenance verifier, and compare published assets")
	}
}

func assertReadOnlyReleasePermissions(t *testing.T, node *yaml.Node) {
	t.Helper()
	if node == nil || node.Kind != yaml.MappingNode {
		t.Error("published-release verifier permissions must be an explicit map")
		return
	}
	permissions := map[string]string{}
	for index := 0; index+1 < len(node.Content); index += 2 {
		permissions[node.Content[index].Value] = strings.ToLower(node.Content[index+1].Value)
	}
	if len(permissions) != 3 || permissions["contents"] != "read" || permissions["attestations"] != "read" || permissions["actions"] != "read" {
		t.Errorf("published-release verifier must request only contents:read, attestations:read, and actions:read, got %#v", permissions)
	}
}

func inspectWorkflowPermissions(t *testing.T, node *yaml.Node) {
	t.Helper()
	if node == nil || node.Kind != yaml.MappingNode {
		t.Error("workflow permissions must be an explicit map")
		return
	}
	for index := 0; index+1 < len(node.Content); index += 2 {
		name, value := node.Content[index].Value, node.Content[index+1].Value
		if name == "contents" && value != "read" {
			t.Errorf("workflow permissions must not grant contents:%s", value)
		}
		if value == "write" && name != "id-token" && name != "attestations" {
			t.Errorf("unexpected write permission %s:%s in candidate workflow", name, value)
		}
	}
}

func workflowYAMLValue(node *yaml.Node, key string) *yaml.Node {
	if node == nil || node.Kind != yaml.MappingNode {
		return nil
	}
	for index := 0; index+1 < len(node.Content); index += 2 {
		if node.Content[index].Value == key {
			return node.Content[index+1]
		}
	}
	return nil
}

func workflowYAMLScalar(node *yaml.Node, key string) string {
	value := workflowYAMLValue(node, key)
	if value == nil || value.Kind != yaml.ScalarNode {
		return ""
	}
	return strings.ToLower(value.Value)
}

func readRepositoryDocument(t *testing.T, name string) []byte {
	t.Helper()
	data, err := os.ReadFile(name)
	if err != nil {
		t.Fatalf("read %s: %v", name, err)
	}
	return data
}

func matrixIDs(t *testing.T, data []byte, heading string, rowPattern *regexp.Regexp, prefix, suffix string) map[string]struct{} {
	t.Helper()
	result := make(map[string]struct{})
	inSection := false
	for _, line := range strings.Split(string(data), "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "## ") {
			if inSection {
				break
			}
			inSection = trimmed == heading
			continue
		}
		if !inSection {
			continue
		}
		match := rowPattern.FindStringSubmatch(trimmed)
		if match == nil {
			continue
		}
		id := prefix + strings.TrimSuffix(match[1], suffix)
		if _, exists := result[id]; exists {
			t.Errorf("%s contains duplicate source ID %q", heading, id)
		}
		result[id] = struct{}{}
	}
	if !inSection || len(result) == 0 {
		t.Fatalf("could not read source rows under %q", heading)
	}
	return result
}

func featureParityRows(data []byte) []string {
	var rows []string
	inTable := false
	for _, line := range strings.Split(string(data), "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "| Product area |") {
			inTable = true
			continue
		}
		if !inTable {
			continue
		}
		if !strings.HasPrefix(trimmed, "|") {
			break
		}
		parts := strings.Split(trimmed, "|")
		if len(parts) < 3 {
			continue
		}
		name := strings.TrimSpace(parts[1])
		if name == "" || strings.Trim(name, "-:") == "" {
			continue
		}
		rows = append(rows, name)
	}
	return rows
}

func prefixedIDs(source map[string]struct{}, prefix string) map[string]struct{} {
	result := make(map[string]struct{})
	for id := range source {
		if strings.HasPrefix(id, prefix) {
			result[id] = struct{}{}
		}
	}
	return result
}

func assertSameIDs(t *testing.T, label string, documented, required map[string]struct{}) {
	t.Helper()
	for id := range documented {
		if _, ok := required[id]; !ok {
			t.Errorf("%s ID %q is not enforced by the cutover assessor", label, id)
		}
	}
	for id := range required {
		if _, ok := documented[id]; !ok {
			t.Errorf("cutover source ID %q is not documented in %s", id, label)
		}
	}
}

func contains(values []string, wanted string) bool {
	for _, value := range values {
		if value == wanted {
			return true
		}
	}
	return false
}
