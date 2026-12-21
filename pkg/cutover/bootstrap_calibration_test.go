package cutover

import (
	"fmt"
	"math"
	"sort"
	"strings"
	"testing"
)

func TestSampledRepeatRateCountsEachRecurrenceAndPreservesSampleOrder(t *testing.T) {
	runs := make([]EvaluationRun, 8)
	failures := []string{"a", "a", "", "b", "b", "a", "", "c"}
	for i, failure := range failures {
		outcome := TaskOutcome{Success: failure == ""}
		if failure != "" {
			outcome.FailureSignatureSHA256 = failure
		}
		runs[i].Tasks = []TaskOutcome{outcome}
	}
	indices := []int{0, 1, 2, 3, 4, 5, 6, 7}
	if got, want := sampledRepeatRate(runs, indices, []int{0}), 3.0/7.0; got != want {
		t.Fatalf("repeat rate = %g, want %g", got, want)
	}
	if got, want := sampledRepeatRate(runs, indices, []int{0, 0}), 3.0/7.0; got != want {
		t.Fatalf("paired task-resample repeat rate = %g, want %g", got, want)
	}
	reversed := []int{7, 6, 5, 4, 3, 2, 1, 0}
	if got, want := sampledRepeatRate(runs, reversed, []int{0}), 3.0/7.0; got != want {
		t.Fatalf("reordered run sample repeat rate = %g, want %g", got, want)
	}
}

func TestPairedBootstrapNoiseFloorEmpiricalNullCalibration(t *testing.T) {
	const (
		simulations      = 1000
		taskCount        = 24
		bootstrapResamps = 500
		maxFalsePositive = 0.05
	)
	scenarios := []struct {
		name       string
		minFailure float64
		maxFailure float64
		runShock   float64
		seed       uint64
	}{
		{name: "heterogeneous-task-difficulty", minFailure: 0.03, maxFailure: 0.78, seed: 0x421901},
		{name: "heterogeneous-tasks-with-shared-run-shocks", minFailure: 0.03, maxFailure: 0.72, runShock: 0.40, seed: 0x9e3779},
	}
	for _, scenario := range scenarios {
		for _, candidateRuns := range []int{minimumCandidateRuns, maximumCandidateRuns} {
			t.Run(fmt.Sprintf("%s/%d-candidate-runs", scenario.name, candidateRuns), func(t *testing.T) {
				rng := splitMix64{state: scenario.seed + uint64(candidateRuns)}
				falsePositives := 0
				for simulation := 0; simulation < simulations; simulation++ {
					baseline, candidate := simulatedEvaluationRuns(&rng, taskCount, candidateRuns, scenario.minFailure, scenario.maxFailure, scenario.runShock, 0)
					baselineRate, _, _, _, err := summarizeRuns(baseline, taskCount)
					if err != nil {
						t.Fatal(err)
					}
					candidateRate, _, _, _, err := summarizeRuns(candidate, taskCount)
					if err != nil {
						t.Fatal(err)
					}
					calibration := NoiseCalibration{
						Method: noiseCalibrationMethod, Seed: uint32(rng.next()),
						BootstrapResamples: bootstrapResamps, ConfidenceLevel: 0.95,
					}
					floor := pairedBootstrapNoiseFloor(baseline, taskCount, candidateRuns, calibration)
					if baselineRate-candidateRate > floor {
						falsePositives++
					}
				}
				rate := float64(falsePositives) / simulations
				t.Logf("null false-positive rate %d/%d = %.3f (limit %.3f)", falsePositives, simulations, rate, maxFalsePositive)
				if rate > maxFalsePositive {
					t.Fatalf("paired-bootstrap threshold is too permissive under the simulated null: %.3f > %.3f", rate, maxFalsePositive)
				}
			})
		}
	}
}

func TestBootstrapV2AgainstExactExchangeableRunAssignments(t *testing.T) {
	const (
		taskCount        = 24
		candidateRuns    = minimumCandidateRuns
		resamples        = minimumBootstrapResamples
		falsePositiveCap = 0.05
	)
	scenarios := []struct {
		name       string
		minFailure float64
		maxFailure float64
		runShock   float64
		seed       uint64
	}{
		{name: "heterogeneous-task-difficulty", minFailure: 0.03, maxFailure: 0.78, seed: 0x421901},
		{name: "heterogeneous-tasks-with-shared-run-shocks", minFailure: 0.03, maxFailure: 0.72, runShock: 0.40, seed: 0x9e3779},
	}
	for _, scenario := range scenarios {
		t.Run(scenario.name, func(t *testing.T) {
			rng := splitMix64{state: scenario.seed}
			baseline, candidate := simulatedEvaluationRuns(&rng, taskCount, candidateRuns, scenario.minFailure, scenario.maxFailure, scenario.runShock, 0)
			pooled := append(append(make([]EvaluationRun, 0, len(baseline)+len(candidate)), baseline...), candidate...)
			assignments := 0
			falsePositives := 0
			calibration := NoiseCalibration{
				Method: noiseCalibrationMethod, Seed: 0x7a31c5e9,
				BootstrapResamples: resamples, ConfidenceLevel: 0.95,
			}
			visitCombinations(len(pooled), minimumBaselineRuns, func(baselineIndexes []int) {
				isBaseline := make([]bool, len(pooled))
				for _, index := range baselineIndexes {
					isBaseline[index] = true
				}
				permutedBaseline := make([]EvaluationRun, 0, minimumBaselineRuns)
				permutedCandidate := make([]EvaluationRun, 0, candidateRuns)
				for index, run := range pooled {
					if isBaseline[index] {
						permutedBaseline = append(permutedBaseline, run)
					} else {
						permutedCandidate = append(permutedCandidate, run)
					}
				}
				assignments++
				baselineRepeat := referenceRepeatFailureRate(permutedBaseline)
				candidateRepeat := referenceRepeatFailureRate(permutedCandidate)
				baselineSuccess := referenceTaskSuccessRate(permutedBaseline)
				candidateSuccess := referenceTaskSuccessRate(permutedCandidate)
				noiseFloor := pairedBootstrapNoiseFloor(permutedBaseline, taskCount, candidateRuns, calibration)
				if baselineRepeat-candidateRepeat > noiseFloor && candidateSuccess >= baselineSuccess {
					falsePositives++
				}
			})

			const exactAssignments = 495 // choose(12, 8): every 8-baseline/4-candidate allocation.
			if assignments != exactAssignments {
				t.Fatalf("enumerated %d assignments, want %d", assignments, exactAssignments)
			}
			rate := float64(falsePositives) / float64(assignments)
			t.Logf("exact exchangeable-label false-positive rate %d/%d = %.4f (limit %.2f)", falsePositives, assignments, rate, falsePositiveCap)
			if scenario.runShock == 0 && rate > falsePositiveCap {
				t.Fatalf("bootstrap acceptance rule exceeded the false-positive cap without shared run shocks: %.4f > %.2f", rate, falsePositiveCap)
			}
			if scenario.runShock > 0 && rate <= falsePositiveCap {
				t.Fatalf("shared-run-shock regression no longer exposes the v2 calibration gap: %.4f <= %.2f", rate, falsePositiveCap)
			}
		})
	}
}

func TestExactRunLabelNoiseFloorControlsExchangeableRunAssignments(t *testing.T) {
	const (
		taskCount        = 24
		falsePositiveCap = 0.05
	)
	scenarios := []struct {
		name       string
		minFailure float64
		maxFailure float64
		runShock   float64
		seed       uint64
	}{
		{name: "heterogeneous-task-difficulty", minFailure: 0.03, maxFailure: 0.78, seed: 0x421901},
		{name: "heterogeneous-tasks-with-shared-run-shocks", minFailure: 0.03, maxFailure: 0.72, runShock: 0.40, seed: 0x9e3779},
	}
	for _, scenario := range scenarios {
		for _, candidateRuns := range []int{minimumCandidateRuns, maximumCandidateRuns} {
			t.Run(fmt.Sprintf("%s/%d-candidate-runs", scenario.name, candidateRuns), func(t *testing.T) {
				rng := splitMix64{state: scenario.seed + uint64(candidateRuns)}
				baseline, candidate := simulatedEvaluationRuns(&rng, taskCount, candidateRuns, scenario.minFailure, scenario.maxFailure, scenario.runShock, 0)
				noiseFloor := exactRunLabelNoiseFloor(baseline, candidate, taskCount, 0.95)
				pooled := append(append(make([]EvaluationRun, 0, len(baseline)+len(candidate)), baseline...), candidate...)
				assignments := 0
				falsePositives := 0
				visitCombinations(len(pooled), minimumBaselineRuns, func(baselineIndexes []int) {
					isBaseline := make([]bool, len(pooled))
					for _, index := range baselineIndexes {
						isBaseline[index] = true
					}
					permutedBaseline := make([]EvaluationRun, 0, minimumBaselineRuns)
					permutedCandidate := make([]EvaluationRun, 0, candidateRuns)
					for index, run := range pooled {
						if isBaseline[index] {
							permutedBaseline = append(permutedBaseline, run)
						} else {
							permutedCandidate = append(permutedCandidate, run)
						}
					}
					assignments++
					if referenceRepeatFailureRate(permutedBaseline)-referenceRepeatFailureRate(permutedCandidate) > noiseFloor &&
						referenceTaskSuccessRate(permutedCandidate) >= referenceTaskSuccessRate(permutedBaseline) {
						falsePositives++
					}
				})

				exactAssignments := int(exactRunLabelAssignmentCount(len(pooled), minimumBaselineRuns))
				if assignments != exactAssignments {
					t.Fatalf("enumerated %d assignments, want %d", assignments, exactAssignments)
				}
				rate := float64(falsePositives) / float64(assignments)
				t.Logf("exact run-label false-positive rate %d/%d = %.4f (limit %.2f)", falsePositives, assignments, rate, falsePositiveCap)
				if rate > falsePositiveCap {
					t.Fatalf("exact run-label calibration exceeded the false-positive cap: %.4f > %.2f", rate, falsePositiveCap)
				}
			})
		}
	}
}

func TestExactRunLabelNoiseFloorMatchesBruteForceReference(t *testing.T) {
	const taskCount = 19
	for _, candidateRuns := range []int{minimumCandidateRuns, maximumCandidateRuns} {
		for _, confidence := range []float64{0.95, 0.975, 0.99} {
			t.Run(fmt.Sprintf("%d-candidate-runs/confidence-%.3f", candidateRuns, confidence), func(t *testing.T) {
				rng := splitMix64{state: 0x243f6a8885a308d3 + uint64(candidateRuns)}
				baseline, candidate := simulatedEvaluationRuns(&rng, taskCount, candidateRuns, 0.07, 0.83, 0.35, 0.12)

				// Task order is not part of the contract. The optimized implementation
				// must join outcomes by digest rather than positional index.
				for runIndex := range baseline {
					if runIndex%2 == 1 {
						reverseTaskOutcomes(baseline[runIndex].Tasks)
					}
				}
				for runIndex := range candidate {
					if runIndex%2 == 0 {
						reverseTaskOutcomes(candidate[runIndex].Tasks)
					}
				}

				got := exactRunLabelNoiseFloor(baseline, candidate, taskCount, confidence)
				want := referenceExactRunLabelNoiseFloor(baseline, candidate, confidence)
				if got != want {
					t.Fatalf("optimized exact noise floor %.12f differs from exhaustive reference %.12f", got, want)
				}
			})
		}
	}
}

func reverseTaskOutcomes(tasks []TaskOutcome) {
	for left, right := 0, len(tasks)-1; left < right; left, right = left+1, right-1 {
		tasks[left], tasks[right] = tasks[right], tasks[left]
	}
}

func referenceExactRunLabelNoiseFloor(baseline, candidate []EvaluationRun, confidence float64) float64 {
	pooled := append(append(make([]EvaluationRun, 0, len(baseline)+len(candidate)), baseline...), candidate...)
	differences := make([]float64, 0, exactRunLabelAssignmentCount(len(pooled), len(baseline)))
	visitCombinations(len(pooled), len(baseline), func(baselineIndexes []int) {
		isBaseline := make([]bool, len(pooled))
		for _, index := range baselineIndexes {
			isBaseline[index] = true
		}
		permutedBaseline := make([]EvaluationRun, 0, len(baseline))
		permutedCandidate := make([]EvaluationRun, 0, len(candidate))
		for index, run := range pooled {
			if isBaseline[index] {
				permutedBaseline = append(permutedBaseline, run)
			} else {
				permutedCandidate = append(permutedCandidate, run)
			}
		}
		differences = append(differences, math.Abs(
			referenceRepeatFailureRate(permutedBaseline)-referenceRepeatFailureRate(permutedCandidate),
		))
	})
	sort.Float64s(differences)
	index := int(math.Ceil(confidence*float64(len(differences)))) - 1
	return differences[index]
}

func TestExactRunLabelCalibrationDetectsLargeRepeatFailureReduction(t *testing.T) {
	const (
		simulations        = 60
		taskCount          = 24
		candidateReduction = 0.30
		minimumPower       = 0.70
	)
	for _, candidateRuns := range []int{minimumCandidateRuns, maximumCandidateRuns} {
		t.Run(fmt.Sprintf("%d-candidate-runs", candidateRuns), func(t *testing.T) {
			rng := splitMix64{state: 0x6a09e667f3bcc909 + uint64(candidateRuns)}
			detections := 0
			for simulation := 0; simulation < simulations; simulation++ {
				baseline, candidate := simulatedEvaluationRuns(&rng, taskCount, candidateRuns, 0.10, 0.82, 0.40, candidateReduction)
				baselineRepeat := referenceRepeatFailureRate(baseline)
				candidateRepeat := referenceRepeatFailureRate(candidate)
				noiseFloor := exactRunLabelNoiseFloor(baseline, candidate, taskCount, 0.95)
				if baselineRepeat-candidateRepeat > noiseFloor && referenceTaskSuccessRate(candidate) >= referenceTaskSuccessRate(baseline) {
					detections++
				}
			}
			power := float64(detections) / simulations
			t.Logf("exact run-label detection rate for %.2f injected per-task reduction: %d/%d = %.3f", candidateReduction, detections, simulations, power)
			if power < minimumPower {
				t.Fatalf("exact run-label gate missed too many clear improvements: power %.3f < %.3f", power, minimumPower)
			}
		})
	}
}

func TestCutoverBindingRejectsBootstrapOnlyCalibration(t *testing.T) {
	for _, method := range []string{legacyNoiseCalibrationMethod, noiseCalibrationMethod} {
		trials := fixtureTrials(t, "diagnostic-only-calibration")
		trials.NoiseCalibration = NoiseCalibration{Method: method, Seed: 17, BootstrapResamples: 200, ConfidenceLevel: 0.95}
		if _, err := ValidateEvaluationTrialBinding(Evaluation{}, trials); err == nil || !strings.Contains(err.Error(), "bootstrap methods are diagnostic only") {
			t.Fatalf("cutover binding accepted calibration %q: %v", method, err)
		}
	}
}

func TestExactRunLabelCalibrationRejectsBootstrapControls(t *testing.T) {
	for _, field := range []string{"seed", "bootstrap_resamples"} {
		t.Run(field, func(t *testing.T) {
			trials := fixtureTrials(t, "exact-calibration-controls")
			if field == "seed" {
				trials.NoiseCalibration.Seed = 1
			} else {
				trials.NoiseCalibration.BootstrapResamples = minimumBootstrapResamples
			}
			if _, err := DeriveEvaluationMetrics(trials); err == nil || !strings.Contains(err.Error(), "requires seed=0 and bootstrap_resamples=0") {
				t.Fatalf("exact calibration accepted bootstrap control %q: %v", field, err)
			}
		})
	}
}

func TestExactRunLabelCalibrationBoundsAssignmentWork(t *testing.T) {
	if got := exactRunLabelAssignmentCount(12, 8); got != 495 {
		t.Fatalf("8-vs-4 assignment count = %d, want 495", got)
	}
	if got := exactRunLabelAssignmentCount(16, 8); got != 12870 {
		t.Fatalf("8-vs-8 assignment count = %d, want 12870", got)
	}

	trials := fixtureTrials(t, "bounded-exact-calibration")
	for runIndex := len(trials.CandidateRuns); runIndex < maximumCandidateRuns; runIndex++ {
		run := EvaluationRun{RunID: testDigest(fmt.Sprintf("candidate-bounded-%d", runIndex))}
		run.Tasks = append([]TaskOutcome(nil), trials.CandidateRuns[0].Tasks...)
		trials.CandidateRuns = append(trials.CandidateRuns, run)
	}
	for runIndex := range trials.BaselineRuns {
		trials.BaselineRuns[runIndex].Tasks = appendAdditionalSuccessTasks(trials.BaselineRuns[runIndex].Tasks, 1165)
	}
	for runIndex := range trials.CandidateRuns {
		trials.CandidateRuns[runIndex].Tasks = appendAdditionalSuccessTasks(trials.CandidateRuns[runIndex].Tasks, 1165)
	}
	if _, err := DeriveEvaluationMetrics(trials); err != nil {
		t.Fatalf("rejected the maximum allowed exact run-label workload: %v", err)
	}
	for runIndex := range trials.BaselineRuns {
		trials.BaselineRuns[runIndex].Tasks = appendAdditionalSuccessTasks(trials.BaselineRuns[runIndex].Tasks, 1166)
	}
	for runIndex := range trials.CandidateRuns {
		trials.CandidateRuns[runIndex].Tasks = appendAdditionalSuccessTasks(trials.CandidateRuns[runIndex].Tasks, 1166)
	}
	if _, err := DeriveEvaluationMetrics(trials); err == nil || !strings.Contains(err.Error(), "exact_run_label_assignments") {
		t.Fatalf("unbounded exact run-label workload was not rejected: %v", err)
	}
}

func appendAdditionalSuccessTasks(tasks []TaskOutcome, taskCount int) []TaskOutcome {
	for taskIndex := len(tasks); taskIndex < taskCount; taskIndex++ {
		tasks = append(tasks, TaskOutcome{
			TaskSHA256: testDigest(fmt.Sprintf("extra-task-%d", taskIndex)),
			Success:    true, CostUSD: 0.1, Tokens: 10,
		})
	}
	return tasks
}

func visitCombinations(n, k int, visit func([]int)) {
	chosen := make([]int, k)
	var walk func(start, depth int)
	walk = func(start, depth int) {
		if depth == k {
			visit(append([]int(nil), chosen...))
			return
		}
		for value := start; value <= n-(k-depth); value++ {
			chosen[depth] = value
			walk(value+1, depth+1)
		}
	}
	walk(0, 0)
}

// These reference summaries intentionally use direct task/failure counts
// instead of the production summarizer, so the permutation diagnostic also
// checks the acceptance statistic independently.
func referenceRepeatFailureRate(runs []EvaluationRun) float64 {
	if len(runs) < 2 || len(runs[0].Tasks) == 0 {
		return 0
	}
	repeats := 0
	seen := make(map[string]map[string]struct{}, len(runs[0].Tasks))
	for _, run := range runs {
		for _, outcome := range run.Tasks {
			if outcome.Success {
				continue
			}
			failures := seen[outcome.TaskSHA256]
			if failures == nil {
				failures = make(map[string]struct{}, len(runs))
				seen[outcome.TaskSHA256] = failures
			}
			if _, exists := failures[outcome.FailureSignatureSHA256]; exists {
				repeats++
			} else {
				failures[outcome.FailureSignatureSHA256] = struct{}{}
			}
		}
	}
	return float64(repeats) / float64((len(runs)-1)*len(runs[0].Tasks))
}

func referenceTaskSuccessRate(runs []EvaluationRun) float64 {
	var successes int
	for _, run := range runs {
		for _, outcome := range run.Tasks {
			if outcome.Success {
				successes++
			}
		}
	}
	return float64(successes) / float64(len(runs)*len(runs[0].Tasks))
}

func TestPairedBootstrapDetectsClearRepeatFailureReduction(t *testing.T) {
	const (
		simulations        = 500
		taskCount          = 24
		bootstrapResamps   = 300
		candidateReduction = 0.30
		minimumPower       = 0.80
	)
	for _, candidateRuns := range []int{minimumCandidateRuns, maximumCandidateRuns} {
		t.Run(fmt.Sprintf("%d-candidate-runs", candidateRuns), func(t *testing.T) {
			rng := splitMix64{state: 0x6a09e667f3bcc909 + uint64(candidateRuns)}
			detections := 0
			for simulation := 0; simulation < simulations; simulation++ {
				baseline, candidate := simulatedEvaluationRuns(&rng, taskCount, candidateRuns, 0.10, 0.82, 0.30, candidateReduction)
				baselineRepeat, baselineSuccess, _, _, err := summarizeRuns(baseline, taskCount)
				if err != nil {
					t.Fatal(err)
				}
				candidateRepeat, candidateSuccess, _, _, err := summarizeRuns(candidate, taskCount)
				if err != nil {
					t.Fatal(err)
				}
				calibration := NoiseCalibration{
					Method: noiseCalibrationMethod, Seed: uint32(rng.next()),
					BootstrapResamples: bootstrapResamps, ConfidenceLevel: 0.95,
				}
				floor := pairedBootstrapNoiseFloor(baseline, taskCount, candidateRuns, calibration)
				if baselineRepeat-candidateRepeat > floor && candidateSuccess >= baselineSuccess {
					detections++
				}
			}
			power := float64(detections) / simulations
			t.Logf("detection rate for a %.2f absolute per-task failure-probability reduction = %d/%d = %.3f", candidateReduction, detections, simulations, power)
			if power < minimumPower {
				t.Fatalf("paired-bootstrap gate missed too many clear improvements: power %.3f < %.3f", power, minimumPower)
			}
		})
	}
}

func TestLegacyNoiseCalibrationMethodRetainsOriginalBootstrapSemantics(t *testing.T) {
	trials := fixtureTrials(t, "legacy-bootstrap-method")
	trials.NoiseCalibration = NoiseCalibration{Method: legacyNoiseCalibrationMethod, Seed: 17, BootstrapResamples: 200, ConfidenceLevel: 0.95}
	metrics, err := DeriveEvaluationMetrics(trials)
	if err != nil {
		t.Fatal(err)
	}
	want := legacyEqualRunNoiseFloor(trials.BaselineRuns, len(trials.BaselineRuns[0].Tasks), len(trials.CandidateRuns), trials.NoiseCalibration)
	if metrics.NoiseFloor != want {
		t.Fatalf("legacy method noise floor = %.12f, want original equal-sized bootstrap result %.12f", metrics.NoiseFloor, want)
	}
}

func legacyEqualRunNoiseFloor(runs []EvaluationRun, taskCount, comparisonRuns int, calibration NoiseCalibration) float64 {
	rng := splitMix64{state: uint64(calibration.Seed)}
	differences := make([]float64, calibration.BootstrapResamples)
	taskSample := make([]int, taskCount)
	runSampleA := make([]int, comparisonRuns)
	runSampleB := make([]int, comparisonRuns)
	for sample := range differences {
		for i := range taskSample {
			taskSample[i] = int(rng.next() % uint64(taskCount))
		}
		for i := range runSampleA {
			runSampleA[i] = int(rng.next() % uint64(len(runs)))
			runSampleB[i] = int(rng.next() % uint64(len(runs)))
		}
		differences[sample] = math.Abs(sampledRepeatRate(runs, runSampleA, taskSample) - sampledRepeatRate(runs, runSampleB, taskSample))
	}
	sort.Float64s(differences)
	index := int(math.Ceil(calibration.ConfidenceLevel*float64(len(differences)))) - 1
	return differences[index]
}

func simulatedEvaluationRuns(rng *splitMix64, taskCount, candidateRuns int, minimumFailure, maximumFailure, runShock, candidateReduction float64) ([]EvaluationRun, []EvaluationRun) {
	probabilities := make([]float64, taskCount)
	for task := range probabilities {
		probabilities[task] = minimumFailure + (maximumFailure-minimumFailure)*unitFloat(rng)
	}
	allRuns := make([]EvaluationRun, minimumBaselineRuns+candidateRuns)
	for runIndex := range allRuns {
		shock := (unitFloat(rng) - 0.5) * runShock
		run := EvaluationRun{Tasks: make([]TaskOutcome, taskCount)}
		for taskIndex, probability := range probabilities {
			adjusted := probability + shock
			if runIndex >= minimumBaselineRuns {
				adjusted -= candidateReduction
			}
			if adjusted < 0 {
				adjusted = 0
			} else if adjusted > 1 {
				adjusted = 1
			}
			failureDigest := fmt.Sprintf("%064x", taskIndex+1)
			failed := unitFloat(rng) < adjusted
			outcome := TaskOutcome{TaskSHA256: fmt.Sprintf("%064x", taskIndex+1), Success: !failed, CostUSD: 0.1, Tokens: 10}
			if failed {
				outcome.FailureSignatureSHA256 = failureDigest
			}
			run.Tasks[taskIndex] = outcome
		}
		allRuns[runIndex] = run
	}
	return allRuns[:minimumBaselineRuns], allRuns[minimumBaselineRuns:]
}

func unitFloat(rng *splitMix64) float64 {
	return float64(rng.next()>>11) / (1 << 53)
}
