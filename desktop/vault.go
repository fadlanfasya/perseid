package main

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"golang.org/x/crypto/scrypt"
)

type VaultStatus struct {
	Unlocked      bool `json:"unlocked"`
	HasPassphrase bool `json:"hasPassphrase"`
	SecretCount   int  `json:"secretCount"`
}

type VaultSecretItem struct {
	EnvironmentID   string `json:"environmentId"`
	EnvironmentName string `json:"environmentName"`
	VariableID      string `json:"variableId"`
	Key             string `json:"key"`
	Enabled         bool   `json:"enabled"`
	HasValue        bool   `json:"hasValue"`
	Value           string `json:"value,omitempty"`
}

type VaultUnlockResult struct {
	OK     bool        `json:"ok"`
	Status VaultStatus `json:"status"`
	Error  string      `json:"error,omitempty"`
}

type VaultSecretsResult struct {
	Unlocked bool              `json:"unlocked"`
	Items    []VaultSecretItem `json:"items"`
}

type VaultRevealResult struct {
	OK    bool   `json:"ok"`
	Value string `json:"value,omitempty"`
	Error string `json:"error,omitempty"`
}

type vaultMetaFile struct {
	SaltBase64 string `json:"saltBase64,omitempty"`
	HashBase64 string `json:"hashBase64,omitempty"`
}

type VaultManager struct {
	mu       sync.Mutex
	metaPath string
	meta     vaultMetaFile
	unlocked bool
}

func NewVaultManager(userDataDir string) *VaultManager {
	vm := &VaultManager{
		metaPath: filepath.Join(userDataDir, "vault-meta.json"),
		unlocked: false, // Locked by default on startup
	}
	if raw, err := os.ReadFile(vm.metaPath); err == nil {
		var parsed vaultMetaFile
		if json.Unmarshal(raw, &parsed) == nil {
			vm.meta = parsed
		}
	}
	return vm
}

func hashPassphrase(passphrase string, salt []byte) ([]byte, error) {
	return scrypt.Key([]byte(passphrase), salt, 16384, 8, 1, 32)
}

func (vm *VaultManager) hasPassphraseLocked() bool {
	return vm.meta.SaltBase64 != "" && vm.meta.HashBase64 != ""
}

func (vm *VaultManager) verifyPassphraseLocked(passphrase string) bool {
	if !vm.hasPassphraseLocked() {
		return true
	}
	salt, err := base64.StdEncoding.DecodeString(vm.meta.SaltBase64)
	if err != nil {
		return false
	}
	expected, err := base64.StdEncoding.DecodeString(vm.meta.HashBase64)
	if err != nil {
		return false
	}
	actual, err := hashPassphrase(passphrase, salt)
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare(actual, expected) == 1
}

func (vm *VaultManager) Status(secretCount int) VaultStatus {
	vm.mu.Lock()
	defer vm.mu.Unlock()
	return VaultStatus{
		Unlocked:      vm.unlocked,
		HasPassphrase: vm.hasPassphraseLocked(),
		SecretCount:   secretCount,
	}
}

func (vm *VaultManager) IsUnlocked() bool {
	vm.mu.Lock()
	defer vm.mu.Unlock()
	return vm.unlocked
}

func (vm *VaultManager) Lock(secretCount int) VaultStatus {
	vm.mu.Lock()
	defer vm.mu.Unlock()
	vm.unlocked = false
	return VaultStatus{
		Unlocked:      false,
		HasPassphrase: vm.hasPassphraseLocked(),
		SecretCount:   secretCount,
	}
}

func (vm *VaultManager) Unlock(passphrase string, secretCount int) VaultUnlockResult {
	vm.mu.Lock()
	defer vm.mu.Unlock()
	if vm.hasPassphraseLocked() && !vm.verifyPassphraseLocked(passphrase) {
		return VaultUnlockResult{
			OK: false,
			Status: VaultStatus{
				Unlocked:      vm.unlocked,
				HasPassphrase: true,
				SecretCount:   secretCount,
			},
			Error: "Incorrect vault PIN or passphrase.",
		}
	}
	vm.unlocked = true
	return VaultUnlockResult{
		OK: true,
		Status: VaultStatus{
			Unlocked:      true,
			HasPassphrase: vm.hasPassphraseLocked(),
			SecretCount:   secretCount,
		},
	}
}

func (vm *VaultManager) SetupPassphrase(currentPassphrase string, newPassphrase *string, secretCount int) VaultUnlockResult {
	vm.mu.Lock()
	defer vm.mu.Unlock()

	if vm.hasPassphraseLocked() && !vm.verifyPassphraseLocked(currentPassphrase) {
		return VaultUnlockResult{
			OK: false,
			Status: VaultStatus{
				Unlocked:      vm.unlocked,
				HasPassphrase: true,
				SecretCount:   secretCount,
			},
			Error: "Current vault PIN or passphrase is incorrect.",
		}
	}

	if newPassphrase == nil || strings.TrimSpace(*newPassphrase) == "" {
		vm.meta = vaultMetaFile{}
		_ = os.Remove(vm.metaPath)
		vm.unlocked = true
		return VaultUnlockResult{
			OK: true,
			Status: VaultStatus{
				Unlocked:      true,
				HasPassphrase: false,
				SecretCount:   secretCount,
			},
		}
	}

	pass := *newPassphrase
	if len(pass) < 4 {
		return VaultUnlockResult{
			OK: false,
			Status: VaultStatus{
				Unlocked:      vm.unlocked,
				HasPassphrase: vm.hasPassphraseLocked(),
				SecretCount:   secretCount,
			},
			Error: "Vault PIN or passphrase must be at least 4 characters.",
		}
	}

	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return VaultUnlockResult{
			OK:     false,
			Status: VaultStatus{Unlocked: vm.unlocked, HasPassphrase: vm.hasPassphraseLocked(), SecretCount: secretCount},
			Error:  "Failed to generate salt.",
		}
	}
	hash, err := hashPassphrase(pass, salt)
	if err != nil {
		return VaultUnlockResult{
			OK:     false,
			Status: VaultStatus{Unlocked: vm.unlocked, HasPassphrase: vm.hasPassphraseLocked(), SecretCount: secretCount},
			Error:  "Failed to hash passphrase.",
		}
	}

	nextMeta := vaultMetaFile{
		SaltBase64: base64.StdEncoding.EncodeToString(salt),
		HashBase64: base64.StdEncoding.EncodeToString(hash),
	}
	raw, err := json.MarshalIndent(nextMeta, "", "  ")
	if err != nil {
		return VaultUnlockResult{
			OK:     false,
			Status: VaultStatus{Unlocked: vm.unlocked, HasPassphrase: vm.hasPassphraseLocked(), SecretCount: secretCount},
			Error:  err.Error(),
		}
	}
	if err := atomicWriteFile(vm.metaPath, append(raw, '\n'), 0o600); err != nil {
		return VaultUnlockResult{
			OK:     false,
			Status: VaultStatus{Unlocked: vm.unlocked, HasPassphrase: vm.hasPassphraseLocked(), SecretCount: secretCount},
			Error:  err.Error(),
		}
	}
	vm.meta = nextMeta
	vm.unlocked = true
	return VaultUnlockResult{
		OK: true,
		Status: VaultStatus{
			Unlocked:      true,
			HasPassphrase: true,
			SecretCount:   secretCount,
		},
	}
}
