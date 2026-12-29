package main

import (
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/gorilla/websocket"
)

func TestAgentDoneFixture(t *testing.T) {
	// agent-done/protocol/fixtures/hpke-auth-v1.json, first public test vector.
	decode := func(s string) []byte {
		raw, err := base64.StdEncoding.DecodeString(s)
		if err != nil {
			t.Fatal(err)
		}
		return raw
	}
	keys, err := newKeys(decode("kP6PMvIDZDjn9MDpFX1ffXMLwEYY4d1WkIT2fTkZ0X4="), decode("QYUjIP82dJX6UiyUy4OvOR5OiQGDknJbvyCY3ZMbxCQ="))
	if err != nil {
		t.Fatal(err)
	}
	payload := decode("xXFH1cYOolNb1TKV5ac+JV8s6Ab5+jn6h4lFN2JNcQSRLsjm+SEA38FZbKJ8Ycbcp3R7BSiyrplsBeYfPKR4wXdCbQSyuwWukcVUMbMD+Ej1HG5ecZKXBpB+TbNMexfPnBbEtCrrJ8b1wndPUFrzZDGXsHooYgiW3KHBE7SCtuD0ZHaQKVJcPtgBdm0z8zy/vjhJeiscuQG6")
	want := decode("eyJ2IjoxLCJ0eXBlIjoicmVxdWVzdCIsImlkIjoiNjkzMzVlMDUtZjRjMi00ODkyLTk2MmEtZTA1MWQ2MmE4NDg0IiwibWV0aG9kIjoic2Vzc2lvbnMubGlzdCIsInBhcmFtcyI6e319")
	clear, err := keys.open(controlInfo, routeAAD("phone-demo", "workstation-demo"), payload)
	if err != nil || !bytes.Equal(clear, want) {
		t.Fatalf("agent-done fixture mismatch: %v", err)
	}
}

func TestStdioIdentityAndMethodScope(t *testing.T) {
	path := filepath.Join(t.TempDir(), "Workspace", "remote")
	call := func(method string) response {
		t.Helper()
		r := request{"remote", newID(), method, json.RawMessage("{}")}
		raw, _ := json.Marshal(r)
		var out bytes.Buffer
		if err := serve(bytes.NewReader(raw), &out, path); err != nil {
			t.Fatal(err)
		}
		var reply response
		if json.Unmarshal(out.Bytes(), &reply) != nil || reply.Op != "remote" || reply.ID != r.ID {
			t.Fatalf("response mismatch: %s", &out)
		}
		return reply
	}
	key := call("info").Result.(map[string]any)
	if len(key) != 2 || key["paired"] != false || key["public_key"] != call("info").Result.(map[string]any)["public_key"] {
		t.Fatal("expected one stable public key and unpaired flag")
	}
	for method, want := range map[string]string{
		"sessions.create": "unpaired", "sessions.close": "unpaired", "sessions.closed": "unpaired", "sessions.titles": "unpaired",
		"sessions.model.get": "unpaired", "sessions.model.set": "unpaired",
		"sessions.auto_approve.set": "invalid_request", "pair": "invalid_pairing",
	} {
		if got := call(method).Error; got != want {
			t.Errorf("%s: got %q, want %q", method, got, want)
		}
	}
	if err := os.WriteFile(path, []byte("damaged"), 0600); err != nil {
		t.Fatal(err)
	}
	if got := call("info").Error; got != "storage" {
		t.Errorf("invalid state silently replaced: %q", got)
	}
}

const credential = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"

func makeInvite(t *testing.T, station *ecdh.PrivateKey, clientPub []byte, url string) (string, error) {
	t.Helper()
	req, _ := json.Marshal(map[string]any{
		"relay_url": url, "token": credential, "device_id": "workspace", "workstation": "work",
		"private_key": station.Bytes(), "client_public_key": clientPub,
	})
	return invite(bytes.NewReader(req))
}

func TestInviteForOneDevice(t *testing.T) {
	station, _ := ecdh.X25519().GenerateKey(rand.Reader)
	client, _ := ecdh.X25519().GenerateKey(rand.Reader)
	other, _ := ecdh.X25519().GenerateKey(rand.Reader)
	code, err := makeInvite(t, station, client.PublicKey().Bytes(), "wss://relay.example.com/v1/connect")
	if err != nil {
		t.Fatal(err)
	}
	raw, err := base64.RawURLEncoding.DecodeString(code)
	if err != nil || bytes.Contains(raw, []byte(credential)) || bytes.Contains(raw, station.Bytes()) {
		t.Fatal("invitation was not encrypted")
	}
	if _, err := readInvite(code, other.Bytes()); err == nil {
		t.Fatal("invitation accepted for a different client")
	}
	raw[len(raw)-1] ^= 1
	if _, err := readInvite(base64.RawURLEncoding.EncodeToString(raw), client.Bytes()); err == nil {
		t.Fatal("corrupt invitation accepted")
	}
	for _, url := range []string{"ws://relay.example.com/v1/connect", "wss://user@relay.example.com/v1/connect", "wss://relay.example.com/v1/connect?token=1"} {
		if _, err := makeInvite(t, station, client.PublicKey().Bytes(), url); err == nil {
			t.Errorf("accepted %s", url)
		}
	}
}

func TestAuthenticatedPairAndReconnect(t *testing.T) {
	path := filepath.Join(t.TempDir(), "Workspace", "profile")
	var changes, connections, submitted atomic.Int32
	c := client{path: path, changed: func() { changes.Add(1) }}
	call := func(method string, params string, wantCode string) any {
		t.Helper()
		got, code := c.handle(request{"remote", newID(), method, json.RawMessage(params)})
		if code != wantCode {
			t.Fatalf("%s: got %q, want %q", method, code, wantCode)
		}
		return got
	}
	key := call("info", "{}", "").(info).Public
	station, _ := ecdh.X25519().GenerateKey(rand.Reader)
	keys, err := newKeys(station.Bytes(), key)
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+credential || r.URL.Path != "/v1/connect" {
			t.Error("wrong headers or path")
			http.Error(w, "forbidden", 403)
			return
		}
		upgrade := websocket.Upgrader{Subprotocols: []string{subprotocol}}
		ws, err := upgrade.Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer ws.Close()
		n := connections.Add(1)
		ws.WriteJSON(frame{Type: "ready", Device: "workspace"})
		deliver := func(from string, m message) {
			data, _ := json.Marshal(m)
			sealed, err := keys.seal(controlInfo, routeAAD("work", "workspace"), data)
			if err != nil {
				t.Error(err)
				return
			}
			if err = ws.WriteJSON(frame{Type: "delivery", From: from, Payload: sealed}); err != nil {
				t.Error(err)
			}
		}
		for {
			var f frame
			if ws.ReadJSON(&f) != nil {
				return
			}
			data, err := keys.open(controlInfo, routeAAD("workspace", "work"), f.Payload)
			var req message
			if f.Type != "send" || f.To != "work" || err != nil || json.Unmarshal(data, &req) != nil || req.Type != "request" || req.ID == f.ID {
				t.Error("invalid request envelope")
				return
			}
			if n == 1 {
				ws.WriteJSON(frame{Type: "result", ID: f.ID, Status: "offline"})
				return
			}
			ws.WriteJSON(frame{Type: "result", ID: f.ID, Status: "forwarded"})
			reply := message{Version: 1, Type: "response", ID: req.ID}
			switch req.Method {
			case "workstation.capabilities":
				reply.Result = json.RawMessage(`{"can_create_session":true}`)
			case "sessions.list":
				ws.WriteJSON(frame{Type: "delivery", From: "work", Payload: []byte("untrusted")})
				deliver("wrong", message{Type: "event", Version: 1, Event: "state.changed"})
				deliver("work", message{Type: "response", Version: 1, ID: newID(), Result: json.RawMessage("{}")})
				deliver("work", message{Type: "event", Version: 1, Event: "state.changed"})
				reply.Result = json.RawMessage(`{"items":[],"next_cursor":null}`)
			case "sessions.create":
				submitted.Add(1)
				return
			default:
				t.Errorf("unexpected method %s", req.Method)
				return
			}
			deliver("work", reply)
		}
	}))
	defer server.Close()
	defer c.disconnect()
	pool := x509.NewCertPool()
	pool.AddCert(server.Certificate())
	c.dialer.TLSClientConfig = &tls.Config{RootCAs: pool}
	code, err := makeInvite(t, station, key, "wss"+strings.TrimPrefix(server.URL, "https")+"/v1/connect")
	if err != nil {
		t.Fatal(err)
	}
	param := `{"code":"` + code + `"}`
	call("pair", param, "offline")
	if d, err := loadDevice(path); err != nil || d.Pair != nil {
		t.Fatal("persisted an unverified pairing")
	}
	paired := call("pair", param, "").(info)
	if !paired.Paired || paired.Station != "work" || paired.Device != "workspace" || !bytes.Equal(paired.StationKey, station.PublicKey().Bytes()) {
		t.Fatal("wrong paired identity")
	}
	if d, err := loadDevice(path); err != nil || d.Pair == nil || !bytes.Equal(d.Pair.Public, station.PublicKey().Bytes()) {
		t.Fatal("missing workstation pin")
	}
	call("pair", `{"code":"bad"}`, "invalid_pairing")
	if got := call("sessions.list", "{}", "").(json.RawMessage); string(got) != `{"items":[],"next_cursor":null}` || changes.Load() != 1 || connections.Load() != 2 {
		t.Fatal("unexpected event, reply, or connection count")
	}
	call("sessions.create", "{}", "connection")
	call("sessions.list", "{}", "")
	if submitted.Load() != 1 || connections.Load() != 3 {
		t.Fatal("operation was retried or connection not restored")
	}
}
