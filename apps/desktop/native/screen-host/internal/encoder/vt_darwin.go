//go:build darwin

package encoder

import (
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"

	"github.com/ebitengine/purego"
)

type cmTime struct {
	Value     int64
	Timescale int32
	Flags     uint32
	Epoch     int64
}

var vtLib struct {
	once sync.Once
	err  error

	cfRelease       uintptr
	cfDictCreate    func(alloc uintptr, keys, values *uintptr, n int, kcb, vcb uintptr) uintptr
	cfNumberCreate  func(alloc uintptr, typ int, value unsafe.Pointer) uintptr
	keyCB, valueCB  uintptr
	cfTrue, cfFalse uintptr

	encCreate     func(alloc uintptr, w, h int32, codec uint32, spec, srcAttrs, cdAlloc, cb, refcon uintptr, out *uintptr) int32
	encSetProp    func(session, key, value uintptr) int32
	encEncode     func(session, pb uintptr, pts, dur cmTime, props, refcon uintptr, flags *uint32) int32
	encComplete   func(session uintptr, pts cmTime) int32
	encInvalidate func(session uintptr)
	encPrepare    func(session uintptr) int32

	sampleData   func(sbuf uintptr) uintptr
	sampleFormat func(sbuf uintptr) uintptr
	blockLen     func(bb uintptr) uintptr
	blockCopy    func(bb uintptr, offset, n uintptr, dst unsafe.Pointer) int32
	paramH264    func(desc uintptr, i uintptr, ptr *uintptr, size *uintptr, count *uintptr, nalLen *int32) int32
	paramHEVC    func(desc uintptr, i uintptr, ptr *uintptr, size *uintptr, count *uintptr, nalLen *int32) int32

	kRealTime, kProfile, kBitRate, kReorder, kMaxKeyInt, kFrameRate uintptr
	kLowLatency, kRequireHW, kForceKey                              uintptr
	kPixFmt, kWidth, kHeight                                        uintptr
	profH264High, profH264ConHigh, profH264Main, profH264Baseline   uintptr
	profHEVCMain                                                    uintptr

	encCB   uintptr
	mu      sync.Mutex
	liveEnc map[uintptr]*vtEncoder
	nextID  uintptr
}

func cptr(p uintptr) unsafe.Pointer { return *(*unsafe.Pointer)(unsafe.Pointer(&p)) }

func cfCall(fn uintptr, args ...uintptr) uintptr {
	r, _, _ := purego.SyscallN(fn, args...)
	return r
}

func loadVT() error {
	vtLib.once.Do(func() {
		v := &vtLib
		open := func(name string) uintptr {
			if v.err != nil {
				return 0
			}
			h, err := purego.Dlopen("/System/Library/Frameworks/"+name+".framework/"+name, purego.RTLD_NOW|purego.RTLD_GLOBAL)
			if err != nil {
				v.err = fmt.Errorf("dlopen %s: %w", name, err)
			}
			return h
		}
		cf, cm, vt, cv := open("CoreFoundation"), open("CoreMedia"), open("VideoToolbox"), open("CoreVideo")
		if v.err != nil {
			return
		}
		sym := func(h uintptr, name string) uintptr {
			p, err := purego.Dlsym(h, name)
			if err != nil && v.err == nil {
				v.err = fmt.Errorf("dlsym %s: %w", name, err)
			}
			return p
		}
		reg := func(fptr any, h uintptr, name string) {
			if p := sym(h, name); p != 0 {
				purego.RegisterFunc(fptr, p)
			}
		}
		konst := func(h uintptr, name string) uintptr {
			p, err := purego.Dlsym(h, name)
			if err != nil || p == 0 {
				return 0
			}
			return **(**uintptr)(unsafe.Pointer(&p))
		}

		v.cfRelease = sym(cf, "CFRelease")
		reg(&v.cfDictCreate, cf, "CFDictionaryCreate")
		reg(&v.cfNumberCreate, cf, "CFNumberCreate")
		v.keyCB = sym(cf, "kCFTypeDictionaryKeyCallBacks")
		v.valueCB = sym(cf, "kCFTypeDictionaryValueCallBacks")
		v.cfTrue = konst(cf, "kCFBooleanTrue")
		v.cfFalse = konst(cf, "kCFBooleanFalse")

		reg(&v.encCreate, vt, "VTCompressionSessionCreate")
		reg(&v.encSetProp, vt, "VTSessionSetProperty")
		reg(&v.encEncode, vt, "VTCompressionSessionEncodeFrame")
		reg(&v.encComplete, vt, "VTCompressionSessionCompleteFrames")
		reg(&v.encInvalidate, vt, "VTCompressionSessionInvalidate")
		reg(&v.encPrepare, vt, "VTCompressionSessionPrepareToEncodeFrames")

		reg(&v.sampleData, cm, "CMSampleBufferGetDataBuffer")
		reg(&v.sampleFormat, cm, "CMSampleBufferGetFormatDescription")
		reg(&v.blockLen, cm, "CMBlockBufferGetDataLength")
		reg(&v.blockCopy, cm, "CMBlockBufferCopyDataBytes")
		reg(&v.paramH264, cm, "CMVideoFormatDescriptionGetH264ParameterSetAtIndex")
		if p, err := purego.Dlsym(cm, "CMVideoFormatDescriptionGetHEVCParameterSetAtIndex"); err == nil && p != 0 {
			purego.RegisterFunc(&v.paramHEVC, p)
		}
		if v.err != nil {
			return
		}

		v.kRealTime = konst(vt, "kVTCompressionPropertyKey_RealTime")
		v.kProfile = konst(vt, "kVTCompressionPropertyKey_ProfileLevel")
		v.kBitRate = konst(vt, "kVTCompressionPropertyKey_AverageBitRate")
		v.kReorder = konst(vt, "kVTCompressionPropertyKey_AllowFrameReordering")
		v.kMaxKeyInt = konst(vt, "kVTCompressionPropertyKey_MaxKeyFrameInterval")
		v.kFrameRate = konst(vt, "kVTCompressionPropertyKey_ExpectedFrameRate")
		v.kLowLatency = konst(vt, "kVTVideoEncoderSpecification_EnableLowLatencyRateControl")
		v.kRequireHW = konst(vt, "kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder")
		v.kForceKey = konst(vt, "kVTEncodeFrameOptionKey_ForceKeyFrame")
		v.kPixFmt = konst(cv, "kCVPixelBufferPixelFormatTypeKey")
		v.kWidth = konst(cv, "kCVPixelBufferWidthKey")
		v.kHeight = konst(cv, "kCVPixelBufferHeightKey")

		v.profH264High = konst(vt, "kVTProfileLevel_H264_High_AutoLevel")
		v.profH264ConHigh = konst(vt, "kVTProfileLevel_H264_ConstrainedHigh_AutoLevel")
		v.profH264Main = konst(vt, "kVTProfileLevel_H264_Main_AutoLevel")
		v.profH264Baseline = konst(vt, "kVTProfileLevel_H264_Baseline_AutoLevel")
		v.profHEVCMain = konst(vt, "kVTProfileLevel_HEVC_Main_AutoLevel")

		v.liveEnc = map[uintptr]*vtEncoder{}
		v.encCB = purego.NewCallback(func(refCon, _ uintptr, status, _ uintptr, sbuf uintptr) {
			v.mu.Lock()
			e := v.liveEnc[refCon]
			v.mu.Unlock()
			if e != nil {
				e.onOutput(int32(uint32(status)), sbuf)
			}
		})
	})
	return vtLib.err
}

func makeDict(keys, values []uintptr) uintptr {
	return vtLib.cfDictCreate(0, &keys[0], &values[0], len(keys), vtLib.keyCB, vtLib.valueCB)
}

func makeNum32(n int32) uintptr {
	return vtLib.cfNumberCreate(0, 3 /* kCFNumberSInt32Type */, unsafe.Pointer(&n))
}

type vtEncoder struct {
	mu      sync.Mutex
	id      uintptr
	session uintptr
	keyOpts uintptr
	mode    CodecMode
	hevc    bool
	w, h    int
	onOut   func(EncOutput)
	broken  atomic.Int32
	flags   uint32

	// Only accessed inside VideoToolbox serial output callback.
	ptr, size, count uintptr
	nalLen           int32
	buf              []byte
}

// New creates a hardware VideoToolbox compression session for cfg.
func New(cfg Config) (VideoEncoder, error) {
	if err := loadVT(); err != nil {
		return nil, err
	}
	w := cfg.Width &^ 1
	h := cfg.Height &^ 1
	if w < 2 || h < 2 {
		return nil, fmt.Errorf("invalid encoder dimensions %dx%d", cfg.Width, cfg.Height)
	}
	fps := cfg.FPS
	if fps <= 0 {
		fps = 30
	}
	hevc := cfg.Mode.IsHEVC()
	if hevc && vtLib.paramHEVC == nil {
		return nil, errors.New("HEVC parameter set API unavailable")
	}

	vtLib.mu.Lock()
	vtLib.nextID++
	e := &vtEncoder{
		id:    vtLib.nextID,
		w:     w,
		h:     h,
		mode:  cfg.Mode,
		hevc:  hevc,
		onOut: cfg.OnOut,
	}
	vtLib.liveEnc[e.id] = e
	vtLib.mu.Unlock()

	codec := uint32(0x61766331) // 'avc1'
	pix := int32(Pix420v)
	switch cfg.Mode {
	case CodecHEVC420:
		codec, pix = 0x68766331, int32(Pix420v) // 'hvc1'
	case CodecHEVC444:
		codec, pix = 0x68766331, int32(Pix444v) // 'hvc1' + '444v'
	}

	nw, nh, nf := makeNum32(int32(w)), makeNum32(int32(h)), makeNum32(pix)
	src := makeDict([]uintptr{vtLib.kPixFmt, vtLib.kWidth, vtLib.kHeight}, []uintptr{nf, nw, nh})
	cfCall(vtLib.cfRelease, nw)
	cfCall(vtLib.cfRelease, nh)
	cfCall(vtLib.cfRelease, nf)
	defer cfCall(vtLib.cfRelease, src)

	var specKeys, specVals []uintptr
	if vtLib.kRequireHW != 0 {
		specKeys = append(specKeys, vtLib.kRequireHW)
		specVals = append(specVals, vtLib.cfTrue)
	}
	// Slice 0 empirical fix: NEVER enable EnableLowLatencyRateControl for HEVC 4:4:4
	// or macOS 26.5 VideoToolbox silently downgrades 4:4:4 to 4:2:0!
	if cfg.Mode.EnableLowLatencyRateControl() && vtLib.kLowLatency != 0 {
		specKeys = append(specKeys, vtLib.kLowLatency)
		specVals = append(specVals, vtLib.cfTrue)
	}
	var spec uintptr
	if len(specKeys) > 0 {
		spec = makeDict(specKeys, specVals)
		defer cfCall(vtLib.cfRelease, spec)
	}

	st := vtLib.encCreate(0, int32(w), int32(h), codec, spec, src, 0, vtLib.encCB, e.id, &e.session)
	if st != 0 && cfg.Mode == CodecHEVC444 {
		// Retry without RequireHardwareAcceleratedVideoEncoder if unavailable on non-M-series Macs.
		st = vtLib.encCreate(0, int32(w), int32(h), codec, 0, src, 0, vtLib.encCB, e.id, &e.session)
	}
	if st != 0 {
		e.Close()
		return nil, fmt.Errorf("VTCompressionSessionCreate(%s %dx%d): OSStatus %d", cfg.Mode, w, h, st)
	}

	vtLib.encSetProp(e.session, vtLib.kRealTime, vtLib.cfTrue)
	if vtLib.kReorder != 0 {
		// Zero B-frames for minimal interactive screen latency.
		vtLib.encSetProp(e.session, vtLib.kReorder, vtLib.cfFalse)
	}
	switch cfg.Mode {
	case CodecH264High:
		if vtLib.profH264High != 0 {
			vtLib.encSetProp(e.session, vtLib.kProfile, vtLib.profH264High)
		}
	case CodecH264ConHigh:
		if vtLib.profH264ConHigh != 0 {
			vtLib.encSetProp(e.session, vtLib.kProfile, vtLib.profH264ConHigh)
		} else if vtLib.profH264High != 0 {
			vtLib.encSetProp(e.session, vtLib.kProfile, vtLib.profH264High)
		}
	case CodecH264Main:
		if vtLib.profH264Main != 0 {
			vtLib.encSetProp(e.session, vtLib.kProfile, vtLib.profH264Main)
		}
	case CodecH264Baseline:
		if vtLib.profH264Baseline != 0 {
			vtLib.encSetProp(e.session, vtLib.kProfile, vtLib.profH264Baseline)
		}
	case CodecHEVC420:
		if vtLib.profHEVCMain != 0 {
			vtLib.encSetProp(e.session, vtLib.kProfile, vtLib.profHEVCMain)
		}
	}
	if vtLib.kMaxKeyInt != 0 {
		n := makeNum32(int32(fps * 5))
		vtLib.encSetProp(e.session, vtLib.kMaxKeyInt, n)
		cfCall(vtLib.cfRelease, n)
	}
	if vtLib.kFrameRate != 0 {
		n := makeNum32(int32(fps))
		vtLib.encSetProp(e.session, vtLib.kFrameRate, n)
		cfCall(vtLib.cfRelease, n)
	}
	if cfg.Bitrate > 0 {
		e.SetBitrate(cfg.Bitrate)
	}
	vtLib.encPrepare(e.session)
	e.keyOpts = makeDict([]uintptr{vtLib.kForceKey}, []uintptr{vtLib.cfTrue})
	return e, nil
}

func (e *vtEncoder) SetBitrate(bps int) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.session == 0 || bps <= 0 {
		return
	}
	n := makeNum32(int32(bps))
	vtLib.encSetProp(e.session, vtLib.kBitRate, n)
	cfCall(vtLib.cfRelease, n)
}

func (e *vtEncoder) SetFrameRate(fps int) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.session == 0 || fps <= 0 {
		return
	}
	if vtLib.kFrameRate != 0 {
		n := makeNum32(int32(fps))
		vtLib.encSetProp(e.session, vtLib.kFrameRate, n)
		cfCall(vtLib.cfRelease, n)
	}
	if vtLib.kMaxKeyInt != 0 {
		n := makeNum32(int32(fps * 5))
		vtLib.encSetProp(e.session, vtLib.kMaxKeyInt, n)
		cfCall(vtLib.cfRelease, n)
	}
}

func (e *vtEncoder) EncodePixelBuffer(pb uintptr, ts time.Duration, forceKey bool) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.session == 0 {
		return ErrEncoderClosed
	}
	if st := e.broken.Load(); st != 0 {
		return fmt.Errorf("VideoToolbox encoder error: OSStatus %d", st)
	}
	var props uintptr
	if forceKey {
		props = e.keyOpts
	}
	pts := cmTime{Value: ts.Microseconds(), Timescale: 1_000_000, Flags: 1}
	if st := vtLib.encEncode(e.session, pb, pts, cmTime{}, props, 0, &e.flags); st != 0 {
		return fmt.Errorf("VTCompressionSessionEncodeFrame: OSStatus %d", st)
	}
	return nil
}

func (e *vtEncoder) Flush() {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.session != 0 {
		vtLib.encComplete(e.session, cmTime{})
	}
}

func (e *vtEncoder) Close() {
	e.mu.Lock()
	s := e.session
	k := e.keyOpts
	e.session = 0
	e.keyOpts = 0
	if s != 0 {
		vtLib.encInvalidate(s)
		cfCall(vtLib.cfRelease, s)
	}
	if k != 0 {
		cfCall(vtLib.cfRelease, k)
	}
	e.mu.Unlock()

	vtLib.mu.Lock()
	delete(vtLib.liveEnc, e.id)
	vtLib.mu.Unlock()
}

func (e *vtEncoder) onOutput(status int32, sbuf uintptr) {
	if status != 0 {
		e.broken.Store(status)
		return
	}
	if sbuf == 0 {
		return
	}
	bb := vtLib.sampleData(sbuf)
	if bb == 0 {
		return
	}
	n := vtLib.blockLen(bb)
	if n == 0 {
		return
	}
	if cap(e.buf) < int(n) {
		e.buf = make([]byte, n)
	}
	raw := e.buf[:n]
	if vtLib.blockCopy(bb, 0, n, unsafe.Pointer(&raw[0])) != 0 {
		return
	}
	au := AVCCToAnnexB(raw)
	var out EncOutput
	if e.hevc {
		out.Key = IsHEVCIRAP(au)
		if desc := vtLib.sampleFormat(sbuf); desc != 0 {
			var sets [3][]byte
			ok := true
			for i := uintptr(0); i < 3; i++ {
				if vtLib.paramHEVC(desc, i, &e.ptr, &e.size, &e.count, &e.nalLen) != 0 || e.ptr == 0 || e.size == 0 {
					ok = false
					break
				}
				sets[i] = append([]byte(nil), unsafe.Slice((*byte)(cptr(e.ptr)), e.size)...)
			}
			if ok {
				out.VPS, out.SPS, out.PPS = sets[0], sets[1], sets[2]
				if out.Key && !HasHEVCSPS(au) {
					var prefix []byte
					for _, ps := range sets {
						prefix = append(prefix, 0, 0, 0, 1)
						prefix = append(prefix, ps...)
					}
					au = append(prefix, au...)
				}
			}
		}
	} else {
		out.Key = IsH264IDR(au)
		if desc := vtLib.sampleFormat(sbuf); desc != 0 {
			var sets [2][]byte
			ok := true
			for i := uintptr(0); i < 2; i++ {
				if vtLib.paramH264(desc, i, &e.ptr, &e.size, &e.count, &e.nalLen) != 0 || e.ptr == 0 || e.size == 0 {
					ok = false
					break
				}
				sets[i] = append([]byte(nil), unsafe.Slice((*byte)(cptr(e.ptr)), e.size)...)
			}
			if ok {
				out.SPS, out.PPS = sets[0], sets[1]
				if out.Key && !HasH264SPS(au) {
					var prefix []byte
					for _, ps := range sets {
						prefix = append(prefix, 0, 0, 0, 1)
						prefix = append(prefix, ps...)
					}
					au = append(prefix, au...)
				}
			}
		}
	}
	out.AnnexB = au
	if len(au) > 0 && e.onOut != nil {
		e.onOut(out)
	}
}
