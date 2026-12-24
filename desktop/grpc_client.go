package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/http2"
)

type GrpcClientManager struct {
	mu     sync.RWMutex
	schema *grpcSchema
}

func NewGrpcClientManager() *GrpcClientManager {
	return &GrpcClientManager{}
}

func frameGrpcMessage(payload []byte) []byte {
	frame := make([]byte, 5+len(payload))
	frame[0] = 0 // uncompressed
	binary.BigEndian.PutUint32(frame[1:5], uint32(len(payload)))
	copy(frame[5:], payload)
	return frame
}

func unframeGrpcMessages(raw []byte) ([][]byte, error) {
	var msgs [][]byte
	pos := 0
	for pos < len(raw) {
		if pos+5 > len(raw) {
			return msgs, errors.New("truncated gRPC frame header")
		}
		compressed := raw[pos]
		if compressed != 0 {
			return msgs, errors.New("compressed gRPC responses are not supported yet")
		}
		ln := int(binary.BigEndian.Uint32(raw[pos+1 : pos+5]))
		pos += 5
		if pos+ln > len(raw) {
			return msgs, errors.New("truncated gRPC frame payload")
		}
		msg := make([]byte, ln)
		copy(msg, raw[pos:pos+ln])
		msgs = append(msgs, msg)
		pos += ln
	}
	return msgs, nil
}

func grpcStatusText(code int) string {
	names := map[int]string{
		0:  "OK",
		1:  "CANCELLED",
		2:  "UNKNOWN",
		3:  "INVALID_ARGUMENT",
		4:  "DEADLINE_EXCEEDED",
		5:  "NOT_FOUND",
		6:  "ALREADY_EXISTS",
		7:  "PERMISSION_DENIED",
		8:  "RESOURCE_EXHAUSTED",
		9:  "FAILED_PRECONDITION",
		10: "ABORTED",
		11: "OUT_OF_RANGE",
		12: "UNIMPLEMENTED",
		13: "INTERNAL",
		14: "UNAVAILABLE",
		15: "DATA_LOSS",
		16: "UNAUTHENTICATED",
	}
	if name, ok := names[code]; ok {
		return name
	}
	return fmt.Sprintf("CODE_%d", code)
}

func normalizeGrpcTarget(address string, useTLS bool) (string, error) {
	trimmed := strings.TrimSpace(address)
	if trimmed == "" {
		return "", errors.New("gRPC target address is required (e.g. 127.0.0.1:50051)")
	}
	scheme := "http"
	if useTLS {
		scheme = "https"
	}
	if strings.HasPrefix(strings.ToLower(trimmed), "https://") {
		scheme = "https"
		trimmed = trimmed[len("https://"):]
	} else if strings.HasPrefix(strings.ToLower(trimmed), "http://") {
		scheme = "http"
		trimmed = trimmed[len("http://"):]
	} else if strings.HasPrefix(strings.ToLower(trimmed), "grpcs://") {
		scheme = "https"
		trimmed = trimmed[len("grpcs://"):]
	} else if strings.HasPrefix(strings.ToLower(trimmed), "grpc://") {
		scheme = "http"
		trimmed = trimmed[len("grpc://"):]
	}
	trimmed = strings.TrimRight(trimmed, "/")
	if strings.Contains(trimmed, "/") {
		trimmed = strings.SplitN(trimmed, "/", 2)[0]
	}
	return scheme + "://" + trimmed, nil
}

func buildGrpcHTTPClient(useTLS, allowInsecure bool, timeout time.Duration) *http.Client {
	if useTLS {
		tr := &http2.Transport{
			TLSClientConfig: &tls.Config{
				InsecureSkipVerify: allowInsecure,
				NextProtos:         []string{"h2"},
			},
		}
		return &http.Client{Transport: tr, Timeout: timeout}
	}
	tr := &http2.Transport{
		AllowHTTP: true,
		DialTLSContext: func(ctx context.Context, network, addr string, _ *tls.Config) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, network, addr)
		},
	}
	return &http.Client{Transport: tr, Timeout: timeout}
}

type rawGrpcCallResult struct {
	Messages [][]byte
	Status   int
	Message  string
	Headers  map[string]string
	Trailers map[string]string
}

func doRawGrpcCall(
	ctx context.Context,
	baseURL string,
	useTLS bool,
	allowInsecure bool,
	fullMethodPath string,
	framedBody []byte,
	metadata map[string]string,
	timeout time.Duration,
) (*rawGrpcCallResult, error) {
	if !strings.HasPrefix(fullMethodPath, "/") {
		fullMethodPath = "/" + fullMethodPath
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+fullMethodPath, bytes.NewReader(framedBody))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/grpc")
	req.Header.Set("TE", "trailers")
	req.Header.Set("User-Agent", "perseid-grpc/0.1")
	for k, v := range metadata {
		if strings.TrimSpace(k) != "" {
			req.Header.Add(strings.TrimSpace(k), v)
		}
	}

	client := buildGrpcHTTPClient(useTLS, allowInsecure, timeout)
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	bodyBytes, err := io.ReadAll(io.LimitReader(resp.Body, 10*1024*1024))
	if err != nil {
		return nil, err
	}

	headers := map[string]string{}
	for k, vals := range resp.Header {
		headers[k] = strings.Join(vals, ", ")
	}
	trailers := map[string]string{}
	for k, vals := range resp.Trailer {
		trailers[k] = strings.Join(vals, ", ")
	}

	grpcStatusStr := resp.Trailer.Get("Grpc-Status")
	if grpcStatusStr == "" {
		grpcStatusStr = resp.Header.Get("Grpc-Status")
	}
	grpcMsg := resp.Trailer.Get("Grpc-Message")
	if grpcMsg == "" {
		grpcMsg = resp.Header.Get("Grpc-Message")
	}
	if decoded, err := url.PathUnescape(grpcMsg); err == nil {
		grpcMsg = decoded
	}

	statusCode := 0
	if grpcStatusStr != "" {
		if parsed, err := strconv.Atoi(strings.TrimSpace(grpcStatusStr)); err == nil {
			statusCode = parsed
		}
	} else if resp.StatusCode >= 400 {
		statusCode = 2 // UNKNOWN
		if grpcMsg == "" {
			grpcMsg = fmt.Sprintf("HTTP %d", resp.StatusCode)
		}
	}

	var msgs [][]byte
	if len(bodyBytes) > 0 {
		msgs, err = unframeGrpcMessages(bodyBytes)
		if err != nil {
			return &rawGrpcCallResult{
				Status:   statusCode,
				Message:  grpcMsg,
				Headers:  headers,
				Trailers: trailers,
			}, err
		}
	}

	return &rawGrpcCallResult{
		Messages: msgs,
		Status:   statusCode,
		Message:  grpcMsg,
		Headers:  headers,
		Trailers: trailers,
	}, nil
}

// Encode reflection request payloads:
// ServerReflectionRequest: field 4 = file_containing_symbol (string), field 7 = list_services (string)
func encodeReflectionListServicesReq() []byte {
	return frameGrpcMessage(appendStringField(nil, 7, ""))
}

func encodeReflectionFileForSymbolReq(symbol string) []byte {
	return frameGrpcMessage(appendStringField(nil, 4, symbol))
}

func decodeReflectionServices(respWire []byte) []string {
	var services []string
	pos := 0
	for pos < len(respWire) {
		fNum, wType, n, err := consumeTag(respWire[pos:])
		if err != nil {
			break
		}
		pos += n
		if fNum == 6 && wType == wireBytes { // list_services_response
			listBuf, ln, err := consumeBytes(respWire[pos:])
			if err != nil {
				break
			}
			pos += ln
			p := 0
			for p < len(listBuf) {
				sfNum, swType, sn, err := consumeTag(listBuf[p:])
				if err != nil {
					break
				}
				p += sn
				if sfNum == 1 && swType == wireBytes { // ServiceResponse
					svcBuf, sln, err := consumeBytes(listBuf[p:])
					if err != nil {
						break
					}
					p += sln
					q := 0
					for q < len(svcBuf) {
						nfNum, nwType, nn, err := consumeTag(svcBuf[q:])
						if err != nil {
							break
						}
						q += nn
						if nfNum == 1 && nwType == wireBytes {
							nameBytes, nln, err := consumeBytes(svcBuf[q:])
							if err == nil {
								services = append(services, string(nameBytes))
							}
							q += nln
						} else {
							skip, err := skipWireField(svcBuf[q:], nwType)
							if err != nil {
								break
							}
							q += skip
						}
					}
				} else {
					skip, err := skipWireField(listBuf[p:], swType)
					if err != nil {
						break
					}
					p += skip
				}
			}
		} else {
			skip, err := skipWireField(respWire[pos:], wType)
			if err != nil {
				break
			}
			pos += skip
		}
	}
	return services
}

func decodeReflectionFileDescriptors(respWire []byte) [][]byte {
	var files [][]byte
	pos := 0
	for pos < len(respWire) {
		fNum, wType, n, err := consumeTag(respWire[pos:])
		if err != nil {
			break
		}
		pos += n
		if fNum == 4 && wType == wireBytes { // file_descriptor_response
			fdResp, ln, err := consumeBytes(respWire[pos:])
			if err != nil {
				break
			}
			pos += ln
			p := 0
			for p < len(fdResp) {
				ffNum, fwType, fn, err := consumeTag(fdResp[p:])
				if err != nil {
					break
				}
				p += fn
				if ffNum == 1 && fwType == wireBytes { // file_descriptor_proto
					fdBytes, fln, err := consumeBytes(fdResp[p:])
					if err == nil {
						files = append(files, fdBytes)
					}
					p += fln
				} else {
					skip, err := skipWireField(fdResp[p:], fwType)
					if err != nil {
						break
					}
					p += skip
				}
			}
		} else {
			skip, err := skipWireField(respWire[pos:], wType)
			if err != nil {
				break
			}
			pos += skip
		}
	}
	return files
}

func (g *GrpcClientManager) LoadProto(in GrpcLoadProtoInput) GrpcSchemaResult {
	schema, err := ParseProtoSource(in.Content)
	if err != nil {
		return GrpcSchemaResult{OK: false, Services: []GrpcServiceSummary{}, Error: err.Error()}
	}
	g.mu.Lock()
	g.schema = schema
	g.mu.Unlock()
	return GrpcSchemaResult{
		OK:       true,
		Source:   "proto",
		Services: schema.toServiceSummaries(),
	}
}

func (g *GrpcClientManager) Reflect(ctx context.Context, in GrpcReflectInput, rt RuntimeEnvironment) GrpcSchemaResult {
	addr, err := interpolateVariables(in.Address, rt.Variables)
	if err != nil {
		return GrpcSchemaResult{OK: false, Services: []GrpcServiceSummary{}, Error: err.Error()}
	}
	baseURL, err := normalizeGrpcTarget(addr, in.UseTLS)
	if err != nil {
		return GrpcSchemaResult{OK: false, Services: []GrpcServiceSummary{}, Error: err.Error()}
	}
	useTLS := strings.HasPrefix(baseURL, "https://")
	md := map[string]string{}
	for k, v := range in.Metadata {
		iv, err := interpolateVariables(v, rt.Variables)
		if err != nil {
			return GrpcSchemaResult{OK: false, Services: []GrpcServiceSummary{}, Error: err.Error()}
		}
		md[k] = iv
	}

	endpoints := []string{
		"/grpc.reflection.v1.ServerReflection/ServerReflectionInfo",
		"/grpc.reflection.v1alpha.ServerReflection/ServerReflectionInfo",
	}

	var activeEndpoint string
	var listRes *rawGrpcCallResult
	var lastErr error
	for _, ep := range endpoints {
		res, callErr := doRawGrpcCall(ctx, baseURL, useTLS, in.AllowInsecureTLS || rt.AllowInsecureTls, ep, encodeReflectionListServicesReq(), md, 15*time.Second)
		if callErr != nil {
			lastErr = callErr
			continue
		}
		if res.Status == 12 { // UNIMPLEMENTED -> try v1alpha
			lastErr = fmt.Errorf("reflection endpoint %s unimplemented", ep)
			continue
		}
		if res.Status != 0 {
			lastErr = fmt.Errorf("gRPC reflection failed (%s): %s", grpcStatusText(res.Status), res.Message)
			continue
		}
		activeEndpoint = ep
		listRes = res
		break
	}
	if listRes == nil {
		errMsg := "Unable to query gRPC Server Reflection."
		if lastErr != nil {
			errMsg = lastErr.Error()
		}
		return GrpcSchemaResult{OK: false, Services: []GrpcServiceSummary{}, Error: RedactSecrets(errMsg, rt.SecretValues)}
	}

	var svcNames []string
	for _, msg := range listRes.Messages {
		svcNames = append(svcNames, decodeReflectionServices(msg)...)
	}

	schema := newGrpcSchema()
	for _, svcName := range svcNames {
		if strings.HasPrefix(svcName, "grpc.reflection.") {
			continue
		}
		fdRes, fdErr := doRawGrpcCall(ctx, baseURL, useTLS, in.AllowInsecureTLS || rt.AllowInsecureTls, activeEndpoint, encodeReflectionFileForSymbolReq(svcName), md, 15*time.Second)
		if fdErr != nil || fdRes.Status != 0 {
			continue
		}
		for _, msg := range fdRes.Messages {
			for _, fdBytes := range decodeReflectionFileDescriptors(msg) {
				_ = DecodeFileDescriptorProto(fdBytes, schema)
			}
		}
	}

	if len(schema.Services) == 0 {
		return GrpcSchemaResult{
			OK:       false,
			Source:   "reflection",
			Services: []GrpcServiceSummary{},
			Error:    "Server Reflection responded, but no user services were discovered.",
		}
	}

	g.mu.Lock()
	g.schema = schema
	g.mu.Unlock()

	return GrpcSchemaResult{
		OK:       true,
		Source:   "reflection",
		Services: schema.toServiceSummaries(),
	}
}

func (g *GrpcClientManager) Invoke(ctx context.Context, in GrpcInvokeInput, rt RuntimeEnvironment) GrpcInvokeResult {
	started := time.Now()
	fail := func(msg string) GrpcInvokeResult {
		return GrpcInvokeResult{
			OK:               false,
			GrpcStatus:       2,
			GrpcStatusText:   "UNKNOWN",
			DurationMs:       time.Since(started).Milliseconds(),
			ResponseHeaders:  map[string]string{},
			ResponseTrailers: map[string]string{},
			Error:            RedactSecrets(msg, rt.SecretValues),
		}
	}

	addr, err := interpolateVariables(in.Address, rt.Variables)
	if err != nil {
		return fail(err.Error())
	}
	baseURL, err := normalizeGrpcTarget(addr, in.UseTLS)
	if err != nil {
		return fail(err.Error())
	}
	useTLS := strings.HasPrefix(baseURL, "https://")

	md := map[string]string{}
	for k, v := range in.Metadata {
		if strings.TrimSpace(k) == "" {
			continue
		}
		iv, err := interpolateVariables(v, rt.Variables)
		if err != nil {
			return fail(err.Error())
		}
		md[k] = iv
	}

	resolvedPayload, err := interpolateVariables(in.PayloadJSON, rt.Variables)
	if err != nil {
		return fail(err.Error())
	}

	payloadMap := map[string]any{}
	if strings.TrimSpace(resolvedPayload) != "" {
		if err := json.Unmarshal([]byte(resolvedPayload), &payloadMap); err != nil {
			return fail("Invalid request JSON payload: " + err.Error())
		}
	}

	g.mu.RLock()
	schema := g.schema
	g.mu.RUnlock()
	if schema == nil {
		return fail("Load a .proto file or run Server Reflection before invoking a gRPC method.")
	}

	svc, method := schema.findMethod(in.Service, in.Method)
	if svc == nil || method == nil {
		return fail(fmt.Sprintf("gRPC method %s/%s was not found in the loaded schema.", in.Service, in.Method))
	}

	wireReq, err := schema.EncodeJSONToProto(method.InputType, payloadMap)
	if err != nil {
		return fail("Failed to encode protobuf request: " + err.Error())
	}

	timeout := 30 * time.Second
	if in.TimeoutMs > 0 {
		timeout = time.Duration(in.TimeoutMs) * time.Millisecond
	}

	fullPath := "/" + svc.FullName + "/" + method.Name
	rawRes, err := doRawGrpcCall(ctx, baseURL, useTLS, in.AllowInsecureTLS || rt.AllowInsecureTls, fullPath, frameGrpcMessage(wireReq), md, timeout)
	if err != nil {
		return fail("gRPC call failed: " + err.Error())
	}

	sizeBytes := 0
	var decodedPayloads []any
	for _, msgBytes := range rawRes.Messages {
		sizeBytes += len(msgBytes)
		decoded, decErr := schema.DecodeProtoToJSON(method.OutputType, msgBytes)
		if decErr != nil {
			decodedPayloads = append(decodedPayloads, map[string]any{"_decodeError": decErr.Error()})
		} else {
			decodedPayloads = append(decodedPayloads, decoded)
		}
	}

	var respJSONStr string
	if len(decodedPayloads) == 1 {
		b, _ := json.MarshalIndent(decodedPayloads[0], "", "  ")
		respJSONStr = string(b)
	} else if len(decodedPayloads) > 1 {
		b, _ := json.MarshalIndent(decodedPayloads, "", "  ")
		respJSONStr = string(b)
	} else {
		respJSONStr = "{}"
	}

	return GrpcInvokeResult{
		OK:               rawRes.Status == 0,
		GrpcStatus:       rawRes.Status,
		GrpcStatusText:   grpcStatusText(rawRes.Status),
		GrpcMessage:      RedactSecrets(rawRes.Message, rt.SecretValues),
		DurationMs:       time.Since(started).Milliseconds(),
		SizeBytes:        sizeBytes,
		ResponseJSON:     RedactSecrets(respJSONStr, rt.SecretValues),
		ResponseHeaders:  rawRes.Headers,
		ResponseTrailers: rawRes.Trailers,
		Error:            func() string {
			if rawRes.Status != 0 {
				return RedactSecrets(fmt.Sprintf("%s: %s", grpcStatusText(rawRes.Status), rawRes.Message), rt.SecretValues)
			}
			return ""
		}(),
	}
}
