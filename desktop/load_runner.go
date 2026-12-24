package main

import (
	"context"
	"fmt"
	"math"
	"sort"
	"sync"
	"time"
)

func percentile(sorted []float64, p float64) float64 {
	n := len(sorted)
	if n == 0 {
		return 0
	}
	if n == 1 {
		return round1(sorted[0])
	}
	rank := (p / 100.0) * float64(n-1)
	lo := int(math.Floor(rank))
	hi := int(math.Ceil(rank))
	if lo < 0 {
		lo = 0
	}
	if hi >= n {
		hi = n - 1
	}
	if lo == hi {
		return round1(sorted[lo])
	}
	frac := rank - float64(lo)
	return round1(sorted[lo] + frac*(sorted[hi]-sorted[lo]))
}

func round1(v float64) float64 {
	return math.Round(v*10) / 10
}

func round2(v float64) float64 {
	return math.Round(v*100) / 100
}

func buildHistogram(sorted []float64) []LoadTestHistogramBucket {
	if len(sorted) == 0 {
		return []LoadTestHistogramBucket{}
	}
	minV := sorted[0]
	maxV := sorted[len(sorted)-1]
	if maxV <= minV {
		return []LoadTestHistogramBucket{
			{Label: fmt.Sprintf("%.0f ms", minV), Count: len(sorted)},
		}
	}
	const numBuckets = 6
	span := maxV - minV
	step := span / float64(numBuckets)
	counts := make([]int, numBuckets)
	for _, v := range sorted {
		idx := int((v - minV) / step)
		if idx >= numBuckets {
			idx = numBuckets - 1
		}
		if idx < 0 {
			idx = 0
		}
		counts[idx]++
	}
	out := make([]LoadTestHistogramBucket, 0, numBuckets)
	for i := 0; i < numBuckets; i++ {
		lo := minV + float64(i)*step
		hi := minV + float64(i+1)*step
		out = append(out, LoadTestHistogramBucket{
			Label: fmt.Sprintf("%.0f–%.0f ms", lo, hi),
			Count: counts[i],
		})
	}
	return out
}

func summarizeLatencies(raw []float64) (minV, avgV, p50, p95, p99, maxV float64, sorted []float64) {
	if len(raw) == 0 {
		return 0, 0, 0, 0, 0, 0, nil
	}
	sorted = make([]float64, len(raw))
	copy(sorted, raw)
	sort.Float64s(sorted)
	sum := 0.0
	for _, v := range sorted {
		sum += v
	}
	return round1(sorted[0]),
		round1(sum / float64(len(sorted))),
		percentile(sorted, 50),
		percentile(sorted, 95),
		percentile(sorted, 99),
		round1(sorted[len(sorted)-1]),
		sorted
}

func ExecuteSequenceLoadTest(
	ctx context.Context,
	in SequenceLoadTestInput,
	seq SequenceDefinition,
	collections []Collection,
	rt RuntimeEnvironment,
	onProgress func(SequenceLoadProgressEvent),
) SequenceLoadTestResult {
	concurrency := in.Concurrency
	if concurrency < 1 {
		concurrency = 1
	}
	if concurrency > 50 {
		concurrency = 50
	}
	iterations := in.Iterations
	if iterations < 1 {
		iterations = 1
	}
	if iterations > 1000 {
		iterations = 1000
	}
	if concurrency > iterations {
		concurrency = iterations
	}
	thinkMs := in.ThinkTimeMs
	if thinkMs < 0 {
		thinkMs = 0
	}
	if thinkMs > 10000 {
		thinkMs = 10000
	}

	started := time.Now()
	jobs := make(chan int, iterations)
	for i := 0; i < iterations; i++ {
		jobs <- i
	}
	close(jobs)

	type stepAccum struct {
		stepID      string
		requestName string
		method      string
		passed      int
		failed      int
		latencies   []float64
	}

	stepOrder := make([]string, 0, len(seq.Steps))
	stepMap := make(map[string]*stepAccum, len(seq.Steps))
	for _, st := range seq.Steps {
		req := FindSequenceRequest(collections, st.RequestID)
		name := "Missing request"
		method := ""
		if req != nil {
			name = req.Name
			method = req.Method
		}
		stepOrder = append(stepOrder, st.ID)
		stepMap[st.ID] = &stepAccum{
			stepID:      st.ID,
			requestName: name,
			method:      method,
		}
	}

	var mu sync.Mutex
	completedIters := 0
	passedIters := 0
	failedIters := 0
	totalRequests := 0
	failedRequests := 0
	allLatencies := make([]float64, 0, iterations*len(seq.Steps))
	sampleErrors := make([]string, 0, 10)
	seenErrors := map[string]bool{}
	lastEmit := time.Time{}

	emitSnap := func(force bool) {
		if onProgress == nil {
			return
		}
		now := time.Now()
		if !force && now.Sub(lastEmit) < 150*time.Millisecond {
			return
		}
		lastEmit = now
		elapsedMs := now.Sub(started).Milliseconds()
		rps := 0.0
		if elapsedMs > 0 {
			rps = round2(float64(totalRequests) / (float64(elapsedMs) / 1000.0))
		}
		_, _, p50, p95, p99, _, _ := summarizeLatencies(allLatencies)
		onProgress(SequenceLoadProgressEvent{
			RunID:               in.RunID,
			SequenceID:          seq.ID,
			CompletedIterations: completedIters,
			TotalIterations:     iterations,
			PassedIterations:    passedIters,
			FailedIterations:    failedIters,
			TotalRequests:       totalRequests,
			FailedRequests:      failedRequests,
			ElapsedMs:           elapsedMs,
			CurrentRPS:          rps,
			P50Ms:               p50,
			P95Ms:               p95,
			P99Ms:               p99,
		})
	}

	var wg sync.WaitGroup
	for w := 0; w < concurrency; w++ {
		wg.Add(1)
		go func(workerID int) {
			defer wg.Done()
			for range jobs {
				if ctx.Err() != nil {
					return
				}
				jar := NewCookieJar()
				runID := fmt.Sprintf("%s-vu%d", in.RunID, workerID)
				report, _ := ExecuteSequenceRun(ctx, runID, seq, collections, rt, jar, nil, SequenceCallbacks{})

				mu.Lock()
				completedIters++
				if report.Status == "passed" {
					passedIters++
				} else if report.Status != "cancelled" {
					failedIters++
				}
				for _, sr := range report.Steps {
					if sr.Status == "skipped" || sr.Status == "cancelled" {
						continue
					}
					totalRequests++
					dur := float64(sr.DurationMs)
					allLatencies = append(allLatencies, dur)
					acc, exists := stepMap[sr.StepID]
					if exists {
						acc.latencies = append(acc.latencies, dur)
						if sr.Status == "passed" {
							acc.passed++
						} else {
							acc.failed++
							failedRequests++
						}
					} else if sr.Status != "passed" {
						failedRequests++
					}
					if sr.Status != "passed" {
						errMsg := sr.Error
						if errMsg == "" {
							for _, a := range sr.Assertions {
								if !a.Passed && a.Message != "" {
									errMsg = a.Message
									break
								}
							}
						}
						if errMsg == "" {
							errMsg = fmt.Sprintf("Step %q failed", sr.RequestName)
						}
						redacted := RedactSecrets(errMsg, rt.SecretValues)
						if !seenErrors[redacted] && len(sampleErrors) < 10 {
							seenErrors[redacted] = true
							sampleErrors = append(sampleErrors, redacted)
						}
					}
				}
				emitSnap(false)
				mu.Unlock()

				if thinkMs > 0 {
					if !sleepWithCtx(ctx, thinkMs) {
						return
					}
				}
			}
		}(w)
	}

	wg.Wait()

	mu.Lock()
	emitSnap(true)
	mu.Unlock()

	elapsedMs := time.Since(started).Milliseconds()
	if elapsedMs <= 0 {
		elapsedMs = 1
	}
	minMs, avgMs, p50, p95, p99, maxMs, sortedAll := summarizeLatencies(allLatencies)
	errorRate := 0.0
	if totalRequests > 0 {
		errorRate = round2((float64(failedRequests) / float64(totalRequests)) * 100.0)
	}
	rps := round2(float64(totalRequests) / (float64(elapsedMs) / 1000.0))

	stepMetrics := make([]LoadTestStepMetric, 0, len(stepOrder))
	for _, stepID := range stepOrder {
		acc := stepMap[stepID]
		cnt := acc.passed + acc.failed
		sMin, sAvg, sP50, sP95, sP99, sMax, _ := summarizeLatencies(acc.latencies)
		sErrRate := 0.0
		if cnt > 0 {
			sErrRate = round2((float64(acc.failed) / float64(cnt)) * 100.0)
		}
		stepMetrics = append(stepMetrics, LoadTestStepMetric{
			StepID:      acc.stepID,
			RequestName: acc.requestName,
			Method:      acc.method,
			Count:       cnt,
			Passed:      acc.passed,
			Failed:      acc.failed,
			ErrorRate:   sErrRate,
			MinMs:       sMin,
			AvgMs:       sAvg,
			P50Ms:       sP50,
			P95Ms:       sP95,
			P99Ms:       sP99,
			MaxMs:       sMax,
		})
	}

	return SequenceLoadTestResult{
		RunID:               in.RunID,
		SequenceID:          seq.ID,
		SequenceName:        seq.Name,
		Concurrency:         concurrency,
		Iterations:          iterations,
		CompletedIterations: completedIters,
		PassedIterations:    passedIters,
		FailedIterations:    failedIters,
		Cancelled:           ctx.Err() != nil,
		DurationMs:          elapsedMs,
		TotalRequests:       totalRequests,
		FailedRequests:      failedRequests,
		ErrorRate:           errorRate,
		RPS:                 rps,
		MinMs:               minMs,
		AvgMs:               avgMs,
		P50Ms:               p50,
		P95Ms:               p95,
		P99Ms:               p99,
		MaxMs:               maxMs,
		Histogram:           buildHistogram(sortedAll),
		Steps:               stepMetrics,
		SampleErrors:        sampleErrors,
	}
}
