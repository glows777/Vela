/**
 * Compact ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level L, Versions 1..10,
 * up to 271 UTF-8 bytes) and UTF-8 half-block terminal renderer for `bridge:pair`.
 * Zero external runtime dependencies.
 */

type QrVersionSpec = {
  version: number
  totalCodewords: number
  ecPerBlock: number
  blocks: number
  alignment: readonly number[]
}

/** ISO/IEC 18004 Table 9 (Error Correction Level L, Versions 1..10). */
const VERSION_SPECS: readonly QrVersionSpec[] = [
  { version: 1, totalCodewords: 26, ecPerBlock: 7, blocks: 1, alignment: [] },
  {
    version: 2,
    totalCodewords: 44,
    ecPerBlock: 10,
    blocks: 1,
    alignment: [6, 18],
  },
  {
    version: 3,
    totalCodewords: 70,
    ecPerBlock: 15,
    blocks: 1,
    alignment: [6, 22],
  },
  {
    version: 4,
    totalCodewords: 100,
    ecPerBlock: 20,
    blocks: 1,
    alignment: [6, 26],
  },
  {
    version: 5,
    totalCodewords: 134,
    ecPerBlock: 26,
    blocks: 1,
    alignment: [6, 30],
  },
  {
    version: 6,
    totalCodewords: 172,
    ecPerBlock: 18,
    blocks: 2,
    alignment: [6, 34],
  },
  {
    version: 7,
    totalCodewords: 196,
    ecPerBlock: 20,
    blocks: 2,
    alignment: [6, 22, 38],
  },
  {
    version: 8,
    totalCodewords: 242,
    ecPerBlock: 24,
    blocks: 2,
    alignment: [6, 24, 42],
  },
  {
    version: 9,
    totalCodewords: 292,
    ecPerBlock: 30,
    blocks: 2,
    alignment: [6, 26, 46],
  },
  {
    version: 10,
    totalCodewords: 346,
    ecPerBlock: 18,
    blocks: 4,
    alignment: [6, 28, 50],
  },
]

const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255]!
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly: Uint8Array = new Uint8Array([1])
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1)
    const factor = GF_EXP[i]!
    for (let j = 0; j < poly.length; j++) {
      next[j] = next[j]! ^ poly[j]!
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, factor)
    }
    poly = next
  }
  return poly
}

function rsComputeEcc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount)
  const rem = new Uint8Array(ecCount)
  for (const byte of data) {
    const factor = byte ^ rem[0]!
    rem.copyWithin(0, 1)
    rem[ecCount - 1] = 0
    for (let j = 0; j < ecCount; j++) {
      rem[j] = rem[j]! ^ gfMul(gen[j + 1]!, factor)
    }
  }
  return rem
}

function selectVersion(byteLen: number): QrVersionSpec {
  for (const spec of VERSION_SPECS) {
    const dataCodewords = spec.totalCodewords - spec.ecPerBlock * spec.blocks
    const countBits = spec.version <= 9 ? 8 : 16
    const overheadBits = 4 + countBits
    const capacityBytes = Math.floor((dataCodewords * 8 - overheadBits) / 8)
    if (byteLen <= capacityBytes) return spec
  }
  throw new RangeError(
    `QR payload is ${byteLen} bytes, exceeding maximum Version 10-L capacity (271 bytes)`,
  )
}

function encodeDataCodewords(
  bytes: Uint8Array,
  spec: QrVersionSpec,
): Uint8Array {
  const dataCodewords = spec.totalCodewords - spec.ecPerBlock * spec.blocks
  const bits: number[] = []
  const pushBits = (value: number, width: number) => {
    for (let i = width - 1; i >= 0; i--) {
      bits.push((value >>> i) & 1)
    }
  }

  // Byte mode indicator (0100) + character count indicator.
  pushBits(0b0100, 4)
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16)
  for (const b of bytes) pushBits(b, 8)

  const capacityBits = dataCodewords * 8
  const terminator = Math.min(4, capacityBits - bits.length)
  pushBits(0, terminator)
  while (bits.length % 8 !== 0) bits.push(0)

  const out = new Uint8Array(dataCodewords)
  const byteCount = bits.length / 8
  for (let i = 0; i < byteCount; i++) {
    let val = 0
    for (let b = 0; b < 8; b++) val = (val << 1) | bits[i * 8 + b]!
    out[i] = val
  }
  const padBytes = [0xec, 0x11]
  for (let i = byteCount; i < dataCodewords; i++) {
    out[i] = padBytes[(i - byteCount) % 2]!
  }
  return out
}

function interleaveBlocks(data: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const dataCodewords = spec.totalCodewords - spec.ecPerBlock * spec.blocks
  const shortLen = Math.floor(dataCodewords / spec.blocks)
  const longBlocks = dataCodewords % spec.blocks
  const shortBlocks = spec.blocks - longBlocks

  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  let offset = 0
  for (let i = 0; i < spec.blocks; i++) {
    const len = i < shortBlocks ? shortLen : shortLen + 1
    const block = data.subarray(offset, offset + len)
    offset += len
    dataBlocks.push(block)
    ecBlocks.push(rsComputeEcc(block, spec.ecPerBlock))
  }

  const result = new Uint8Array(spec.totalCodewords)
  let pos = 0
  const maxDataLen = shortLen + (longBlocks > 0 ? 1 : 0)
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) result[pos++] = block[i]!
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const block of ecBlocks) {
      result[pos++] = block[i]!
    }
  }
  return result
}

function computeFormatBits(mask: number): number {
  // Error correction level L = 01 (bits 4..3), mask = bits 2..0.
  const data = (0b01 << 3) | mask
  let rem = data
  for (let i = 0; i < 10; i++) {
    rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
  }
  return ((data << 10) | rem) ^ 0x5412
}

function computeVersionBits(version: number): number {
  let rem = version
  for (let i = 0; i < 12; i++) {
    rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
  }
  return (version << 12) | rem
}

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0
    case 1:
      return r % 2 === 0
    case 2:
      return c % 3 === 0
    case 3:
      return (r + c) % 3 === 0
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    case 7:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
    default:
      return false
  }
}

function buildMatrix(spec: QrVersionSpec, codewords: Uint8Array): boolean[][] {
  const size = spec.version * 4 + 17
  const modules: boolean[][] = Array.from({ length: size }, () =>
    Array<boolean>(size).fill(false),
  )
  const isFunc: boolean[][] = Array.from({ length: size }, () =>
    Array<boolean>(size).fill(false),
  )

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return
    modules[r]![c] = dark
    isFunc[r]![c] = true
  }

  const drawFinder = (top: number, left: number) => {
    for (let dy = -1; dy <= 7; dy++) {
      for (let dx = -1; dx <= 7; dx++) {
        const dist = Math.max(Math.abs(dy - 3), Math.abs(dx - 3))
        setFunc(top + dy, left + dx, dist !== 2 && dist !== 4)
      }
    }
  }
  drawFinder(0, 0)
  drawFinder(0, size - 7)
  drawFinder(size - 7, 0)

  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0)
    setFunc(i, 6, i % 2 === 0)
  }

  const lastAlign = spec.alignment[spec.alignment.length - 1]
  for (const r of spec.alignment) {
    for (const c of spec.alignment) {
      if (
        (r === 6 && (c === 6 || c === lastAlign)) ||
        (r === lastAlign && c === 6)
      ) {
        continue
      }
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          setFunc(r + dy, c + dx, Math.max(Math.abs(dy), Math.abs(dx)) !== 1)
        }
      }
    }
  }

  // Reserve format info strips + fixed dark module.
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false)
      setFunc(i, 8, false)
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false)
    setFunc(size - 1 - i, 8, false)
  }
  setFunc(size - 8, 8, true)

  if (spec.version >= 7) {
    const vbits = computeVersionBits(spec.version)
    for (let i = 0; i < 18; i++) {
      const dark = ((vbits >>> i) & 1) !== 0
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFunc(a, b, dark)
      setFunc(b, a, dark)
    }
  }

  // Place data + ECC bits in standard upward/downward zigzag columns.
  let bitIndex = 0
  const totalBits = codewords.length * 8
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert++) {
      const upward = ((right + 1) & 2) === 0
      const r = upward ? size - 1 - vert : vert
      for (let j = 0; j < 2; j++) {
        const c = right - j
        if (isFunc[r]![c]) continue
        let dark = false
        if (bitIndex < totalBits) {
          dark =
            ((codewords[bitIndex >>> 3]! >>> (7 - (bitIndex & 7))) & 1) !== 0
          bitIndex++
        }
        modules[r]![c] = dark
      }
    }
  }

  const writeFormat = (grid: boolean[][], mask: number) => {
    const bits = computeFormatBits(mask)
    // Top-left copy: bits 14..9 across (8, 0..5), 8 at (8, 7), 7 at (8, 8), 6 at (7, 8), 5..0 down (5..0, 8).
    for (let i = 0; i <= 5; i++) {
      grid[8]![i] = ((bits >>> (14 - i)) & 1) !== 0
      grid[i]![8] = ((bits >>> i) & 1) !== 0
    }
    grid[8]![7] = ((bits >>> 8) & 1) !== 0
    grid[8]![8] = ((bits >>> 7) & 1) !== 0
    grid[7]![8] = ((bits >>> 6) & 1) !== 0
    // Top-right copy: bits 0..7 right-to-left across (8, size-1..size-8).
    for (let i = 0; i < 8; i++) {
      grid[8]![size - 1 - i] = ((bits >>> i) & 1) !== 0
    }
    // Bottom-left copy: bits 14..8 bottom-to-top up (size-1..size-7, 8).
    for (let i = 0; i < 7; i++) {
      grid[size - 1 - i]![8] = ((bits >>> (14 - i)) & 1) !== 0
    }
    grid[size - 8]![8] = true
  }

  const penaltyScore = (grid: boolean[][]): number => {
    let score = 0
    for (let r = 0; r < size; r++) {
      let runLen = 1
      for (let c = 1; c < size; c++) {
        if (grid[r]![c] === grid[r]![c - 1]) {
          runLen++
          if (runLen === 5) score += 3
          else if (runLen > 5) score += 1
        } else {
          runLen = 1
        }
      }
    }
    for (let c = 0; c < size; c++) {
      let runLen = 1
      for (let r = 1; r < size; r++) {
        if (grid[r]![c] === grid[r - 1]![c]) {
          runLen++
          if (runLen === 5) score += 3
          else if (runLen > 5) score += 1
        } else {
          runLen = 1
        }
      }
    }
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = grid[r]![c]
        if (
          v === grid[r]![c + 1] &&
          v === grid[r + 1]![c] &&
          v === grid[r + 1]![c + 1]
        ) {
          score += 3
        }
      }
    }
    let darkCount = 0
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (grid[r]![c]) darkCount++
      }
    }
    const percentDiff = Math.abs((darkCount * 100) / (size * size) - 50)
    score += Math.floor(percentDiff / 5) * 10
    return score
  }

  let bestGrid = modules
  let bestPenalty = Number.POSITIVE_INFINITY
  for (let mask = 0; mask < 8; mask++) {
    const candidate = modules.map((row, r) =>
      row.map((val, c) => (isFunc[r]![c] ? val : val !== maskBit(mask, r, c))),
    )
    writeFormat(candidate, mask)
    const p = penaltyScore(candidate)
    if (p < bestPenalty) {
      bestPenalty = p
      bestGrid = candidate
    }
  }
  return bestGrid
}

/** Encodes a UTF-8 string into a square QR boolean matrix (`true` = dark module). */
export function encodeQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text)
  const spec = selectVersion(bytes.length)
  const data = encodeDataCodewords(bytes, spec)
  const codewords = interleaveBlocks(data, spec)
  return buildMatrix(spec, codewords)
}

/**
 * Renders a QR matrix into compact terminal UTF-8 half-block characters
 * (inverted for dark terminals: light border/quiet zone around dark modules).
 */
export function renderTerminalQr(text: string, quietZone = 2): string {
  const matrix = encodeQrMatrix(text)
  const size = matrix.length
  const total = size + quietZone * 2
  const isDark = (r: number, c: number): boolean => {
    const mr = r - quietZone
    const mc = c - quietZone
    if (mr < 0 || mr >= size || mc < 0 || mc >= size) return false
    return matrix[mr]![mc] === true
  }

  const lines: string[] = []
  for (let r = 0; r < total; r += 2) {
    let line = ''
    for (let c = 0; c < total; c++) {
      // On dark terminal backgrounds, render white modules as filled blocks and dark modules as spaces.
      const topWhite = !isDark(r, c)
      const bottomWhite = r + 1 < total ? !isDark(r + 1, c) : true
      if (topWhite && bottomWhite) line += '█'
      else if (topWhite && !bottomWhite) line += '▀'
      else if (!topWhite && bottomWhite) line += '▄'
      else line += ' '
    }
    lines.push(line)
  }
  return lines.join('\n')
}
