import { describe, it, expect, vi, afterEach } from 'vitest';
import { connectWebRTC, openReliableInputChannel, type WebRTCDeps } from './webrtc';
import { AgentSessionError, type AuthenticatedConnectionParams } from '../webrtc';

const globalScope = globalThis as Record<string, unknown>;

/**
 * Remove the global outright rather than stubbing it to `undefined` — only a
 * genuinely absent identifier reproduces the webkit2gtk ReferenceError that
 * issue #3410 is about.
 */
function removeRTCPeerConnection(): void {
  delete globalScope.RTCPeerConnection;
}

afterEach(() => {
  delete globalScope.RTCPeerConnection;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const auth: AuthenticatedConnectionParams = {
  sessionId: 'sess-3410',
  apiUrl: 'https://api.example.com',
  accessToken: 'viewer-token',
  deviceId: 'dev-1',
};

function makeDeps(): WebRTCDeps {
  return {
    videoElement: document.createElement('video'),
    cursorOverlayRef: { current: null },
    showRemoteCursorRef: { current: false },
    remoteCursorShapeRef: { current: 'default' },
    onConnected: vi.fn(),
    onDisconnected: vi.fn(),
    onFailed: vi.fn(),
    onClosed: vi.fn(),
    onAudioTrack: vi.fn(),
    onClipboardChannel: vi.fn(),
    onCursorChannelOpen: vi.fn(),
    onCursorChannelClose: vi.fn(),
    onWebRTCUnsupported: vi.fn(),
  };
}

describe('connectWebRTC — WebView without WebRTC (issue #3410)', () => {
  it('short-circuits before any signalling traffic, and resolves null to fall back', async () => {
    removeRTCPeerConnection();
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(connectWebRTC(auth, makeDeps())).resolves.toBeNull();
    // The `toBeNull` half is NOT discriminating on its own — the generic catch
    // also returns null. This assertion is the one that fails if the guard in
    // createWebRTCSession is removed.
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('logs a cause the operator can act on, not a raw ReferenceError dump', async () => {
    removeRTCPeerConnection();
    vi.stubGlobal('fetch', vi.fn());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await connectWebRTC(auth, makeDeps());

    const logged = warn.mock.calls.map((args) => args.map(String).join(' ')).join('\n');
    expect(logged).toMatch(/webrtc/i);
    // The old log was the generic 'WebRTC connection failed:' + the caught
    // ReferenceError, which reads as a transient fault rather than a permanent
    // capability gap in this WebView.
    expect(logged).not.toMatch(/WebRTC connection failed/);
    expect(logged).toMatch(/websocket/i);
  });

  it('tells the caller WebRTC is unusable, so the UI can latch it', async () => {
    removeRTCPeerConnection();
    vi.stubGlobal('fetch', vi.fn());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deps = makeDeps();

    await connectWebRTC(auth, deps);

    // Without this the discovery dies here: connectWebRTC returns null for both
    // "unsupported" and "attempt failed", so the component could never gate its
    // notice or its toolbar affordances on it.
    expect(deps.onWebRTCUnsupported).toHaveBeenCalledTimes(1);
  });

  it('does NOT report unusable when WebRTC merely fails to connect', async () => {
    // A reachable WebRTC stack whose signalling fails must stay retryable —
    // latching it as unsupported would wrongly disable WebRTC for the session.
    vi.stubGlobal(
      'RTCPeerConnection',
      class {
        iceGatheringState = 'complete';
        localDescription = { sdp: 'v=0', type: 'offer' };
        addTransceiver() {}
        createDataChannel() {
          return { close() {}, bufferedAmountLowThreshold: 0 };
        }
        async createOffer() {
          return { sdp: 'v=0', type: 'offer' };
        }
        async setLocalDescription() {}
        close() {}
      },
    );
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, headers: new Headers(), text: async () => 'boom', json: async () => ({}) })));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deps = makeDeps();

    await expect(connectWebRTC(auth, deps)).resolves.toBeNull();
    expect(deps.onWebRTCUnsupported).not.toHaveBeenCalled();
  });
});

// NOTE ON LOG-COUPLING: the assertions above match on warning prose, which is
// normally brittle. It is unavoidable here — the unsupported branch and the
// generic catch both `return null`, so the log is the ONLY observable
// difference between them. If you are rewording that warning, update these
// assertions; do not delete them, because they are the only guard on the
// branch existing at all.
//
// Deliberately NOT tested: that onFailed/onConnected stay unfired. Those are
// only ever invoked from a live `pc.onconnectionstatechange` handler, so any
// throw from createWebRTCSession skips them regardless of this PR's changes —
// such a test passes under every mutation and guards nothing.


describe('connectWebRTC — capture failure diagnostics (#4162)', () => {
  it('propagates the agent diagnosis instead of returning null for fallback', async () => {
    vi.stubGlobal('RTCPeerConnection', class {
      iceGatheringState = 'complete';
      localDescription = { sdp: 'v=0', type: 'offer' };
      addTransceiver() {}
      createDataChannel() { return { close() {}, bufferedAmountLowThreshold: 0 }; }
      async createOffer() { return this.localDescription; }
      async setLocalDescription() {}
      close() {}
    });
    const message = 'no display attached — open the lid or attach an external display';
    let polls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      let body: unknown = {};
      if (url.includes('/ice-servers')) body = { iceServers: [] };
      if (url.includes('/viewer/session')) {
        polls += 1;
        body = { status: 'failed', errorMessage: message };
      }
      return { ok: true, status: 200, headers: new Headers(), json: async () => body };
    }));

    const error = await connectWebRTC(auth, makeDeps()).catch((err) => err);
    expect(error).toBeInstanceOf(AgentSessionError);
    expect(error.message).toBe(message);
    expect(polls).toBe(1);
  });
});

// #6818: the consent-wait notice only reaches DesktopViewer if connectWebRTC
// forwards the hook to createWebRTCSession.
describe('connectWebRTC — consent wait (#6818)', () => {
  class FakePeer {
    iceGatheringState = 'complete';
    localDescription = { sdp: 'v=0 fake-sdp', type: 'offer' };
    ontrack: unknown = null;
    onicegatheringstatechange: unknown = null;
    onconnectionstatechange: unknown = null;
    ondatachannel: unknown = null;
    addTransceiver() {}
    createDataChannel() {
      return { bufferedAmountLowThreshold: 0, close() {} };
    }
    async createOffer() {
      return { sdp: 'v=0 fake-sdp', type: 'offer' };
    }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() {}
  }

  it('forwards onAwaitingUserApproval while the agent waits on the consent dialog', async () => {
    vi.stubGlobal('RTCPeerConnection', FakePeer);
    vi.stubGlobal('RTCSessionDescription', class { constructor(public init: unknown) {} });
    let polls = 0;
    const json = (body: unknown) => ({
      ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body),
    });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/ice-servers')) return json({ iceServers: [] });
      if (url.includes('/viewer/offer')) return json({ ok: true });
      polls += 1;
      return json({
        status: 'connecting',
        promptMode: 'consent',
        answerTimeoutMs: 77_000,
        webrtcAnswer: polls < 2 ? null : 'v=0 answer-sdp',
      });
    }));

    const deps = makeDeps();
    deps.onAwaitingUserApproval = vi.fn();
    await expect(connectWebRTC(auth, deps)).resolves.not.toBeNull();
    expect(deps.onAwaitingUserApproval).toHaveBeenCalledOnce();
  });
});

describe('openReliableInputChannel — input-r (W03, #8239)', () => {
  it('opens input-r ordered and fully reliable: no maxRetransmits, no maxPacketLifeTime', () => {
    const channel = { label: 'input-r' } as unknown as RTCDataChannel;
    const createDataChannel = vi.fn(() => channel);
    const pc = { createDataChannel, signalingState: 'stable' } as unknown as RTCPeerConnection;
    expect(openReliableInputChannel(pc)).toBe(channel);
    expect(createDataChannel).toHaveBeenCalledWith('input-r', { ordered: true });
  });

  it('returns null on a closed peer connection or when createDataChannel throws', () => {
    const closedCreate = vi.fn();
    const closed = { createDataChannel: closedCreate, signalingState: 'closed' } as unknown as RTCPeerConnection;
    expect(openReliableInputChannel(closed)).toBeNull();
    expect(closedCreate).not.toHaveBeenCalled();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const throwing = {
      createDataChannel: vi.fn(() => { throw new Error('InvalidStateError'); }),
      signalingState: 'stable',
    } as unknown as RTCPeerConnection;
    expect(openReliableInputChannel(throwing)).toBeNull();
  });
});

// fork: the agent leaves the cursor out of the frames, so the overlay mode must
// never leave the user with no cursor when Windows reports it hidden (v=0).
describe('connectWebRTC — cursor channel in overlay mode', () => {
  class CursorPeer {
    static last: CursorPeer | null = null;
    iceGatheringState = 'complete';
    localDescription = { sdp: 'v=0 fake-sdp', type: 'offer' };
    ontrack: unknown = null;
    onicegatheringstatechange: unknown = null;
    onconnectionstatechange: unknown = null;
    ondatachannel: ((ev: { channel: unknown }) => void) | null = null;
    constructor() { CursorPeer.last = this; }
    addTransceiver() {}
    createDataChannel() { return { bufferedAmountLowThreshold: 0, close() {} }; }
    async createOffer() { return this.localDescription; }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() {}
  }

  async function openCursorChannel(shape = 'text') {
    vi.stubGlobal('RTCPeerConnection', CursorPeer);
    vi.stubGlobal('RTCSessionDescription', class { constructor(public init: unknown) {} });
    const json = (body: unknown) => ({
      ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body),
    });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/ice-servers')) return json({ iceServers: [] });
      if (url.includes('/viewer/offer')) return json({ ok: true });
      return json({ status: 'connecting', webrtcAnswer: 'v=0 answer-sdp' });
    }));
    const deps = makeDeps();
    const video = deps.videoElement as HTMLVideoElement;
    Object.defineProperty(video, 'videoWidth', { value: 1920 });
    Object.defineProperty(video, 'videoHeight', { value: 1080 });
    video.style.cursor = 'none'; // what DesktopViewer sets in overlay mode
    const parent = document.createElement('div');
    const overlay = document.createElement('div');
    overlay.style.display = 'block';
    parent.appendChild(overlay);
    deps.cursorOverlayRef = { current: overlay };
    deps.showRemoteCursorRef = { current: true };
    await expect(connectWebRTC(auth, deps)).resolves.not.toBeNull();
    const channel: { label: string; onmessage?: (msg: { data: string }) => void } = { label: 'cursor' };
    CursorPeer.last!.ondatachannel!({ channel });
    const send = (msg: object) => channel.onmessage!({ data: JSON.stringify(msg) });
    send({ x: 10, y: 10, v: 1, s: shape });
    return { video, overlay, send };
  }

  it('v=0 hides the overlay and shows the local cursor with the remote shape', async () => {
    const { video, overlay, send } = await openCursorChannel('text');
    expect(video.style.cursor).toBe('none');
    send({ x: 10, y: 10, v: 0 });
    expect(overlay.style.display).toBe('none');
    expect(video.style.cursor).toBe('text');
  });

  it('v=0 falls back to the default cursor when the last shape is none', async () => {
    const { video, send } = await openCursorChannel('none');
    send({ x: 10, y: 10, v: 0 });
    expect(video.style.cursor).toBe('default');
  });

  it('v=1 after v=0 restores the overlay and hides the local cursor again', async () => {
    const { video, overlay, send } = await openCursorChannel('pointer');
    send({ x: 10, y: 10, v: 0 });
    send({ x: 20, y: 20, v: 1 });
    expect(overlay.style.display).toBe('block');
    expect(video.style.cursor).toBe('none');
  });
});
