import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  encodeQrText,
  qrToPathData,
  qrToSvg,
  type QrEcc,
  type QrMatrix,
} from '../src/qr.js';

const VCARD =
  'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:王楚乔\r\nTEL:13889575677\r\nEND:VCARD\r\n';

const GOLDEN: Array<[string, QrEcc, number, number, number, string]> = [
  ['A', 'H', 1, 21, 7, 'd38f398db3302bbc'],
  ['A', 'Q', 1, 21, 0, '030c33b9be0e8734'],
  ['https://sudowork.sudoprivacy.com/', 'L', 3, 29, 3, '9229dad37148e00c'],
  ['https://sudowork.sudoprivacy.com/', 'M', 3, 29, 2, '931ab677a0a28131'],
  ['https://sudowork.sudoprivacy.com/', 'Q', 4, 33, 6, '55f06f6d7557acd4'],
  ['https://sudowork.sudoprivacy.com/', 'H', 4, 33, 1, '5738e7f5c0a6c51d'],
  ['https://s.shareone.vip/s/abcd1234', 'Q', 4, 33, 6, 'e0a799b62fb596ab'],
  ['数牍科技 王楚乔 商业化总监', 'Q', 4, 33, 4, 'a9de95a5fd3ee1de'],
  ['数牍科技 王楚乔 商业化总监', 'H', 5, 37, 7, 'd9ba936c3056241b'],
  [VCARD, 'M', 5, 37, 3, 'f4d9ca818ccda67a'],
  ['x'.repeat(120), 'M', 7, 45, 2, '41c119024543b539'],
  ['x'.repeat(800), 'L', 20, 97, 0, '46e5eec3063e78ea'],
  ['y'.repeat(1500), 'M', 32, 145, 0, 'f6aba75a68c34ec0'],
  ['0123456789'.repeat(20), 'Q', 12, 65, 2, '9aac9d7956697e21'],
];

function hashMatrix(qr: QrMatrix): string {
  return createHash('sha256')
    .update(
      qr.modules.map((row) => row.map((c) => (c ? '1' : '0')).join('')).join(''),
    )
    .digest('hex')
    .slice(0, 16);
}

describe('QR encoder', () => {
  it.each(GOLDEN)(
    'matches upstream golden vector (%s, %s)',
    (text, ecc, version, size, mask, sha) => {
      const qr = encodeQrText(text, ecc);
      expect(qr.version).toBe(version);
      expect(qr.size).toBe(size);
      expect(qr.mask).toBe(mask);
      expect(hashMatrix(qr)).toBe(sha);
    },
  );

  it('places finder, timing, and dark modules accurately', () => {
    const qr = encodeQrText('https://s.shareone.vip/s/test', 'Q');
    const n = qr.size;
    for (const [ox, oy] of [
      [0, 0],
      [n - 7, 0],
      [0, n - 7],
    ] as const) {
      for (let dy = 0; dy < 7; dy++) {
        for (let dx = 0; dx < 7; dx++) {
          const ring = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
          expect(qr.modules[oy + dy]![ox + dx]).toBe(ring !== 2);
        }
      }
    }

    const timing = encodeQrText('timing', 'M');
    for (let i = 8; i < timing.size - 8; i++) {
      expect(timing.modules[6]![i]).toBe(i % 2 === 0);
      expect(timing.modules[i]![6]).toBe(i % 2 === 0);
    }

    for (const ecc of ['L', 'M', 'Q', 'H'] as const) {
      const dark = encodeQrText('dark module', ecc);
      expect(dark.modules[dark.size - 8]![8]).toBe(true);
    }
  });

  it('renders exact SVG path and viewBox-only SVG with XML escaping', () => {
    const qr = encodeQrText('https://s.shareone.vip/s/path-check', 'Q');
    const margin = 4;
    const d = qrToPathData(qr, margin);
    const cells = new Set<string>();
    for (const m of d.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
      for (let i = 0; i < Number(m[3]); i++) {
        cells.add(`${Number(m[1]) - margin + i},${Number(m[2]) - margin}`);
      }
    }
    const expected = new Set<string>();
    for (let y = 0; y < qr.size; y++) {
      for (let x = 0; x < qr.size; x++) {
        if (qr.modules[y]![x]) expected.add(`${x},${y}`);
      }
    }
    expect(cells.size).toBe(expected.size);
    for (const cell of expected) expect(cells.has(cell)).toBe(true);

    const svgNoBg = qrToSvg(qr, { margin: 4, color: '#000000', bg: 'none' });
    const dim = qr.size + 8;
    expect(svgNoBg).toContain(`viewBox="0 0 ${dim} ${dim}"`);
    expect(svgNoBg).not.toMatch(/\swidth="/);

    const svg = qrToSvg(qr, {
      margin: 4,
      color: '"><script>alert(1)</script>',
      bg: '#ffffff',
      id: 'a"b',
    });
    expect(svg).toContain(`viewBox="0 0 ${dim} ${dim}"`);
    expect(svg).toContain('fill="#ffffff"');
    expect(svg).not.toContain('<script>');
    expect(svg).not.toContain('id="a"b"');
  });

  it('sizes UTF-8 by byte length and rejects over-capacity / bad ECC', () => {
    const qr = encodeQrText('数'.repeat(21), 'L');
    expect(qr.version).toBe(4);
    expect(() => encodeQrText('z'.repeat(3000), 'H')).toThrow(/TEXT_TOO_LONG/);
    expect(() => encodeQrText('x', 'Z' as QrEcc)).toThrow(/UNKNOWN_ECC/);
  });
});
