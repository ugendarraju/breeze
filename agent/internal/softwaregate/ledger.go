package softwaregate

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// LedgerFile is the gate ledger's name in the agent data dir.
const LedgerFile = "software_update_gate.json"

const ledgerVersion = 1

// Gate states persisted in the ledger.
const (
	stateAsking   = "asking"
	stateIdleWait = "idle_wait"
)

// Ledger is the one active gate on this device. It follows the
// patching.DeferralLedger pattern: best effort, written atomically, and the
// deadline is enforced on its own (a lost ledger loses the postponement count
// and the gate, never moves the deadline later).
type Ledger struct {
	Version   int    `json:"version"`
	CommandID string `json:"commandId"`
	// AgentID is the enrollment the gate was issued to. A ledger written for
	// another enrollment is discarded on load.
	AgentID string `json:"agentId"`

	Payload Payload `json:"payload"`

	State         string    `json:"state"`
	PostponesUsed int       `json:"postponesUsed"`
	NextAskAt     time.Time `json:"nextAskAt,omitempty"`
	// RetryAskAt is set when the last ask reached nobody (no helper, the
	// helper was busy with another prompt, a transport error); the ask is
	// retried then without spending a postponement.
	RetryAskAt time.Time `json:"retryAskAt,omitempty"`
	Warned     bool      `json:"warned,omitempty"`
	// WarnedAt is when the 5-minute warning went out; the deadline run waits
	// at least that long after it (Ledger.goAt).
	WarnedAt time.Time `json:"warnedAt,omitempty"`
	// Reason is set once the gate has decided to go. It is saved BEFORE the
	// result is handed off, so a crash in between re-sends the same answer
	// rather than asking the user again.
	Reason    string    `json:"reason,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
}

func newLedger(commandID, agentID string, p Payload, now time.Time) Ledger {
	return Ledger{
		Version:   ledgerVersion,
		CommandID: commandID,
		AgentID:   agentID,
		Payload:   p,
		State:     stateAsking,
		CreatedAt: now.UTC(),
	}
}

// LedgerPath returns the ledger's path under dataDir.
func LedgerPath(dataDir string) string {
	return filepath.Join(dataDir, LedgerFile)
}

// loadLedger reads the ledger. ok is false when there is none, or when it is
// unreadable, corrupt or belongs to another enrollment (those are removed).
func loadLedger(path, agentID string) (Ledger, bool) {
	data, err := os.ReadFile(path)
	if err != nil {
		if !os.IsNotExist(err) {
			log.Warn("software update gate ledger unreadable; gate not re-armed", "path", path, "error", err.Error())
		}
		return Ledger{}, false
	}
	var l Ledger
	if err := json.Unmarshal(data, &l); err != nil || l.Version != ledgerVersion || l.CommandID == "" ||
		l.Payload.DeadlineAt.IsZero() {
		log.Warn("software update gate ledger is corrupt; discarding it", "path", path)
		_ = os.Remove(path)
		return Ledger{}, false
	}
	if l.AgentID != agentID {
		log.Info("software update gate ledger belongs to another enrollment; discarding it",
			"commandId", l.CommandID)
		_ = os.Remove(path)
		return Ledger{}, false
	}
	if l.State != stateAsking && l.State != stateIdleWait {
		l.State = stateIdleWait
	}
	return l, true
}

// saveLedger writes l atomically (temp file, fsync, rename).
func saveLedger(path string, l Ledger) error {
	data, err := json.Marshal(l)
	if err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, LedgerFile+".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer func() { _ = os.Remove(tmpName) }()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		return fmt.Errorf("rename gate ledger into place: %w", err)
	}
	return nil
}

func removeLedger(path string) {
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		log.Warn("failed to remove software update gate ledger", "path", path, "error", err.Error())
	}
}
