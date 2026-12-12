/**
 * Zero-dependency QR Code generator (byte mode, UTF-8).
 * Ported from sudoprivacy/shareone-skill scripts/make_qr.js.
 */

export type QrEcc = 'L' | 'M' | 'Q' | 'H';

export interface QrMatrix {
  version: number;
  ecc: QrEcc;
  size: number;
  mask: number;
  modules: boolean[][];
}

export interface QrSvgOptions {
  margin?: number;
  color?: string;
  bg?: string;
  id?: string | null;
}

const ECC_LEVELS: Record<QrEcc, { index: number; formatBits: number }> = {
  L: { index: 0, formatBits: 1 },
  M: { index: 1, formatBits: 0 },
  Q: { index: 2, formatBits: 3 },
  H: { index: 3, formatBits: 2 },
};

const ECC_CODEWORDS_PER_BLOCK: number[][] = [
  // L
  [
    -1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30,
    28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
    30, 30, 30,
  ],
  // M
  [
    -1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26,
    26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
    28, 28, 28,
  ],
  // Q
  [
    -1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28,
    26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
    30, 30, 30,
  ],
  // H
  [
    -1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28,
    26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
    30, 30, 30,
  ],
];

const NUM_ERROR_CORRECTION_BLOCKS: number[][] = [
  // L
  [
    -1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10,
    12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25,
  ],
  // M
  [
    -1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17,
    17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49,
  ],
  // Q
  [
    -1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23,
    23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68,
  ],
  // H
  [
    -1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25,
    25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77,
    81,
  ],
];

const MIN_VERSION = 1;
const MAX_VERSION = 40;

function gfMultiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}

function rsComputeDivisor(degree: number): Uint8Array {
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = gfMultiply(result[j]!, root);
      if (j + 1 < degree) result[j] = result[j]! ^ result[j + 1]!;
    }
    root = gfMultiply(root, 0x02);
  }
  return result;
}

function rsComputeRemainder(data: Uint8Array, divisor: Uint8Array): Uint8Array {
  const result = new Uint8Array(divisor.length);
  for (const b of data) {
    const factor = b ^ result[0]!;
    result.copyWithin(0, 1);
    result[result.length - 1] = 0;
    for (let i = 0; i < result.length; i++) {
      result[i] = result[i]! ^ gfMultiply(divisor[i]!, factor);
    }
  }
  return result;
}

function getNumRawDataModules(version: number): number {
  let result = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const numAlign = Math.floor(version / 7) + 2;
    result -= (25 * numAlign - 10) * numAlign - 55;
    if (version >= 7) result -= 36;
  }
  return result;
}

function getNumDataCodewords(version: number, eccIndex: number): number {
  return (
    Math.floor(getNumRawDataModules(version) / 8) -
    ECC_CODEWORDS_PER_BLOCK[eccIndex]![version]! *
      NUM_ERROR_CORRECTION_BLOCKS[eccIndex]![version]!
  );
}

function getAlignmentPatternPositions(version: number): number[] {
  if (version === 1) return [];
  const numAlign = Math.floor(version / 7) + 2;
  const size = version * 4 + 17;
  const step =
    version === 32 ? 26 : Math.ceil((version * 4 + 4) / (numAlign * 2 - 2)) * 2;
  const result = [6];
  for (let pos = size - 7; result.length < numAlign; pos -= step) {
    result.splice(1, 0, pos);
  }
  return result;
}

function encodeSegmentBits(bytes: Uint8Array, version: number): number[] {
  const bits: number[] = [];
  const push = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  push(0x4, 4); // byte mode indicator
  push(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) push(b, 8);
  return bits;
}

function buildCodewords(
  bytes: Uint8Array,
  version: number,
  eccIndex: number,
): number[] {
  const dataCapacityBits = getNumDataCodewords(version, eccIndex) * 8;
  const bits = encodeSegmentBits(bytes, version);

  for (let i = 0; i < 4 && bits.length < dataCapacityBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const dataCodewords = new Uint8Array(dataCapacityBits / 8);
  for (let i = 0; i < bits.length; i++) {
    dataCodewords[i >>> 3] =
      dataCodewords[i >>> 3]! | (bits[i]! << (7 - (i & 7)));
  }
  for (
    let i = bits.length / 8, pad = 0xec;
    i < dataCodewords.length;
    i++, pad ^= 0xec ^ 0x11
  ) {
    dataCodewords[i] = pad;
  }

  const numBlocks = NUM_ERROR_CORRECTION_BLOCKS[eccIndex]![version]!;
  const blockEccLen = ECC_CODEWORDS_PER_BLOCK[eccIndex]![version]!;
  const rawCodewords = Math.floor(getNumRawDataModules(version) / 8);
  const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
  const shortBlockLen = Math.floor(rawCodewords / numBlocks);

  const blocks: Array<{ dat: Uint8Array; ecc: Uint8Array }> = [];
  const divisor = rsComputeDivisor(blockEccLen);
  for (let i = 0, k = 0; i < numBlocks; i++) {
    const datLen = shortBlockLen - blockEccLen + (i < numShortBlocks ? 0 : 1);
    const dat = dataCodewords.slice(k, k + datLen);
    k += datLen;
    const ecc = rsComputeRemainder(dat, divisor);
    blocks.push({ dat, ecc });
  }

  const result: number[] = [];
  for (let i = 0; i < shortBlockLen - blockEccLen + 1; i++) {
    blocks.forEach((block, j) => {
      if (
        i < block.dat.length &&
        !(i === shortBlockLen - blockEccLen && j < numShortBlocks)
      ) {
        result.push(block.dat[i]!);
      }
    });
  }
  for (let i = 0; i < blockEccLen; i++) {
    for (const block of blocks) result.push(block.ecc[i]!);
  }
  return result;
}

function drawFormatBits(
  modules: boolean[][],
  isFunction: boolean[][],
  size: number,
  eccLevel: QrEcc,
  mask: number,
  reserveOnly: boolean,
): void {
  const data = (ECC_LEVELS[eccLevel].formatBits << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;

  const put = (x: number, y: number, bitIndex: number) => {
    modules[y]![x] = reserveOnly ? false : ((bits >>> bitIndex) & 1) !== 0;
    isFunction[y]![x] = true;
  };

  for (let i = 0; i <= 5; i++) put(8, i, i);
  put(8, 7, 6);
  put(8, 8, 7);
  put(7, 8, 8);
  for (let i = 9; i < 15; i++) put(14 - i, 8, i);

  for (let i = 0; i < 8; i++) put(size - 1 - i, 8, i);
  for (let i = 8; i < 15; i++) put(8, size - 15 + i, i);

  modules[size - 8]![8] = true;
  isFunction[size - 8]![8] = true;
}

function applyMask(
  modules: boolean[][],
  isFunction: boolean[][],
  size: number,
  mask: number,
): void {
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (isFunction[y]![x]) continue;
      let invert: boolean;
      switch (mask) {
        case 0:
          invert = (x + y) % 2 === 0;
          break;
        case 1:
          invert = y % 2 === 0;
          break;
        case 2:
          invert = x % 3 === 0;
          break;
        case 3:
          invert = (x + y) % 3 === 0;
          break;
        case 4:
          invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
          break;
        case 5:
          invert = ((x * y) % 2) + ((x * y) % 3) === 0;
          break;
        case 6:
          invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
          break;
        case 7:
          invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
          break;
        default:
          throw new Error(`unreachable mask ${mask}`);
      }
      if (invert) modules[y]![x] = !modules[y]![x];
    }
  }
}

function getPenaltyScore(modules: boolean[][], size: number): number {
  const N1 = 3;
  const N2 = 3;
  const N3 = 40;
  const N4 = 10;
  let result = 0;

  for (let i = 0; i < size; i++) {
    let sameCountRow = 0;
    let sameCountCol = 0;
    let lastRow: boolean | null = null;
    let lastCol: boolean | null = null;
    for (let j = 0; j < size; j++) {
      const rowModule = modules[i]![j]!;
      if (rowModule === lastRow) {
        sameCountRow++;
      } else {
        if (sameCountRow >= 5) result += N1 + (sameCountRow - 5);
        lastRow = rowModule;
        sameCountRow = 1;
      }
      const colModule = modules[j]![i]!;
      if (colModule === lastCol) {
        sameCountCol++;
      } else {
        if (sameCountCol >= 5) result += N1 + (sameCountCol - 5);
        lastCol = colModule;
        sameCountCol = 1;
      }
    }
    if (sameCountRow >= 5) result += N1 + (sameCountRow - 5);
    if (sameCountCol >= 5) result += N1 + (sameCountCol - 5);
  }

  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const c = modules[y]![x]!;
      if (
        c === modules[y]![x + 1] &&
        c === modules[y + 1]![x] &&
        c === modules[y + 1]![x + 1]
      ) {
        result += N2;
      }
    }
  }

  for (let i = 0; i < size; i++) {
    let bitsRow = 0;
    let bitsCol = 0;
    for (let j = 0; j < size; j++) {
      bitsRow = ((bitsRow << 1) & 0x7ff) | (modules[i]![j] ? 1 : 0);
      if (j >= 10 && (bitsRow === 0x5d0 || bitsRow === 0x05d)) result += N3;
      bitsCol = ((bitsCol << 1) & 0x7ff) | (modules[j]![i] ? 1 : 0);
      if (j >= 10 && (bitsCol === 0x5d0 || bitsCol === 0x05d)) result += N3;
    }
  }

  let dark = 0;
  for (const row of modules) for (const cell of row) if (cell) dark++;
  const k = Math.abs(Math.ceil(((dark * 100) / (size * size)) / 5) - 10);
  result += k * N4;

  return result;
}

function createMatrix(
  version: number,
  eccLevel: QrEcc,
  codewords: number[],
): { size: number; modules: boolean[][]; mask: number } {
  const size = version * 4 + 17;
  const modules: boolean[][] = Array.from({ length: size }, () =>
    new Array<boolean>(size).fill(false),
  );
  const isFunction: boolean[][] = Array.from({ length: size }, () =>
    new Array<boolean>(size).fill(false),
  );

  const setFunctionModule = (x: number, y: number, isDark: boolean) => {
    modules[y]![x] = isDark;
    isFunction[y]![x] = true;
  };

  for (let i = 0; i < size; i++) {
    setFunctionModule(6, i, i % 2 === 0);
    setFunctionModule(i, 6, i % 2 === 0);
  }

  const drawFinder = (cx: number, cy: number) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        const x = cx + dx;
        const y = cy + dy;
        if (x >= 0 && x < size && y >= 0 && y < size) {
          setFunctionModule(x, y, dist !== 2 && dist !== 4);
        }
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);

  const alignPositions = getAlignmentPatternPositions(version);
  const numAlign = alignPositions.length;
  for (let i = 0; i < numAlign; i++) {
    for (let j = 0; j < numAlign; j++) {
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === numAlign - 1) ||
        (i === numAlign - 1 && j === 0)
      ) {
        continue;
      }
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          setFunctionModule(
            alignPositions[i]! + dx,
            alignPositions[j]! + dy,
            Math.max(Math.abs(dx), Math.abs(dy)) !== 1,
          );
        }
      }
    }
  }

  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const isDark = ((bits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunctionModule(a, b, isDark);
      setFunctionModule(b, a, isDark);
    }
  }

  drawFormatBits(modules, isFunction, size, eccLevel, 0, true);

  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFunction[y]![x] && i < codewords.length * 8) {
          modules[y]![x] =
            ((codewords[i >>> 3]! >>> (7 - (i & 7))) & 1) !== 0;
          i++;
        }
      }
    }
  }

  let bestMask = 0;
  let minPenalty = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    applyMask(modules, isFunction, size, mask);
    drawFormatBits(modules, isFunction, size, eccLevel, mask, false);
    const penalty = getPenaltyScore(modules, size);
    if (penalty < minPenalty) {
      minPenalty = penalty;
      bestMask = mask;
    }
    applyMask(modules, isFunction, size, mask);
  }
  applyMask(modules, isFunction, size, bestMask);
  drawFormatBits(modules, isFunction, size, eccLevel, bestMask, false);

  return { size, modules, mask: bestMask };
}

/** Encode UTF-8 text into a QR matrix at the requested error correction level. */
export function encodeQrText(text: string, ecc: QrEcc = 'Q'): QrMatrix {
  const upper = ecc.toUpperCase() as QrEcc;
  const level = ECC_LEVELS[upper];
  if (!level) throw new Error(`UNKNOWN_ECC:${ecc}`);
  const bytes = Buffer.from(text, 'utf8');

  let version = -1;
  for (let v = MIN_VERSION; v <= MAX_VERSION; v++) {
    const capacityBits = getNumDataCodewords(v, level.index) * 8;
    const headerBits = 4 + (v <= 9 ? 8 : 16);
    if (headerBits + bytes.length * 8 <= capacityBits) {
      version = v;
      break;
    }
  }
  if (version < 0) {
    throw new Error(
      `TEXT_TOO_LONG:${bytes.length}_bytes_exceeds_ecc_${upper}_capacity`,
    );
  }

  const codewords = buildCodewords(bytes, version, level.index);
  const qr = createMatrix(version, upper, codewords);
  return { ...qr, version, ecc: upper };
}

/** Merge dark QR modules row-wise into a single compact SVG path string. */
export function qrToPathData(qr: QrMatrix, margin = 4): string {
  const parts: string[] = [];
  for (let y = 0; y < qr.size; y++) {
    let x = 0;
    while (x < qr.size) {
      if (!qr.modules[y]![x]) {
        x++;
        continue;
      }
      let run = 0;
      while (x + run < qr.size && qr.modules[y]![x + run]) run++;
      parts.push(`M${x + margin} ${y + margin}h${run}v1h-${run}z`);
      x += run;
    }
  }
  return parts.join('');
}

function escapeXml(value: string): string {
  return String(value).replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** Render a viewBox-only SVG element for a QR matrix. */
export function qrToSvg(qr: QrMatrix, opts: QrSvgOptions = {}): string {
  const margin = opts.margin ?? 4;
  const color = opts.color ?? '#000000';
  const bg = opts.bg ?? 'none';
  const dimension = qr.size + margin * 2;
  const d = qrToPathData(qr, margin);
  const idAttr = opts.id ? ` id="${escapeXml(opts.id)}"` : '';
  const background =
    bg && bg !== 'none'
      ? `<rect width="${dimension}" height="${dimension}" fill="${escapeXml(bg)}"/>`
      : '';
  return (
    `<svg${idAttr} xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dimension} ${dimension}" ` +
    `shape-rendering="crispEdges" role="img" aria-label="QR code">` +
    background +
    `<path fill="${escapeXml(color)}" d="${d}"/>` +
    `</svg>`
  );
}
