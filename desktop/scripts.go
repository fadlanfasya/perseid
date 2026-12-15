package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/dop251/goja"
)

const (
	scriptTimeoutMs  = 2000
	scriptMaxLogs    = 50
	scriptMaxPreview = 120
)

type ScriptRunOutput struct {
	Result       ScriptPhaseResult
	Mutations    []EnvMutation
	SecretValues []string
}

func formatJSArg(v any) string {
	switch val := v.(type) {
	case nil:
		return "undefined"
	case string:
		return val
	case bool, int, int64, float64:
		return fmt.Sprint(val)
	default:
		if b, err := json.Marshal(val); err == nil {
			return string(b)
		}
		return fmt.Sprint(val)
	}
}

func RunRequestScript(
	phase string,
	code string,
	req RequestDefinition,
	resp *ResponseSummary,
	vars map[string]string,
	secretKeys map[string]bool,
	existingSecrets []string,
) ScriptRunOutput {
	started := time.Now()
	workingVars := make(map[string]string, len(vars))
	for k, v := range vars {
		workingVars[k] = v
	}
	knownSecrets := make(map[string]bool, len(secretKeys))
	for k, v := range secretKeys {
		if v {
			knownSecrets[k] = true
		}
	}
	secretSet := map[string]bool{}
	for _, s := range existingSecrets {
		if s != "" {
			secretSet[s] = true
		}
	}

	mutOrder := []string{}
	mutMap := map[string]EnvMutation{}
	rawLogs := []ScriptLogEntry{}

	vm := goja.New()

	setVar := func(keyRaw any, valRaw any, optsRaw goja.Value) {
		key := strings.TrimSpace(fmt.Sprint(keyRaw))
		if key == "" {
			panic(vm.NewTypeError("Environment variable key must be a non-empty string."))
		}
		val := ""
		if valRaw != nil {
			val = formatJSArg(valRaw)
		}
		var explicitSecret *bool
		if optsRaw != nil && !goja.IsUndefined(optsRaw) && !goja.IsNull(optsRaw) {
			if obj := optsRaw.ToObject(vm); obj != nil {
				if sv := obj.Get("secret"); sv != nil && !goja.IsUndefined(sv) {
					b := sv.ToBoolean()
					explicitSecret = &b
				}
			}
		}
		isSecret := (explicitSecret != nil && *explicitSecret) || ((explicitSecret == nil || *explicitSecret) && knownSecrets[key])
		workingVars[key] = val
		if isSecret {
			knownSecrets[key] = true
			if val != "" {
				secretSet[val] = true
			}
		}
		if _, exists := mutMap[key]; !exists {
			mutOrder = append(mutOrder, key)
		}
		mutMap[key] = EnvMutation{
			Action: "set",
			Key:    key,
			Value:  val,
			Secret: explicitSecret,
		}
	}

	unsetVar := func(keyRaw any) {
		key := strings.TrimSpace(fmt.Sprint(keyRaw))
		if key == "" {
			return
		}
		delete(workingVars, key)
		if _, exists := mutMap[key]; !exists {
			mutOrder = append(mutOrder, key)
		}
		mutMap[key] = EnvMutation{Action: "unset", Key: key}
	}

	envAPI := map[string]any{
		"get": func(call goja.FunctionCall) goja.Value {
			if len(call.Arguments) == 0 {
				return goja.Undefined()
			}
			k := strings.TrimSpace(call.Arguments[0].String())
			if v, ok := workingVars[k]; ok {
				return vm.ToValue(v)
			}
			return goja.Undefined()
		},
		"has": func(call goja.FunctionCall) goja.Value {
			if len(call.Arguments) == 0 {
				return vm.ToValue(false)
			}
			_, ok := workingVars[strings.TrimSpace(call.Arguments[0].String())]
			return vm.ToValue(ok)
		},
		"set": func(call goja.FunctionCall) goja.Value {
			if len(call.Arguments) < 2 {
				panic(vm.NewTypeError("env.set requires key and value."))
			}
			var opts goja.Value
			if len(call.Arguments) >= 3 {
				opts = call.Arguments[2]
			}
			setVar(call.Arguments[0].Export(), call.Arguments[1].Export(), opts)
			return goja.Undefined()
		},
		"setSecret": func(call goja.FunctionCall) goja.Value {
			if len(call.Arguments) < 2 {
				panic(vm.NewTypeError("env.setSecret requires key and value."))
			}
			optsObj := vm.NewObject()
			_ = optsObj.Set("secret", true)
			setVar(call.Arguments[0].Export(), call.Arguments[1].Export(), optsObj)
			return goja.Undefined()
		},
		"unset": func(call goja.FunctionCall) goja.Value {
			if len(call.Arguments) > 0 {
				unsetVar(call.Arguments[0].Export())
			}
			return goja.Undefined()
		},
	}

	pushLog := func(level string, args []goja.Value) {
		if len(rawLogs) >= scriptMaxLogs {
			return
		}
		parts := make([]string, len(args))
		for i, a := range args {
			parts[i] = formatJSArg(a.Export())
		}
		rawLogs = append(rawLogs, ScriptLogEntry{Level: level, Message: strings.Join(parts, " ")})
	}

	reqHeaders := make([]map[string]any, len(req.Headers))
	for i, h := range req.Headers {
		reqHeaders[i] = map[string]any{"key": h.Key, "value": h.Value, "enabled": h.Enabled}
	}
	reqQuery := make([]map[string]any, len(req.Query))
	for i, q := range req.Query {
		reqQuery[i] = map[string]any{"key": q.Key, "value": q.Value, "enabled": q.Enabled}
	}

	pmAPI := map[string]any{
		"environment": envAPI,
		"variables":   envAPI,
		"request": map[string]any{
			"name":    req.Name,
			"method":  req.Method,
			"url":     req.URL,
			"headers": reqHeaders,
			"query":   reqQuery,
		},
	}

	if resp != nil {
		lowerHeaders := map[string]string{}
		for k, v := range resp.Headers {
			lowerHeaders[strings.ToLower(k)] = v
		}
		statusCode := 0
		if resp.Status != nil {
			statusCode = *resp.Status
		}
		pmAPI["response"] = map[string]any{
			"code":         statusCode,
			"status":       statusCode,
			"responseTime": resp.DurationMs,
			"sizeBytes":    resp.SizeBytes,
			"error":        resp.Error,
			"text": func() string {
				return resp.BodyPreview
			},
			"json": func() any {
				var parsed any
				if err := json.Unmarshal([]byte(resp.BodyPreview), &parsed); err != nil {
					panic(vm.NewGoError(fmt.Errorf("Response body is not valid JSON: %w", err)))
				}
				return parsed
			},
			"headers": map[string]any{
				"get": func(call goja.FunctionCall) goja.Value {
					if len(call.Arguments) == 0 {
						return goja.Undefined()
					}
					if v, ok := lowerHeaders[strings.ToLower(call.Arguments[0].String())]; ok {
						return vm.ToValue(v)
					}
					return goja.Undefined()
				},
				"has": func(call goja.FunctionCall) goja.Value {
					if len(call.Arguments) == 0 {
						return vm.ToValue(false)
					}
					_, ok := lowerHeaders[strings.ToLower(call.Arguments[0].String())]
					return vm.ToValue(ok)
				},
				"toObject": func() map[string]string {
					cp := make(map[string]string, len(resp.Headers))
					for k, v := range resp.Headers {
						cp[k] = v
					}
					return cp
				},
			},
		}
	}

	_ = vm.Set("pm", pmAPI)
	_ = vm.Set("perseid", pmAPI)
	_ = vm.Set("forger", pmAPI)
	_ = vm.Set("env", envAPI)
	_ = vm.Set("console", map[string]any{
		"log":   func(c goja.FunctionCall) goja.Value { pushLog("log", c.Arguments); return goja.Undefined() },
		"info":  func(c goja.FunctionCall) goja.Value { pushLog("log", c.Arguments); return goja.Undefined() },
		"warn":  func(c goja.FunctionCall) goja.Value { pushLog("warn", c.Arguments); return goja.Undefined() },
		"error": func(c goja.FunctionCall) goja.Value { pushLog("error", c.Arguments); return goja.Undefined() },
	})
	_ = vm.Set("atob", func(input string) string {
		b, err := base64.StdEncoding.DecodeString(input)
		if err != nil {
			return ""
		}
		return string(b)
	})
	_ = vm.Set("btoa", func(input string) string {
		return base64.StdEncoding.EncodeToString([]byte(input))
	})

	timer := time.AfterFunc(scriptTimeoutMs*time.Millisecond, func() {
		vm.Interrupt("Script execution timed out.")
	})
	_, runErr := vm.RunString("(function() {\n" + code + "\n})();")
	timer.Stop()

	secretList := make([]string, 0, len(secretSet))
	for s := range secretSet {
		secretList = append(secretList, s)
	}

	mutations := make([]EnvMutation, 0, len(mutOrder))
	changes := make([]ScriptVariableChange, 0, len(mutOrder))
	for _, k := range mutOrder {
		m := mutMap[k]
		mutations = append(mutations, m)
		isSecret := (m.Secret != nil && *m.Secret) || knownSecrets[m.Key]
		if m.Action == "unset" {
			changes = append(changes, ScriptVariableChange{Action: "unset", Key: m.Key, Secret: isSecret})
			continue
		}
		ch := ScriptVariableChange{Action: "set", Key: m.Key, Secret: isSecret}
		if !isSecret {
			val := m.Value
			if len(val) > scriptMaxPreview {
				ch.ValuePreview = RedactSecrets(val[:scriptMaxPreview], secretList) + "…"
			} else {
				ch.ValuePreview = RedactSecrets(val, secretList)
			}
		}
		changes = append(changes, ch)
	}

	logs := make([]ScriptLogEntry, len(rawLogs))
	for i, l := range rawLogs {
		logs[i] = ScriptLogEntry{Level: l.Level, Message: RedactSecrets(l.Message, secretList)}
	}

	var errMsg string
	if runErr != nil {
		errMsg = RedactSecrets(runErr.Error(), secretList)
	}

	durMs := math.Round(float64(time.Since(started).Microseconds())/10.0) / 100.0
	return ScriptRunOutput{
		Result: ScriptPhaseResult{
			Phase:      phase,
			DurationMs: durMs,
			Changes:    changes,
			Logs:       logs,
			Error:      errMsg,
		},
		Mutations:    mutations,
		SecretValues: secretList,
	}
}
