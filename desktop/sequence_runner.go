package main

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

func findRequestInFolder(folder CollectionFolder, id string) *RequestDefinition {
	for i := range folder.Requests {
		if folder.Requests[i].ID == id {
			r := folder.Requests[i]
			return &r
		}
	}
	for _, sub := range folder.Folders {
		if found := findRequestInFolder(sub, id); found != nil {
			return found
		}
	}
	return nil
}

func FindSequenceRequest(collections []Collection, id string) *RequestDefinition {
	for _, col := range collections {
		for i := range col.Requests {
			if col.Requests[i].ID == id {
				r := col.Requests[i]
				return &r
			}
		}
		for _, f := range col.Folders {
			if found := findRequestInFolder(f, id); found != nil {
				return found
			}
		}
	}
	return nil
}

func getJSONPath(root any, dotPath string) (any, bool) {
	curr := root
	for _, part := range strings.Split(dotPath, ".") {
		switch node := curr.(type) {
		case []any:
			idx, err := strconv.Atoi(part)
			if err != nil || idx < 0 || idx >= len(node) {
				return nil, false
			}
			curr = node[idx]
		case map[string]any:
			val, ok := node[part]
			if !ok {
				return nil, false
			}
			curr = val
		default:
			return nil, false
		}
	}
	return curr, true
}

func equalJSONValues(a, b any) bool {
	if a == nil && b == nil {
		return true
	}
	// Normalize numeric comparisons (int vs float64 from JSON)
	af, aNum := toFloat64(a)
	bf, bNum := toFloat64(b)
	if aNum && bNum {
		return af == bf
	}
	return reflect.DeepEqual(a, b)
}

func toFloat64(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		return n, true
	case float32:
		return float64(n), true
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	case json.Number:
		f, err := n.Float64()
		return f, err == nil
	default:
		return 0, false
	}
}

func containsJSONValue(actual, expected any) bool {
	if as, ok := actual.(string); ok {
		if es, ok := expected.(string); ok {
			return strings.Contains(as, es)
		}
	}
	if arr, ok := actual.([]any); ok {
		for _, item := range arr {
			if equalJSONValues(item, expected) {
				return true
			}
		}
	}
	if am, ok := actual.(map[string]any); ok {
		if em, ok := expected.(map[string]any); ok {
			for k, v := range em {
				av, exists := am[k]
				if !exists || !equalJSONValues(av, v) {
					return false
				}
			}
			return true
		}
	}
	return false
}

func toVarString(v any) string {
	switch val := v.(type) {
	case nil:
		return ""
	case string:
		return val
	default:
		b, err := json.Marshal(val)
		if err != nil {
			return fmt.Sprint(val)
		}
		return string(b)
	}
}

func evaluateAssertion(a Assertion, resp ResponseSummary, body any, hasBody bool) AssertionResult {
	res := AssertionResult{AssertionID: a.ID}
	var customMsg string

	switch a.Source {
	case "status":
		if resp.Status != nil {
			res.Actual = *resp.Status
		}
		res.Expected = a.Expected
		if resp.Status != nil {
			res.Passed = equalJSONValues(*resp.Status, a.Expected)
		}
	case "responseTime":
		res.Actual = resp.DurationMs
		res.Expected = a.Expected
		if lim, ok := toFloat64(a.Expected); ok {
			res.Passed = float64(resp.DurationMs) < lim
			if !res.Passed {
				customMsg = fmt.Sprintf("Response time (%d ms) exceeded limit of %v ms.", resp.DurationMs, a.Expected)
			}
		}
	case "body":
		res.Actual = resp.BodyPreview
		res.Expected = a.Expected
		expStr := fmt.Sprint(a.Expected)
		if a.Operator == "contains" {
			res.Passed = strings.Contains(resp.BodyPreview, expStr)
		} else {
			rx, err := regexp.Compile(expStr)
			if err != nil {
				customMsg = "Invalid regex: " + err.Error()
			} else {
				res.Passed = rx.MatchString(resp.BodyPreview)
			}
		}
	case "header":
		res.Expected = a.Expected
		expStr := fmt.Sprint(a.Expected)
		var hdrVal string
		found := false
		for k, v := range resp.Headers {
			if strings.EqualFold(k, a.Path) {
				hdrVal = v
				found = true
				break
			}
		}
		if found {
			res.Actual = hdrVal
			switch a.Operator {
			case "equals":
				res.Passed = hdrVal == expStr
			case "contains":
				res.Passed = strings.Contains(hdrVal, expStr)
			default:
				rx, err := regexp.Compile(expStr)
				if err != nil {
					customMsg = "Invalid regex: " + err.Error()
				} else {
					res.Passed = rx.MatchString(hdrVal)
				}
			}
		}
	default: // json
		var val any
		var ok bool
		if hasBody {
			val, ok = getJSONPath(body, a.Path)
		}
		if ok {
			res.Actual = val
		}
		switch a.Operator {
		case "exists":
			res.Passed = ok
		case "matches":
			res.Expected = a.Expected
			if ok {
				rx, err := regexp.Compile(fmt.Sprint(a.Expected))
				if err != nil {
					customMsg = "Invalid regex: " + err.Error()
				} else {
					res.Passed = rx.MatchString(toVarString(val))
				}
			}
		case "equals":
			res.Expected = a.Expected
			res.Passed = ok && equalJSONValues(val, a.Expected)
		case "contains":
			res.Expected = a.Expected
			res.Passed = ok && containsJSONValue(val, a.Expected)
		}
	}

	if res.Passed {
		res.Message = "Assertion passed."
	} else if customMsg != "" {
		res.Message = customMsg
	} else {
		res.Message = fmt.Sprintf("Assertion failed (%s.%s).", a.Source, a.Operator)
	}
	return res
}

func evaluateCondition(cond *StepCondition, runVars, rtVars map[string]string) (bool, string) {
	if cond == nil {
		return true, ""
	}
	name := strings.TrimSpace(cond.Variable)
	if name == "" {
		return true, ""
	}
	val, ok := runVars[name]
	if !ok {
		val, ok = rtVars[name]
	}
	switch cond.Operator {
	case "exists":
		if ok && val != "" {
			return true, ""
		}
		return false, fmt.Sprintf("Skipped because {{%s}} is empty or undefined.", name)
	case "notExists":
		if !ok || val == "" {
			return true, ""
		}
		return false, fmt.Sprintf("Skipped because {{%s}} already has a value.", name)
	case "equals":
		if val == cond.Expected {
			return true, ""
		}
		return false, fmt.Sprintf("Skipped because {{%s}} did not equal %q.", name, cond.Expected)
	case "notEquals":
		if val != cond.Expected {
			return true, ""
		}
		return false, fmt.Sprintf("Skipped because {{%s}} equaled %q.", name, cond.Expected)
	default: // contains
		if strings.Contains(val, cond.Expected) {
			return true, ""
		}
		return false, fmt.Sprintf("Skipped because {{%s}} did not contain %q.", name, cond.Expected)
	}
}

func sleepWithCtx(ctx context.Context, ms int) bool {
	if ms <= 0 {
		return ctx.Err() == nil
	}
	t := time.NewTimer(time.Duration(ms) * time.Millisecond)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

type SequenceCallbacks struct {
	OnProgress     func(ev SequenceStepProgressEvent)
	OnPrompt       func(req SequencePromptRequest) (*SequencePromptResponse, error)
	OnHistory      func(entry HistoryEntry, secrets []string)
	StartStepIndex *int
	EndStepIndex   *int
	SeedVariables  map[string]string
}

func buildStepVariableSnapshots(
	vars map[string]string,
	sources map[string]string,
	secretKeys map[string]bool,
) []StepVariableSnapshot {
	if len(vars) == 0 {
		return nil
	}
	keys := make([]string, 0, len(vars))
	for k := range vars {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]StepVariableSnapshot, 0, len(keys))
	for _, k := range keys {
		src := sources[k]
		if src == "" {
			src = "environment"
		}
		if secretKeys[k] {
			out = append(out, StepVariableSnapshot{
				Key:      k,
				Source:   src,
				Redacted: true,
			})
			continue
		}
		v := vars[k]
		if len(v) > 500 {
			v = v[:500] + "…"
		}
		out = append(out, StepVariableSnapshot{
			Key:      k,
			Value:    v,
			Source:   src,
			Redacted: false,
		})
	}
	return out
}

func ExecuteSequenceRun(
	ctx context.Context,
	runID string,
	seq SequenceDefinition,
	collections []Collection,
	rt RuntimeEnvironment,
	cookieJar *CookieJar,
	dataRows []map[string]string,
	cb SequenceCallbacks,
) (RunReport, []string) {
	started := time.Now()
	startedISO := started.UTC().Format(time.RFC3339)
	allSecrets := append([]string{}, rt.SecretValues...)

	iterationsInput := dataRows
	hasDataRows := len(iterationsInput) > 0
	if !hasDataRows {
		iterationsInput = []map[string]string{{}}
	}
	totalIters := len(iterationsInput)
	totalSteps := len(seq.Steps)

	allSteps := []StepReport{}
	iterReports := []RunIterationReport{}
	overallStatus := "passed"

	emitProgress := func(ev SequenceStepProgressEvent) {
		if cb.OnProgress != nil {
			cb.OnProgress(ev)
		}
	}

	for iterIdx, row := range iterationsInput {
		iterStart := time.Now()
		iterSteps := []StepReport{}
		iterStatus := "passed"
		var iterIdxPtr *int
		if hasDataRows {
			idx := iterIdx
			iterIdxPtr = &idx
		}

		runVars := make(map[string]string, len(rt.Variables)+len(cb.SeedVariables)+len(row))
		varSources := make(map[string]string, len(rt.Variables)+len(cb.SeedVariables)+len(row))
		secretVarKeys := make(map[string]bool, len(rt.SecretKeys))
		for k, isSec := range rt.SecretKeys {
			if isSec {
				secretVarKeys[k] = true
			}
		}
		for k, v := range rt.Variables {
			runVars[k] = v
			varSources[k] = "environment"
		}
		for k, v := range cb.SeedVariables {
			runVars[k] = v
			varSources[k] = "seed"
		}
		for k, v := range row {
			runVars[k] = v
			varSources[k] = "data"
		}

		halted := false
		for stepIdx, step := range seq.Steps {
			reqDef := FindSequenceRequest(collections, step.RequestID)
			reqName := "Missing request"
			reqMethod := ""
			reqURL := ""
			if reqDef != nil {
				reqName = reqDef.Name
				reqMethod = reqDef.Method
				reqURL = reqDef.URL
			}

			if (cb.StartStepIndex != nil && stepIdx < *cb.StartStepIndex) ||
				(cb.EndStepIndex != nil && stepIdx > *cb.EndStepIndex) {
				reason := "Skipped (outside selected run range)."
				sr := StepReport{
					StepID:         step.ID,
					RequestID:      step.RequestID,
					RequestName:    reqName,
					RequestMethod:  reqMethod,
					RequestURL:     reqURL,
					Status:         "skipped",
					IterationIndex: iterIdxPtr,
					Extractions:    []ExtractionResult{},
					Assertions:     []AssertionResult{},
					Error:          reason,
				}
				iterSteps = append(iterSteps, sr)
				emitProgress(SequenceStepProgressEvent{
					RunID: runID, SequenceID: seq.ID, StepID: step.ID, StepIndex: stepIdx,
					TotalSteps: totalSteps, Phase: "skipped", IterationIndex: iterIdxPtr, TotalIterations: totalIters,
					Error: reason,
				})
				continue
			}

			if step.Disabled {
				reason := "Skipped because this step is disabled."
				sr := StepReport{
					StepID:         step.ID,
					RequestID:      step.RequestID,
					RequestName:    reqName,
					RequestMethod:  reqMethod,
					RequestURL:     reqURL,
					Status:         "skipped",
					IterationIndex: iterIdxPtr,
					Extractions:    []ExtractionResult{},
					Assertions:     []AssertionResult{},
					Error:          reason,
				}
				iterSteps = append(iterSteps, sr)
				emitProgress(SequenceStepProgressEvent{
					RunID: runID, SequenceID: seq.ID, StepID: step.ID, StepIndex: stepIdx,
					TotalSteps: totalSteps, Phase: "skipped", IterationIndex: iterIdxPtr, TotalIterations: totalIters,
					Error: reason,
				})
				continue
			}

			if ctx.Err() != nil {
				sr := StepReport{
					StepID:         step.ID,
					RequestID:      step.RequestID,
					RequestName:    reqName,
					Status:         "cancelled",
					IterationIndex: iterIdxPtr,
					Extractions:    []ExtractionResult{},
					Assertions:     []AssertionResult{},
					Error:          "Sequence run was cancelled.",
				}
				iterSteps = append(iterSteps, sr)
				iterStatus = "cancelled"
				overallStatus = "cancelled"
				halted = true
				emitProgress(SequenceStepProgressEvent{
					RunID: runID, SequenceID: seq.ID, StepID: step.ID, StepIndex: stepIdx,
					TotalSteps: totalSteps, Phase: "cancelled", IterationIndex: iterIdxPtr, TotalIterations: totalIters,
					Error: sr.Error,
				})
				continue
			}

			if halted {
				sr := StepReport{
					StepID:         step.ID,
					RequestID:      step.RequestID,
					RequestName:    reqName,
					Status:         "skipped",
					IterationIndex: iterIdxPtr,
					Extractions:    []ExtractionResult{},
					Assertions:     []AssertionResult{},
				}
				iterSteps = append(iterSteps, sr)
				emitProgress(SequenceStepProgressEvent{
					RunID: runID, SequenceID: seq.ID, StepID: step.ID, StepIndex: stepIdx,
					TotalSteps: totalSteps, Phase: "skipped", IterationIndex: iterIdxPtr, TotalIterations: totalIters,
				})
				continue
			}

			if reqDef == nil {
				sr := StepReport{
					StepID:         step.ID,
					RequestID:      step.RequestID,
					RequestName:    reqName,
					Status:         "failed",
					IterationIndex: iterIdxPtr,
					Extractions:    []ExtractionResult{},
					Assertions:     []AssertionResult{},
					Error:          fmt.Sprintf("Saved request %q was not found.", step.RequestID),
				}
				iterSteps = append(iterSteps, sr)
				if !step.ContinueOnFailure {
					halted = true
					iterStatus = "failed"
					overallStatus = "failed"
				}
				continue
			}

			// Conditional runIf check
			if ok, reason := evaluateCondition(step.RunIf, runVars, rt.Variables); !ok {
				sr := StepReport{
					StepID:         step.ID,
					RequestID:      step.RequestID,
					RequestName:    reqDef.Name,
					RequestMethod:  reqDef.Method,
					RequestURL:     reqDef.URL,
					Status:         "skipped",
					IterationIndex: iterIdxPtr,
					Extractions:    []ExtractionResult{},
					Assertions:     []AssertionResult{},
					Error:          reason,
				}
				iterSteps = append(iterSteps, sr)
				emitProgress(SequenceStepProgressEvent{
					RunID: runID, SequenceID: seq.ID, StepID: step.ID, StepIndex: stepIdx,
					TotalSteps: totalSteps, Phase: "skipped", IterationIndex: iterIdxPtr, TotalIterations: totalIters,
				})
				continue
			}

			// Optional delay before step
			if step.DelayMs > 0 {
				emitProgress(SequenceStepProgressEvent{
					RunID: runID, SequenceID: seq.ID, StepID: step.ID, StepIndex: stepIdx,
					TotalSteps: totalSteps, Phase: "waiting", DelayMs: step.DelayMs,
					IterationIndex: iterIdxPtr, TotalIterations: totalIters,
				})
				if !sleepWithCtx(ctx, step.DelayMs) {
					cancelErr := "Cancelled during step delay."
					sr := StepReport{
						StepID:         step.ID,
						RequestID:      step.RequestID,
						RequestName:    reqDef.Name,
						RequestMethod:  reqDef.Method,
						RequestURL:     reqDef.URL,
						Status:         "cancelled",
						DelayedMs:      step.DelayMs,
						IterationIndex: iterIdxPtr,
						Extractions:    []ExtractionResult{},
						Assertions:     []AssertionResult{},
						Error:          cancelErr,
					}
					iterSteps = append(iterSteps, sr)
					iterStatus = "cancelled"
					overallStatus = "cancelled"
					halted = true
					emitProgress(SequenceStepProgressEvent{
						RunID: runID, SequenceID: seq.ID, StepID: step.ID, StepIndex: stepIdx,
						TotalSteps: totalSteps, Phase: "cancelled", IterationIndex: iterIdxPtr, TotalIterations: totalIters,
						Error: cancelErr,
					})
					continue
				}
			}

			effReq := ResolveEffectiveRequest(*reqDef, collections)

			// Interactive prompts
			if len(step.Prompts) > 0 && cb.OnPrompt != nil {
				emitProgress(SequenceStepProgressEvent{
					RunID: runID, SequenceID: seq.ID, StepID: step.ID, StepIndex: stepIdx,
					TotalSteps: totalSteps, Phase: "prompting", IterationIndex: iterIdxPtr, TotalIterations: totalIters,
				})
				pResp, err := cb.OnPrompt(SequencePromptRequest{
					RunID:       runID,
					StepID:      step.ID,
					StepIndex:   stepIdx,
					TotalSteps:  totalSteps,
					RequestName: effReq.Name,
					Method:      effReq.Method,
					URL:         effReq.URL,
					Prompts:     step.Prompts,
				})
				if err != nil || pResp == nil || pResp.Cancelled {
					sr := StepReport{
						StepID:         step.ID,
						RequestID:      step.RequestID,
						RequestName:    effReq.Name,
						RequestMethod:  effReq.Method,
						RequestURL:     effReq.URL,
						Status:         "cancelled",
						IterationIndex: iterIdxPtr,
						Extractions:    []ExtractionResult{},
						Assertions:     []AssertionResult{},
						Error:          "Prompt cancelled by user.",
					}
					iterSteps = append(iterSteps, sr)
					iterStatus = "cancelled"
					overallStatus = "cancelled"
					halted = true
					emitProgress(SequenceStepProgressEvent{
						RunID: runID, SequenceID: seq.ID, StepID: step.ID, StepIndex: stepIdx,
						TotalSteps: totalSteps, Phase: "cancelled", IterationIndex: iterIdxPtr, TotalIterations: totalIters,
						Error: sr.Error,
					})
					continue
				}
				overrides := []bodyFieldOverride{}
				for _, p := range step.Prompts {
					val := pResp.Values[p.Variable]
					if p.InputType == "file" && val != "" {
						mode := p.FileMode
						if pResp.FileModes != nil && pResp.FileModes[p.Variable] != "" {
							mode = pResp.FileModes[p.Variable]
						}
						if mode == "base64" || mode == "dataUrl" {
							if enc, err := readFileEncoded(val, mode); err == nil {
								val = enc.Value
							}
						}
						if p.BodyField != "" {
							kind := "text"
							if mode == "" || mode == "file" {
								kind = "file"
							}
							overrides = append(overrides, bodyFieldOverride{Field: p.BodyField, Value: val, Kind: kind})
						}
					} else if p.BodyField != "" {
						overrides = append(overrides, bodyFieldOverride{Field: p.BodyField, Value: val, Kind: "text"})
					}
					if p.Variable != "" {
						runVars[p.Variable] = val
						varSources[p.Variable] = "prompt"
						if p.Secret {
							secretVarKeys[p.Variable] = true
							if val != "" {
								allSecrets = append(allSecrets, val)
							}
						}
					}
				}
				if len(overrides) > 0 {
					effReq = applyBodyFieldOverrides(effReq, overrides)
				}
			}

			// Determine retry/poll attempts
			maxAttempts := 1
			retryDelay := step.RetryDelayMs
			isPoll := step.Poll != nil && step.Poll.Enabled
			if isPoll {
				if step.Poll.MaxAttempts > 1 {
					maxAttempts = step.Poll.MaxAttempts
				}
				retryDelay = step.Poll.IntervalMs
			} else if step.RetryCount > 0 {
				maxAttempts = 1 + step.RetryCount
			}

			stepStart := time.Now()
			stepStartedISO := stepStart.UTC().Format(time.RFC3339)
			var lastRes HttpExecutionResult
			lastExtractions := []ExtractionResult{}
			lastAssertions := []AssertionResult{}
			var stepErr string
			stepPassed := false
			attemptsMade := 0

			pollDeadline := time.Time{}
			if isPoll && step.Poll.TimeoutMs > 0 {
				pollDeadline = stepStart.Add(time.Duration(step.Poll.TimeoutMs) * time.Millisecond)
			}

			for attempt := 1; attempt <= maxAttempts; attempt++ {
				attemptsMade = attempt
				phase := "running"
				if attempt > 1 {
					if isPoll {
						phase = "polling"
					} else {
						phase = "retrying"
					}
				}
				emitProgress(SequenceStepProgressEvent{
					RunID: runID, SequenceID: seq.ID, StepID: step.ID, StepIndex: stepIdx,
					TotalSteps: totalSteps, Phase: phase, Attempt: attempt, MaxAttempts: maxAttempts,
					IterationIndex: iterIdxPtr, TotalIterations: totalIters,
				})

				// Pre-request script
				if effReq.Scripts != nil && strings.TrimSpace(effReq.Scripts.PreRequest) != "" {
					sOut := RunRequestScript("preRequest", effReq.Scripts.PreRequest, effReq, nil, runVars, rt.SecretKeys, allSecrets)
					allSecrets = append(allSecrets, sOut.SecretValues...)
					for _, m := range sOut.Mutations {
						if m.Action == "unset" {
							delete(runVars, m.Key)
						} else {
							runVars[m.Key] = m.Value
						}
					}
				}

				stepRT := rt
				stepRT.Variables = runVars
				stepRT.SecretValues = allSecrets
				lastRes = ExecuteHTTPRequest(ctx, effReq, stepRT, cookieJar)
				allSecrets = append(allSecrets, lastRes.RedactionValues...)

				if lastRes.Cancelled {
					stepErr = "Sequence run was cancelled."
					break
				}

				// Post-response script
				if effReq.Scripts != nil && strings.TrimSpace(effReq.Scripts.PostResponse) != "" && lastRes.Response.Error == "" {
					sOut := RunRequestScript("postResponse", effReq.Scripts.PostResponse, effReq, &lastRes.Response, runVars, rt.SecretKeys, allSecrets)
					allSecrets = append(allSecrets, sOut.SecretValues...)
					for _, m := range sOut.Mutations {
						if m.Action == "unset" {
							delete(runVars, m.Key)
						} else {
							runVars[m.Key] = m.Value
						}
					}
				}

				var parsedBody any
				hasBody := false
				if strings.TrimSpace(lastRes.Response.BodyPreview) != "" {
					if json.Unmarshal([]byte(lastRes.Response.BodyPreview), &parsedBody) == nil {
						hasBody = true
					}
				}

				// Evaluate extractions
				lastExtractions = make([]ExtractionResult, 0, len(step.Extractions))
				extAllOK := true
				for _, ext := range step.Extractions {
					var val any
					var ok bool
					if ext.Source == "json" {
						if hasBody {
							val, ok = getJSONPath(parsedBody, ext.Path)
						}
					} else {
						for hk, hv := range lastRes.Response.Headers {
							if strings.EqualFold(hk, ext.Path) {
								val = hv
								ok = true
								break
							}
						}
					}
					if ok {
						strVal := toVarString(val)
						runVars[ext.Variable] = strVal
						varSources[ext.Variable] = "extracted"
						if ext.Secret {
							secretVarKeys[ext.Variable] = true
							if strVal != "" {
								allSecrets = append(allSecrets, strVal)
							}
						}
						er := ExtractionResult{
							ExtractionID: ext.ID,
							Variable:     ext.Variable,
							Success:      true,
							Redacted:     ext.Secret,
						}
						if ext.Secret {
							er.Value = RedactedValue
						} else {
							er.Value = val
						}
						lastExtractions = append(lastExtractions, er)
					} else {
						extAllOK = false
						lastExtractions = append(lastExtractions, ExtractionResult{
							ExtractionID: ext.ID,
							Variable:     ext.Variable,
							Success:      false,
							Redacted:     ext.Secret,
							Message:      fmt.Sprintf("Could not extract %s.%s.", ext.Source, ext.Path),
						})
					}
				}

				// Evaluate assertions
				lastAssertions = make([]AssertionResult, 0, len(step.Assertions))
				asrtAllOK := true
				for _, asrt := range step.Assertions {
					ar := evaluateAssertion(asrt, lastRes.Response, parsedBody, hasBody)
					if !ar.Passed {
						asrtAllOK = false
					}
					lastAssertions = append(lastAssertions, ar)
				}

				if lastRes.Response.Error == "" && extAllOK && asrtAllOK {
					stepPassed = true
					stepErr = ""
					break
				}
				stepErr = lastRes.Response.Error
				if attempt < maxAttempts {
					if !pollDeadline.IsZero() && time.Now().After(pollDeadline) {
						break
					}
					if !sleepWithCtx(ctx, retryDelay) {
						lastRes.Cancelled = true
						stepErr = "Sequence run was cancelled."
						break
					}
				}
			}

			stepDur := time.Since(stepStart).Milliseconds()
			status := "passed"
			if lastRes.Cancelled {
				status = "cancelled"
				iterStatus = "cancelled"
				overallStatus = "cancelled"
				halted = true
			} else if !stepPassed {
				status = "failed"
				if !step.ContinueOnFailure {
					iterStatus = "failed"
					overallStatus = "failed"
					halted = true
				}
			}

			respCopy := lastRes.Response
			// For large data-driven batches (> 200 rows), keep full response headers/body
			// for the first 100 rows and for any failed/cancelled step so reports stay compact.
			if totalIters > 200 && iterIdx >= 100 && status == "passed" {
				respCopy.Headers = map[string]string{}
				respCopy.BodyPreview = ""
				respCopy.BodyDataURL = ""
			}
			if respCopy.Headers == nil {
				respCopy.Headers = map[string]string{}
			}
			if lastExtractions == nil {
				lastExtractions = []ExtractionResult{}
			}
			if lastAssertions == nil {
				lastAssertions = []AssertionResult{}
			}
			var varSnapshots []StepVariableSnapshot
			if totalIters <= 200 || iterIdx < 100 || status != "passed" {
				varSnapshots = buildStepVariableSnapshots(runVars, varSources, secretVarKeys)
			}
			sr := StepReport{
				StepID:         step.ID,
				RequestID:      step.RequestID,
				RequestName:    effReq.Name,
				RequestMethod:  effReq.Method,
				RequestURL:     lastRes.ResolvedURL,
				Status:         status,
				StartedAt:      stepStartedISO,
				DurationMs:     stepDur,
				Attempts:       attemptsMade,
				DelayedMs:      step.DelayMs,
				IterationIndex: iterIdxPtr,
				Response:       &respCopy,
				Extractions:    lastExtractions,
				Assertions:     lastAssertions,
				Variables:      varSnapshots,
				Error:          stepErr,
			}
			iterSteps = append(iterSteps, sr)

			if cb.OnHistory != nil {
				histResp := lastRes.Response
				cb.OnHistory(HistoryEntry{
					ID:        fmt.Sprintf("%s-%d-%d", runID, iterIdx, stepIdx),
					Request:   effReq,
					Response:  &histResp,
					StartedAt: stepStartedISO,
				}, allSecrets)
			}

			emitProgress(SequenceStepProgressEvent{
				RunID: runID, SequenceID: seq.ID, StepID: step.ID, StepIndex: stepIdx,
				TotalSteps: totalSteps, Phase: status, Attempt: attemptsMade, MaxAttempts: maxAttempts,
				IterationIndex: iterIdxPtr, TotalIterations: totalIters, DurationMs: stepDur,
				HTTPStatus: lastRes.Response.Status, Error: stepErr,
			})
		}

		allSteps = append(allSteps, iterSteps...)
		if hasDataRows {
			iterReport := RunIterationReport{
				Index:      iterIdx,
				Data:       map[string]string{},
				Status:     iterStatus,
				DurationMs: time.Since(iterStart).Milliseconds(),
				Steps:      []StepReport{},
			}
			if totalIters <= 200 || iterIdx < 100 || iterStatus != "passed" {
				iterReport.Data = row
				iterReport.Steps = iterSteps
			}
			iterReports = append(iterReports, iterReport)
		}
		if overallStatus == "cancelled" {
			break
		}
	}

	finished := time.Now()
	report := RunReport{
		ID:           runID,
		SequenceID:   seq.ID,
		SequenceName: seq.Name,
		StartedAt:    startedISO,
		FinishedAt:   finished.UTC().Format(time.RFC3339),
		DurationMs:   finished.Sub(started).Milliseconds(),
		Status:       overallStatus,
		Steps:        allSteps,
		Iterations:   iterReports,
	}
	return RedactStruct(report, allSecrets), allSecrets
}
