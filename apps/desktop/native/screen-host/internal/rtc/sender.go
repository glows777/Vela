package rtc

import (
	"errors"
	"fmt"
	"math"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/interceptor/pkg/cc"
	"github.com/pion/interceptor/pkg/gcc"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/rtp/codecs"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"

	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/encoder"
)

const (
	defaultStartBitrate = 4_000_000
	defaultMaxBitrate   = 12_000_000
	defaultMinBitrate   = 1_000_000
	rtpMTU              = 1200
)

// Options configures a single WebRTC sender session.
type Options struct {
	Audio         bool
	PreferHEVC    bool
	HEVC444       bool
	PreferConHigh bool
	StartBitrate  int
	MaxBitrate    int
	MinBitrate    int
	Hold          bool
}

// Handlers receives asynchronous callbacks from the WebRTC PeerConnection.
type Handlers struct {
	OnOffer         func(sdp string)
	OnICE           func(candidate webrtc.ICECandidateInit)
	OnState         func(state string)
	OnCodecBound    func(mode encoder.CodecMode, mimeType, fmtp string)
	OnTargetBitrate func(bps int)
	OnPLI           func()
	OnMotion        func(raw []byte)
	OnInput         func(raw []byte)
}

// Stats summarizes live sender metrics for 2-second rtc_stats reporting.
type Stats struct {
	Codec            string
	FPS              float64
	Kbps             float64
	TargetKbps       float64
	RTTMs            *float64
	Path             string
	FramesSent       uint64
	AudioPacketsSent uint64
	DataChannels     ChannelCounters
}

// multiCodecVideoTrack implements webrtc.TrackLocal so a single PeerConnection
// offer can advertise H.265 + all H.264 profiles and bind dynamically to
// whichever codec the remote peer selects in its SDP answer.
type multiCodecVideoTrack struct {
	id          string
	streamID    string
	mu          sync.Mutex
	bound       bool
	codec       webrtc.RTPCodecParameters
	ssrc        webrtc.SSRC
	writeStream webrtc.TrackLocalWriter
	pk          rtp.Packetizer
	playoutExt  uint8
	t0          time.Time
	adv         uint64
	onBound     func(webrtc.RTPCodecParameters)
}

func (t *multiCodecVideoTrack) ID() string              { return t.id }
func (t *multiCodecVideoTrack) RID() string             { return "" }
func (t *multiCodecVideoTrack) StreamID() string        { return t.streamID }
func (t *multiCodecVideoTrack) Kind() webrtc.RTPCodecType { return webrtc.RTPCodecTypeVideo }

func (t *multiCodecVideoTrack) Bind(ctx webrtc.TrackLocalContext) (webrtc.RTPCodecParameters, error) {
	params := ctx.CodecParameters()
	if len(params) == 0 {
		return webrtc.RTPCodecParameters{}, webrtc.ErrUnsupportedCodec
	}
	chosen := params[0]

	var pl rtp.Payloader
	switch {
	case strings.EqualFold(chosen.MimeType, webrtc.MimeTypeH265):
		pl = &codecs.H265Payloader{}
	case strings.EqualFold(chosen.MimeType, webrtc.MimeTypeH264):
		pl = &codecs.H264Payloader{}
	default:
		return webrtc.RTPCodecParameters{}, webrtc.ErrUnsupportedCodec
	}

	var playoutID uint8
	for _, ext := range ctx.HeaderExtensions() {
		if ext.URI == PlayoutDelayURI {
			playoutID = uint8(ext.ID)
		}
	}

	t.mu.Lock()
	t.bound = true
	t.codec = chosen
	t.ssrc = ctx.SSRC()
	t.writeStream = ctx.WriteStream()
	t.playoutExt = playoutID
	t.pk = rtp.NewPacketizerWithOptions(rtpMTU, pl, rtp.NewRandomSequencer(), chosen.ClockRate)
	t.t0 = time.Time{}
	t.adv = 0
	cb := t.onBound
	t.mu.Unlock()

	if cb != nil {
		cb(chosen)
	}
	return chosen, nil
}

func (t *multiCodecVideoTrack) Unbind(_ webrtc.TrackLocalContext) error {
	t.mu.Lock()
	t.bound = false
	t.writeStream = nil
	t.pk = nil
	t.mu.Unlock()
	return nil
}

func (t *multiCodecVideoTrack) WriteAU(au []byte, at time.Time) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if !t.bound || t.pk == nil || t.writeStream == nil {
		return 0, nil
	}
	if t.t0.IsZero() {
		t.t0 = at
	}
	if d := at.Sub(t.t0); d > 0 {
		if want := uint64(d.Microseconds()) * 90 / 1000; want > t.adv {
			t.pk.SkipSamples(uint32(want - t.adv))
			t.adv = want
		}
	}
	pkts := t.pk.Packetize(au, 0)
	var ext []byte
	if t.playoutExt != 0 && len(pkts) > 0 {
		ext, _ = (&rtp.PlayoutDelayExtension{MinDelay: 0, MaxDelay: 10}).Marshal() // 100 ms max playout delay
	}
	var firstErr error
	for _, p := range pkts {
		p.Header.PayloadType = uint8(t.codec.PayloadType)
		p.Header.SSRC = uint32(t.ssrc)
		if ext != nil {
			_ = p.SetExtension(t.playoutExt, ext)
		}
		if _, err := t.writeStream.WriteRTP(&p.Header, p.Payload); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return len(pkts), firstErr
}

// Sender manages one PeerConnection, its video/audio tracks, GCC BWE, and dual DataChannels.
type Sender struct {
	opts       Options
	handlers   Handlers
	pc         *webrtc.PeerConnection
	videoTrack *multiCodecVideoTrack
	audioTrack *webrtc.TrackLocalStaticSample
	audioTx    *webrtc.RTPSender
	dcTracker  ChannelTracker

	iceMu    sync.Mutex
	answered bool
	earlyICE []webrtc.ICECandidateInit

	mu          sync.Mutex
	closed      bool
	connected   bool
	audioOff    bool
	boundMode   encoder.CodecMode
	minBitrate  int
	maxBitrate  int
	targetBps   int
	hold        bool
	lastStatAt  time.Time
	lastFrames  uint64
	lastBytes   uint64
	framesSent  atomic.Uint64
	bytesSent   atomic.Uint64
	audioSent   atomic.Uint64
	lastRTTMs   atomic.Int64 // stored as microseconds; <0 means unknown
	selectedIce atomic.Value // string
}

// NewSender creates a PeerConnection with UDP ephemeral ports pinned to
// 49152-65535, dual H.264 High profiles (`640c1f` + `64001f`) + H.265
// `profile-id=1`, optional Opus audio, and `input` + `motion` (id=100) DataChannels.
func NewSender(opts Options, handlers Handlers) (*Sender, error) {
	if opts.MaxBitrate <= 0 {
		opts.MaxBitrate = defaultMaxBitrate
	}
	if opts.StartBitrate <= 0 || opts.StartBitrate > opts.MaxBitrate {
		opts.StartBitrate = min(defaultStartBitrate, opts.MaxBitrate)
	}
	if opts.MinBitrate <= 0 || opts.MinBitrate > opts.MaxBitrate {
		opts.MinBitrate = min(defaultMinBitrate, opts.MaxBitrate/2)
	}
	if opts.MinBitrate < 300_000 {
		opts.MinBitrate = 300_000
	}

	me := &webrtc.MediaEngine{}
	if err := RegisterCodecs(me, opts.PreferHEVC, opts.PreferConHigh, opts.Audio); err != nil {
		return nil, err
	}

	ir := &interceptor.Registry{}
	bweCh := make(chan cc.BandwidthEstimator, 1)
	ccf, err := cc.NewInterceptor(func() (cc.BandwidthEstimator, error) {
		return gcc.NewSendSideBWE(
			gcc.SendSideBWEInitialBitrate(opts.StartBitrate),
			gcc.SendSideBWEMinBitrate(300_000),
			gcc.SendSideBWEMaxBitrate(50_000_000),
		)
	})
	if err != nil {
		return nil, fmt.Errorf("cc.NewInterceptor: %w", err)
	}
	ccf.OnNewPeerConnection(func(_ string, est cc.BandwidthEstimator) {
		select {
		case bweCh <- est:
		default:
		}
	})
	ir.Add(ccf)

	if err := webrtc.ConfigureTWCCHeaderExtensionSender(me, ir); err != nil {
		return nil, fmt.Errorf("ConfigureTWCCHeaderExtensionSender: %w", err)
	}
	if err := webrtc.RegisterDefaultInterceptors(me, ir); err != nil {
		return nil, fmt.Errorf("RegisterDefaultInterceptors: %w", err)
	}

	// Hard guardrail #4: pin ICE ephemeral UDP ports to Tailscale ACL `udp:49152-65535`.
	se := webrtc.SettingEngine{}
	if err := se.SetEphemeralUDPPortRange(EphemeralUDPPortMin, EphemeralUDPPortMax); err != nil {
		return nil, fmt.Errorf("SetEphemeralUDPPortRange: %w", err)
	}

	api := webrtc.NewAPI(
		webrtc.WithMediaEngine(me),
		webrtc.WithInterceptorRegistry(ir),
		webrtc.WithSettingEngine(se),
	)
	pc, err := api.NewPeerConnection(webrtc.Configuration{
		BundlePolicy: webrtc.BundlePolicyMaxBundle,
	})
	if err != nil {
		return nil, fmt.Errorf("NewPeerConnection: %w", err)
	}

	s := &Sender{
		opts:       opts,
		handlers:   handlers,
		pc:         pc,
		boundMode:  encoder.CodecH264High,
		minBitrate: opts.MinBitrate,
		maxBitrate: opts.MaxBitrate,
		targetBps:  opts.StartBitrate,
		hold:       opts.Hold,
		lastStatAt: time.Now(),
	}
	s.lastRTTMs.Store(-1)
	s.selectedIce.Store("direct")

	if opts.PreferHEVC {
		if opts.HEVC444 {
			s.boundMode = encoder.CodecHEVC444
		} else {
			s.boundMode = encoder.CodecHEVC420
		}
	}

	fail := func(err error) (*Sender, error) {
		_ = pc.Close()
		return nil, err
	}

	s.videoTrack = &multiCodecVideoTrack{
		id:       "video",
		streamID: "vela-screen",
		onBound: func(p webrtc.RTPCodecParameters) {
			mode := encoder.ModeFromNegotiated(p.MimeType, p.SDPFmtpLine, opts.HEVC444)
			s.mu.Lock()
			s.boundMode = mode
			s.mu.Unlock()
			if handlers.OnCodecBound != nil {
				handlers.OnCodecBound(mode, p.MimeType, p.SDPFmtpLine)
			}
		},
	}
	videoTr, err := pc.AddTransceiverFromTrack(s.videoTrack, webrtc.RTPTransceiverInit{
		Direction: webrtc.RTPTransceiverDirectionSendonly,
	})
	if err != nil {
		return fail(fmt.Errorf("add video transceiver: %w", err))
	}

	if opts.Audio {
		// Separate MediaStream ID so audio jitter buffer never stalls interactive video frames.
		at, err := webrtc.NewTrackLocalStaticSample(
			webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2},
			"audio", "vela-screen-audio",
		)
		if err != nil {
			return fail(fmt.Errorf("create opus track: %w", err))
		}
		atr, err := pc.AddTransceiverFromTrack(at, webrtc.RTPTransceiverInit{
			Direction: webrtc.RTPTransceiverDirectionSendonly,
		})
		if err != nil {
			return fail(fmt.Errorf("add audio transceiver: %w", err))
		}
		s.audioTrack = at
		s.audioTx = atr.Sender()
		go func() {
			for {
				if _, _, err := atr.Sender().ReadRTCP(); err != nil {
					return
				}
			}
		}()
	}

	// Dual DataChannels: ordered reliable `input` + negotiated unordered zero-retransmit `motion` (id=100).
	ordered := true
	inputDC, err := pc.CreateDataChannel("input", &webrtc.DataChannelInit{Ordered: &ordered})
	if err != nil {
		return fail(fmt.Errorf("create input datachannel: %w", err))
	}
	inputDC.OnMessage(func(msg webrtc.DataChannelMessage) {
		reply, isPing, accepted := s.dcTracker.HandleInput(msg.Data)
		if isPing {
			_ = inputDC.SendText(string(reply))
			return
		}
		if accepted && handlers.OnInput != nil {
			payload := append([]byte(nil), msg.Data...)
			handlers.OnInput(payload)
		}
	})

	unordered, maxRetx, negotiated, mid := false, uint16(0), true, MotionChannelID
	motionDC, err := pc.CreateDataChannel("motion", &webrtc.DataChannelInit{
		Ordered:        &unordered,
		MaxRetransmits: &maxRetx,
		Negotiated:     &negotiated,
		ID:             &mid,
	})
	if err != nil {
		return fail(fmt.Errorf("create motion datachannel: %w", err))
	}
	motionDC.OnMessage(func(msg webrtc.DataChannelMessage) {
		reply, isPing, accepted := s.dcTracker.HandleMotion(msg.Data)
		if isPing {
			_ = motionDC.SendText(string(reply))
			return
		}
		if accepted && handlers.OnMotion != nil {
			payload := append([]byte(nil), msg.Data...)
			handlers.OnMotion(payload)
		}
	})

	pc.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c != nil && handlers.OnICE != nil {
			handlers.OnICE(c.ToJSON())
		}
	})

	pc.OnConnectionStateChange(func(st webrtc.PeerConnectionState) {
		s.mu.Lock()
		if s.closed {
			s.mu.Unlock()
			return
		}
		s.connected = st == webrtc.PeerConnectionStateConnected
		s.mu.Unlock()
		if st == webrtc.PeerConnectionStateConnected {
			s.refreshICEPath()
			if handlers.OnPLI != nil {
				handlers.OnPLI()
			}
		}
		if handlers.OnState != nil {
			handlers.OnState(mapPeerState(st))
		}
	})

	// Subscribe to GCC target bitrate updates if available.
	select {
	case est := <-bweCh:
		est.OnTargetBitrateChange(func(bps int) {
			s.applyBWE(bps)
		})
	default:
	}

	// Read video RTCP for PLI/FIR keyframe requests.
	go func() {
		for {
			pkts, _, err := videoTr.Sender().ReadRTCP()
			if err != nil {
				return
			}
			for _, pkt := range pkts {
				switch pkt.(type) {
				case *rtcp.PictureLossIndication, *rtcp.FullIntraRequest:
					if handlers.OnPLI != nil {
						handlers.OnPLI()
					}
				}
			}
		}
	}()

	offer, err := pc.CreateOffer(nil)
	if err != nil {
		return fail(fmt.Errorf("CreateOffer: %w", err))
	}
	if err := pc.SetLocalDescription(offer); err != nil {
		return fail(fmt.Errorf("SetLocalDescription: %w", err))
	}
	if handlers.OnOffer != nil && pc.LocalDescription() != nil {
		handlers.OnOffer(pc.LocalDescription().SDP)
	}
	return s, nil
}

func mapPeerState(st webrtc.PeerConnectionState) string {
	switch st {
	case webrtc.PeerConnectionStateNew:
		return "starting"
	case webrtc.PeerConnectionStateConnecting:
		return "connecting"
	case webrtc.PeerConnectionStateConnected:
		return "connected"
	case webrtc.PeerConnectionStateDisconnected:
		return "reconnecting"
	case webrtc.PeerConnectionStateFailed:
		return "failed"
	case webrtc.PeerConnectionStateClosed:
		return "closed"
	default:
		return "connecting"
	}
}

func (s *Sender) applyBWE(rawBps int) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	bps := rawBps
	if bps < s.minBitrate {
		bps = s.minBitrate
	}
	if bps > s.maxBitrate {
		bps = s.maxBitrate
	}
	if s.hold {
		floor := s.maxBitrate / 2
		if bps < floor {
			bps = floor
		}
	}
	s.targetBps = bps
	cb := s.handlers.OnTargetBitrate
	s.mu.Unlock()
	if cb != nil {
		cb(bps)
	}
}

// UpdateLimits updates dynamic bitrate limits (e.g. from rtc_quality or background mode).
func (s *Sender) UpdateLimits(minBitrate, maxBitrate int, hold bool) int {
	s.mu.Lock()
	if maxBitrate > 0 {
		s.maxBitrate = maxBitrate
	}
	if minBitrate > 0 {
		s.minBitrate = minBitrate
	}
	if s.minBitrate > s.maxBitrate {
		s.minBitrate = s.maxBitrate / 2
	}
	s.hold = hold
	bps := s.targetBps
	if bps > s.maxBitrate {
		bps = s.maxBitrate
	}
	if bps < s.minBitrate {
		bps = s.minBitrate
	}
	if s.hold && bps < s.maxBitrate/2 {
		bps = s.maxBitrate / 2
	}
	s.targetBps = bps
	s.mu.Unlock()
	return bps
}

// SetAnswer applies the remote viewer SDP answer and flushes any queued early ICE candidates.
func (s *Sender) SetAnswer(sdp string) error {
	if s.audioTrack != nil {
		if !AnswerAcceptsOpus(sdp) {
			if s.audioTx != nil {
				_ = s.pc.RemoveTrack(s.audioTx)
			}
			s.mu.Lock()
			s.audioOff = true
			s.mu.Unlock()
		} else {
			sdp = MungeOpusAnswer(sdp)
		}
	}
	s.iceMu.Lock()
	defer s.iceMu.Unlock()
	if err := s.pc.SetRemoteDescription(webrtc.SessionDescription{
		Type: webrtc.SDPTypeAnswer,
		SDP:  sdp,
	}); err != nil {
		return fmt.Errorf("SetRemoteDescription: %w", err)
	}
	s.answered = true
	for _, cand := range s.earlyICE {
		_ = s.pc.AddICECandidate(cand)
	}
	s.earlyICE = nil
	return nil
}

// AddICE adds a remote ICE candidate (buffering it if the SDP answer has not arrived yet).
func (s *Sender) AddICE(cand webrtc.ICECandidateInit) error {
	if cand.Candidate == "" {
		return nil
	}
	s.iceMu.Lock()
	defer s.iceMu.Unlock()
	if !s.answered {
		if len(s.earlyICE) < 64 {
			s.earlyICE = append(s.earlyICE, cand)
		}
		return nil
	}
	return s.pc.AddICECandidate(cand)
}

// Connected reports whether the PeerConnection is currently connected.
func (s *Sender) Connected() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.connected && !s.closed
}

// BoundMode returns the active video encoder CodecMode.
func (s *Sender) BoundMode() encoder.CodecMode {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.boundMode
}

// WriteVideoAU packetizes and sends one encoded Annex-B video access unit.
func (s *Sender) WriteVideoAU(au []byte) error {
	if len(au) == 0 || !s.Connected() {
		return nil
	}
	_, err := s.videoTrack.WriteAU(au, time.Now())
	if err == nil {
		s.framesSent.Add(1)
		s.bytesSent.Add(uint64(len(au)))
	}
	return err
}

// WriteAudioOpus writes a single 20 ms Opus packet to the audio track when enabled.
func (s *Sender) WriteAudioOpus(pkt []byte) error {
	if len(pkt) == 0 || s.audioTrack == nil || !s.Connected() {
		return nil
	}
	s.mu.Lock()
	off := s.audioOff
	s.mu.Unlock()
	if off {
		return nil
	}
	err := s.audioTrack.WriteSample(media.Sample{
		Data:     pkt,
		Duration: 20 * time.Millisecond,
	})
	if err == nil {
		s.audioSent.Add(1)
	}
	return err
}

func (s *Sender) refreshICEPath() {
	report := s.pc.GetStats()
	for _, st := range report {
		pair, ok := st.(webrtc.ICECandidatePairStats)
		if !ok || !pair.Nominated {
			continue
		}
		if pair.CurrentRoundTripTime > 0 {
			s.lastRTTMs.Store(int64(pair.CurrentRoundTripTime * 1_000_000))
		}
		if pair.RemoteCandidateID != "" {
			if rc, ok := report[pair.RemoteCandidateID].(webrtc.ICECandidateStats); ok {
				s.selectedIce.Store(rc.CandidateType.String())
			}
		}
		return
	}
}

// StatsSnapshot computes windowed FPS, bitrate, RTT, ICE path, and DC metrics.
func (s *Sender) StatsSnapshot() Stats {
	s.refreshICEPath()
	now := time.Now()
	frames := s.framesSent.Load()
	bytesTotal := s.bytesSent.Load()

	s.mu.Lock()
	dt := now.Sub(s.lastStatAt).Seconds()
	var fps, kbps float64
	if dt > 0.05 {
		fps = float64(frames-s.lastFrames) / dt
		kbps = (float64(bytesTotal-s.lastBytes) * 8.0) / dt / 1000.0
		s.lastStatAt = now
		s.lastFrames = frames
		s.lastBytes = bytesTotal
	}
	codec := string(s.boundMode)
	targetKbps := float64(s.targetBps) / 1000.0
	s.mu.Unlock()

	var rttPtr *float64
	if rttUs := s.lastRTTMs.Load(); rttUs >= 0 {
		v := math.Round(float64(rttUs)/100.0) / 10.0 // 0.1 ms precision
		rttPtr = &v
	}
	pathStr, _ := s.selectedIce.Load().(string)
	return Stats{
		Codec:            codec,
		FPS:              math.Round(fps*10) / 10,
		Kbps:             math.Round(kbps*10) / 10,
		TargetKbps:       math.Round(targetKbps*10) / 10,
		RTTMs:            rttPtr,
		Path:             pathStr,
		FramesSent:       frames,
		AudioPacketsSent: s.audioSent.Load(),
		DataChannels:     s.dcTracker.Snapshot(),
	}
}

// Close shuts down the PeerConnection cleanly.
func (s *Sender) Close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	s.connected = false
	s.mu.Unlock()
	if s.pc != nil {
		return s.pc.Close()
	}
	return errors.New("peer connection nil")
}
