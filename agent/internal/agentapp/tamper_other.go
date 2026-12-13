//go:build !windows

package agentapp

import (
	"context"

	"github.com/breeze-rmm/agent/internal/heartbeat"
	"github.com/breeze-rmm/agent/internal/tamperguard"
)

// Tamper protection v1 is Windows-only.

func checkPreviousRunForTamper(string) {}

func startTamperGuard(*heartbeat.Heartbeat) (*tamperguard.Guard, context.CancelFunc) {
	return nil, nil
}

func noteTamperStop(*agentComponents) {}
