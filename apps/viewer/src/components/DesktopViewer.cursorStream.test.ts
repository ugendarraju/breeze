import { describe, it, expect } from 'vitest';
// Source-derived wiring guard (same approach as DesktopViewer.iceFailure.test.ts):
// the viewer has no React harness. fork: the agent leaves the cursor out of the
// frames and streams it only after set_cursor_stream=1, so the viewer must ask
// for it regardless of the Remote Cursor overlay toggle.
import source from './DesktopViewer.tsx?raw';

function cursorStreamEffect(): string {
  const send = source.indexOf("type: 'set_cursor_stream'");
  expect(send, 'set_cursor_stream send not found').toBeGreaterThan(-1);
  const start = source.lastIndexOf('useEffect(() => {', send);
  const end = source.indexOf('\n  }, [', send);
  return source.slice(start, source.indexOf('\n', end + 1));
}

describe('WebRTC cursor stream request', () => {
  it('requests the stream even when the overlay is off', () => {
    const effect = cursorStreamEffect();
    expect(effect).toContain("if (transport !== 'webrtc') return;");
    expect(effect).toContain("ch.send(JSON.stringify({ type: 'set_cursor_stream', value: 1 }))");
    expect(effect).not.toContain('showRemoteCursor ?');
  });

  it('toggling the overlay never re-runs the effect, so value 0 is never sent', () => {
    const effect = cursorStreamEffect();
    expect(effect).toMatch(/\}, \[transport, webrtcEpoch\]\);$/);
    expect(effect).not.toContain('showRemoteCursor');
    expect(source.match(/set_cursor_stream/g)).toHaveLength(1);
  });
});
