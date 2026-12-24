package main

import (
	"crypto/ecdh"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"regexp"
	"strings"
)

type route struct {
	URL     string `json:"relay_url"`
	Device  string `json:"device_id"`
	Station string `json:"workstation"`
	Token   string `json:"token"`
}

type pairing struct {
	route
	Public []byte `json:"workstation_public_key"`
}

var (
	deviceID = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`)
	token    = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
	errPair  = errors.New("invalid_pairing")
)

func (r route) valid() bool {
	u, err := url.Parse(r.URL)
	return err == nil && len(r.URL) <= 2048 && u.Scheme == "wss" && u.Hostname() != "" &&
		u.EscapedPath() == "/v1/connect" && u.User == nil && u.RawQuery == "" && !u.ForceQuery && u.Fragment == "" &&
		deviceID.MatchString(r.Device) && deviceID.MatchString(r.Station) && r.Device != r.Station && token.MatchString(r.Token)
}

// Only the workstation creates invitations. The trusted copy of its public key
// travels with the encrypted route and is pinned after a successful round trip.
func invite(input io.Reader) (string, error) {
	var request struct {
		route
		Client  []byte `json:"client_public_key"`
		Private []byte `json:"private_key"`
	}
	raw, err := io.ReadAll(io.LimitReader(input, 16<<10))
	if err != nil || json.Unmarshal(raw, &request) != nil || !request.valid() {
		return "", errPair
	}
	own, err := ecdh.X25519().NewPrivateKey(request.Private)
	if err != nil {
		return "", errPair
	}
	keys, err := newKeys(request.Private, request.Client)
	if err != nil {
		return "", errPair
	}
	pub := own.PublicKey().Bytes()
	plain, err := json.Marshal(request.route)
	if err != nil {
		return "", err
	}
	sealed, err := keys.seal(pairingInfo, pub, plain)
	if err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(append(pub, sealed...)), nil
}

func readInvite(code string, private []byte) (*pairing, error) {
	if len(code) > 16<<10 {
		return nil, errPair
	}
	raw, err := base64.RawURLEncoding.Strict().DecodeString(strings.TrimSpace(code))
	if err != nil || len(raw) <= keyLength {
		return nil, errPair
	}
	p := &pairing{Public: raw[:keyLength]}
	keys, err := newKeys(private, p.Public)
	if err != nil {
		return nil, errPair
	}
	plain, err := keys.open(pairingInfo, p.Public, raw[keyLength:])
	if err != nil || json.Unmarshal(plain, &p.route) != nil || !p.valid() {
		return nil, errPair
	}
	return p, nil
}
