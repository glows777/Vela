//go:build darwin

package audio

// Native macOS AudioToolbox Opus encoder via purego (zero cgo).
// Adapted from MIT-licensed Alma sl_opus_darwin.go.

import (
	"errors"
	"fmt"
	"sync"
	"unsafe"

	"github.com/ebitengine/purego"
)

type asbd struct {
	SampleRate       float64
	FormatID         uint32
	FormatFlags      uint32
	BytesPerPacket   uint32
	FramesPerPacket  uint32
	BytesPerFrame    uint32
	ChannelsPerFrame uint32
	BitsPerChannel   uint32
	Reserved         uint32
}

type abl1 struct {
	Number   uint32
	_        uint32
	Channels uint32
	Size     uint32
	Data     uintptr
}

type packetDesc struct {
	StartOffset int64
	Variable    uint32
	Size        uint32
}

const (
	fmtLPCM        = 0x6c70636d // 'lpcm'
	fmtOpus        = 0x6f707573 // 'opus'
	propBitRate    = 0x62726174 // 'brat'
	propMaxPacket  = 0x786f7073 // 'xops'
	noMoreForNow   = 0x6e6f6d6f // 'nomo'
	opusMaxPacket  = 1500
	floatPacked    = 1 | 8 // kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked
	bytesPerFrameF = 4 * Channels
)

var atLib struct {
	once sync.Once
	err  error

	newConv  func(src, dst *asbd, out *uintptr) int32
	setProp  func(conv uintptr, id uint32, size uint32, data unsafe.Pointer) int32
	getProp  func(conv uintptr, id uint32, size *uint32, data unsafe.Pointer) int32
	fill     func(conv, proc, user uintptr, packets *uint32, abl *abl1, descs *packetDesc) int32
	dispose  func(conv uintptr) int32
	callback uintptr

	mu   sync.Mutex
	live map[uintptr]*atOpus
	next uintptr
}

func cptr(p uintptr) unsafe.Pointer { return *(*unsafe.Pointer)(unsafe.Pointer(&p)) }

func loadAT() error {
	atLib.once.Do(func() {
		lib, err := purego.Dlopen("/System/Library/Frameworks/AudioToolbox.framework/AudioToolbox", purego.RTLD_NOW|purego.RTLD_GLOBAL)
		if err != nil {
			atLib.err = fmt.Errorf("dlopen AudioToolbox: %w", err)
			return
		}
		for _, f := range []struct {
			fn   any
			name string
		}{
			{&atLib.newConv, "AudioConverterNew"},
			{&atLib.setProp, "AudioConverterSetProperty"},
			{&atLib.getProp, "AudioConverterGetProperty"},
			{&atLib.fill, "AudioConverterFillComplexBuffer"},
			{&atLib.dispose, "AudioConverterDispose"},
		} {
			p, err := purego.Dlsym(lib, f.name)
			if err != nil {
				atLib.err = fmt.Errorf("dlsym %s: %w", f.name, err)
				return
			}
			purego.RegisterFunc(f.fn, p)
		}
		atLib.live = map[uintptr]*atOpus{}
		atLib.callback = purego.NewCallback(func(_ uintptr, packetsP, ablP, _ uintptr, user uintptr) uintptr {
			packets := (*uint32)(cptr(packetsP))
			atLib.mu.Lock()
			e := atLib.live[user]
			atLib.mu.Unlock()
			if e == nil {
				*packets = 0
				return noMoreForNow
			}
			return e.input(packets, (*abl1)(cptr(ablP)))
		})
	})
	return atLib.err
}

func init() {
	newPlatformOpus = newATOpus
}

type atOpus struct {
	mu    sync.Mutex
	id    uintptr
	conv  uintptr
	queue []float32
	feed  []float32
	out   []byte
	desc  packetDesc
	abl   abl1
	count uint32
}

func newATOpus(bitrate int) (Encoder, error) {
	if err := loadAT(); err != nil {
		return nil, err
	}
	src := asbd{
		SampleRate:       SampleRate,
		FormatID:         fmtLPCM,
		FormatFlags:      floatPacked,
		BytesPerPacket:   bytesPerFrameF,
		FramesPerPacket:  1,
		BytesPerFrame:    bytesPerFrameF,
		ChannelsPerFrame: Channels,
		BitsPerChannel:   32,
	}
	dst := asbd{
		SampleRate:       SampleRate,
		FormatID:         fmtOpus,
		FramesPerPacket:  FrameSamples,
		ChannelsPerFrame: Channels,
	}
	e := &atOpus{out: make([]byte, opusMaxPacket)}
	if st := atLib.newConv(&src, &dst, &e.conv); st != 0 || e.conv == 0 {
		return nil, fmt.Errorf("AudioConverterNew(opus): OSStatus %d", st)
	}
	if bitrate > 0 {
		br := uint32(bitrate)
		if st := atLib.setProp(e.conv, propBitRate, 4, unsafe.Pointer(&br)); st != 0 {
			atLib.dispose(e.conv)
			return nil, fmt.Errorf("AudioConverter bitrate %d: OSStatus %d", bitrate, st)
		}
	}
	var maxPkt uint32
	size := uint32(4)
	if atLib.getProp(e.conv, propMaxPacket, &size, unsafe.Pointer(&maxPkt)) == 0 && maxPkt > opusMaxPacket {
		e.out = make([]byte, maxPkt)
	}
	atLib.mu.Lock()
	atLib.next++
	e.id = atLib.next
	atLib.live[e.id] = e
	atLib.mu.Unlock()
	return e, nil
}

func (e *atOpus) input(packets *uint32, abl *abl1) uintptr {
	frames := len(e.queue) / Channels
	if frames == 0 {
		*packets = 0
		return noMoreForNow
	}
	n := min(frames, int(*packets))
	if n <= 0 {
		n = frames
	}
	e.feed = e.queue[:n*Channels]
	e.queue = e.queue[n*Channels:]
	abl.Number = 1
	abl.Channels = Channels
	abl.Size = uint32(n * bytesPerFrameF)
	abl.Data = uintptr(unsafe.Pointer(&e.feed[0]))
	*packets = uint32(n)
	return 0
}

func (e *atOpus) Encode(pcm []float32) ([][]byte, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.conv == 0 {
		return nil, errors.New("opus encoder closed")
	}
	if len(pcm) == 0 {
		return nil, nil
	}
	q := make([]float32, 0, len(e.queue)+len(pcm))
	e.queue = append(append(q, e.queue...), pcm...)
	var pkts [][]byte
	for len(e.queue) >= FrameSamples*Channels {
		e.count = 1
		e.abl = abl1{
			Number:   1,
			Channels: Channels,
			Size:     uint32(len(e.out)),
			Data:     uintptr(unsafe.Pointer(&e.out[0])),
		}
		e.desc = packetDesc{}
		st := atLib.fill(e.conv, atLib.callback, e.id, &e.count, &e.abl, &e.desc)
		if st != 0 && st != noMoreForNow {
			return pkts, fmt.Errorf("AudioConverterFillComplexBuffer: OSStatus %d", st)
		}
		if e.count == 0 {
			if st == noMoreForNow {
				continue
			}
			break
		}
		off, n := int(e.desc.StartOffset), int(e.desc.Size)
		if n == 0 {
			n = int(e.abl.Size)
		}
		if off < 0 || n <= 0 || off+n > len(e.out) {
			continue
		}
		pkts = append(pkts, append([]byte(nil), e.out[off:off+n]...))
	}
	return pkts, nil
}

func (e *atOpus) Close() {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.conv == 0 {
		return
	}
	atLib.dispose(e.conv)
	e.conv = 0
	atLib.mu.Lock()
	delete(atLib.live, e.id)
	atLib.mu.Unlock()
}
