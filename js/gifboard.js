/* ===== GIFを表示モード =====
 * 好きなGIFを読み込み、LED(横=物理幅 × 縦32ドット)に合わせて変換してプレビューし、ESP32へ転送する。
 * 変換・転送データの作成は giflib.js、Bluetoothの送信は transfer.js の共通処理(sendPacketAcked など)を使う。
 * ESP32は ESP32_led4.ino 以降(受信確認の版が3以上)が必要。
 */
let isGifBoard = false;

const GifBoardApp = (function () {
    const GL = window.GifLib;
    const PITCH = 8.5, DOT = 6.5, R = DOT / 2;           // プレビューのドットの大きさ(電光掲示板と同じ)
    const MAX_FILE_BYTES = 30 * 1024 * 1024;
    const DEFAULT_BUDGET = 1000000;                       // ESP32に置く色番号データの上限(バイト)。メモリが足りないと言われたら自動で減らす
    const MIN_BUDGET = 60000;
    const FW_VERSION_FOR_GIF = 3;

    const $ = (id) => document.getElementById(id);
    const S = {
        bytes: null, name: "", info: null,
        conv: null,                  // 変換結果 { key, hw, palette, indices, delays(元の時間), frames, srcFrames }
        budget: DEFAULT_BUDGET,
        convToken: 0, convTimer: null, transferTimer: null,
        pendingTransfer: false, transferWaiting: false,
        raf: null, t0: 0, shown: -1, cum: [], total: 0, colors: [], cv: null, ctx: null, bgKey: ""
    };

    function setStatus(text) { const el = $("gifLoadStatus"); if (el) el.textContent = text; }
    function setTransferNote(text) { if (typeof updateTransferStatus === "function") updateTransferStatus(text); }

    /* ---------- 設定の読み取り ---------- */
    const fitMode = () => $("gifFitSelect")?.value || "contain";
    const fitAlign = () => $("gifAlignSelect")?.value || "center";
    const speed = () => Math.max(0.1, Number($("gifSpeedRange")?.value) || 1);
    const holdLast = () => !!$("gifHoldLast")?.checked;
    const currentHw = () => (typeof getHardwareWidth === "function" ? getHardwareWidth() : 192);
    const convKey = (hw) => [hw, fitMode(), fitAlign(), S.budget, S.name, S.bytes ? S.bytes.length : 0].join("|");

    /* ---------- 読み込み ---------- */
    async function loadFile(file) {
        if (!file) return;
        if (file.size > MAX_FILE_BYTES) { setStatus(`ファイルが大きすぎます(${Math.round(file.size / 1048576)}MB)。30MB以下のGIFを選んでください`); return; }
        try {
            const bytes = new Uint8Array(await file.arrayBuffer());
            const info = GL.scanGif(bytes);
            S.bytes = bytes; S.name = file.name; S.info = info; S.conv = null; S.budget = DEFAULT_BUDGET;
            S.shown = -1;
            setStatus(`読み込み中: ${file.name}(${info.width}×${info.height}ドット, ${info.frameCount}コマ)`);
            await convert();
            requestTransfer(true);
        } catch (e) {
            console.error("GIFを読み込めませんでした:", e);
            setStatus("GIFを読み込めませんでした: " + (e && e.message ? e.message : e));
        }
    }

    /* ---------- 変換(コマの間引き → LEDの大きさへ縮小 → 減色) ---------- */
    function scheduleConvert() {
        if (!S.bytes) return;
        clearTimeout(S.convTimer);
        S.convTimer = setTimeout(async () => { await convert(); requestTransfer(false); }, 200);
    }

    async function convert() {
        try { return await convertInner(); }
        catch (e) {
            console.error("GIFの変換に失敗しました:", e);
            setStatus("GIFの変換に失敗しました: " + (e && e.message ? e.message : e));
            return false;
        }
    }

    async function convertInner() {
        if (!S.bytes || !S.info) return false;
        const token = ++S.convToken;
        const hw = currentHw();
        const key = convKey(hw);
        const mode = fitMode(), align = fitAlign();
        const info = S.info;
        const sceneBytes = hw * GL.GIF_LED_HEIGHT;
        const maxFrames = Math.max(1, Math.min(GL.GIF_MAX_FRAMES, Math.floor(S.budget / sceneBytes)));
        const plan = GL.planFrames(info.delays, maxFrames);
        const want = new Map(plan.map((p, i) => [p.src, i]));
        const fit = GL.computeFit(info.width, info.height, hw, mode, align);

        const frames = new Array(plan.length);
        let done = 0;
        const it = GL.iterateGif(S.bytes);
        let lastYield = performance.now();
        for (;;) {
            const r = it.next();
            if (r.done) break;
            const f = r.value;
            const slot = want.get(f.index);
            if (slot !== undefined) {
                const out = new Uint8Array(sceneBytes * 3);
                GL.resampleToLed(f.rgba, f.width, f.height, fit, hw, out);
                frames[slot] = out;
                done++;
            }
            if (performance.now() - lastYield > 40) {   // 長いGIFでも画面が固まらないよう、ときどき手を休める
                setStatus(`変換中... ${f.index + 1} / ${info.frameCount}コマ`);
                await new Promise((res) => setTimeout(res, 0));
                if (token !== S.convToken) return false; // 設定が変わったので、この変換は捨てる
                lastYield = performance.now();
            }
        }
        if (token !== S.convToken) return false;
        const ready = frames.filter(Boolean);
        if (!ready.length) { setStatus("GIFのコマを取り出せませんでした"); return false; }

        const q = GL.quantizeFrames(ready, hw, GL.GIF_MAX_COLORS);
        S.conv = {
            key, hw, palette: q.palette, indices: q.indices,
            delays: plan.slice(0, ready.length).map((p) => p.delay),
            frames: ready.length, srcFrames: info.frameCount
        };
        prepareShow();
        describe();
        return true;
    }

    function describe() {
        const c = S.conv, i = S.info;
        if (!c || !i) return;
        const sec = (c.delays.reduce((a, b) => a + b, 0) / 1000).toFixed(1);
        const thin = c.frames < c.srcFrames ? ` / ${c.srcFrames}コマ → ${c.frames}コマに間引き(LEDのメモリに合わせて。長さは同じ)` : "";
        setStatus(`${S.name}: ${i.width}×${i.height} → LED ${c.hw}×32 / ${c.frames}コマ ${sec}秒 / ${c.palette.length / 3}色${thin}`);
    }

    /* ---------- プレビュー ---------- */
    function ensureCanvas(hw) {
        const cv = $("gifBoardLedPreview");
        if (!cv) return false;
        const w = Math.ceil((hw - 1) * PITCH + DOT), h = Math.ceil(31 * PITCH + DOT);
        if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; resize(); }
        if (!S.ctx || S.cv !== cv) { S.cv = cv; S.ctx = cv.getContext("2d"); }
        return true;
    }

    function prepareShow() {
        const c = S.conv;
        if (!c) return;
        ensureCanvas(c.hw);
        S.colors = [];
        for (let i = 0; i < c.palette.length / 3; i++) S.colors.push(`rgb(${c.palette[i * 3]},${c.palette[i * 3 + 1]},${c.palette[i * 3 + 2]})`);
        recomputeTimes();
        S.t0 = performance.now();
        S.shown = -1;
        paintBlank();
        resize();
    }

    function recomputeTimes() {
        const c = S.conv;
        if (!c) return;
        const d = GL.scaledDelays(c.delays, speed());
        S.cum = []; let t = 0;
        for (const x of d) { t += x; S.cum.push(t); }
        S.total = t;
    }

    function paintBlank() {
        if (!S.ctx || !S.cv) return;
        S.ctx.fillStyle = "#000";
        S.ctx.fillRect(0, 0, S.cv.width, S.cv.height);
    }

    function drawFrame(idx) {
        const c = S.conv, ctx = S.ctx;
        if (!c || !ctx) return;
        paintBlank();
        const hw = c.hw, base = idx * hw * 32;
        let last = -1;
        for (let y = 0; y < 32; y++) {
            for (let x = 0; x < hw; x++) {
                const id = c.indices[base + y * hw + x];
                if (!id) continue;
                if (id !== last) { ctx.fillStyle = S.colors[id - 1]; last = id; }
                ctx.beginPath();
                ctx.arc(x * PITCH + R, y * PITCH + R, R, 0, Math.PI * 2);
                ctx.fill();
            }
        }
    }

    function tick(now) {
        if (!isGifBoard) { S.raf = null; return; }
        S.raf = requestAnimationFrame(tick);
        const c = S.conv;
        if (!c || !S.total) return;
        let t = now - S.t0, idx;
        if (holdLast() && t >= S.total) idx = c.frames - 1;
        else {
            t = t % S.total;
            idx = 0;
            while (idx < S.cum.length - 1 && t >= S.cum[idx]) idx++;
        }
        if (idx !== S.shown) { S.shown = idx; drawFrame(idx); }
    }

    function resize() {
        const cv = $("gifBoardLedPreview");
        const main = cv && cv.closest("#gifBoard main");
        if (!cv || !main || main.clientWidth <= 0 || !cv.width) return;
        const maxW = Math.max(1, main.clientWidth - 90);
        const scale = Math.min(1, maxW / cv.width);
        cv.style.width = Math.floor(cv.width * scale) + "px";
        cv.style.height = Math.floor(cv.height * scale) + "px";
    }

    /* ---------- 転送 ---------- */
    function requestTransfer(force) {
        if (!isGifBoard || !S.bytes) return;
        if (!force && !$("gifAutoTransfer")?.checked) return;
        clearTimeout(S.transferTimer);
        S.transferWaiting = true;
        S.transferTimer = setTimeout(() => { S.transferWaiting = false; transfer(); }, force ? 30 : 400);
    }

    // 他の転送(Bluetoothの別の処理)が終わるのを待って送る
    setInterval(() => {
        if (!S.pendingTransfer || !isGifBoard || isBleTransferring) return;
        S.pendingTransfer = false;
        transfer();
    }, 400);

    async function transfer() {
        if (!isGifBoard || !S.bytes) return;
        if (!bleIsConnected()) { setTransferNote("GIFの転送待ち：先にBluetooth接続してください"); return; }
        if (typeof bleFwVersion !== "undefined" && bleFwVersion < FW_VERSION_FOR_GIF) {
            setTransferNote("ESP32のファームが古いため、GIFは転送できません(ESP32_led4.ino以降を書き込んでください)");
            return;
        }
        if (isBleTransferring) { S.pendingTransfer = true; return; }

        isBleTransferring = true;
        try {
            for (let attempt = 0; attempt < 4; attempt++) {
                if (!S.conv || S.conv.key !== convKey(currentHw())) {    // 設定が変わっていたら、変換し直してから送る
                    setTransferNote("GIFを変換中...");
                    if (!(await convert()) && !S.conv) return;
                }
                const c = S.conv;
                setTransferNote("GIFデータ作成・圧縮中...");
                await new Promise((res) => setTimeout(res, 0));
                const raw = GL.buildGifPacketRaw({
                    width: c.hw, palette: c.palette, delays: GL.scaledDelays(c.delays, speed()), indices: c.indices,
                    hwBrightness: getNumberValue("hwBrightness", 20), softBrightness: getNumberValue("softBrightness", 1.0),
                    gamma: getNumberValue("gammaCorrection", 2.5), holdLast: holdLast()
                });
                const packet = compressLZ4(raw);
                packet[0] = 0xc7;
                console.log(`[GIF] 生サイズ=${raw.length}B, 圧縮後=${packet.length}B, ${c.frames}コマ, ${c.palette.length / 3}色`);
                try {
                    await sendPacketAcked(bleRxCharacteristic, packet, "GIF(LZ4)", 3, { writeWithResponse: true });
                    setTransferNote(`GIFを転送しました(${c.frames}コマ, ${Math.round(packet.length / 1024)}KB)`);
                    return;
                } catch (e) {
                    if (e && e.ackStatus === 2) {
                        // LEDのメモリが足りない。空きの大きさ(KB)が分かれば、それに収まるようにコマを減らして送り直す
                        if (S.budget <= MIN_BUDGET) throw new Error("LEDのメモリが足りません。LEDの物理幅を小さくするか、短いGIFにしてください");
                        const freeBytes = e.ackInfo > 0 ? e.ackInfo * 1024 * 0.8 : S.budget * 0.6;
                        const next = Math.max(MIN_BUDGET, Math.floor(Math.min(freeBytes, S.budget * 0.85)));
                        S.budget = next;
                        setTransferNote(`LEDのメモリが足りないため、コマを減らして送り直します(約${Math.round(next / 1024)}KB)`);
                        S.conv = null;
                        continue;
                    }
                    throw e;
                }
            }
            setTransferNote("GIFの転送に失敗しました(LEDのメモリが足りない可能性があります)");
        } catch (error) {
            console.error("GIF転送エラー:", error);
            setTransferNote("GIF転送失敗: " + (error && error.message ? error.message : error));
        } finally {
            isBleTransferring = false;
        }
    }

    /* ---------- 画面の出入り ---------- */
    async function open() {
        const vs = $("vehicleSelector"), gb = $("gifBoard");
        if (!vs || !gb || gb.dataset.transitioning === "true") return;
        gb.dataset.transitioning = "true";
        isGifBoard = true;
        try {
            await showScreenSmoothly(gb, vs);
            setVehicleSelectButton();
            ensureCanvas(S.conv ? S.conv.hw : currentHw());
            requestAnimationFrame(resize);
            if (!S.raf) S.raf = requestAnimationFrame(tick);
            if (S.bytes) {
                // 開いたとき、LED設定(物理幅など)が変わっていれば変換し直し、あらためて転送する
                if (!S.conv || S.conv.key !== convKey(currentHw())) await convert();
                requestTransfer(true);
            } else {
                setStatus("GIFファイルを選ぶか、この画面にドラッグしてください");
                paintBlank();
            }
        } finally { delete gb.dataset.transitioning; }
    }

    async function back() {
        const vs = $("vehicleSelector"), gb = $("gifBoard");
        if (!vs || !gb || gb.dataset.returning === "true") return;
        gb.dataset.returning = "true";
        try {
            const p = showScreenSmoothly(vs, gb);
            isGifBoard = false;
            clearTimeout(S.transferTimer); S.transferWaiting = false; S.pendingTransfer = false;
            cancelAnimationFrame(S.raf); S.raf = null;
            await p;
        } finally { delete gb.dataset.returning; }
    }

    function bind() {
        $("gifBoardBtn")?.addEventListener("click", open);
        $("gifFileInput")?.addEventListener("change", (e) => { const f = e.target.files && e.target.files[0]; if (f) loadFile(f); e.target.value = ""; });
        for (const id of ["gifFitSelect", "gifAlignSelect"]) $(id)?.addEventListener("change", scheduleConvert);
        $("gifSpeedRange")?.addEventListener("input", (e) => {
            $("gifSpeedValue").textContent = "×" + Number(e.target.value).toFixed(2);
            recomputeTimes(); S.t0 = performance.now(); S.shown = -1;
            requestTransfer(false);
        });
        $("gifHoldLast")?.addEventListener("change", () => { S.t0 = performance.now(); S.shown = -1; requestTransfer(false); });
        $("gifTransferBtn")?.addEventListener("click", () => requestTransfer(true));

        // ドラッグ&ドロップで読み込む
        const gb = $("gifBoard");
        if (gb) {
            gb.addEventListener("dragover", (e) => { e.preventDefault(); gb.classList.add("gifDragOver"); });
            gb.addEventListener("dragleave", (e) => { if (e.target === gb) gb.classList.remove("gifDragOver"); });
            gb.addEventListener("drop", (e) => {
                e.preventDefault();
                gb.classList.remove("gifDragOver");
                const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
                if (f) loadFile(f);
            });
        }
        window.addEventListener("resize", resize);
        if ("ResizeObserver" in window) {
            const main = document.querySelector("#gifBoard main");
            if (main) new ResizeObserver(resize).observe(main);
        }
    }

    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", bind); else bind();

    return { requestTransfer, back, open };
})();

function returnFromGifBoard() { return GifBoardApp.back(); }
function requestGifTransfer(force) { return GifBoardApp.requestTransfer(force); }
