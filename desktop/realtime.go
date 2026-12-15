package main

import (
	"bufio"
	"context"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

type activeRealtimeSession struct {
	closeFn func()
	sendFn  func(payload string) error
}

type RealtimeManager struct {
	mu       sync.Mutex
	sessions map[string]*activeRealtimeSession
}

func NewRealtimeManager() *RealtimeManager {
	return &RealtimeManager{sessions: map[string]*activeRealtimeSession{}}
}

func nowISO() string {
	return time.Now().UTC().Format(time.RFC3339Nano)
}

func (rm *RealtimeManager) Connect(in RealtimeConnectInput, emit func(RealtimeStreamEvent)) {
	rm.Disconnect(in.SessionID)

	rawURL := strings.TrimSpace(in.URL)
	parsed, err := url.Parse(rawURL)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		emit(RealtimeStreamEvent{
			SessionID: in.SessionID,
			Kind:      "error",
			Data:      "Invalid endpoint URL.",
			Timestamp: nowISO(),
		})
		return
	}

	if in.Protocol == "ws" {
		if parsed.Scheme != "ws" && parsed.Scheme != "wss" {
			emit(RealtimeStreamEvent{
				SessionID: in.SessionID,
				Kind:      "error",
				Data:      "WebSocket URL must start with ws:// or wss://.",
				Timestamp: nowISO(),
			})
			return
		}
		rm.connectWS(in, parsed.String(), emit)
		return
	}

	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		emit(RealtimeStreamEvent{
			SessionID: in.SessionID,
			Kind:      "error",
			Data:      "SSE URL must start with http:// or https://.",
			Timestamp: nowISO(),
		})
		return
	}
	rm.connectSSE(in, parsed.String(), emit)
}

func (rm *RealtimeManager) connectWS(in RealtimeConnectInput, targetURL string, emit func(RealtimeStreamEvent)) {
	emit(RealtimeStreamEvent{
		SessionID: in.SessionID,
		Kind:      "status",
		Status:    "connecting",
		Data:      "Connecting to " + targetURL + "…",
		Timestamp: nowISO(),
	})

	ctx, cancel := context.WithCancel(context.Background())
	hdr := http.Header{}
	for k, v := range in.Headers {
		if strings.TrimSpace(k) != "" {
			hdr.Set(k, v)
		}
	}

	var writeMu sync.Mutex
	var connRef *websocket.Conn

	sess := &activeRealtimeSession{
		closeFn: func() {
			cancel()
			writeMu.Lock()
			if connRef != nil {
				_ = connRef.Close()
			}
			writeMu.Unlock()
		},
		sendFn: func(payload string) error {
			writeMu.Lock()
			defer writeMu.Unlock()
			if connRef == nil {
				return fmt.Errorf("WebSocket is not open.")
			}
			if err := connRef.WriteMessage(websocket.TextMessage, []byte(payload)); err != nil {
				return err
			}
			emit(RealtimeStreamEvent{
				SessionID: in.SessionID,
				Kind:      "message",
				Direction: "out",
				Data:      payload,
				Timestamp: nowISO(),
			})
			return nil
		},
	}

	rm.mu.Lock()
	rm.sessions[in.SessionID] = sess
	rm.mu.Unlock()

	go func() {
		dialer := websocket.Dialer{HandshakeTimeout: 15 * time.Second}
		conn, _, err := dialer.DialContext(ctx, targetURL, hdr)
		if err != nil {
			rm.deleteSession(in.SessionID, sess)
			emit(RealtimeStreamEvent{
				SessionID: in.SessionID,
				Kind:      "error",
				Data:      "WebSocket connection error: " + err.Error(),
				Timestamp: nowISO(),
			})
			emit(RealtimeStreamEvent{
				SessionID: in.SessionID,
				Kind:      "status",
				Status:    "closed",
				Data:      "Disconnected.",
				Timestamp: nowISO(),
			})
			return
		}

		writeMu.Lock()
		connRef = conn
		writeMu.Unlock()

		emit(RealtimeStreamEvent{
			SessionID: in.SessionID,
			Kind:      "status",
			Status:    "open",
			Data:      "WebSocket connected.",
			Timestamp: nowISO(),
		})

		defer func() {
			_ = conn.Close()
			rm.deleteSession(in.SessionID, sess)
		}()

		for {
			_, data, err := conn.ReadMessage()
			if err != nil {
				emit(RealtimeStreamEvent{
					SessionID: in.SessionID,
					Kind:      "status",
					Status:    "closed",
					Data:      "Disconnected (" + err.Error() + ").",
					Timestamp: nowISO(),
				})
				return
			}
			emit(RealtimeStreamEvent{
				SessionID: in.SessionID,
				Kind:      "message",
				Direction: "in",
				Data:      string(data),
				Timestamp: nowISO(),
			})
		}
	}()
}

func (rm *RealtimeManager) connectSSE(in RealtimeConnectInput, targetURL string, emit func(RealtimeStreamEvent)) {
	ctx, cancel := context.WithCancel(context.Background())
	sess := &activeRealtimeSession{closeFn: cancel}

	rm.mu.Lock()
	rm.sessions[in.SessionID] = sess
	rm.mu.Unlock()

	emit(RealtimeStreamEvent{
		SessionID: in.SessionID,
		Kind:      "status",
		Status:    "connecting",
		Data:      "Subscribing to SSE " + targetURL + "…",
		Timestamp: nowISO(),
	})

	go func() {
		defer rm.deleteSession(in.SessionID, sess)
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
		if err != nil {
			emit(RealtimeStreamEvent{SessionID: in.SessionID, Kind: "error", Data: err.Error(), Timestamp: nowISO()})
			return
		}
		for k, v := range in.Headers {
			if strings.TrimSpace(k) != "" {
				req.Header.Set(k, v)
			}
		}
		if req.Header.Get("Accept") == "" {
			req.Header.Set("Accept", "text/event-stream")
		}
		req.Header.Set("Cache-Control", "no-cache")

		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			if ctx.Err() == nil {
				emit(RealtimeStreamEvent{SessionID: in.SessionID, Kind: "error", Data: err.Error(), Timestamp: nowISO()})
			}
			emit(RealtimeStreamEvent{SessionID: in.SessionID, Kind: "status", Status: "closed", Data: "Stream closed.", Timestamp: nowISO()})
			return
		}
		defer resp.Body.Close()

		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			emit(RealtimeStreamEvent{
				SessionID: in.SessionID,
				Kind:      "error",
				Data:      fmt.Sprintf("SSE connection failed with HTTP %d.", resp.StatusCode),
				Timestamp: nowISO(),
			})
			emit(RealtimeStreamEvent{SessionID: in.SessionID, Kind: "status", Status: "closed", Data: "Stream closed.", Timestamp: nowISO()})
			return
		}

		emit(RealtimeStreamEvent{
			SessionID: in.SessionID,
			Kind:      "status",
			Status:    "open",
			Data:      fmt.Sprintf("SSE stream open (HTTP %d).", resp.StatusCode),
			Timestamp: nowISO(),
		})

		scanner := bufio.NewScanner(resp.Body)
		scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
		eventType := "message"
		var dataLines []string

		flushEvent := func() {
			if len(dataLines) == 0 {
				return
			}
			emit(RealtimeStreamEvent{
				SessionID: in.SessionID,
				Kind:      "message",
				Direction: "in",
				EventType: eventType,
				Data:      strings.Join(dataLines, "\n"),
				Timestamp: nowISO(),
			})
			eventType = "message"
			dataLines = nil
		}

		for scanner.Scan() {
			line := scanner.Text()
			if line == "" {
				flushEvent()
				continue
			}
			if strings.HasPrefix(line, ":") {
				continue
			}
			if strings.HasPrefix(line, "event:") {
				eventType = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
			} else if strings.HasPrefix(line, "data:") {
				d := strings.TrimPrefix(line, "data:")
				d = strings.TrimPrefix(d, " ")
				dataLines = append(dataLines, d)
			}
		}
		flushEvent()
		emit(RealtimeStreamEvent{SessionID: in.SessionID, Kind: "status", Status: "closed", Data: "Stream closed.", Timestamp: nowISO()})
	}()
}

func (rm *RealtimeManager) deleteSession(id string, target *activeRealtimeSession) {
	rm.mu.Lock()
	if cur, ok := rm.sessions[id]; ok && cur == target {
		delete(rm.sessions, id)
	}
	rm.mu.Unlock()
}

func (rm *RealtimeManager) Send(in RealtimeSendInput) error {
	rm.mu.Lock()
	sess := rm.sessions[in.SessionID]
	rm.mu.Unlock()
	if sess == nil || sess.sendFn == nil {
		return fmt.Errorf("no writable WebSocket session for %s", in.SessionID)
	}
	return sess.sendFn(in.Payload)
}

func (rm *RealtimeManager) Disconnect(sessionID string) bool {
	rm.mu.Lock()
	sess, ok := rm.sessions[sessionID]
	if ok {
		delete(rm.sessions, sessionID)
	}
	rm.mu.Unlock()
	if ok && sess.closeFn != nil {
		sess.closeFn()
	}
	return ok
}

func (rm *RealtimeManager) CloseAll() {
	rm.mu.Lock()
	all := make([]*activeRealtimeSession, 0, len(rm.sessions))
	for _, s := range rm.sessions {
		all = append(all, s)
	}
	rm.sessions = map[string]*activeRealtimeSession{}
	rm.mu.Unlock()
	for _, s := range all {
		if s.closeFn != nil {
			s.closeFn()
		}
	}
}
