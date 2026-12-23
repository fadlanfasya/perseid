package main

import (
	"bytes"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
)

const (
	// Files larger than this are kept file-backed in Go instead of loaded into the renderer <textarea>.
	maxInlineDataFileBytes = 256 * 1024
	// Hard safety cap for data-driven files (100 MB).
	maxDataFileBytes = 100 * 1024 * 1024
)

type parsedSequenceData struct {
	Format  string
	Columns []string
	Rows    []map[string]string
}

func stringifyJSONCell(v any) string {
	switch val := v.(type) {
	case nil:
		return ""
	case string:
		return val
	case bool:
		if val {
			return "true"
		}
		return "false"
	case float64:
		// Preserve integer formatting where exact
		if val == float64(int64(val)) {
			return fmt.Sprintf("%d", int64(val))
		}
		return fmt.Sprintf("%g", val)
	case json.Number:
		return val.String()
	default:
		b, err := json.Marshal(val)
		if err != nil {
			return fmt.Sprint(val)
		}
		return string(b)
	}
}

func parseSequenceDataBytes(raw []byte) (*parsedSequenceData, error) {
	// Strip UTF-8 BOM if present
	raw = bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, errors.New("Data input is empty. Provide a JSON array or CSV with a header row.")
	}

	if trimmed[0] == '[' || trimmed[0] == '{' {
		dec := json.NewDecoder(bytes.NewReader(trimmed))
		dec.UseNumber()
		var parsed any
		if err := dec.Decode(&parsed); err != nil {
			return nil, errors.New(`Invalid JSON data. Expected an array of objects, e.g. [{"email":"a@b.com"}].`)
		}
		var items []any
		switch typed := parsed.(type) {
		case []any:
			items = typed
		default:
			items = []any{typed}
		}
		if len(items) == 0 {
			return nil, errors.New("JSON data array is empty.")
		}
		colSeen := make(map[string]bool)
		columns := make([]string, 0)
		rows := make([]map[string]string, 0, len(items))
		for i, item := range items {
			obj, ok := item.(map[string]any)
			if !ok || obj == nil {
				return nil, fmt.Errorf("JSON row %d must be an object with key/value pairs.", i+1)
			}
			record := make(map[string]string, len(obj))
			for k, v := range obj {
				cleanKey := strings.TrimSpace(k)
				if cleanKey == "" {
					continue
				}
				if !colSeen[cleanKey] {
					colSeen[cleanKey] = true
					columns = append(columns, cleanKey)
				}
				record[cleanKey] = stringifyJSONCell(v)
			}
			rows = append(rows, record)
		}
		if len(columns) == 0 {
			return nil, errors.New("JSON rows must include at least one column key.")
		}
		return &parsedSequenceData{
			Format:  "json",
			Columns: columns,
			Rows:    rows,
		}, nil
	}

	reader := csv.NewReader(bytes.NewReader(trimmed))
	reader.FieldsPerRecord = -1
	reader.LazyQuotes = true

	var rawColumns []string
	for {
		rec, err := reader.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("Invalid CSV header: %w", err)
		}
		if isNonEmptyRecord(rec) {
			rawColumns = rec
			break
		}
	}
	if len(rawColumns) == 0 {
		return nil, errors.New("CSV must include a header row and at least one data row.")
	}

	columns := make([]string, len(rawColumns))
	nonEmptyCols := make([]string, 0, len(rawColumns))
	for i, col := range rawColumns {
		c := strings.TrimSpace(col)
		columns[i] = c
		if c != "" {
			nonEmptyCols = append(nonEmptyCols, c)
		}
	}
	if len(nonEmptyCols) == 0 {
		return nil, errors.New("CSV header row cannot be empty.")
	}

	rows := make([]map[string]string, 0)
	for {
		rec, err := reader.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("Invalid CSV row: %w", err)
		}
		if !isNonEmptyRecord(rec) {
			continue
		}
		record := make(map[string]string, len(nonEmptyCols))
		for colIdx, key := range columns {
			if key == "" {
				continue
			}
			if colIdx < len(rec) {
				record[key] = strings.TrimSpace(rec[colIdx])
			} else {
				record[key] = ""
			}
		}
		rows = append(rows, record)
	}

	if len(rows) == 0 {
		return nil, errors.New("CSV must include a header row and at least one data row.")
	}

	return &parsedSequenceData{
		Format:  "csv",
		Columns: nonEmptyCols,
		Rows:    rows,
	}, nil
}

func isNonEmptyRecord(rec []string) bool {
	for _, cell := range rec {
		if strings.TrimSpace(cell) != "" {
			return true
		}
	}
	return false
}

func loadSequenceDataFile(filePath string) (*parsedSequenceData, []byte, int64, error) {
	info, err := os.Stat(filePath)
	if err != nil {
		return nil, nil, 0, err
	}
	if info.Size() > maxDataFileBytes {
		return nil, nil, info.Size(), fmt.Errorf("Data file exceeds the %d MB limit.", maxDataFileBytes/(1024*1024))
	}
	raw, err := os.ReadFile(filePath)
	if err != nil {
		return nil, nil, info.Size(), err
	}
	parsed, err := parseSequenceDataBytes(raw)
	if err != nil {
		return nil, raw, info.Size(), err
	}
	return parsed, raw, info.Size(), nil
}

func buildTextPreview(raw []byte, maxLines int, maxBytes int) string {
	clean := bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	if len(clean) > maxBytes {
		clean = clean[:maxBytes]
	}
	text := strings.ReplaceAll(string(clean), "\r\n", "\n")
	lines := strings.Split(text, "\n")
	if len(lines) > maxLines {
		lines = lines[:maxLines]
	}
	return strings.TrimRight(strings.Join(lines, "\n"), "\n")
}
