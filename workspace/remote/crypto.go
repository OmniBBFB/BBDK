package main

// Adapted from agent-done/internal/remote/crypto.go (see LICENSE.agent-done).

import (
	"crypto/ecdh"
	"crypto/rand"
	"errors"

	"github.com/cisco/go-hpke"
)

const (
	controlInfo = "agent-done/control/v1"
	pairingInfo = "agent-done/workspace-pairing/v1"
	maxPayload  = 256 << 10
	keyLength   = 32
	tagLength   = 16
)

type channelKeys struct {
	suite   hpke.CipherSuite
	private hpke.KEMPrivateKey
	peer    hpke.KEMPublicKey
}

func newKeys(private, peer []byte) (*channelKeys, error) {
	own, err := ecdh.X25519().NewPrivateKey(private)
	if err != nil {
		return nil, err
	}
	other, err := ecdh.X25519().NewPublicKey(peer)
	if err != nil {
		return nil, err
	}
	if _, err := own.ECDH(other); err != nil {
		return nil, err
	}
	suite, err := hpke.AssembleCipherSuite(hpke.DHKEM_X25519, hpke.KDF_HKDF_SHA256, hpke.AEAD_CHACHA20POLY1305)
	if err != nil {
		return nil, err
	}
	key, err := suite.KEM.DeserializePrivateKey(private)
	if err != nil {
		return nil, err
	}
	public, err := suite.KEM.DeserializePublicKey(peer)
	if err != nil {
		return nil, err
	}
	return &channelKeys{suite, key, public}, nil
}

func (k *channelKeys) seal(info string, aad, clear []byte) ([]byte, error) {
	if len(clear) > maxPayload-keyLength-tagLength {
		return nil, errors.New("oversized message")
	}
	enc, sender, err := hpke.SetupAuthS(k.suite, rand.Reader, k.peer, k.private, []byte(info))
	if err != nil {
		return nil, err
	}
	return append(enc, sender.Seal(aad, clear)...), nil
}

func (k *channelKeys) open(info string, aad, packet []byte) ([]byte, error) {
	if len(packet) < keyLength+tagLength || len(packet) > maxPayload {
		return nil, errors.New("invalid packet length")
	}
	receiver, err := hpke.SetupAuthR(k.suite, k.private, k.peer, packet[:keyLength], []byte(info))
	if err != nil {
		return nil, err
	}
	return receiver.Open(aad, packet[keyLength:])
}

func routeAAD(from, to string) []byte {
	return []byte(controlInfo + "\n" + from + "\n" + to)
}
