package main

import (
	"crypto/ecdh"
	"crypto/rand"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
)

type device struct {
	Private []byte   `json:"private_key"`
	Pair    *pairing `json:"pair,omitempty"`
}

type info struct {
	Public     []byte `json:"public_key"`
	Paired     bool   `json:"paired"`
	Device     string `json:"device_id,omitempty"`
	Station    string `json:"workstation,omitempty"`
	StationKey []byte `json:"station_key,omitempty"`
}

func (d device) info() info {
	key, _ := ecdh.X25519().NewPrivateKey(d.Private)
	result := info{Public: key.PublicKey().Bytes()}
	if d.Pair != nil {
		result.Paired = true
		result.Device = d.Pair.Device
		result.Station = d.Pair.Station
		result.StationKey = d.Pair.Public
	}
	return result
}

func openProfile(path string) (*os.Root, error) {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	if err := checkProfile(root, filepath.Base(path)); err != nil {
		root.Close()
		return nil, err
	}
	return root, nil
}

func loadDevice(path string) (device, error) {
	var d device
	root, err := openProfile(path)
	if err != nil {
		return d, err
	}
	defer root.Close()
	raw, err := root.ReadFile(filepath.Base(path))
	if errors.Is(err, os.ErrNotExist) {
		key, err := ecdh.X25519().GenerateKey(rand.Reader)
		if err != nil {
			return d, err
		}
		d.Private = key.Bytes()
		return d, d.save(path)
	}
	if err != nil {
		return d, err
	}
	clear, err := unprotect(raw)
	if err != nil || json.Unmarshal(clear, &d) != nil || len(d.Private) != keyLength ||
		(d.Pair != nil && (!d.Pair.valid() || len(d.Pair.Public) != keyLength)) {
		return device{}, errors.New("invalid device state")
	}
	return d, nil
}

func (d device) save(path string) error {
	data, err := json.Marshal(d)
	if err != nil {
		return err
	}
	protected, err := protect(data)
	if err != nil {
		return err
	}
	root, err := openProfile(path)
	if err != nil {
		return err
	}
	defer root.Close()
	temp := "remote-" + rand.Text() + ".tmp"
	file, err := root.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer root.Remove(temp)
	_, err = file.Write(protected)
	if err := errors.Join(err, file.Close()); err != nil {
		return err
	}
	return root.Rename(temp, filepath.Base(path))
}
