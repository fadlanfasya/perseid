package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"golang.org/x/net/http2"
	"golang.org/x/net/http2/h2c"
)

func TestSequenceLoadBenchmarkRunner(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(2 * time.Millisecond)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"id":"item-1"}`))
	}))
	defer srv.Close()

	cols := []Collection{
		{
			ID:   "c-load",
			Name: "Load Col",
			Requests: []RequestDefinition{
				{ID: "r1", Name: "Step A", Method: "GET", URL: srv.URL + "/a", TimeoutMs: 5000},
				{ID: "r2", Name: "Step B", Method: "GET", URL: srv.URL + "/b", TimeoutMs: 5000},
			},
		},
	}
	seq := SequenceDefinition{
		ID:   "seq-load",
		Name: "Load Flow",
		Steps: []SequenceStep{
			{ID: "s1", RequestID: "r1", Extractions: []Extraction{}, Assertions: []Assertion{{ID: "a1", Source: "status", Operator: "equals", Expected: 200}}},
			{ID: "s2", RequestID: "r2", Extractions: []Extraction{}, Assertions: []Assertion{{ID: "a2", Source: "status", Operator: "equals", Expected: 200}}},
		},
	}
	rt := RuntimeEnvironment{Variables: map[string]string{}}

	progressCount := 0
	res := ExecuteSequenceLoadTest(context.Background(), SequenceLoadTestInput{
		RunID:       "load-1",
		SequenceID:  seq.ID,
		Concurrency: 4,
		Iterations:  12,
	}, seq, cols, rt, func(ev SequenceLoadProgressEvent) {
		progressCount++
	})

	if res.CompletedIterations != 12 || res.PassedIterations != 12 || res.FailedIterations != 0 {
		t.Fatalf("unexpected load iteration counts: %+v", res)
	}
	if res.TotalRequests != 24 || res.FailedRequests != 0 || res.ErrorRate != 0 {
		t.Fatalf("unexpected load request totals: %+v", res)
	}
	if res.RPS <= 0 || res.P50Ms < 0 || res.P95Ms < res.P50Ms || res.P99Ms < res.P95Ms {
		t.Fatalf("unexpected latency metrics: rps=%v p50=%v p95=%v p99=%v", res.RPS, res.P50Ms, res.P95Ms, res.P99Ms)
	}
	if len(res.Steps) != 2 || res.Steps[0].Count != 12 || res.Steps[1].Count != 12 {
		t.Fatalf("unexpected per-step metrics: %+v", res.Steps)
	}
	if len(res.Histogram) == 0 || progressCount == 0 {
		t.Fatalf("expected histogram and progress callbacks, hist=%d prog=%d", len(res.Histogram), progressCount)
	}
}

func TestBuiltInMockServer(t *testing.T) {
	col := Collection{
		ID:   "c-mock",
		Name: "Orders Mock",
		Requests: []RequestDefinition{
			{
				ID:     "req-order",
				Name:   "Get Order",
				Method: "GET",
				URL:    "{{baseUrl}}/api/orders/:id",
				Examples: []ResponseExample{
					{
						ID:      "ex-200",
						Name:    "200 OK",
						Status:  200,
						Headers: map[string]string{"Content-Type": "application/json"},
						Body:    `{"id":"ord_1","status":"paid"}`,
					},
					{
						ID:      "ex-404",
						Name:    "404 Not Found",
						Status:  404,
						Headers: map[string]string{"Content-Type": "application/json"},
						Body:    `{"error":"order missing"}`,
					},
				},
			},
			{
				ID:     "req-auto",
				Name:   "Create Auto",
				Method: "POST",
				URL:    "https://api.example.com/api/auto",
			},
		},
	}

	mgr := NewMockServerManager()
	defer func() { _ = mgr.Stop() }()

	st, err := mgr.Start(col, StartMockServerInput{
		CollectionID: col.ID,
		Port:         0, // ephemeral port
		EnableCORS:   true,
	}, nil)
	if err != nil {
		t.Fatalf("Start mock server failed: %v", err)
	}
	if !st.Running || st.BaseURL == "" || len(st.Routes) != 2 {
		t.Fatalf("unexpected mock status: %+v", st)
	}

	// 1. Default 200 example
	resp1, err := http.Get(st.BaseURL + "/api/orders/42")
	if err != nil {
		t.Fatalf("GET mock failed: %v", err)
	}
	body1, _ := io.ReadAll(resp1.Body)
	_ = resp1.Body.Close()
	if resp1.StatusCode != 200 || !strings.Contains(string(body1), `"status":"paid"`) || resp1.Header.Get("X-Perseid-Mock") != "example" {
		t.Fatalf("unexpected 200 mock response: status=%d body=%s", resp1.StatusCode, string(body1))
	}

	// 2. Status override via ?_mockStatus=404
	resp2, err := http.Get(st.BaseURL + "/api/orders/42?_mockStatus=404")
	if err != nil {
		t.Fatalf("GET mock 404 override failed: %v", err)
	}
	body2, _ := io.ReadAll(resp2.Body)
	_ = resp2.Body.Close()
	if resp2.StatusCode != 404 || !strings.Contains(string(body2), "order missing") {
		t.Fatalf("unexpected 404 override response: status=%d body=%s", resp2.StatusCode, string(body2))
	}

	// 3. Auto-generated response for request without saved examples
	resp3, err := http.Post(st.BaseURL+"/api/auto", "application/json", strings.NewReader("{}"))
	if err != nil {
		t.Fatalf("POST mock auto failed: %v", err)
	}
	body3, _ := io.ReadAll(resp3.Body)
	_ = resp3.Body.Close()
	if resp3.StatusCode != 200 || resp3.Header.Get("X-Perseid-Mock") != "generated" || !strings.Contains(string(body3), `"mock":true`) {
		t.Fatalf("unexpected auto mock response: status=%d body=%s", resp3.StatusCode, string(body3))
	}

	// 4. Unmatched route returns 404 + availableRoutes
	resp4, err := http.Get(st.BaseURL + "/api/nope")
	if err != nil {
		t.Fatalf("GET unmatched failed: %v", err)
	}
	body4, _ := io.ReadAll(resp4.Body)
	_ = resp4.Body.Close()
	if resp4.StatusCode != 404 || !strings.Contains(string(body4), "availableRoutes") {
		t.Fatalf("unexpected unmatched response: status=%d body=%s", resp4.StatusCode, string(body4))
	}

	after := mgr.Status()
	if len(after.RecentLogs) != 4 {
		t.Fatalf("expected 4 captured mock logs, got %d", len(after.RecentLogs))
	}
}

// Helper to build a minimal binary FileDescriptorProto for demo.Greeter/SayHello
func buildDemoFileDescriptorProto() []byte {
	// FieldDescriptorProto(name, number, label, type)
	makeField := func(name string, num int, fieldType uint64) []byte {
		var b []byte
		b = appendStringField(b, 1, name)
		b = appendTag(b, 3, wireVarint)
		b = appendVarint(b, uint64(num))
		b = appendTag(b, 4, wireVarint)
		b = appendVarint(b, 1) // OPTIONAL
		b = appendTag(b, 5, wireVarint)
		b = appendVarint(b, fieldType)
		return b
	}

	// message HelloRequest { string name = 1; int32 count = 2; }
	var reqMsg []byte
	reqMsg = appendStringField(reqMsg, 1, "HelloRequest")
	reqMsg = appendBytesField(reqMsg, 2, makeField("name", 1, 9))
	reqMsg = appendBytesField(reqMsg, 2, makeField("count", 2, 5))

	// message HelloReply { string message = 1; }
	var repMsg []byte
	repMsg = appendStringField(repMsg, 1, "HelloReply")
	repMsg = appendBytesField(repMsg, 2, makeField("message", 1, 9))

	// method SayHello
	var meth []byte
	meth = appendStringField(meth, 1, "SayHello")
	meth = appendStringField(meth, 2, ".demo.HelloRequest")
	meth = appendStringField(meth, 3, ".demo.HelloReply")

	// service Greeter
	var svc []byte
	svc = appendStringField(svc, 1, "Greeter")
	svc = appendBytesField(svc, 2, meth)

	// FileDescriptorProto
	var fd []byte
	fd = appendStringField(fd, 1, "greeter.proto")
	fd = appendStringField(fd, 2, "demo")
	fd = appendBytesField(fd, 4, reqMsg)
	fd = appendBytesField(fd, 4, repMsg)
	fd = appendBytesField(fd, 6, svc)
	return fd
}

func TestGrpcProtoReflectionAndInvoke(t *testing.T) {
	// 1. Test .proto text parsing + JSON <-> Protobuf dynamic round-trip
	protoSrc := `
syntax = "proto3";
package shop;

enum Status {
  PENDING = 0;
  PAID = 1;
}

message Item {
  string sku = 1;
  int32 qty = 2;
}

message OrderRequest {
  string id = 1;
  Status status = 2;
  bool express = 3;
  repeated Item items = 4;
  map<string, string> tags = 5;
}

service OrderService {
  rpc CreateOrder (OrderRequest) returns (OrderRequest);
}
`
	schema, err := ParseProtoSource(protoSrc)
	if err != nil {
		t.Fatalf("ParseProtoSource failed: %v", err)
	}
	wire, err := schema.EncodeJSONToProto("shop.OrderRequest", map[string]any{
		"id":      "ord-9",
		"status":  "PAID",
		"express": true,
		"items":   []any{map[string]any{"sku": "ABC", "qty": 2}},
		"tags":    map[string]any{"env": "prod"},
	})
	if err != nil {
		t.Fatalf("EncodeJSONToProto failed: %v", err)
	}
	decoded, err := schema.DecodeProtoToJSON("shop.OrderRequest", wire)
	if err != nil {
		t.Fatalf("DecodeProtoToJSON failed: %v", err)
	}
	if decoded["id"] != "ord-9" || decoded["status"] != "PAID" || decoded["express"] != true {
		t.Fatalf("unexpected decoded proto JSON: %+v", decoded)
	}

	// 2. Real HTTP/2 h2c gRPC server with Reflection v1 + unary SayHello RPC
	demoFD := buildDemoFileDescriptorProto()
	mux := http.NewServeMux()
	mux.HandleFunc("/grpc.reflection.v1.ServerReflection/ServerReflectionInfo", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		msgs, err := unframeGrpcMessages(body)
		if err != nil || len(msgs) == 0 {
			w.Header().Set("Grpc-Status", "3")
			return
		}
		// Inspect tag of first field in ServerReflectionRequest
		fNum, _, _, _ := consumeTag(msgs[0])
		var respWire []byte
		if fNum == 7 { // list_services
			svcEntry := appendStringField(nil, 1, "demo.Greeter")
			listResp := appendBytesField(nil, 1, svcEntry)
			respWire = appendBytesField(nil, 6, listResp)
		} else if fNum == 4 { // file_containing_symbol
			fdResp := appendBytesField(nil, 1, demoFD)
			respWire = appendBytesField(nil, 4, fdResp)
		}
		w.Header().Set("Content-Type", "application/grpc")
		w.Header().Set("Trailer", "Grpc-Status, Grpc-Message")
		_, _ = w.Write(frameGrpcMessage(respWire))
		w.Header().Set("Grpc-Status", "0")
	})
	mux.HandleFunc("/demo.Greeter/SayHello", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		msgs, _ := unframeGrpcMessages(body)
		demoSchema := newGrpcSchema()
		_ = DecodeFileDescriptorProto(demoFD, demoSchema)
		reqMap, _ := demoSchema.DecodeProtoToJSON("demo.HelloRequest", msgs[0])
		replyText := fmt.Sprintf("Hello %v x%v", reqMap["name"], reqMap["count"])
		replyWire, _ := demoSchema.EncodeJSONToProto("demo.HelloReply", map[string]any{"message": replyText})
		w.Header().Set("Content-Type", "application/grpc")
		w.Header().Set("Trailer", "Grpc-Status, Grpc-Message")
		_, _ = w.Write(frameGrpcMessage(replyWire))
		w.Header().Set("Grpc-Status", "0")
	})

	h2s := &http2.Server{}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen failed: %v", err)
	}
	srv := &http.Server{Handler: h2c.NewHandler(mux, h2s)}
	go func() { _ = srv.Serve(ln) }()
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	}()

	addr := ln.Addr().String()
	rt := RuntimeEnvironment{Variables: map[string]string{}}
	client := NewGrpcClientManager()

	refRes := client.Reflect(context.Background(), GrpcReflectInput{Address: addr, UseTLS: false}, rt)
	if !refRes.OK || len(refRes.Services) != 1 || refRes.Services[0].Name != "demo.Greeter" {
		t.Fatalf("gRPC reflection failed: %+v", refRes)
	}

	invRes := client.Invoke(context.Background(), GrpcInvokeInput{
		Address:     addr,
		UseTLS:      false,
		Service:     "demo.Greeter",
		Method:      "SayHello",
		PayloadJSON: `{"name":"Perseid","count":3}`,
	}, rt)
	if !invRes.OK || invRes.GrpcStatus != 0 {
		t.Fatalf("gRPC invoke failed: %+v", invRes)
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(invRes.ResponseJSON), &parsed); err != nil {
		t.Fatalf("failed to parse response JSON: %v", err)
	}
	if parsed["message"] != "Hello Perseid x3" {
		t.Fatalf("unexpected gRPC response message: %+v", parsed)
	}
}

func TestGitHubUpdateChecker(t *testing.T) {
	if compareSemver("0.1.0", "0.2.0") >= 0 {
		t.Fatalf("expected 0.1.0 < 0.2.0")
	}
	if compareSemver("0.2.0", "0.2.0") != 0 {
		t.Fatalf("expected 0.2.0 == 0.2.0")
	}
	if compareSemver("0.2.0-beta.1", "0.2.0") >= 0 {
		t.Fatalf("expected prerelease < stable")
	}
	if compareSemver("1.0.0", "0.9.9") <= 0 {
		t.Fatalf("expected 1.0.0 > 0.9.9")
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"tag_name":     "v0.2.0",
			"name":         "Perseid v0.2.0",
			"html_url":     "https://github.com/fadlanfasya/perseid/releases/tag/v0.2.0",
			"published_at": "2026-12-24T00:00:00Z",
			"body":         "- Added OAuth 2.0, Mock Server, and gRPC client.",
			"assets": []map[string]string{
				{"name": "Perseid-0.2.0-portable.exe", "browser_download_url": "https://example.com/portable.exe"},
				{"name": "Perseid Setup 0.2.0.exe", "browser_download_url": "https://example.com/setup.exe"},
				{"name": "Perseid-0.2.0-macos-universal.dmg", "browser_download_url": "https://example.com/perseid.dmg"},
				{"name": "Perseid-0.2.0-linux-x86_64.AppImage", "browser_download_url": "https://example.com/perseid.AppImage"},
			},
		})
	}))
	defer srv.Close()

	rt := RuntimeEnvironment{Variables: map[string]string{}}
	res := CheckGitHubLatestRelease(context.Background(), srv.URL, "0.1.0", rt)
	if !res.OK || !res.UpdateAvailable || res.LatestVersion != "0.2.0" {
		t.Fatalf("expected update available to 0.2.0, got %+v", res)
	}
	if res.DownloadURL != "https://example.com/setup.exe" {
		t.Fatalf("expected Windows Setup installer URL, got %q", res.DownloadURL)
	}

	upToDate := CheckGitHubLatestRelease(context.Background(), srv.URL, "0.2.0", rt)
	if !upToDate.OK || upToDate.UpdateAvailable {
		t.Fatalf("expected up-to-date when on 0.2.0, got %+v", upToDate)
	}
}
