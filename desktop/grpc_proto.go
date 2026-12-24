package main

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// Pure-Go Protobuf schema model, .proto parser, FileDescriptorProto decoder,
// and dynamic JSON <-> Protobuf binary wire codec (zero external deps).

type grpcFieldDef struct {
	Name       string
	JSONName   string
	Number     int
	Type       string // scalar name ("string","int32","int64","uint32","uint64","sint32","sint64","bool","float","double","fixed32","fixed64","sfixed32","sfixed64","bytes") or message/enum type name
	Repeated   bool
	IsMap      bool
	MapKeyType string
	MapValType string
}

type grpcMessageDef struct {
	FullName string
	Fields   []grpcFieldDef
	ByNumber map[int]grpcFieldDef
	ByName   map[string]grpcFieldDef
}

type grpcEnumDef struct {
	FullName string
	ByName   map[string]int32
	ByNumber map[int32]string
}

type grpcMethodDef struct {
	Name            string
	InputType       string
	OutputType      string
	ClientStreaming bool
	ServerStreaming bool
}

type grpcServiceDef struct {
	FullName string
	Methods  []grpcMethodDef
}

type grpcSchema struct {
	Messages map[string]*grpcMessageDef
	Enums    map[string]*grpcEnumDef
	Services []*grpcServiceDef
}

func newGrpcSchema() *grpcSchema {
	return &grpcSchema{
		Messages: map[string]*grpcMessageDef{},
		Enums:    map[string]*grpcEnumDef{},
		Services: []*grpcServiceDef{},
	}
}

func normalizeProtoTypeName(name string) string {
	return strings.TrimPrefix(strings.TrimSpace(name), ".")
}

func toCamelCase(s string) string {
	parts := strings.Split(s, "_")
	if len(parts) <= 1 {
		return s
	}
	var b strings.Builder
	for i, p := range parts {
		if p == "" {
			continue
		}
		if i == 0 {
			b.WriteString(p)
		} else {
			b.WriteString(strings.ToUpper(p[:1]) + p[1:])
		}
	}
	return b.String()
}

func isScalarProtoType(t string) bool {
	switch t {
	case "double", "float", "int64", "uint64", "int32", "fixed64", "fixed32",
		"bool", "string", "bytes", "uint32", "sfixed32", "sfixed64", "sint32", "sint64":
		return true
	default:
		return false
	}
}

func (s *grpcSchema) addMessage(msg *grpcMessageDef) {
	msg.ByNumber = make(map[int]grpcFieldDef, len(msg.Fields))
	msg.ByName = make(map[string]grpcFieldDef, len(msg.Fields)*2)
	for _, f := range msg.Fields {
		if f.JSONName == "" {
			f.JSONName = toCamelCase(f.Name)
		}
		msg.ByNumber[f.Number] = f
		msg.ByName[f.Name] = f
		msg.ByName[f.JSONName] = f
	}
	s.Messages[msg.FullName] = msg
}

func (s *grpcSchema) resolveMessage(typeName string) *grpcMessageDef {
	clean := normalizeProtoTypeName(typeName)
	if m, ok := s.Messages[clean]; ok {
		return m
	}
	suffix := "." + clean
	for k, m := range s.Messages {
		if k == clean || strings.HasSuffix(k, suffix) {
			return m
		}
	}
	return nil
}

func (s *grpcSchema) resolveEnum(typeName string) *grpcEnumDef {
	clean := normalizeProtoTypeName(typeName)
	if e, ok := s.Enums[clean]; ok {
		return e
	}
	suffix := "." + clean
	for k, e := range s.Enums {
		if k == clean || strings.HasSuffix(k, suffix) {
			return e
		}
	}
	return nil
}

func (s *grpcSchema) findMethod(serviceName, methodName string) (*grpcServiceDef, *grpcMethodDef) {
	cleanSvc := normalizeProtoTypeName(serviceName)
	for _, svc := range s.Services {
		if svc.FullName == cleanSvc || strings.HasSuffix(svc.FullName, "."+cleanSvc) {
			for i := range svc.Methods {
				if svc.Methods[i].Name == methodName {
					return svc, &svc.Methods[i]
				}
			}
		}
	}
	return nil, nil
}

func (s *grpcSchema) toServiceSummaries() []GrpcServiceSummary {
	out := make([]GrpcServiceSummary, 0, len(s.Services))
	for _, svc := range s.Services {
		methods := make([]GrpcMethodSummary, 0, len(svc.Methods))
		for _, m := range svc.Methods {
			sample := s.BuildSampleJSON(m.InputType, 0)
			sampleBytes, _ := json.MarshalIndent(sample, "", "  ")
			methods = append(methods, GrpcMethodSummary{
				Service:         svc.FullName,
				Method:          m.Name,
				FullName:        "/" + svc.FullName + "/" + m.Name,
				InputType:       m.InputType,
				OutputType:      m.OutputType,
				ClientStreaming: m.ClientStreaming,
				ServerStreaming: m.ServerStreaming,
				SampleRequest:   string(sampleBytes),
			})
		}
		out = append(out, GrpcServiceSummary{
			Name:    svc.FullName,
			Methods: methods,
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func (s *grpcSchema) BuildSampleJSON(typeName string, depth int) map[string]any {
	res := map[string]any{}
	if depth > 4 {
		return res
	}
	msg := s.resolveMessage(typeName)
	if msg == nil {
		return res
	}
	for _, f := range msg.Fields {
		key := f.JSONName
		if key == "" {
			key = f.Name
		}
		if f.IsMap {
			res[key] = map[string]any{"key": s.sampleFieldValue(f.MapValType, depth+1)}
			continue
		}
		val := s.sampleFieldValue(f.Type, depth+1)
		if f.Repeated {
			res[key] = []any{val}
		} else {
			res[key] = val
		}
	}
	return res
}

func (s *grpcSchema) sampleFieldValue(fieldType string, depth int) any {
	switch fieldType {
	case "string":
		return ""
	case "bool":
		return false
	case "bytes":
		return ""
	case "float", "double":
		return 0.0
	case "int32", "int64", "uint32", "uint64", "sint32", "sint64", "fixed32", "fixed64", "sfixed32", "sfixed64":
		return 0
	default:
		if en := s.resolveEnum(fieldType); en != nil {
			if name, ok := en.ByNumber[0]; ok {
				return name
			}
			for name := range en.ByName {
				return name
			}
			return 0
		}
		if depth <= 4 && s.resolveMessage(fieldType) != nil {
			return s.BuildSampleJSON(fieldType, depth)
		}
		return map[string]any{}
	}
}

// ============================================================================
// .proto text parser
// ============================================================================

var (
	protoBlockCommentRx = regexp.MustCompile(`(?s)/\*.*?\*/`)
	protoLineCommentRx  = regexp.MustCompile(`//[^\n]*`)
	protoPackageRx      = regexp.MustCompile(`\bpackage\s+([A-Za-z0-9_.]+)\s*;`)
	protoRPCRx          = regexp.MustCompile(`^rpc\s+([A-Za-z0-9_]+)\s*\(\s*(stream\s+)?([A-Za-z0-9_.]+)\s*\)\s*returns\s*\(\s*(stream\s+)?([A-Za-z0-9_.]+)\s*\)`)
	protoMapFieldRx     = regexp.MustCompile(`^map\s*<\s*([A-Za-z0-9_]+)\s*,\s*([A-Za-z0-9_.]+)\s*>\s+([A-Za-z0-9_]+)\s*=\s*(\d+)`)
	protoNormalFieldRx  = regexp.MustCompile(`^(?:(repeated|optional|required)\s+)?([A-Za-z0-9_.]+)\s+([A-Za-z0-9_]+)\s*=\s*(\d+)`)
	protoEnumValRx      = regexp.MustCompile(`^([A-Za-z0-9_]+)\s*=\s*(-?\d+)`)
)

func stripProtoComments(src string) string {
	noBlock := protoBlockCommentRx.ReplaceAllString(src, "")
	return protoLineCommentRx.ReplaceAllString(noBlock, "")
}

func findMatchingBrace(src string, openIdx int) int {
	depth := 0
	for i := openIdx; i < len(src); i++ {
		if src[i] == '{' {
			depth++
		} else if src[i] == '}' {
			depth--
			if depth == 0 {
				return i
			}
		}
	}
	return -1
}

func qualifyName(prefix, name string) string {
	clean := normalizeProtoTypeName(name)
	if prefix == "" || strings.Contains(clean, ".") {
		return clean
	}
	return prefix + "." + clean
}

func ParseProtoSource(content string) (*grpcSchema, error) {
	cleaned := stripProtoComments(content)
	if strings.TrimSpace(cleaned) == "" {
		return nil, errors.New("proto content is empty")
	}

	schema := newGrpcSchema()
	pkg := ""
	if m := protoPackageRx.FindStringSubmatch(cleaned); len(m) > 1 {
		pkg = strings.TrimSpace(m[1])
	}

	var parseBlock func(body string, scope string)
	parseBlock = func(body string, scope string) {
		i := 0
		n := len(body)
		for i < n {
			// Skip whitespace and stray semicolons
			for i < n && (body[i] == ' ' || body[i] == '\t' || body[i] == '\r' || body[i] == '\n' || body[i] == ';') {
				i++
			}
			if i >= n {
				break
			}
			rest := body[i:]
			if strings.HasPrefix(rest, "service ") || strings.HasPrefix(rest, "service\t") {
				openIdx := strings.IndexByte(rest, '{')
				if openIdx < 0 {
					break
				}
				header := strings.TrimSpace(rest[len("service"):openIdx])
				closeIdx := findMatchingBrace(rest, openIdx)
				if closeIdx < 0 {
					break
				}
				svcBody := rest[openIdx+1 : closeIdx]
				svc := &grpcServiceDef{FullName: qualifyName(pkg, header)}
				parseServiceBody(svcBody, pkg, svc)
				schema.Services = append(schema.Services, svc)
				i += closeIdx + 1
				continue
			}
			if strings.HasPrefix(rest, "message ") || strings.HasPrefix(rest, "message\t") {
				openIdx := strings.IndexByte(rest, '{')
				if openIdx < 0 {
					break
				}
				msgName := strings.TrimSpace(rest[len("message"):openIdx])
				closeIdx := findMatchingBrace(rest, openIdx)
				if closeIdx < 0 {
					break
				}
				fullName := qualifyName(scope, msgName)
				msgBody := rest[openIdx+1 : closeIdx]
				parseMessageBody(msgBody, fullName, pkg, schema)
				i += closeIdx + 1
				continue
			}
			if strings.HasPrefix(rest, "enum ") || strings.HasPrefix(rest, "enum\t") {
				openIdx := strings.IndexByte(rest, '{')
				if openIdx < 0 {
					break
				}
				enumName := strings.TrimSpace(rest[len("enum"):openIdx])
				closeIdx := findMatchingBrace(rest, openIdx)
				if closeIdx < 0 {
					break
				}
				fullName := qualifyName(scope, enumName)
				enumBody := rest[openIdx+1 : closeIdx]
				parseEnumBody(enumBody, fullName, schema)
				i += closeIdx + 1
				continue
			}
			// Skip statement up to next ';' or '{...}'
			semi := strings.IndexByte(rest, ';')
			brace := strings.IndexByte(rest, '{')
			if brace >= 0 && (semi < 0 || brace < semi) {
				closeIdx := findMatchingBrace(rest, brace)
				if closeIdx < 0 {
					break
				}
				i += closeIdx + 1
			} else if semi >= 0 {
				i += semi + 1
			} else {
				break
			}
		}
	}

	parseBlock(cleaned, pkg)

	if len(schema.Services) == 0 && len(schema.Messages) == 0 {
		return nil, errors.New("no services or messages found in .proto file")
	}
	return schema, nil
}

func parseServiceBody(body, pkg string, svc *grpcServiceDef) {
	i := 0
	n := len(body)
	for i < n {
		for i < n && (body[i] == ' ' || body[i] == '\t' || body[i] == '\r' || body[i] == '\n' || body[i] == ';') {
			i++
		}
		if i >= n {
			break
		}
		rest := body[i:]
		semi := strings.IndexByte(rest, ';')
		brace := strings.IndexByte(rest, '{')
		endIdx := len(rest)
		stmt := rest
		if brace >= 0 && (semi < 0 || brace < semi) {
			stmt = strings.TrimSpace(rest[:brace])
			closeIdx := findMatchingBrace(rest, brace)
			if closeIdx >= 0 {
				endIdx = closeIdx + 1
			}
		} else if semi >= 0 {
			stmt = strings.TrimSpace(rest[:semi])
			endIdx = semi + 1
		}
		if m := protoRPCRx.FindStringSubmatch(stmt); len(m) == 6 {
			svc.Methods = append(svc.Methods, grpcMethodDef{
				Name:            m[1],
				ClientStreaming: strings.TrimSpace(m[2]) != "",
				InputType:       qualifyName(pkg, m[3]),
				ServerStreaming: strings.TrimSpace(m[4]) != "",
				OutputType:      qualifyName(pkg, m[5]),
			})
		}
		i += endIdx
	}
}

func parseEnumBody(body, fullName string, schema *grpcSchema) {
	en := &grpcEnumDef{
		FullName: fullName,
		ByName:   map[string]int32{},
		ByNumber: map[int32]string{},
	}
	for _, rawStmt := range strings.Split(body, ";") {
		stmt := strings.TrimSpace(rawStmt)
		if stmt == "" || strings.HasPrefix(stmt, "option ") || strings.HasPrefix(stmt, "reserved ") {
			continue
		}
		if m := protoEnumValRx.FindStringSubmatch(stmt); len(m) == 3 {
			num, err := strconv.Atoi(m[2])
			if err == nil {
				en.ByName[m[1]] = int32(num)
				en.ByNumber[int32(num)] = m[1]
			}
		}
	}
	schema.Enums[fullName] = en
}

func parseMessageBody(body, fullName, pkg string, schema *grpcSchema) {
	msg := &grpcMessageDef{FullName: fullName}
	i := 0
	n := len(body)
	for i < n {
		for i < n && (body[i] == ' ' || body[i] == '\t' || body[i] == '\r' || body[i] == '\n' || body[i] == ';') {
			i++
		}
		if i >= n {
			break
		}
		rest := body[i:]
		if strings.HasPrefix(rest, "message ") || strings.HasPrefix(rest, "message\t") {
			openIdx := strings.IndexByte(rest, '{')
			if openIdx < 0 {
				break
			}
			subName := strings.TrimSpace(rest[len("message"):openIdx])
			closeIdx := findMatchingBrace(rest, openIdx)
			if closeIdx < 0 {
				break
			}
			parseMessageBody(rest[openIdx+1:closeIdx], fullName+"."+subName, pkg, schema)
			i += closeIdx + 1
			continue
		}
		if strings.HasPrefix(rest, "enum ") || strings.HasPrefix(rest, "enum\t") {
			openIdx := strings.IndexByte(rest, '{')
			if openIdx < 0 {
				break
			}
			subName := strings.TrimSpace(rest[len("enum"):openIdx])
			closeIdx := findMatchingBrace(rest, openIdx)
			if closeIdx < 0 {
				break
			}
			parseEnumBody(rest[openIdx+1:closeIdx], fullName+"."+subName, schema)
			i += closeIdx + 1
			continue
		}
		if strings.HasPrefix(rest, "oneof ") || strings.HasPrefix(rest, "oneof\t") {
			openIdx := strings.IndexByte(rest, '{')
			if openIdx < 0 {
				break
			}
			closeIdx := findMatchingBrace(rest, openIdx)
			if closeIdx < 0 {
				break
			}
			parseMessageFields(rest[openIdx+1:closeIdx], pkg, msg)
			i += closeIdx + 1
			continue
		}

		semi := strings.IndexByte(rest, ';')
		if semi < 0 {
			break
		}
		stmt := strings.TrimSpace(rest[:semi])
		i += semi + 1
		parseSingleFieldStmt(stmt, pkg, msg)
	}
	schema.addMessage(msg)
}

func parseMessageFields(body, pkg string, msg *grpcMessageDef) {
	for _, raw := range strings.Split(body, ";") {
		parseSingleFieldStmt(strings.TrimSpace(raw), pkg, msg)
	}
}

func parseSingleFieldStmt(stmt, pkg string, msg *grpcMessageDef) {
	if stmt == "" || strings.HasPrefix(stmt, "option ") || strings.HasPrefix(stmt, "reserved ") || strings.HasPrefix(stmt, "extensions ") {
		return
	}
	if m := protoMapFieldRx.FindStringSubmatch(stmt); len(m) == 5 {
		num, err := strconv.Atoi(m[4])
		if err != nil {
			return
		}
		valType := m[2]
		if !isScalarProtoType(valType) {
			valType = qualifyName(pkg, valType)
		}
		msg.Fields = append(msg.Fields, grpcFieldDef{
			Name:       m[3],
			JSONName:   toCamelCase(m[3]),
			Number:     num,
			IsMap:      true,
			MapKeyType: m[1],
			MapValType: valType,
		})
		return
	}
	if m := protoNormalFieldRx.FindStringSubmatch(stmt); len(m) == 5 {
		num, err := strconv.Atoi(m[4])
		if err != nil {
			return
		}
		fType := m[2]
		if !isScalarProtoType(fType) {
			fType = qualifyName(pkg, fType)
		}
		msg.Fields = append(msg.Fields, grpcFieldDef{
			Name:     m[3],
			JSONName: toCamelCase(m[3]),
			Number:   num,
			Type:     fType,
			Repeated: m[1] == "repeated",
		})
	}
}

// ============================================================================
// Protobuf Binary Wire Primitives
// ============================================================================

const (
	wireVarint  = 0
	wireFixed64 = 1
	wireBytes   = 2
	wireFixed32 = 5
)

func appendVarint(b []byte, v uint64) []byte {
	for v >= 0x80 {
		b = append(b, byte(v)|0x80)
		v >>= 7
	}
	return append(b, byte(v))
}

func consumeVarint(b []byte) (uint64, int, error) {
	var v uint64
	for i := 0; i < len(b) && i < 10; i++ {
		c := b[i]
		v |= uint64(c&0x7f) << (7 * i)
		if c < 0x80 {
			return v, i + 1, nil
		}
	}
	return 0, 0, errors.New("malformed protobuf varint")
}

func appendTag(b []byte, fieldNum int, wireType int) []byte {
	return appendVarint(b, uint64(fieldNum<<3|wireType))
}

func consumeTag(b []byte) (fieldNum int, wireType int, n int, err error) {
	v, n, err := consumeVarint(b)
	if err != nil {
		return 0, 0, 0, err
	}
	return int(v >> 3), int(v & 7), n, nil
}

func appendBytesField(b []byte, fieldNum int, payload []byte) []byte {
	b = appendTag(b, fieldNum, wireBytes)
	b = appendVarint(b, uint64(len(payload)))
	return append(b, payload...)
}

func appendStringField(b []byte, fieldNum int, val string) []byte {
	return appendBytesField(b, fieldNum, []byte(val))
}

func consumeBytes(b []byte) ([]byte, int, error) {
	ln, n, err := consumeVarint(b)
	if err != nil {
		return nil, 0, err
	}
	end := n + int(ln)
	if end > len(b) || end < n {
		return nil, 0, errors.New("truncated protobuf length-delimited field")
	}
	return b[n:end], end, nil
}

func skipWireField(b []byte, wireType int) (int, error) {
	switch wireType {
	case wireVarint:
		_, n, err := consumeVarint(b)
		return n, err
	case wireFixed64:
		if len(b) < 8 {
			return 0, errors.New("truncated fixed64")
		}
		return 8, nil
	case wireBytes:
		_, n, err := consumeBytes(b)
		return n, err
	case wireFixed32:
		if len(b) < 4 {
			return 0, errors.New("truncated fixed32")
		}
		return 4, nil
	default:
		return 0, fmt.Errorf("unsupported wire type %d", wireType)
	}
}

func encodeZigZag32(v int32) uint64 {
	return uint64(uint32((v << 1) ^ (v >> 31)))
}

func decodeZigZag32(v uint64) int32 {
	u := uint32(v)
	return int32((u >> 1) ^ uint32(-(int32(u & 1))))
}

func encodeZigZag64(v int64) uint64 {
	return uint64((v << 1) ^ (v >> 63))
}

func decodeZigZag64(v uint64) int64 {
	return int64((v >> 1) ^ uint64(-(int64(v & 1))))
}

// ============================================================================
// Google FileDescriptorProto Wire Decoder (for gRPC Server Reflection)
// ============================================================================

func descriptorFieldTypeName(t uint64, typeName string) string {
	switch t {
	case 1:
		return "double"
	case 2:
		return "float"
	case 3:
		return "int64"
	case 4:
		return "uint64"
	case 5:
		return "int32"
	case 6:
		return "fixed64"
	case 7:
		return "fixed32"
	case 8:
		return "bool"
	case 9:
		return "string"
	case 12:
		return "bytes"
	case 13:
		return "uint32"
	case 15:
		return "sfixed32"
	case 16:
		return "sfixed64"
	case 17:
		return "sint32"
	case 18:
		return "sint64"
	default:
		return normalizeProtoTypeName(typeName)
	}
}

func DecodeFileDescriptorProto(raw []byte, schema *grpcSchema) error {
	pkg := ""
	var msgBlobs [][]byte
	var enumBlobs [][]byte
	var svcBlobs [][]byte

	pos := 0
	for pos < len(raw) {
		fNum, wType, n, err := consumeTag(raw[pos:])
		if err != nil {
			return err
		}
		pos += n
		switch fNum {
		case 2: // package
			val, ln, err := consumeBytes(raw[pos:])
			if err != nil {
				return err
			}
			pkg = string(val)
			pos += ln
		case 4: // message_type
			val, ln, err := consumeBytes(raw[pos:])
			if err != nil {
				return err
			}
			msgBlobs = append(msgBlobs, val)
			pos += ln
		case 5: // enum_type
			val, ln, err := consumeBytes(raw[pos:])
			if err != nil {
				return err
			}
			enumBlobs = append(enumBlobs, val)
			pos += ln
		case 6: // service
			val, ln, err := consumeBytes(raw[pos:])
			if err != nil {
				return err
			}
			svcBlobs = append(svcBlobs, val)
			pos += ln
		default:
			ln, err := skipWireField(raw[pos:], wType)
			if err != nil {
				return err
			}
			pos += ln
		}
	}

	for _, eb := range enumBlobs {
		decodeEnumDescriptor(eb, pkg, schema)
	}
	for _, mb := range msgBlobs {
		decodeMessageDescriptor(mb, pkg, schema)
	}
	for _, sb := range svcBlobs {
		decodeServiceDescriptor(sb, pkg, schema)
	}
	return nil
}

func decodeEnumDescriptor(raw []byte, scope string, schema *grpcSchema) {
	name := ""
	var valBlobs [][]byte
	pos := 0
	for pos < len(raw) {
		fNum, wType, n, err := consumeTag(raw[pos:])
		if err != nil {
			return
		}
		pos += n
		switch fNum {
		case 1:
			v, ln, err := consumeBytes(raw[pos:])
			if err != nil {
				return
			}
			name = string(v)
			pos += ln
		case 2:
			v, ln, err := consumeBytes(raw[pos:])
			if err != nil {
				return
			}
			valBlobs = append(valBlobs, v)
			pos += ln
		default:
			ln, err := skipWireField(raw[pos:], wType)
			if err != nil {
				return
			}
			pos += ln
		}
	}
	if name == "" {
		return
	}
	en := &grpcEnumDef{
		FullName: qualifyName(scope, name),
		ByName:   map[string]int32{},
		ByNumber: map[int32]string{},
	}
	for _, vb := range valBlobs {
		vName := ""
		var vNum int32
		p := 0
		for p < len(vb) {
			fn, wt, n, err := consumeTag(vb[p:])
			if err != nil {
				break
			}
			p += n
			switch fn {
			case 1:
				v, ln, err := consumeBytes(vb[p:])
				if err != nil {
					p = len(vb)
					break
				}
				vName = string(v)
				p += ln
			case 2:
				v, ln, err := consumeVarint(vb[p:])
				if err != nil {
					p = len(vb)
					break
				}
				vNum = int32(v)
				p += ln
			default:
				ln, err := skipWireField(vb[p:], wt)
				if err != nil {
					p = len(vb)
					break
				}
				p += ln
			}
		}
		if vName != "" {
			en.ByName[vName] = vNum
			en.ByNumber[vNum] = vName
		}
	}
	schema.Enums[en.FullName] = en
}

func decodeMessageDescriptor(raw []byte, scope string, schema *grpcSchema) {
	name := ""
	var fieldBlobs [][]byte
	var nestedMsgBlobs [][]byte
	var nestedEnumBlobs [][]byte

	pos := 0
	for pos < len(raw) {
		fNum, wType, n, err := consumeTag(raw[pos:])
		if err != nil {
			return
		}
		pos += n
		switch fNum {
		case 1:
			v, ln, err := consumeBytes(raw[pos:])
			if err != nil {
				return
			}
			name = string(v)
			pos += ln
		case 2:
			v, ln, err := consumeBytes(raw[pos:])
			if err != nil {
				return
			}
			fieldBlobs = append(fieldBlobs, v)
			pos += ln
		case 3:
			v, ln, err := consumeBytes(raw[pos:])
			if err != nil {
				return
			}
			nestedMsgBlobs = append(nestedMsgBlobs, v)
			pos += ln
		case 4:
			v, ln, err := consumeBytes(raw[pos:])
			if err != nil {
				return
			}
			nestedEnumBlobs = append(nestedEnumBlobs, v)
			pos += ln
		default:
			ln, err := skipWireField(raw[pos:], wType)
			if err != nil {
				return
			}
			pos += ln
		}
	}
	if name == "" {
		return
	}
	fullName := qualifyName(scope, name)
	for _, eb := range nestedEnumBlobs {
		decodeEnumDescriptor(eb, fullName, schema)
	}
	for _, mb := range nestedMsgBlobs {
		decodeMessageDescriptor(mb, fullName, schema)
	}

	msg := &grpcMessageDef{FullName: fullName}
	for _, fb := range fieldBlobs {
		var fName, jsonName, typeName string
		var fNum int
		var label, fType uint64
		p := 0
		for p < len(fb) {
			fn, wt, n, err := consumeTag(fb[p:])
			if err != nil {
				break
			}
			p += n
			switch fn {
			case 1:
				v, ln, _ := consumeBytes(fb[p:])
				fName = string(v)
				p += ln
			case 3:
				v, ln, _ := consumeVarint(fb[p:])
				fNum = int(v)
				p += ln
			case 4:
				v, ln, _ := consumeVarint(fb[p:])
				label = v
				p += ln
			case 5:
				v, ln, _ := consumeVarint(fb[p:])
				fType = v
				p += ln
			case 6:
				v, ln, _ := consumeBytes(fb[p:])
				typeName = string(v)
				p += ln
			case 10:
				v, ln, _ := consumeBytes(fb[p:])
				jsonName = string(v)
				p += ln
			default:
				ln, err := skipWireField(fb[p:], wt)
				if err != nil {
					p = len(fb)
					break
				}
				p += ln
			}
		}
		if fName != "" && fNum > 0 {
			if jsonName == "" {
				jsonName = toCamelCase(fName)
			}
			msg.Fields = append(msg.Fields, grpcFieldDef{
				Name:     fName,
				JSONName: jsonName,
				Number:   fNum,
				Type:     descriptorFieldTypeName(fType, typeName),
				Repeated: label == 3,
			})
		}
	}
	schema.addMessage(msg)
}

func decodeServiceDescriptor(raw []byte, pkg string, schema *grpcSchema) {
	name := ""
	var methodBlobs [][]byte
	pos := 0
	for pos < len(raw) {
		fNum, wType, n, err := consumeTag(raw[pos:])
		if err != nil {
			return
		}
		pos += n
		switch fNum {
		case 1:
			v, ln, err := consumeBytes(raw[pos:])
			if err != nil {
				return
			}
			name = string(v)
			pos += ln
		case 2:
			v, ln, err := consumeBytes(raw[pos:])
			if err != nil {
				return
			}
			methodBlobs = append(methodBlobs, v)
			pos += ln
		default:
			ln, err := skipWireField(raw[pos:], wType)
			if err != nil {
				return
			}
			pos += ln
		}
	}
	if name == "" {
		return
	}
	fullSvc := qualifyName(pkg, name)
	// Avoid duplicating an already-added service
	for _, existing := range schema.Services {
		if existing.FullName == fullSvc {
			return
		}
	}
	svc := &grpcServiceDef{FullName: fullSvc}
	for _, mb := range methodBlobs {
		var m grpcMethodDef
		p := 0
		for p < len(mb) {
			fn, wt, n, err := consumeTag(mb[p:])
			if err != nil {
				break
			}
			p += n
			switch fn {
			case 1:
				v, ln, _ := consumeBytes(mb[p:])
				m.Name = string(v)
				p += ln
			case 2:
				v, ln, _ := consumeBytes(mb[p:])
				m.InputType = normalizeProtoTypeName(string(v))
				p += ln
			case 3:
				v, ln, _ := consumeBytes(mb[p:])
				m.OutputType = normalizeProtoTypeName(string(v))
				p += ln
			case 5:
				v, ln, _ := consumeVarint(mb[p:])
				m.ClientStreaming = v != 0
				p += ln
			case 6:
				v, ln, _ := consumeVarint(mb[p:])
				m.ServerStreaming = v != 0
				p += ln
			default:
				ln, err := skipWireField(mb[p:], wt)
				if err != nil {
					p = len(mb)
					break
				}
				p += ln
			}
		}
		if m.Name != "" {
			svc.Methods = append(svc.Methods, m)
		}
	}
	schema.Services = append(schema.Services, svc)
}

// ============================================================================
// Dynamic JSON <-> Protobuf Wire Codec
// ============================================================================

func (s *grpcSchema) EncodeJSONToProto(typeName string, payload map[string]any) ([]byte, error) {
	if len(payload) == 0 {
		return []byte{}, nil
	}
	msg := s.resolveMessage(typeName)
	if msg == nil {
		return nil, fmt.Errorf("message schema %q not found", typeName)
	}
	var out []byte
	for k, v := range payload {
		if v == nil {
			continue
		}
		field, ok := msg.ByName[k]
		if !ok {
			continue
		}
		if field.IsMap {
			mObj, ok := v.(map[string]any)
			if !ok {
				continue
			}
			for mk, mv := range mObj {
				var entry []byte
				var err error
				entry, err = s.encodeSingleField(entry, 1, field.MapKeyType, mk)
				if err != nil {
					return nil, err
				}
				entry, err = s.encodeSingleField(entry, 2, field.MapValType, mv)
				if err != nil {
					return nil, err
				}
				out = appendBytesField(out, field.Number, entry)
			}
			continue
		}
		if field.Repeated {
			arr, ok := v.([]any)
			if !ok {
				continue
			}
			for _, elem := range arr {
				var err error
				out, err = s.encodeSingleField(out, field.Number, field.Type, elem)
				if err != nil {
					return nil, err
				}
			}
			continue
		}
		var err error
		out, err = s.encodeSingleField(out, field.Number, field.Type, v)
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}

func jsonToFloat(v any) (float64, error) {
	switch n := v.(type) {
	case float64:
		return n, nil
	case int:
		return float64(n), nil
	case int64:
		return float64(n), nil
	case string:
		return strconv.ParseFloat(strings.TrimSpace(n), 64)
	case bool:
		if n {
			return 1, nil
		}
		return 0, nil
	default:
		return 0, fmt.Errorf("expected numeric value, got %T", v)
	}
}

func (s *grpcSchema) encodeSingleField(b []byte, fieldNum int, fType string, val any) ([]byte, error) {
	if val == nil {
		return b, nil
	}
	switch fType {
	case "string":
		str := fmt.Sprint(val)
		return appendStringField(b, fieldNum, str), nil
	case "bytes":
		raw, err := base64.StdEncoding.DecodeString(fmt.Sprint(val))
		if err != nil {
			raw = []byte(fmt.Sprint(val))
		}
		return appendBytesField(b, fieldNum, raw), nil
	case "bool":
		bv, ok := val.(bool)
		if !ok {
			bv = strings.EqualFold(fmt.Sprint(val), "true")
		}
		b = appendTag(b, fieldNum, wireVarint)
		if bv {
			return appendVarint(b, 1), nil
		}
		return appendVarint(b, 0), nil
	case "int32", "int64":
		f, err := jsonToFloat(val)
		if err != nil {
			return nil, err
		}
		b = appendTag(b, fieldNum, wireVarint)
		return appendVarint(b, uint64(int64(f))), nil
	case "uint32", "uint64":
		f, err := jsonToFloat(val)
		if err != nil {
			return nil, err
		}
		b = appendTag(b, fieldNum, wireVarint)
		return appendVarint(b, uint64(f)), nil
	case "sint32":
		f, err := jsonToFloat(val)
		if err != nil {
			return nil, err
		}
		b = appendTag(b, fieldNum, wireVarint)
		return appendVarint(b, encodeZigZag32(int32(f))), nil
	case "sint64":
		f, err := jsonToFloat(val)
		if err != nil {
			return nil, err
		}
		b = appendTag(b, fieldNum, wireVarint)
		return appendVarint(b, encodeZigZag64(int64(f))), nil
	case "fixed32", "sfixed32":
		f, err := jsonToFloat(val)
		if err != nil {
			return nil, err
		}
		b = appendTag(b, fieldNum, wireFixed32)
		var buf [4]byte
		binary.LittleEndian.PutUint32(buf[:], uint32(int32(f)))
		return append(b, buf[:]...), nil
	case "float":
		f, err := jsonToFloat(val)
		if err != nil {
			return nil, err
		}
		b = appendTag(b, fieldNum, wireFixed32)
		var buf [4]byte
		binary.LittleEndian.PutUint32(buf[:], math.Float32bits(float32(f)))
		return append(b, buf[:]...), nil
	case "fixed64", "sfixed64":
		f, err := jsonToFloat(val)
		if err != nil {
			return nil, err
		}
		b = appendTag(b, fieldNum, wireFixed64)
		var buf [8]byte
		binary.LittleEndian.PutUint64(buf[:], uint64(int64(f)))
		return append(b, buf[:]...), nil
	case "double":
		f, err := jsonToFloat(val)
		if err != nil {
			return nil, err
		}
		b = appendTag(b, fieldNum, wireFixed64)
		var buf [8]byte
		binary.LittleEndian.PutUint64(buf[:], math.Float64bits(f))
		return append(b, buf[:]...), nil
	default:
		if en := s.resolveEnum(fType); en != nil {
			var num int32
			if str, ok := val.(string); ok {
				if n, found := en.ByName[str]; found {
					num = n
				} else if parsed, err := strconv.Atoi(str); err == nil {
					num = int32(parsed)
				}
			} else if f, err := jsonToFloat(val); err == nil {
				num = int32(f)
			}
			b = appendTag(b, fieldNum, wireVarint)
			return appendVarint(b, uint64(num)), nil
		}
		nestedMap, ok := val.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("field %d (%s) expects a JSON object", fieldNum, fType)
		}
		nestedBytes, err := s.EncodeJSONToProto(fType, nestedMap)
		if err != nil {
			return nil, err
		}
		return appendBytesField(b, fieldNum, nestedBytes), nil
	}
}

func (s *grpcSchema) DecodeProtoToJSON(typeName string, wire []byte) (map[string]any, error) {
	out := map[string]any{}
	msg := s.resolveMessage(typeName)

	pos := 0
	for pos < len(wire) {
		fNum, wType, n, err := consumeTag(wire[pos:])
		if err != nil {
			return out, err
		}
		pos += n

		var field grpcFieldDef
		hasField := false
		if msg != nil {
			field, hasField = msg.ByNumber[fNum]
		}

		if !hasField {
			// Decode unknown field safely
			key := fmt.Sprintf("_field_%d", fNum)
			switch wType {
			case wireVarint:
				v, ln, err := consumeVarint(wire[pos:])
				if err != nil {
					return out, err
				}
				out[key] = v
				pos += ln
			case wireFixed64:
				if pos+8 > len(wire) {
					return out, errors.New("truncated fixed64")
				}
				out[key] = binary.LittleEndian.Uint64(wire[pos : pos+8])
				pos += 8
			case wireFixed32:
				if pos+4 > len(wire) {
					return out, errors.New("truncated fixed32")
				}
				out[key] = binary.LittleEndian.Uint32(wire[pos : pos+4])
				pos += 4
			case wireBytes:
				raw, ln, err := consumeBytes(wire[pos:])
				if err != nil {
					return out, err
				}
				out[key] = string(raw)
				pos += ln
			default:
				return out, fmt.Errorf("unknown wire type %d", wType)
			}
			continue
		}

		jsonKey := field.JSONName
		if jsonKey == "" {
			jsonKey = field.Name
		}

		if field.IsMap && wType == wireBytes {
			raw, ln, err := consumeBytes(wire[pos:])
			if err != nil {
				return out, err
			}
			pos += ln
			mk, mv := s.decodeMapEntry(raw, field.MapKeyType, field.MapValType)
			target, ok := out[jsonKey].(map[string]any)
			if !ok {
				target = map[string]any{}
				out[jsonKey] = target
			}
			target[mk] = mv
			continue
		}

		// Handle packed repeated scalars
		if field.Repeated && wType == wireBytes && isPackableScalar(field.Type) {
			raw, ln, err := consumeBytes(wire[pos:])
			if err != nil {
				return out, err
			}
			pos += ln
			arr, _ := out[jsonKey].([]any)
			p := 0
			for p < len(raw) {
				v, consumed, err := s.decodeScalarFromWire(field.Type, raw[p:], scalarWireType(field.Type))
				if err != nil {
					break
				}
				arr = append(arr, v)
				p += consumed
			}
			out[jsonKey] = arr
			continue
		}

		val, consumed, err := s.decodeScalarFromWire(field.Type, wire[pos:], wType)
		if err != nil {
			return out, err
		}
		pos += consumed

		if field.Repeated {
			arr, _ := out[jsonKey].([]any)
			out[jsonKey] = append(arr, val)
		} else {
			out[jsonKey] = val
		}
	}
	return out, nil
}

func isPackableScalar(t string) bool {
	switch t {
	case "int32", "int64", "uint32", "uint64", "sint32", "sint64", "bool",
		"fixed32", "fixed64", "sfixed32", "sfixed64", "float", "double":
		return true
	default:
		return false
	}
}

func scalarWireType(t string) int {
	switch t {
	case "fixed64", "sfixed64", "double":
		return wireFixed64
	case "fixed32", "sfixed32", "float":
		return wireFixed32
	case "string", "bytes":
		return wireBytes
	default:
		return wireVarint
	}
}

func (s *grpcSchema) decodeMapEntry(raw []byte, keyType, valType string) (string, any) {
	var k any = ""
	var v any = ""
	pos := 0
	for pos < len(raw) {
		fNum, wType, n, err := consumeTag(raw[pos:])
		if err != nil {
			break
		}
		pos += n
		if fNum == 1 {
			val, ln, err := s.decodeScalarFromWire(keyType, raw[pos:], wType)
			if err != nil {
				break
			}
			k = val
			pos += ln
		} else if fNum == 2 {
			val, ln, err := s.decodeScalarFromWire(valType, raw[pos:], wType)
			if err != nil {
				break
			}
			v = val
			pos += ln
		} else {
			ln, err := skipWireField(raw[pos:], wType)
			if err != nil {
				break
			}
			pos += ln
		}
	}
	return fmt.Sprint(k), v
}

func (s *grpcSchema) decodeScalarFromWire(fType string, buf []byte, wType int) (any, int, error) {
	switch wType {
	case wireVarint:
		v, n, err := consumeVarint(buf)
		if err != nil {
			return nil, 0, err
		}
		switch fType {
		case "bool":
			return v != 0, n, nil
		case "sint32":
			return decodeZigZag32(v), n, nil
		case "sint64":
			return decodeZigZag64(v), n, nil
		case "int32":
			return int32(v), n, nil
		case "int64":
			return int64(v), n, nil
		case "uint32":
			return uint32(v), n, nil
		case "uint64":
			return v, n, nil
		default:
			if en := s.resolveEnum(fType); en != nil {
				if name, ok := en.ByNumber[int32(v)]; ok {
					return name, n, nil
				}
			}
			return int64(v), n, nil
		}
	case wireFixed32:
		if len(buf) < 4 {
			return nil, 0, errors.New("truncated fixed32")
		}
		u := binary.LittleEndian.Uint32(buf[:4])
		if fType == "float" {
			return math.Float32frombits(u), 4, nil
		}
		if fType == "sfixed32" {
			return int32(u), 4, nil
		}
		return u, 4, nil
	case wireFixed64:
		if len(buf) < 8 {
			return nil, 0, errors.New("truncated fixed64")
		}
		u := binary.LittleEndian.Uint64(buf[:8])
		if fType == "double" {
			return math.Float64frombits(u), 8, nil
		}
		if fType == "sfixed64" {
			return int64(u), 8, nil
		}
		return u, 8, nil
	case wireBytes:
		raw, n, err := consumeBytes(buf)
		if err != nil {
			return nil, 0, err
		}
		if fType == "string" {
			return string(raw), n, nil
		}
		if fType == "bytes" {
			return base64.StdEncoding.EncodeToString(raw), n, nil
		}
		nested, err := s.DecodeProtoToJSON(fType, raw)
		return nested, n, err
	default:
		return nil, 0, fmt.Errorf("unsupported wire type %d", wType)
	}
}
