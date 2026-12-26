/* ===== GIFライブラリ (GIFを表示モード用) =====
 * GIFファイルを読み込み、LED(横=物理幅 × 縦32ドット)用の少ない色の絵に変えて、ESP32へ送るデータ(0xC7)を作る。
 * 画面(DOM)には触れない。node でもそのまま読み込める(tests から使う)。
 *
 *  1. iterateGif   : GIFを1コマずつ「合成済みの絵(RGBA)」にして返す(透明・前のコマの消し方(disposal)に対応)
 *  2. computeFit / resampleToLed : LEDの大きさに合わせて縮小・拡大する(縮小は面積平均、拡大はドットのまま)
 *  3. planFrames   : コマ数が多すぎるときの間引き(全体の長さは変えない)
 *  4. quantizeFrames: 全コマで共通の色表(最大255色。0番は消灯)に直し、1ドット=1バイトの色番号にする
 *  5. buildGifPacketRaw: ESP32へ送る展開後のデータを作る(圧縮は transfer.js の compressLZ4 を使う)
 */
(function (root) {
    "use strict";

    const GIF_LED_HEIGHT = 32;
    const GIF_MAX_COLORS = 255;

    /* ---------- GIFの読み込み ---------- */

    function readSubBlocks(b, p) {
        // サブブロック列を読み飛ばして、データを1つにつなげる。戻り値 {data, next}
        const parts = [];
        let total = 0;
        while (p < b.length) {
            const n = b[p++];
            if (n === 0) break;
            if (p + n > b.length) { parts.push(b.subarray(p)); total += b.length - p; p = b.length; break; }
            parts.push(b.subarray(p, p + n));
            total += n;
            p += n;
        }
        if (parts.length === 1) return { data: parts[0], next: p };
        const data = new Uint8Array(total);
        let o = 0;
        for (const s of parts) { data.set(s, o); o += s.length; }
        return { data, next: p };
    }

    function skipSubBlocks(b, p) {
        while (p < b.length) {
            const n = b[p++];
            if (n === 0) break;
            p += n;
        }
        return Math.min(p, b.length);
    }

    function checkHeader(b) {
        if (!b || b.length < 13) throw new Error("GIFファイルではありません");
        const sig = String.fromCharCode(b[0], b[1], b[2], b[3], b[4], b[5]);
        if (sig !== "GIF87a" && sig !== "GIF89a") throw new Error("GIFファイルではありません");
    }

    // ブラウザと同じく、10ms以下の指定は100msとして扱う
    function normalizeDelay(centi) {
        const ms = centi * 10;
        return ms <= 10 ? 100 : ms;
    }

    // 画像データを読まずに、大きさ・コマ数・各コマの時間だけを調べる
    function scanGif(bytes) {
        const b = bytes;
        checkHeader(b);
        const width = b[6] | (b[7] << 8), height = b[8] | (b[9] << 8);
        const packed = b[10];
        let p = 13;
        if (packed & 0x80) p += 3 * (1 << ((packed & 7) + 1));
        const delays = [];
        let pendingDelay = 100;
        while (p < b.length) {
            const t = b[p++];
            if (t === 0x3b) break;
            if (t === 0x21) {
                const label = b[p++];
                if (label === 0xf9 && b[p] >= 4) pendingDelay = normalizeDelay(b[p + 2] | (b[p + 3] << 8));
                p = skipSubBlocks(b, p);
            } else if (t === 0x2c) {
                const lp = b[p + 8];
                p += 9;
                if (lp & 0x80) p += 3 * (1 << ((lp & 7) + 1));
                p++; // LZW最小コードサイズ
                p = skipSubBlocks(b, p);
                delays.push(pendingDelay);
                pendingDelay = 100;
            } else {
                break; // 壊れている
            }
        }
        if (!width || !height) throw new Error("GIFの大きさが読めません");
        if (!delays.length) throw new Error("GIFに画像がありません");
        return { width, height, frameCount: delays.length, delays };
    }

    function lzwDecode(minCode, data, npix) {
        const out = new Uint8Array(npix);
        if (minCode < 1 || minCode > 11) return out;
        const clear = 1 << minCode, eoi = clear + 1;
        let avail = clear + 2, codeSize = minCode + 1, codeMask = (1 << codeSize) - 1;
        const prefix = new Uint16Array(4096), suffix = new Uint8Array(4096), stack = new Uint8Array(4097);
        for (let c = 0; c < clear; c++) suffix[c] = c;
        let old = -1, first = 0, bits = 0, datum = 0, pos = 0, op = 0, top = 0;
        while (op < npix) {
            while (bits < codeSize) {
                if (pos >= data.length) return out; // データが足りない(残りは0番の色)
                datum |= data[pos++] << bits;
                bits += 8;
            }
            let code = datum & codeMask;
            datum >>= codeSize;
            bits -= codeSize;
            if (code === clear) { codeSize = minCode + 1; codeMask = (1 << codeSize) - 1; avail = clear + 2; old = -1; continue; }
            if (code === eoi) break;
            if (old === -1) {
                out[op++] = suffix[code];
                old = code; first = code;
                continue;
            }
            const inCode = code;
            if (code >= avail) { stack[top++] = first; code = old; }
            while (code >= clear) { stack[top++] = suffix[code]; code = prefix[code]; }
            first = suffix[code];
            stack[top++] = first;
            if (avail < 4096) {
                prefix[avail] = old; suffix[avail] = first; avail++;
                if ((avail & codeMask) === 0 && avail < 4096) { codeSize++; codeMask = (1 << codeSize) - 1; }
            }
            old = inCode;
            while (top > 0 && op < npix) out[op++] = stack[--top];
            top = 0;
        }
        return out;
    }

    const INTERLACE_PASSES = [[0, 8], [4, 8], [2, 4], [1, 2]];

    /* GIFを1コマずつ返すジェネレータ。返す rgba は使い回すので、受け取った場で使い切ること(保存するならコピーする) */
    function* iterateGif(bytes) {
        const b = bytes;
        checkHeader(b);
        const W = b[6] | (b[7] << 8), H = b[8] | (b[9] << 8);
        const packed = b[10];
        let p = 13;
        let gct = null;
        if (packed & 0x80) {
            const n = 1 << ((packed & 7) + 1);
            gct = b.subarray(p, p + 3 * n);
            p += 3 * n;
        }
        const canvas = new Uint8ClampedArray(W * H * 4);
        let saved = null;
        let prevDisposal = 0, prevRect = null;
        let gce = { disposal: 0, transparent: -1, delay: 100 };
        let index = 0;

        while (p < b.length) {
            const t = b[p++];
            if (t === 0x3b) break;
            if (t === 0x21) {
                const label = b[p++];
                if (label === 0xf9 && b[p] >= 4) {
                    const f = b[p + 1];
                    gce = { disposal: (f >> 2) & 7, transparent: (f & 1) ? b[p + 4] : -1, delay: normalizeDelay(b[p + 2] | (b[p + 3] << 8)) };
                }
                p = skipSubBlocks(b, p);
            } else if (t === 0x2c) {
                const left = b[p] | (b[p + 1] << 8), top = b[p + 2] | (b[p + 3] << 8);
                const w = b[p + 4] | (b[p + 5] << 8), h = b[p + 6] | (b[p + 7] << 8);
                const lp = b[p + 8];
                p += 9;
                let pal = gct;
                if (lp & 0x80) {
                    const n = 1 << ((lp & 7) + 1);
                    pal = b.subarray(p, p + 3 * n);
                    p += 3 * n;
                }
                const interlaced = (lp & 0x40) !== 0;
                const minCode = b[p++];
                const sub = readSubBlocks(b, p);
                p = sub.next;

                // 前のコマの後始末
                if (prevDisposal === 2 && prevRect) {
                    for (let y = prevRect.top; y < Math.min(H, prevRect.top + prevRect.h); y++) {
                        const s = (y * W + prevRect.left) * 4;
                        const e = (y * W + Math.min(W, prevRect.left + prevRect.w)) * 4;
                        if (e > s) canvas.fill(0, s, e);
                    }
                } else if (prevDisposal === 3 && saved) {
                    canvas.set(saved);
                }
                if (gce.disposal === 3) {
                    if (!saved) saved = new Uint8ClampedArray(canvas.length);
                    saved.set(canvas);
                }

                // 画像を描く
                const idx = lzwDecode(minCode, sub.data, w * h);
                const rows = new Int32Array(h);
                if (interlaced) {
                    let r = 0;
                    for (const [start, step] of INTERLACE_PASSES) for (let y = start; y < h; y += step) rows[r++] = y;
                } else {
                    for (let y = 0; y < h; y++) rows[y] = y;
                }
                const tr = gce.transparent;
                for (let r = 0; r < h; r++) {
                    const y = top + rows[r];
                    if (y >= H) continue;
                    for (let x = 0; x < w; x++) {
                        const cx = left + x;
                        if (cx >= W) break;
                        const ci = idx[r * w + x];
                        if (ci === tr || !pal || ci * 3 + 2 >= pal.length) continue;
                        const o = (y * W + cx) * 4;
                        canvas[o] = pal[ci * 3]; canvas[o + 1] = pal[ci * 3 + 1]; canvas[o + 2] = pal[ci * 3 + 2]; canvas[o + 3] = 255;
                    }
                }

                yield { rgba: canvas, width: W, height: H, delay: gce.delay, index };
                index++;
                prevDisposal = gce.disposal;
                prevRect = { left, top, w, h };
                gce = { disposal: 0, transparent: -1, delay: 100 };
            } else {
                break;
            }
        }
    }

    /* ---------- LEDの大きさへの合わせ方 ---------- */

    /* mode: "contain"(縦横比を保って全体を収める) / "cover"(全面を埋める。はみ出しは切る) / "stretch"(引き伸ばす) / "dot"(等倍)
     * align: "left" / "center" / "right"(横の位置)
     * 戻り値: 出力先の範囲 (dx,dy,dw,dh) と、元画像から使う範囲 (cx,cy,cw,ch) */
    function computeFit(sw, sh, hw, mode, align) {
        const H = GIF_LED_HEIGHT;
        const place = (len, area) => align === "left" ? 0 : align === "right" ? area - len : Math.floor((area - len) / 2);
        if (mode === "stretch") return { dx: 0, dy: 0, dw: hw, dh: H, cx: 0, cy: 0, cw: sw, ch: sh };
        if (mode === "cover") {
            const s = Math.max(hw / sw, H / sh);
            const cw = hw / s, ch = H / s;
            const cx = align === "left" ? 0 : align === "right" ? sw - cw : (sw - cw) / 2;
            return { dx: 0, dy: 0, dw: hw, dh: H, cx, cy: (sh - ch) / 2, cw, ch };
        }
        if (mode === "dot") {
            const dw = Math.min(sw, hw), dh = Math.min(sh, H);
            const cw = dw, ch = dh;
            const cx = sw > hw ? (align === "left" ? 0 : align === "right" ? sw - cw : Math.floor((sw - cw) / 2)) : 0;
            const cy = sh > H ? Math.floor((sh - ch) / 2) : 0;
            return { dx: sw > hw ? 0 : place(dw, hw), dy: sh > H ? 0 : Math.floor((H - dh) / 2), dw, dh, cx, cy, cw, ch };
        }
        // contain
        const s = Math.min(hw / sw, H / sh);
        const dw = Math.max(1, Math.min(hw, Math.round(sw * s))), dh = Math.max(1, Math.min(H, Math.round(sh * s)));
        return { dx: place(dw, hw), dy: Math.floor((H - dh) / 2), dw, dh, cx: 0, cy: 0, cw: sw, ch: sh };
    }

    /* 合成済みのRGBA(透明は黒として扱う)を、LEDの大きさ(hw×32, RGB)へ。out は hw*32*3 バイト(0で埋めてから書く) */
    function resampleToLed(rgba, sw, sh, fit, hw, out) {
        out.fill(0);
        const { dx, dy, dw, dh, cx, cy, cw, ch } = fit;
        const sx = cw / dw, sy = ch / dh;
        for (let y = 0; y < dh; y++) {
            const oy = dy + y;
            if (oy < 0 || oy >= GIF_LED_HEIGHT) continue;
            const y0 = cy + y * sy, y1 = y0 + sy;
            for (let x = 0; x < dw; x++) {
                const ox = dx + x;
                if (ox < 0 || ox >= hw) continue;
                const x0 = cx + x * sx, x1 = x0 + sx;
                let r = 0, g = 0, b = 0;
                if (sx <= 1 && sy <= 1) {
                    // 拡大(または等倍): ドットの形を保つため、中心のドットをそのまま使う
                    const px = Math.min(sw - 1, Math.max(0, Math.floor((x0 + x1) / 2)));
                    const py = Math.min(sh - 1, Math.max(0, Math.floor((y0 + y1) / 2)));
                    const i = (py * sw + px) * 4, a = rgba[i + 3] / 255;
                    r = rgba[i] * a; g = rgba[i + 1] * a; b = rgba[i + 2] * a;
                } else {
                    // 縮小: 範囲に入るドットの面積で平均する(透明は黒として混ぜる)
                    let sumR = 0, sumG = 0, sumB = 0, area = 0;
                    const iy0 = Math.max(0, Math.floor(y0)), iy1 = Math.min(sh, Math.ceil(y1));
                    const ix0 = Math.max(0, Math.floor(x0)), ix1 = Math.min(sw, Math.ceil(x1));
                    for (let py = iy0; py < iy1; py++) {
                        const wy = Math.min(py + 1, y1) - Math.max(py, y0);
                        if (wy <= 0) continue;
                        for (let px = ix0; px < ix1; px++) {
                            const wx = Math.min(px + 1, x1) - Math.max(px, x0);
                            if (wx <= 0) continue;
                            const wgt = wx * wy, i = (py * sw + px) * 4, a = rgba[i + 3] / 255;
                            sumR += rgba[i] * a * wgt; sumG += rgba[i + 1] * a * wgt; sumB += rgba[i + 2] * a * wgt;
                            area += wgt;
                        }
                    }
                    if (area > 0) { r = sumR / area; g = sumG / area; b = sumB / area; }
                }
                const o = (oy * hw + ox) * 3;
                out[o] = Math.round(r); out[o + 1] = Math.round(g); out[o + 2] = Math.round(b);
            }
        }
        return out;
    }

    /* ---------- コマの間引き ---------- */

    /* delays: 各コマの時間(ms)。maxFrames を超えるなら等間隔に間引き、間引いたコマの時間は直前に残したコマへ足す(全体の長さは変わらない)。
     * 戻り値: [{src: 元のコマ番号, delay: ms}, ...] */
    function planFrames(delays, maxFrames) {
        const n = delays.length;
        const keep = Math.max(1, Math.min(n, Math.floor(maxFrames)));
        const plan = [];
        if (keep >= n) {
            for (let i = 0; i < n; i++) plan.push({ src: i, delay: delays[i] });
            return plan;
        }
        const starts = [];
        for (let k = 0; k < keep; k++) starts.push(Math.floor(k * n / keep));
        for (let k = 0; k < keep; k++) {
            const end = k + 1 < keep ? starts[k + 1] : n;
            let d = 0;
            for (let i = starts[k]; i < end; i++) d += delays[i];
            plan.push({ src: starts[k], delay: d });
        }
        return plan;
    }

    /* ---------- 減色 ---------- */

    /* frames: hw*32*3 バイトの配列(コマごと)。全コマで共通の色表を作り、色番号に直す。
     * 戻り値: palette(N*3, 元の色=ガンマ前) / indices(コマ数*32*hw バイト。0=消灯、1〜N=色表の番号) */
    function quantizeFrames(frames, hw, maxColors) {
        maxColors = Math.min(GIF_MAX_COLORS, maxColors || GIF_MAX_COLORS);
        const pixPerFrame = hw * GIF_LED_HEIGHT;
        const BINS = 1 << 18; // 各色6ビット
        const count = new Uint32Array(BINS), sumR = new Uint32Array(BINS), sumG = new Uint32Array(BINS), sumB = new Uint32Array(BINS);
        const keyOf = (r, g, b) => ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);

        for (const f of frames) {
            for (let i = 0, o = 0; i < pixPerFrame; i++, o += 3) {
                const r = f[o], g = f[o + 1], b = f[o + 2];
                const k = keyOf(r, g, b);
                if (k === 0) continue; // ほぼ真っ黒は消灯
                count[k]++; sumR[k] += r; sumG[k] += g; sumB[k] += b;
            }
        }

        const keyList = [];
        for (let k = 1; k < BINS; k++) if (count[k]) keyList.push(k);
        const lut = new Uint8Array(BINS);
        const palette = [];

        const meanOf = (ks) => {
            let c = 0, r = 0, g = 0, b = 0;
            for (let i = 0; i < ks.length; i++) { const k = ks[i]; c += count[k]; r += sumR[k]; g += sumG[k]; b += sumB[k]; }
            return c ? [r / c, g / c, b / c, c] : [0, 0, 0, 0];
        };
        const sse = (ks) => {
            const [mr, mg, mb] = meanOf(ks);
            let e = 0;
            for (let i = 0; i < ks.length; i++) {
                const k = ks[i], c = count[k];
                const dr = sumR[k] / c - mr, dg = sumG[k] / c - mg, db = sumB[k] / c - mb;
                e += c * (dr * dr * 0.30 + dg * dg * 0.59 + db * db * 0.11);
            }
            return e;
        };

        if (keyList.length <= maxColors) {
            for (const k of keyList) {
                palette.push(Math.round(sumR[k] / count[k]), Math.round(sumG[k] / count[k]), Math.round(sumB[k] / count[k]));
                lut[k] = palette.length / 3;
            }
        } else {
            // メディアンカット: 誤差がいちばん大きい箱を、色の幅がいちばん広い軸の中央(ドット数で数えた中央)で割っていく
            let boxes = [{ keys: keyList, err: sse(keyList) }];
            while (boxes.length < maxColors) {
                let bi = -1, be = 0;
                for (let i = 0; i < boxes.length; i++) if (boxes[i].keys.length > 1 && boxes[i].err > be) { be = boxes[i].err; bi = i; }
                if (bi < 0) break;
                const box = boxes[bi];
                const ks = box.keys;
                let minR = 255, maxR = 0, minG = 255, maxG = 0, minB = 255, maxB = 0;
                for (let i = 0; i < ks.length; i++) {
                    const k = ks[i], r = (k >> 12) & 63, g = (k >> 6) & 63, b = k & 63;
                    if (r < minR) minR = r; if (r > maxR) maxR = r;
                    if (g < minG) minG = g; if (g > maxG) maxG = g;
                    if (b < minB) minB = b; if (b > maxB) maxB = b;
                }
                const rangeR = (maxR - minR) * 0.30, rangeG = (maxG - minG) * 0.59, rangeB = (maxB - minB) * 0.11;
                const shift = (rangeG >= rangeR && rangeG >= rangeB) ? 6 : (rangeR >= rangeB ? 12 : 0);
                const sorted = Int32Array.from(ks).sort((a, c) => ((a >> shift) & 63) - ((c >> shift) & 63) || a - c);
                let total = 0;
                for (let i = 0; i < sorted.length; i++) total += count[sorted[i]];
                let acc = 0, cut = 1;
                for (let i = 0; i < sorted.length - 1; i++) {
                    acc += count[sorted[i]];
                    cut = i + 1;
                    if (acc * 2 >= total) break;
                }
                const a = Array.from(sorted.subarray(0, cut)), c = Array.from(sorted.subarray(cut));
                boxes[bi] = { keys: a, err: sse(a) };
                boxes.push({ keys: c, err: sse(c) });
            }
            boxes.forEach((box, i) => {
                const m = meanOf(box.keys);
                palette.push(Math.round(m[0]), Math.round(m[1]), Math.round(m[2]));
                for (const k of box.keys) lut[k] = i + 1;
            });
        }

        const indices = new Uint8Array(frames.length * pixPerFrame);
        frames.forEach((f, fi) => {
            const base = fi * pixPerFrame;
            for (let i = 0, o = 0; i < pixPerFrame; i++, o += 3) {
                const k = keyOf(f[o], f[o + 1], f[o + 2]);
                indices[base + i] = k === 0 ? 0 : lut[k];
            }
        });
        return { palette: Uint8Array.from(palette), indices };
    }

    /* ---------- ESP32へ送るデータ ---------- */

    const GIF_PACKET_HEADER_SIZE = 16;
    const GIF_PACKET_VERSION = 1;
    const GIF_PACKET_FLAG_HOLD_LAST = 0x01; // 最後のコマで止める(繰り返さない)
    const GIF_MAX_FRAMES = 1024;

    function gammaByte(v, br, gam) {
        return Math.min(255, Math.max(0, Math.round(Math.pow(v / 255, gam) * br * 255)));
    }

    /* 展開後のデータ(圧縮前)。 [ヘッダ16][色表 N×3(RGB。ガンマ・明るさ適用済み)][各コマの時間 F×2(ms)][色番号 F×32×width]
     *  ヘッダ: 0-3 "GIF1" / 4 版 / 5 フラグ / 6-7 横幅 / 8-9 コマ数 / 10 LED全体の明るさ / 11 予約 / 12-13 色数 / 14-15 予約
     * opts: { width, palette, delays(ms), indices, hwBrightness, softBrightness, gamma, holdLast } */
    function buildGifPacketRaw(opts) {
        const width = opts.width, n = opts.palette.length / 3, F = opts.delays.length;
        const sceneBytes = width * GIF_LED_HEIGHT;
        if (F < 1 || F > GIF_MAX_FRAMES) throw new Error(`コマ数が範囲外です: ${F}`);
        if (opts.indices.length !== F * sceneBytes) throw new Error("色番号のデータの大きさが合いません");
        const out = new Uint8Array(GIF_PACKET_HEADER_SIZE + n * 3 + F * 2 + F * sceneBytes);
        out[0] = 0x47; out[1] = 0x49; out[2] = 0x46; out[3] = 0x31;
        out[4] = GIF_PACKET_VERSION;
        out[5] = opts.holdLast ? GIF_PACKET_FLAG_HOLD_LAST : 0;
        out[6] = width & 0xff; out[7] = (width >> 8) & 0xff;
        out[8] = F & 0xff; out[9] = (F >> 8) & 0xff;
        out[10] = Math.max(0, Math.min(255, Math.round(opts.hwBrightness)));
        out[12] = n & 0xff; out[13] = (n >> 8) & 0xff;
        let p = GIF_PACKET_HEADER_SIZE;
        const br = opts.softBrightness, gam = opts.gamma;
        for (let i = 0; i < n * 3; i++) out[p++] = gammaByte(opts.palette[i], br, gam);
        for (let i = 0; i < F; i++) {
            const d = Math.max(10, Math.min(65535, Math.round(opts.delays[i])));
            out[p++] = d & 0xff; out[p++] = (d >> 8) & 0xff;
        }
        out.set(opts.indices, p);
        return out;
    }

    /* 速度(倍率)を反映した各コマの時間(ms)。LEDは1コマ20ms未満にはならないので下限をそろえる */
    function scaledDelays(delays, speed) {
        return delays.map((d) => Math.max(20, Math.min(65535, Math.round(d / (speed > 0 ? speed : 1)))));
    }

    root.GifLib = {
        GIF_LED_HEIGHT, GIF_MAX_COLORS, GIF_MAX_FRAMES, GIF_PACKET_HEADER_SIZE,
        scanGif, iterateGif, computeFit, resampleToLed, planFrames, quantizeFrames, buildGifPacketRaw, scaledDelays, gammaByte
    };
    if (typeof module !== "undefined" && module.exports) module.exports = root.GifLib;
})(typeof window !== "undefined" ? window : globalThis);
