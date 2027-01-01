package rtc

import (
	"encoding/json"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

func TestRegisteredCodecsIncludeBothH264HighAndHEVCProfile1(t *testing.T) {
	specs := RegisteredVideoCodecs(true, false)
	seen := map[string]bool{}
	for _, s := range specs {
		seen[s.SDPFmtpLine] = true
	}
	for _, want := range []string{FmtpHEVCProfile1, FmtpH264High, FmtpH264ConHigh, FmtpH264Main, FmtpH264Baseline} {
		if !seen[want] {
			t.Fatalf("missing required codec fmtp %q in RegisteredVideoCodecs", want)
		}
	}
	if specs[0].SDPFmtpLine != FmtpHEVCProfile1 {
		t.Fatalf("expected HEVC first when preferHEVC=true, got %+v", specs[0])
	}

	me := &webrtc.MediaEngine{}
	if err := RegisterCodecs(me, false, true, true); err != nil {
		t.Fatalf("RegisterCodecs: %v", err)
	}
}

func TestChannelTrackerFiltersStaleMotionAndEchoesPing(t *testing.T) {
	var tr ChannelTracker

	// Monotonic motion seq accepted; stale/duplicate dropped.
	if _, ok := tr.HandleMotion([]byte(`{"type":"pointer","action":"move","x":0.5,"y":0.5,"seq":10}`)); ok {
		t.Fatal("pointer move should not produce reply")
	}
	tr.HandleMotion([]byte(`{"type":"pointer","action":"move","x":0.5,"y":0.5,"seq":9}`))  // stale
	tr.HandleMotion([]byte(`{"type":"pointer","action":"move","x":0.5,"y":0.5,"seq":10}`)) // duplicate
	tr.HandleMotion([]byte(`{"type":"pointer","action":"move","x":0.6,"y":0.6,"seq":11}`)) // newer

	reply, ok := tr.HandleMotion([]byte(`{"type":"ping","id":"m1"}`))
	if !ok {
		t.Fatal("expected pong reply for motion ping")
	}
	var pong map[string]any
	if err := json.Unmarshal(reply, &pong); err != nil || pong["type"] != "pong" || pong["channel"] != "motion" {
		t.Fatalf("unexpected motion pong: %s", string(reply))
	}

	inReply, ok := tr.HandleInput([]byte(`{"type":"ping","id":42}`))
	if !ok {
		t.Fatal("expected pong reply for input ping")
	}
	if !strings.Contains(string(inReply), `"channel":"input"`) {
		t.Fatalf("unexpected input pong: %s", string(inReply))
	}

	tr.HandleInput([]byte(`{"type":"pointer","action":"click","x":0.2,"y":0.3}`))
	tr.HandleInput([]byte(`not-json`))

	snap := tr.Snapshot()
	if snap.MotionAccepted != 2 || snap.MotionDroppedStale != 2 || snap.InputAccepted != 1 || snap.PingsResponded != 2 || snap.InvalidDropped != 1 {
		t.Fatalf("unexpected counters: %+v", snap)
	}
}

func TestLoopbackSenderPortRangeAndDualDataChannels(t *testing.T) {
	offerCh := make(chan string, 1)
	connectedCh := make(chan struct{}, 1)
	var iceMu sync.Mutex
	var senderICE []webrtc.ICECandidateInit

	sender, err := NewSender(Options{
		Audio:         true,
		PreferHEVC:    false,
		PreferConHigh: false,
		StartBitrate:  4_000_000,
		MaxBitrate:    12_000_000,
	}, Handlers{
		OnOffer: func(sdp string) {
			offerCh <- sdp
		},
		OnICE: func(c webrtc.ICECandidateInit) {
			iceMu.Lock()
			senderICE = append(senderICE, c)
			iceMu.Unlock()
		},
		OnState: func(st string) {
			if st == "connected" {
				select {
				case connectedCh <- struct{}{}:
				default:
				}
			}
		},
	})
	if err != nil {
		t.Fatalf("NewSender: %v", err)
	}
	defer func() { _ = sender.Close() }()

	offerSDP := <-offerCh
	if !strings.Contains(offerSDP, "64001f") || !strings.Contains(offerSDP, "640c1f") {
		t.Fatalf("offer SDP must advertise both 64001f and 640c1f H.264 profiles")
	}

	// Build a local Pion receiver PeerConnection to verify full handshake + UDP port range + dual DCs.
	rcvME := &webrtc.MediaEngine{}
	if err := RegisterCodecs(rcvME, false, false, true); err != nil {
		t.Fatalf("receiver RegisterCodecs: %v", err)
	}
	rcvPC, err := webrtc.NewAPI(webrtc.WithMediaEngine(rcvME)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatalf("receiver NewPeerConnection: %v", err)
	}
	defer func() { _ = rcvPC.Close() }()

	inputPongCh := make(chan string, 1)
	motionPongCh := make(chan string, 1)

	rcvPC.OnDataChannel(func(dc *webrtc.DataChannel) {
		if dc.Label() == "input" {
			dc.OnOpen(func() {
				_ = dc.SendText(`{"type":"ping","id":"in-1"}`)
			})
			dc.OnMessage(func(msg webrtc.DataChannelMessage) {
				select {
				case inputPongCh <- string(msg.Data):
				default:
				}
			})
		}
	})

	unordered, maxRetx, neg, mid := false, uint16(0), true, MotionChannelID
	motionDC, err := rcvPC.CreateDataChannel("motion", &webrtc.DataChannelInit{
		Ordered:        &unordered,
		MaxRetransmits: &maxRetx,
		Negotiated:     &neg,
		ID:             &mid,
	})
	if err != nil {
		t.Fatalf("receiver CreateDataChannel motion: %v", err)
	}
	motionDC.OnOpen(func() {
		_ = motionDC.SendText(`{"type":"ping","id":"mo-1"}`)
	})
	motionDC.OnMessage(func(msg webrtc.DataChannelMessage) {
		select {
		case motionPongCh <- string(msg.Data):
		default:
				}
	})

	rcvPC.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c != nil {
			_ = sender.AddICE(c.ToJSON())
		}
	})

	if err := rcvPC.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offerSDP}); err != nil {
		t.Fatalf("receiver SetRemoteDescription: %v", err)
	}
	ans, err := rcvPC.CreateAnswer(nil)
	if err != nil {
		t.Fatalf("receiver CreateAnswer: %v", err)
	}
	if err := rcvPC.SetLocalDescription(ans); err != nil {
		t.Fatalf("receiver SetLocalDescription: %v", err)
	}
	if err := sender.SetAnswer(ans.SDP); err != nil {
		t.Fatalf("sender SetAnswer: %v", err)
	}

	// Feed gathered sender ICE candidates into receiver and assert UDP port range 49152..65535.
	deadline := time.Now().Add(5 * time.Second)
	fed := 0
	for {
		iceMu.Lock()
		for fed < len(senderICE) {
			c := senderICE[fed]
			fed++
			fields := strings.Fields(c.Candidate)
			if len(fields) >= 6 && strings.EqualFold(fields[2], "udp") {
				port, err := strconv.Atoi(fields[5])
				if err == nil && (port < int(EphemeralUDPPortMin) || port > int(EphemeralUDPPortMax)) {
					iceMu.Unlock()
					t.Fatalf("sender UDP ICE candidate port %d outside Tailscale ACL range [%d,%d]: %s",
						port, EphemeralUDPPortMin, EphemeralUDPPortMax, c.Candidate)
				}
			}
			_ = rcvPC.AddICECandidate(c)
		}
		iceMu.Unlock()

		select {
		case <-connectedCh:
			goto connected
		case <-time.After(25 * time.Millisecond):
			if time.Now().After(deadline) {
				t.Fatal("timed out waiting for loopback PeerConnection connected")
			}
		}
	}

connected:
	select {
	case msg := <-inputPongCh:
		if !strings.Contains(msg, `"channel":"input"`) {
			t.Fatalf("unexpected input pong: %s", msg)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for input DataChannel pong")
	}

	select {
	case msg := <-motionPongCh:
		if !strings.Contains(msg, `"channel":"motion"`) {
			t.Fatalf("unexpected motion pong: %s", msg)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for motion DataChannel pong")
	}
}
