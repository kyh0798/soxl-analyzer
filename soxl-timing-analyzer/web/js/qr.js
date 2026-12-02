/**
 * Compact Zero-Dependency QR Code SVG Generator (Byte mode, EC Level L, Versions 1..6, up to 134 bytes)
 * Used to render scannable iPhone LAN / HTTPS Tunnel QR codes completely offline.
 */
(function (global) {
  'use strict';

  // GF(256) with primitive polynomial 0x11D
  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      EXP[i] = x;
      LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  }

  function gfMul(a, b) {
    return (a === 0 || b === 0) ? 0 : EXP[LOG[a] + LOG[b]];
  }

  function rsGeneratorPoly(degree) {
    let poly = [1];
    for (let i = 0; i < degree; i++) {
      const next = new Array(poly.length + 1).fill(0);
      const factor = EXP[i];
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsEncode(data, ecLen) {
    const gen = rsGeneratorPoly(ecLen);
    const rem = new Uint8Array(ecLen);
    for (let i = 0; i < data.length; i++) {
      const factor = data[i] ^ rem[0];
      for (let j = 0; j < ecLen - 1; j++) rem[j] = rem[j + 1];
      rem[ecLen - 1] = 0;
      if (factor !== 0) {
        for (let j = 0; j < ecLen; j++) {
          rem[j] ^= gfMul(gen[j + 1], factor);
        }
      }
    }
    return rem;
  }

  // Version specs for EC Level L (single block for v1..v5, 2 blocks for v6)
  const VERSIONS_L = [
    null,
    { ver: 1, size: 21, dataBytes: 19,  ecPerBlock: 7,  blocks: 1, align: [] },
    { ver: 2, size: 25, dataBytes: 34,  ecPerBlock: 10, blocks: 1, align: [6, 18] },
    { ver: 3, size: 29, dataBytes: 55,  ecPerBlock: 15, blocks: 1, align: [6, 22] },
    { ver: 4, size: 33, dataBytes: 80,  ecPerBlock: 20, blocks: 1, align: [6, 26] },
    { ver: 5, size: 37, dataBytes: 108, ecPerBlock: 26, blocks: 1, align: [6, 30] },
    { ver: 6, size: 41, dataBytes: 136, ecPerBlock: 18, blocks: 2, align: [6, 34] }
  ];

  function toUtf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') {
      return Array.from(new TextEncoder().encode(str));
    }
    const out = [];
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (c < 128) out.push(c);
      else if (c < 2048) { out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f)); }
      else { out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f)); }
    }
    return out;
  }

  function makeMatrix(text) {
    const bytes = toUtf8Bytes(String(text || ''));
    let spec = null;
    for (let v = 1; v < VERSIONS_L.length; v++) {
      // 4 bits mode + 8 bits len + 8*N bits + 4 bits terminator <= dataBytes*8
      if (bytes.length + 2 <= VERSIONS_L[v].dataBytes) {
        spec = VERSIONS_L[v];
        break;
      }
    }
    if (!spec) return null;

    // Build bit stream
    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    };
    pushBits(0b0100, 4); // Byte mode
    pushBits(bytes.length, 8);
    for (const b of bytes) pushBits(b, 8);
    const maxBits = spec.dataBytes * 8;
    const term = Math.min(4, maxBits - bits.length);
    for (let i = 0; i < term; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    const codewords = [];
    for (let i = 0; i < bits.length; i += 8) {
      let byte = 0;
      for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
      codewords.push(byte);
    }
    const pads = [0xec, 0x11];
    let pIdx = 0;
    while (codewords.length < spec.dataBytes) {
      codewords.push(pads[pIdx & 1]);
      pIdx++;
    }

    // Split into blocks & interleave
    const dataBlocks = [];
    const ecBlocks = [];
    const blockSize = Math.floor(spec.dataBytes / spec.blocks);
    for (let b = 0; b < spec.blocks; b++) {
      const slice = codewords.slice(b * blockSize, (b + 1) * blockSize);
      dataBlocks.push(slice);
      ecBlocks.push(Array.from(rsEncode(slice, spec.ecPerBlock)));
    }
    const finalBytes = [];
    for (let i = 0; i < blockSize; i++) {
      for (let b = 0; b < spec.blocks; b++) finalBytes.push(dataBlocks[b][i]);
    }
    for (let i = 0; i < spec.ecPerBlock; i++) {
      for (let b = 0; b < spec.blocks; b++) finalBytes.push(ecBlocks[b][i]);
    }

    const size = spec.size;
    const mod = Array.from({ length: size }, () => new Int8Array(size)); // 0=empty, 1=dark, -1=light
    const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

    const setFunc = (r, c, dark) => {
      if (r < 0 || c < 0 || r >= size || c >= size) return;
      mod[r][c] = dark ? 1 : -1;
      isFunc[r][c] = 1;
    };

    const drawFinder = (tr, tc) => {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const r = tr + dr, c = tc + dc;
          if (r < 0 || c < 0 || r >= size || c >= size) continue;
          const inBox = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
          const border = dr === 0 || dr === 6 || dc === 0 || dc === 6;
          const core = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
          setFunc(r, c, inBox && (border || core));
        }
      }
    };

    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    // Alignment patterns
    const al = spec.align;
    for (let i = 0; i < al.length; i++) {
      for (let j = 0; j < al.length; j++) {
        const cr = al[i], cc = al[j];
        if ((i === 0 && j === 0) || (i === 0 && j === al.length - 1) || (i === al.length - 1 && j === 0)) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
            setFunc(cr + dr, cc + dc, dark);
          }
        }
      }
    }

    // Timing patterns
    for (let i = 8; i < size - 8; i++) {
      if (!isFunc[6][i]) setFunc(6, i, (i & 1) === 0);
      if (!isFunc[i][6]) setFunc(i, 6, (i & 1) === 0);
    }

    // Dark module + reserve format info
    setFunc(size - 8, 8, true);
    for (let i = 0; i <= 8; i++) {
      if (!isFunc[8][i]) setFunc(8, i, false);
      if (!isFunc[i][8]) setFunc(i, 8, false);
    }
    for (let i = size - 8; i < size; i++) {
      if (!isFunc[8][i]) setFunc(8, i, false);
      if (!isFunc[i][8]) setFunc(i, 8, false);
    }

    // Place data bits (mask 0: (r + c) % 2 === 0 -> simple & reliable, evaluate all 8 masks for best scanability!)
    const allBits = [];
    for (const byte of finalBytes) {
      for (let b = 7; b >= 0; b--) allBits.push((byte >>> b) & 1);
    }

    let bitIdx = 0;
    let upward = true;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let step = 0; step < size; step++) {
        const r = upward ? (size - 1 - step) : step;
        for (let colOff = 0; colOff < 2; colOff++) {
          const c = right - colOff;
          if (!isFunc[r][c]) {
            const bit = bitIdx < allBits.length ? allBits[bitIdx++] : 0;
            mod[r][c] = bit ? 1 : -1;
          }
        }
      }
      upward = !upward;
    }

    const maskFns = [
      (r, c) => (r + c) % 2 === 0,
      (r, c) => r % 2 === 0,
      (r, c) => c % 3 === 0,
      (r, c) => (r + c) % 3 === 0,
      (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
      (r, c) => ((r * c) % 2 + (r * c) % 3) === 0,
      (r, c) => (((r * c) % 2 + (r * c) % 3) % 2) === 0,
      (r, c) => (((r + c) % 2 + (r * c) % 3) % 2) === 0
    ];

    // Precomputed format strings for EC Level L (01) and masks 0..7 (15-bit BCH XOR 0x5412)
    const FORMAT_BITS_L = [
      0x77c4, 0x72f3, 0x7daa, 0x789d,
      0x662f, 0x6318, 0x6c41, 0x6976
    ];

    function applyMaskAndScore(maskId) {
      const m = mod.map(row => Int8Array.from(row));
      const fn = maskFns[maskId];
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          if (!isFunc[r][c] && fn(r, c)) m[r][c] = -m[r][c];
        }
      }
      const fmt = FORMAT_BITS_L[maskId];
      const fbit = (i) => ((fmt >>> i) & 1) ? 1 : -1;
      // Place format bits (bit 14 = MSB at (8,0) / (size-1,8))
      for (let i = 0; i <= 5; i++) m[8][i] = fbit(14 - i);
      m[8][7] = fbit(8);
      m[8][8] = fbit(7);
      m[7][8] = fbit(6);
      for (let i = 0; i <= 5; i++) m[5 - i][8] = fbit(5 - i);

      for (let i = 0; i <= 6; i++) m[size - 1 - i][8] = fbit(14 - i);
      for (let i = 0; i <= 7; i++) m[8][size - 8 + i] = fbit(7 - i);

      // Compute simple penalty (runs + 2x2 blocks + balance)
      let pen = 0, darkCnt = 0;
      for (let r = 0; r < size; r++) {
        let runR = 1, runC = 1;
        for (let c = 0; c < size; c++) {
          if (m[r][c] === 1) darkCnt++;
          if (c > 0) {
            if (m[r][c] === m[r][c - 1]) { runR++; if (runR === 5) pen += 3; else if (runR > 5) pen += 1; }
            else runR = 1;
            if (m[c][r] === m[c - 1][r]) { runC++; if (runC === 5) pen += 3; else if (runC > 5) pen += 1; }
            else runC = 1;
          }
          if (r > 0 && c > 0) {
            const v = m[r][c];
            if (v === m[r - 1][c] && v === m[r][c - 1] && v === m[r - 1][c - 1]) pen += 3;
          }
        }
      }
      pen += Math.abs(Math.round((darkCnt * 100) / (size * size)) - 50) * 2;
      return { matrix: m, penalty: pen };
    }

    let best = null;
    for (let maskId = 0; maskId < 8; maskId++) {
      const res = applyMaskAndScore(maskId);
      if (!best || res.penalty < best.penalty) best = res;
    }
    return best.matrix;
  }

  function renderSvg(text, pxSize = 156) {
    const matrix = makeMatrix(text);
    if (!matrix) return '';
    const n = matrix.length;
    const quiet = 3;
    const total = n + quiet * 2;
    let d = '';
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (matrix[r][c] === 1) {
          d += `M${c + quiet},${r + quiet}h1v1h-1z`;
        }
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${pxSize}" height="${pxSize}" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="QR Code"><rect width="${total}" height="${total}" fill="#ffffff" rx="2"/><path d="${d}" fill="#0f172a"/></svg>`;
  }

  global.SOXLQr = { renderSvg, makeMatrix };
})(window);
