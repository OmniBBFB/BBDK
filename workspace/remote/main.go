package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"regexp"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

type request struct {
	Op     string          `json:"op"`
	ID     string          `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}

type response struct {
	Op     string `json:"op"`
	ID     string `json:"id,omitempty"`
	Result any    `json:"result,omitempty"`
	Error  string `json:"error,omitempty"`
}

type client struct {
	path    string
	device  device
	link    *link
	dialer  websocket.Dialer
	changed func()
}

func (c *client) disconnect() {
	if c.link != nil {
		c.link.close()
		c.link = nil
	}
}

func (c *client) pair(ctx context.Context, params json.RawMessage) (any, string) {
	var in struct {
		Code string `json:"code"`
	}
	if json.Unmarshal(params, &in) != nil {
		return nil, "invalid_pairing"
	}
	pending, err := readInvite(in.Code, c.device.Private)
	if err != nil {
		return nil, "invalid_pairing"
	}
	d := device{Private: c.device.Private, Pair: pending}
	candidate, code := connect(ctx, c.dialer, d, c.changed)
	if code != "" {
		return nil, code
	}
	result, code := candidate.call(ctx, "workstation.capabilities", json.RawMessage("{}"))
	var caps struct {
		CanCreate *bool `json:"can_create_session"`
	}
	if code != "" || json.Unmarshal(result, &caps) != nil || caps.CanCreate == nil {
		candidate.close()
		if code != "" {
			return nil, code
		}
		return nil, "invalid_pairing"
	}
	if d.save(c.path) != nil {
		candidate.close()
		return nil, "storage"
	}
	c.disconnect()
	c.device, c.link = d, candidate
	return d.info(), ""
}

var uuid = regexp.MustCompile(`^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$`)

func (c *client) handle(r request) (any, string) {
	if r.Op != "remote" || !uuid.MatchString(r.ID) || len(r.Params) == 0 || r.Params[0] != '{' {
		return nil, "invalid_request"
	}
	if c.device.Private == nil {
		d, err := loadDevice(c.path)
		if err != nil {
			return nil, "storage"
		}
		c.device = d
	}
	ctx, cancel := context.WithTimeout(context.Background(), 18*time.Second)
	defer cancel()
	switch r.Method {
	case "info":
		return c.device.info(), ""
	case "pair":
		return c.pair(ctx, r.Params)
	case "workstation.capabilities", "sessions.list", "sessions.close", "sessions.closed", "sessions.titles",
		"sessions.model.get", "sessions.model.set", "history.page", "sessions.create", "sessions.create.status", "messages.send", "messages.steer", "messages.status":
	default:
		return nil, "invalid_request"
	}
	if c.device.Pair == nil {
		return nil, "unpaired"
	}
	if c.link != nil {
		select {
		case <-c.link.closed:
			c.link = nil
		default:
		}
	}
	if c.link == nil {
		l, code := connect(ctx, c.dialer, c.device, c.changed)
		if code != "" {
			return nil, code
		}
		c.link = l
	}
	result, code := c.link.call(ctx, r.Method, r.Params)
	if code == "connection" || code == "timeout" {
		c.disconnect()
	}
	if code != "" {
		return nil, code
	}
	return result, ""
}

func serve(in io.Reader, out io.Writer, path string) error {
	encoder := json.NewEncoder(out)
	var mu sync.Mutex
	emit := func(r response) error {
		mu.Lock()
		defer mu.Unlock()
		return encoder.Encode(r)
	}
	c := client{path: path, changed: func() { emit(response{Op: "remoteChanged"}) }}
	defer c.disconnect()
	scanner := bufio.NewScanner(in)
	scanner.Buffer(nil, 1<<20)
	for scanner.Scan() {
		var r request
		var result any
		code := "invalid_request"
		if json.Unmarshal(scanner.Bytes(), &r) == nil {
			result, code = c.handle(r)
		}
		if err := emit(response{Op: "remote", ID: r.ID, Result: result, Error: code}); err != nil {
			return err
		}
	}
	return scanner.Err()
}

func main() {
	if len(os.Args) == 2 && os.Args[1] == "invite" {
		code, err := invite(os.Stdin)
		if err != nil {
			fmt.Fprintln(os.Stderr, "invalid pairing input")
			os.Exit(1)
		}
		fmt.Println(code)
		return
	}
	if len(os.Args) != 1 {
		os.Exit(2)
	}
	path, err := devicePath()
	if err != nil || serve(os.Stdin, os.Stdout, path) != nil {
		os.Exit(1)
	}
}
