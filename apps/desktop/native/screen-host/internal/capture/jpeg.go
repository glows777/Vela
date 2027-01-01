package capture

import (
	"bytes"
	"fmt"
	"image"
	"image/jpeg"
)

func clampIndex(idx, limit int) int {
	if idx < 0 {
		return 0
	}
	if idx >= limit {
		return limit - 1
	}
	return idx
}

// computeJPEGSubsample computes safe even output dimensions and subsample step
// for fallback JPEG encoding across arbitrary window aspect ratios.
func computeJPEGSubsample(srcW, srcH, maxWidth int) (outW, outH, step int, err error) {
	if srcW < 2 || srcH < 2 {
		return 0, 0, 0, fmt.Errorf("invalid frame dimensions %dx%d", srcW, srcH)
	}
	step = 1
	if maxWidth > 0 && srcW > maxWidth {
		step = (srcW + maxWidth - 1) / maxWidth
	}
	outW = (srcW / step) &^ 1
	outH = (srcH / step) &^ 1
	if outW < 2 {
		outW = 2
	}
	if outH < 2 {
		outH = 2
	}
	if outW > srcW {
		outW = srcW &^ 1
		if outW < 2 {
			outW = 2
		}
	}
	if outH > srcH {
		outH = srcH &^ 1
		if outH < 2 {
			outH = 2
		}
	}
	return outW, outH, step, nil
}

// encodeBGRAPlanesToJPEG safely samples BGRA rows (with strict bounds clamping)
// and encodes a JPEG image.
func encodeBGRAPlanesToJPEG(srcW, srcH, rowStride int, bgra []byte, maxWidth, quality int) ([]byte, int, int, error) {
	if quality <= 0 || quality > 100 {
		quality = 72
	}
	outW, outH, step, err := computeJPEGSubsample(srcW, srcH, maxWidth)
	if err != nil {
		return nil, 0, 0, err
	}
	if rowStride < srcW*4 || len(bgra) < (srcH-1)*rowStride+srcW*4 {
		return nil, 0, 0, fmt.Errorf("BGRA buffer too small for %dx%d (stride %d, len %d)", srcW, srcH, rowStride, len(bgra))
	}

	rgba := image.NewRGBA(image.Rect(0, 0, outW, outH))
	for y := 0; y < outH; y++ {
		sy := clampIndex(y*step, srcH)
		rowOff := sy * rowStride
		dstOff := y * rgba.Stride
		for x := 0; x < outW; x++ {
			sx := clampIndex(x*step, srcW)
			so := rowOff + sx*4
			do := dstOff + x*4
			rgba.Pix[do] = bgra[so+2]   // R
			rgba.Pix[do+1] = bgra[so+1] // G
			rgba.Pix[do+2] = bgra[so]   // B
			rgba.Pix[do+3] = 0xff
		}
	}

	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, rgba, &jpeg.Options{Quality: quality}); err != nil {
		return nil, 0, 0, fmt.Errorf("jpeg.Encode: %w", err)
	}
	return buf.Bytes(), outW, outH, nil
}

// encodeNV12PlanesToJPEG safely samples NV12 (420v/420f) Y + interleaved CbCr
// planes (with strict bounds clamping) and encodes a JPEG image.
func encodeNV12PlanesToJPEG(srcW, srcH, yStride int, yPlane []byte, uvStride int, uvPlane []byte, maxWidth, quality int) ([]byte, int, int, error) {
	if quality <= 0 || quality > 100 {
		quality = 72
	}
	outW, outH, step, err := computeJPEGSubsample(srcW, srcH, maxWidth)
	if err != nil {
		return nil, 0, 0, err
	}
	if yStride < srcW || len(yPlane) < (srcH-1)*yStride+srcW {
		return nil, 0, 0, fmt.Errorf("NV12 Y plane too small for %dx%d", srcW, srcH)
	}
	uvRows := (srcH + 1) / 2
	uvPairs := (srcW + 1) / 2
	if uvRows < 1 || uvPairs < 1 || uvStride < uvPairs*2 || len(uvPlane) < (uvRows-1)*uvStride+uvPairs*2 {
		return nil, 0, 0, fmt.Errorf("NV12 UV plane too small for %dx%d", srcW, srcH)
	}

	ycbcr := image.NewYCbCr(image.Rect(0, 0, outW, outH), image.YCbCrSubsampleRatio420)
	for y := 0; y < outH; y++ {
		sy := clampIndex(y*step, srcH)
		rowOff := sy * yStride
		dstY := ycbcr.Y[y*ycbcr.YStride : y*ycbcr.YStride+outW]
		for x := 0; x < outW; x++ {
			sx := clampIndex(x*step, srcW)
			dstY[x] = yPlane[rowOff+sx]
		}
	}

	cw, ch := outW/2, outH/2
	for cy := 0; cy < ch; cy++ {
		sy := clampIndex(cy*step, uvRows)
		uvRowOff := sy * uvStride
		cbOff := cy * ycbcr.CStride
		crOff := cy * ycbcr.CStride
		for cx := 0; cx < cw; cx++ {
			sx := clampIndex(cx*step, uvPairs)
			uvOff := uvRowOff + sx*2
			ycbcr.Cb[cbOff+cx] = uvPlane[uvOff]
			ycbcr.Cr[crOff+cx] = uvPlane[uvOff+1]
		}
	}

	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, ycbcr, &jpeg.Options{Quality: quality}); err != nil {
		return nil, 0, 0, fmt.Errorf("jpeg.Encode: %w", err)
	}
	return buf.Bytes(), outW, outH, nil
}
