package main

// Adapted from agent-done/internal/remote/{relay,control}.go (see LICENSE.agent-done).

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"net/http"
	"time"

	"github.com/gorilla/websocket"
)

const subprotocol = "agent-done.relay.v1"

func newID() string {
	var raw [16]byte
	rand.Read(raw[:])
	raw[6] = raw[6]&0x0f | 0x40
	raw[8] = raw[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", raw[:4], raw[4:6], raw[6:8], raw[8:10], raw[10:])
}

type frame struct {
	Type    string `json:"type"`
	ID      string `json:"id,omitempty"`
	To      string `json:"to,omitempty"`
	From    string `json:"from,omitempty"`
	Device  string `json:"device,omitempty"`
	Status  string `json:"status,omitempty"`
	Payload []byte `json:"payload,omitempty"`
}

type problem struct {
	Code string `json:"code"`
}

type message struct {
	Version int             `json:"v"`
	Type    string          `json:"type"`
	ID      string          `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *problem        `json:"error,omitempty"`
	Event   string          `json:"event,omitempty"`
}

type link struct {
	ws        *websocket.Conn
	keys      *channelKeys
	config    *pairing
	responses chan message
	closed    chan struct{}
}

func connect(ctx context.Context, dialer websocket.Dialer, d device, changed func()) (*link, string) {
	config := d.Pair
	keys, err := newKeys(d.Private, config.Public)
	if err != nil {
		return nil, "invalid_pairing"
	}
	dialer.Subprotocols = []string{subprotocol}
	dialer.HandshakeTimeout = 8 * time.Second
	ws, resp, err := dialer.DialContext(ctx, config.URL, http.Header{"Authorization": {"Bearer " + config.Token}})
	if err != nil {
		if resp != nil {
			resp.Body.Close()
			if resp.StatusCode == 401 || resp.StatusCode == 403 {
				return nil, "forbidden"
			}
		}
		return nil, "connection"
	}
	ws.SetReadLimit((maxPayload+2)/3*4 + 1024)
	ws.SetReadDeadline(time.Now().Add(8 * time.Second))
	var ready frame
	if ws.Subprotocol() != subprotocol || ws.ReadJSON(&ready) != nil || ready.Type != "ready" || ready.Device != config.Device {
		ws.Close()
		return nil, "connection"
	}
	ws.SetReadDeadline(time.Now().Add(75 * time.Second))
	handlePing := ws.PingHandler()
	ws.SetPingHandler(func(data string) error {
		ws.SetReadDeadline(time.Now().Add(75 * time.Second))
		return handlePing(data)
	})
	l := &link{ws, keys, config, make(chan message, 8), make(chan struct{})}
	go l.read(changed)
	return l, ""
}

func (l *link) close() {
	l.ws.Close()
	<-l.closed
}

func (l *link) read(changed func()) {
	defer close(l.closed)
	defer close(l.responses)
	defer l.ws.Close()
	for {
		var f frame
		if l.ws.ReadJSON(&f) != nil {
			return
		}
		var m message
		switch f.Type {
		case "result":
			if f.Status == "forwarded" {
				continue
			}
			m = message{Type: "result", ID: f.ID, Error: &problem{safeCode(f.Status)}}
		case "delivery":
			if f.From != l.config.Station {
				continue
			}
			data, err := l.keys.open(controlInfo, routeAAD(f.From, l.config.Device), f.Payload)
			if err != nil || json.Unmarshal(data, &m) != nil || m.Version != 1 {
				continue
			}
			if m.Type == "event" && m.Event == "state.changed" {
				changed()
				continue
			}
			if m.Type != "response" || (len(m.Result) > 0) == (m.Error != nil) {
				continue
			}
		default:
			continue
		}
		select {
		case l.responses <- m:
		default:
			return
		}
	}
}

func safeCode(code string) string {
	switch code {
	case "offline", "forbidden", "busy", "delivery_unknown", "invalid_request", "too_large", "rate_limited", "not_found", "conflict", "unavailable":
		return code
	}
	return "connection"
}

// The input loop makes one request at a time. The relay can only report a
// delivery failure. Success requires the workstation's authenticated reply.
func (l *link) call(ctx context.Context, method string, params json.RawMessage) (json.RawMessage, string) {
	request := message{Version: 1, Type: "request", ID: newID(), Method: method, Params: params}
	data, err := json.Marshal(request)
	if err != nil {
		return nil, "invalid_request"
	}
	packet, err := l.keys.seal(controlInfo, routeAAD(l.config.Device, l.config.Station), data)
	if err != nil {
		return nil, "invalid_request"
	}
	id := newID()
	l.ws.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if l.ws.WriteJSON(frame{Type: "send", ID: id, To: l.config.Station, Payload: packet}) != nil {
		return nil, "connection"
	}
	for {
		select {
		case <-ctx.Done():
			return nil, "timeout"
		case m, ok := <-l.responses:
			if !ok {
				return nil, "connection"
			}
			if m.Type == "result" && (m.ID == id || m.ID == "") {
				return nil, m.Error.Code
			}
			if m.Type != "response" || m.ID != request.ID {
				continue
			}
			if m.Error != nil {
				return nil, safeCode(m.Error.Code)
			}
			return m.Result, ""
		}
	}
}
