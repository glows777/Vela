package ipc

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"io"
	"testing"
)

type chunkedReader struct {
	data      []byte
	chunkSize int
	pos       int
}

func (c *chunkedReader) Read(p []byte) (int, error) {
	if c.pos >= len(c.data) {
		return 0, io.EOF
	}
	n := c.chunkSize
	if n > len(p) {
		n = len(p)
	}
	if rem := len(c.data) - c.pos; n > rem {
		n = rem
	}
	copy(p[:n], c.data[c.pos:c.pos+n])
	c.pos += n
	return n, nil
}

func TestFramingSplitAndCoalesced(t *testing.T) {
	var buf bytes.Buffer
	wr := NewWriter(&buf)

	if err := wr.WriteJSON(HelloMessage{
		Type:    "hello",
		Token:   "deadbeef",
		Version: "0.18.0",
		PID:     42,
	}); err != nil {
		t.Fatalf("WriteJSON: %v", err)
	}

	sampleJPEG := []byte{0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9}
	wireJPEG, err := EncodeBinaryJPEGFrame(7, 1920, 1080, sampleJPEG)
	if err != nil {
		t.Fatalf("EncodeBinaryJPEGFrame: %v", err)
	}
	if err := wr.WriteBinaryFrame(wireJPEG); err != nil {
		t.Fatalf("WriteBinaryFrame: %v", err)
	}

	// Read 3 bytes at a time to exercise arbitrary split reads across both frames.
	rd := NewReader(&chunkedReader{data: buf.Bytes(), chunkSize: 3})

	f1, err := rd.ReadFrame()
	if err != nil {
		t.Fatalf("ReadFrame 1: %v", err)
	}
	if f1.Kind != FrameKindJSON {
		t.Fatalf("expected FrameKindJSON, got 0x%02x", f1.Kind)
	}
	var hello HelloMessage
	if err := json.Unmarshal(f1.Payload, &hello); err != nil {
		t.Fatalf("unmarshal hello: %v", err)
	}
	if hello.Type != "hello" || hello.Token != "deadbeef" || hello.PID != 42 {
		t.Fatalf("unexpected hello: %+v", hello)
	}

	f2, err := rd.ReadFrame()
	if err != nil {
		t.Fatalf("ReadFrame 2: %v", err)
	}
	if f2.Kind != FrameKindBinary {
		t.Fatalf("expected FrameKindBinary, got 0x%02x", f2.Kind)
	}
	seq, w, h, jpg, err := DecodeBinaryJPEGFrame(f2.Payload)
	if err != nil {
		t.Fatalf("DecodeBinaryJPEGFrame: %v", err)
	}
	if seq != 7 || w != 1920 || h != 1080 || !bytes.Equal(jpg, sampleJPEG) {
		t.Fatalf("decoded mismatch: seq=%d %dx%d len=%d", seq, w, h, len(jpg))
	}
}

func TestFramingRejectsOversizedAndInvalid(t *testing.T) {
	// Oversized JSON length header
	var hdr [5]byte
	hdr[0] = FrameKindJSON
	binary.BigEndian.PutUint32(hdr[1:5], MaxJSONFrameBytes+1)
	if _, err := NewReader(bytes.NewReader(hdr[:])).ReadFrame(); err == nil {
		t.Fatal("expected error for oversized JSON frame")
	}

	// Zero-length frame
	hdr[0] = FrameKindBinary
	binary.BigEndian.PutUint32(hdr[1:5], 0)
	if _, err := NewReader(bytes.NewReader(hdr[:])).ReadFrame(); err == nil {
		t.Fatal("expected error for zero-length frame")
	}

	// Unknown frame kind
	hdr[0] = 0x99
	binary.BigEndian.PutUint32(hdr[1:5], 4)
	if _, err := NewReader(bytes.NewReader(hdr[:])).ReadFrame(); err == nil {
		t.Fatal("expected error for unknown frame kind")
	}

	// Non-JPEG SOI rejected
	if _, err := EncodeBinaryJPEGFrame(1, 640, 480, []byte{0x00, 0x01, 0x02}); err == nil {
		t.Fatal("expected error for non-JPEG payload")
	}
}
