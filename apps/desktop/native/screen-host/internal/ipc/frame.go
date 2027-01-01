package ipc

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"
)

const (
	// FrameKindJSON carries a UTF-8 JSON control envelope.
	FrameKindJSON byte = 0x01
	// FrameKindBinary carries a raw 9-byte BE binary JPEG wire frame:
	// [0x01][seq u32 BE][width u16 BE][height u16 BE][raw JPEG bytes].
	FrameKindBinary byte = 0x02

	// WireJPEGKind is the magic prefix byte of the 9-byte binary JPEG frame.
	WireJPEGKind byte = 0x01
	// WireJPEGHeaderBytes is the fixed header size for binary JPEG frames.
	WireJPEGHeaderBytes = 9
	// MaxJPEGPayloadBytes caps raw JPEG payloads at 8 MiB (matching screen-protocol.ts).
	MaxJPEGPayloadBytes = 8 * 1024 * 1024

	// MaxJSONFrameBytes caps IPC JSON control frames at 256 KiB.
	MaxJSONFrameBytes = 256 * 1024
	// MaxBinaryFrameBytes caps IPC binary frames at 9 + 8 MiB.
	MaxBinaryFrameBytes = WireJPEGHeaderBytes + MaxJPEGPayloadBytes

	envelopeHeaderBytes = 5
)

// Frame is a single framed message on the local UDS/loopback IPC stream.
type Frame struct {
	Kind    byte
	Payload []byte
}

// Reader reads length-prefixed IPC frames from an io.Reader.
type Reader struct {
	r *bufio.Reader
}

// NewReader wraps r with buffered framing.
func NewReader(r io.Reader) *Reader {
	return &Reader{r: bufio.NewReaderSize(r, 64*1024)}
}

// ReadFrame reads the next IPC frame, strictly validating kind and max length
// before allocating the payload slice.
func (rd *Reader) ReadFrame() (Frame, error) {
	var hdr [envelopeHeaderBytes]byte
	if _, err := io.ReadFull(rd.r, hdr[:]); err != nil {
		return Frame{}, err
	}
	kind := hdr[0]
	length := binary.BigEndian.Uint32(hdr[1:5])

	var maxLen uint32
	switch kind {
	case FrameKindJSON:
		maxLen = MaxJSONFrameBytes
	case FrameKindBinary:
		maxLen = MaxBinaryFrameBytes
	default:
		return Frame{}, fmt.Errorf("unknown ipc frame kind 0x%02x", kind)
	}
	if length == 0 || length > maxLen {
		return Frame{}, fmt.Errorf("ipc frame kind 0x%02x length %d out of bounds (1..%d)", kind, length, maxLen)
	}
	payload := make([]byte, length)
	if _, err := io.ReadFull(rd.r, payload); err != nil {
		return Frame{}, err
	}
	return Frame{Kind: kind, Payload: payload}, nil
}

// Writer writes length-prefixed IPC frames safely across concurrent goroutines.
type Writer struct {
	mu sync.Mutex
	w  io.Writer
}

// NewWriter creates a concurrency-safe framed IPC writer.
func NewWriter(w io.Writer) *Writer {
	return &Writer{w: w}
}

// WriteJSON marshals v as JSON and writes it as a FrameKindJSON frame.
func (wr *Writer) WriteJSON(v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return fmt.Errorf("marshal ipc json: %w", err)
	}
	return wr.WriteFrame(FrameKindJSON, data)
}

// WriteBinaryFrame writes an already-encoded 9-byte BE binary JPEG wire frame.
func (wr *Writer) WriteBinaryFrame(wireFrame []byte) error {
	if len(wireFrame) < WireJPEGHeaderBytes+2 {
		return fmt.Errorf("binary frame too short: %d bytes", len(wireFrame))
	}
	if wireFrame[0] != WireJPEGKind {
		return fmt.Errorf("invalid binary frame magic 0x%02x", wireFrame[0])
	}
	return wr.WriteFrame(FrameKindBinary, wireFrame)
}

// WriteFrame writes a raw IPC envelope frame.
func (wr *Writer) WriteFrame(kind byte, payload []byte) error {
	var maxLen int
	switch kind {
	case FrameKindJSON:
		maxLen = MaxJSONFrameBytes
	case FrameKindBinary:
		maxLen = MaxBinaryFrameBytes
	default:
		return fmt.Errorf("unknown ipc frame kind 0x%02x", kind)
	}
	if len(payload) == 0 || len(payload) > maxLen {
		return fmt.Errorf("ipc frame kind 0x%02x payload length %d out of bounds (1..%d)", kind, len(payload), maxLen)
	}
	var hdr [envelopeHeaderBytes]byte
	hdr[0] = kind
	binary.BigEndian.PutUint32(hdr[1:5], uint32(len(payload)))

	wr.mu.Lock()
	defer wr.mu.Unlock()
	if _, err := wr.w.Write(hdr[:]); err != nil {
		return err
	}
	_, err := wr.w.Write(payload)
	return err
}

// EncodeBinaryJPEGFrame builds the exact 9-byte BE wire layout expected by
// screen-protocol.ts: [0x01][seq u32 BE][width u16 BE][height u16 BE][JPEG].
func EncodeBinaryJPEGFrame(seq uint32, width, height uint16, jpegBytes []byte) ([]byte, error) {
	if width == 0 || height == 0 {
		return nil, fmt.Errorf("invalid JPEG frame dimensions %dx%d", width, height)
	}
	if len(jpegBytes) < 2 || jpegBytes[0] != 0xff || jpegBytes[1] != 0xd8 {
		return nil, errors.New("JPEG payload missing 0xFFD8 SOI marker")
	}
	if len(jpegBytes) > MaxJPEGPayloadBytes {
		return nil, fmt.Errorf("JPEG payload %d bytes exceeds %d limit", len(jpegBytes), MaxJPEGPayloadBytes)
	}
	out := make([]byte, WireJPEGHeaderBytes+len(jpegBytes))
	out[0] = WireJPEGKind
	binary.BigEndian.PutUint32(out[1:5], seq)
	binary.BigEndian.PutUint16(out[5:7], width)
	binary.BigEndian.PutUint16(out[7:9], height)
	copy(out[WireJPEGHeaderBytes:], jpegBytes)
	return out, nil
}

// DecodeBinaryJPEGFrame parses and validates a 9-byte BE wire JPEG frame.
func DecodeBinaryJPEGFrame(wire []byte) (seq uint32, width, height uint16, jpegBytes []byte, err error) {
	if len(wire) < WireJPEGHeaderBytes+2 {
		return 0, 0, 0, nil, fmt.Errorf("truncated binary JPEG frame (%d bytes)", len(wire))
	}
	if wire[0] != WireJPEGKind {
		return 0, 0, 0, nil, fmt.Errorf("unexpected binary JPEG magic 0x%02x", wire[0])
	}
	seq = binary.BigEndian.Uint32(wire[1:5])
	width = binary.BigEndian.Uint16(wire[5:7])
	height = binary.BigEndian.Uint16(wire[7:9])
	if width == 0 || height == 0 {
		return 0, 0, 0, nil, fmt.Errorf("non-positive JPEG dimensions %dx%d", width, height)
	}
	jpegBytes = wire[WireJPEGHeaderBytes:]
	if len(jpegBytes) > MaxJPEGPayloadBytes {
		return 0, 0, 0, nil, fmt.Errorf("JPEG payload %d bytes exceeds limit", len(jpegBytes))
	}
	if jpegBytes[0] != 0xff || jpegBytes[1] != 0xd8 {
		return 0, 0, 0, nil, errors.New("JPEG payload missing 0xFFD8 SOI marker")
	}
	return seq, width, height, jpegBytes, nil
}
