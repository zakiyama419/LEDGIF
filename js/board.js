/* ===== 発車標モード (ATOS風) =====
 * config.json(レイアウト・ダイヤ・動作) と led.json(種別・行先などの素材) を読み込み、
 * LEDプレビュー表示と ESP32 への転送計画を作る。描画ロジックは boardlib.js。
 */
let isDepartureBoard = false;

const BoardApp = (function () {
    const BL = window.BoardLib;
    const PITCH = 8.5, DOT = 6.5, R = DOT / 2;

    const S = {
        cfg: null, led: null, fonts: { kanji: null, ascii: null },
        anchorVirtual: Date.now(), anchorReal: Date.now(), speed: 1,
        raf: null, scrollMem: {}, lastKey: "", lastSig: "", bg: null, bgW: 0, bgH: 0, transferTimer: null
    };
    const $ = id => document.getElementById(id);

    /* ---------- 読み込み ---------- */
    async function loadFonts() {
        if (window.AFSFontUtils) await window.AFSFontUtils.ready;
        if (S.fonts.kanji && S.fonts.ascii && S.fonts.clock16) return;
        const [k, a, c] = await Promise.all([fetch("fonts/font_E233.json"), fetch("fonts/ascii8x16.json"), fetch("fonts/clock16.json")]);
        if (!k.ok || !a.ok || !c.ok) throw new Error("フォントを読み込めませんでした");
        S.fonts.kanji = await k.json();
        S.fonts.ascii = await a.json();
        S.fonts.clock16 = await c.json();
    }

    function setStatus(text) { const el = $("boardLoadStatus"); if (el) el.textContent = text; }

    function applyConfig(json) {
        S.cfg = BL.normalizeConfig(json);
        BL.clearTimeCache && BL.clearTimeCache();
        const size = BL.boardSize(S.cfg);
        const cv = $("boardLedPreview");
        cv.width = Math.ceil((size.w - 1) * PITCH + DOT);
        cv.height = Math.ceil((size.h - 1) * PITCH + DOT);
        S.bg = null; S.lastKey = ""; S.lastSig = ""; S.scrollMem = {};
        resize();
        setStatus(`${S.cfg.name || "(無題)"}: ${S.cfg.layout.cols}桁×${S.cfg.layout.rows}段 / ダイヤ${S.cfg.timetable.length}本` + (S.led ? "" : " / 素材なし(文字から自動生成)"));
        requestTransfer(true);
    }

    // board/board.json の一覧(方向幕の一覧と同じカード表示)から駅を選ぶ
    async function ensureBoardList() {
        if (S.boards) return;
        try {
            const res = await fetch("board/board.json", { cache: "no-cache" });
            if (!res.ok) throw new Error("board/board.json がありません");
            S.boards = (await res.json()).boards || [];
        } catch (e) { S.boards = []; console.error("駅の一覧を読み込めませんでした:", e); }
        buildBoardCards();
    }

    // icon / icons は board/<dir>/ からの相対パス(「/」を含むときは board/ からの相対)で指定する
    function boardIconUrls(b) {
        const list = Array.isArray(b.icons) ? b.icons : b.icon ? [b.icon] : [];
        return list.map(f => /^(https?:|data:|\/)/.test(f) ? f : "board/" + (f.includes("/") || !b.dir ? "" : b.dir.replace(/\/?$/, "/")) + f);
    }

    function buildBoardCards() {
        const box = $("boardSelectList");
        if (!box) return;
        box.innerHTML = "";
        for (const b of S.boards || []) {
            const btn = document.createElement("button");
            btn.dataset.search = `${b.name || ""} ${b.id || ""} ${b.description || ""}`.toLowerCase();
            const icons = document.createElement("div"); icons.className = "vehicleIcons";
            for (const url of boardIconUrls(b)) { const img = document.createElement("img"); img.src = url; img.className = "vehicleIcon"; img.alt = ""; icons.appendChild(img); }
            const span = document.createElement("span"); span.textContent = b.name || b.id || "駅";
            const small = document.createElement("small"); small.className = "vehicleDescription"; small.textContent = b.description || "";
            const text = document.createElement("div"); text.className = "vehicleText"; text.append(span, small);
            btn.append(icons, text);
            btn.addEventListener("click", () => openBoard(b.id));
            box.appendChild(btn);
        }
        if (!(S.boards || []).length) box.textContent = "駅の一覧がありません（board/board.json を確認してください）";
    }

    // 方向幕の一覧 ⇔ 発車標(駅)の一覧 を切り替える
    function setListMode(on) {
        $("vehicleSelector")?.classList.toggle("boardListMode", on);
        if ($("boardSelectList")) $("boardSelectList").hidden = !on;
        if ($("departureBoardBtn")) $("departureBoardBtn").hidden = on;
        if ($("vehicleModeBtn")) $("vehicleModeBtn").hidden = !on;
        const input = $("vehicleSearchInput");
        if (input) { input.value = ""; input.placeholder = on ? "🔍駅名で検索" : "🔍車両名で検索"; }
        filterBoardCards("");
    }
    async function showBoardList() { await ensureBoardList(); setListMode(true); }
    function showVehicleList() { setListMode(false); }

    function filterBoardCards(q) {
        q = (q || "").trim().toLowerCase();
        document.querySelectorAll("#boardSelectList button").forEach(b => { b.hidden = !!q && !(b.dataset.search || "").includes(q); });
    }

    async function selectBoard(id) {
        const b = (S.boards || []).find(x => x.id === id);
        if (!b) return;
        try {
            await loadFonts();
            const base = "board/" + (b.dir ? b.dir.replace(/\/?$/, "/") : "");
            const [c, l] = await Promise.all([fetch(base + (b.config || "config.json"), { cache: "no-cache" }), fetch(base + (b.led || "led.json"), { cache: "no-cache" })]);
            if (!c.ok) throw new Error(`${base}${b.config || "config.json"} が読み込めません`);
            S.led = l.ok ? await l.json() : null;
            applyConfig(await c.json());
        } catch (e) { setStatus("読み込み失敗: " + e.message); }
    }

    /* ---------- 時計 ---------- */
    const virtualMs = () => S.anchorVirtual + (Date.now() - S.anchorReal) * S.speed;
    const nowSec = () => BL.serviceSeconds(new Date(virtualMs()));
    function setVirtual(ms) { S.anchorVirtual = ms; S.anchorReal = Date.now(); }

    function jumpBeforeNext(sec) {
        if (!S.cfg) return;
        const st = BL.computeState(S.cfg, nowSec(), assets());
        // 終電後などで次の列車が無いときは、ダイヤの先頭列車に合わせる
        const first = st.idx >= 0 ? st.trains[0] : S.cfg.timetable[0];
        if (!first) return;
        const target = first.sec - sec;
        const d = new Date(); d.setHours(0, 0, 0, 0);
        setVirtual(d.getTime() + (target % 86400) * 1000);
        S.lastSig = "";
    }

    /* ---------- シーン ---------- */
    const assets = () => ({ led: S.led, fonts: S.fonts });

    // いまの表示(言語と、種別/路線名のどちらを出すか)。通常表示以外は日本語の種別
    //  接近表示で英語切り替えがONのときは、列も接近メッセージも通常表示と同じ時計(日本語 jaSec 秒 → 英語 enSec 秒)で動く。
    //  メッセージの点滅(onMs/offMs)は別に繰り返す(apBlink)ので、日英の切り替わりと点滅の周期は無関係になる
    function phaseAt(st, ms) {
        if (st.mode === "pass") return { lang: st.passLang, show: "type", msgLang: st.passLang, apBlink: false };
        if (st.mode === "approach") {
            if (BL.approachBilingual(S.cfg, st)) {
                const p = BL.schedulePick(BL.displaySchedule(S.cfg, assets(), st, { forceEn: true }), ms);
                return { lang: p.lang, show: p.show, msgLang: p.lang, apBlink: true };
            }
            // 日本語のみ: 列は日本語のまま。メッセージだけを onMs/offMs で点滅(消灯が「列車表示」のときだけ従来の2場面)
            return { lang: "ja", show: "type", msgLang: "ja", apBlink: S.cfg.approach.offShows !== "train" };
        }
        if (st.mode !== "normal") return { lang: "ja", show: "type", msgLang: "ja", apBlink: false };
        const p = BL.schedulePick(BL.displaySchedule(S.cfg, assets(), st), ms);
        return { lang: p.lang, show: p.show, msgLang: p.lang, apBlink: false };
    }

    // 表示内容が変わったか(=ESP32へ再転送が必要か)を判定する識別子
    function signature(st, sp) {
        const rows = S.cfg.layout.rows;
        const ids = st.trains.slice(0, rows).map(t => `${t.sec}${t.type}${t.dest}${t.platform}${t.cars}`).join(",");
        const pos = st.mode === "position" ? (st.posSprites || []).map(x => x.id).join("+") : "";
        const ap = st.mode === "approach" ? (st.approachIdx || []).join("+") : "";
        if (st.mode === "pass") return `pass#${st.passSec}#${st.passClear ? 0 : 1}`;
        return `${st.mode}${ap}#${ids}#${pos}#${sp ? sp.key : ""}`;
    }

    /* 転送用: 静止シーン群 + スクロール */
    function buildTransferPlan() {
        if (!S.cfg) throw new Error("config.json が読み込まれていません");
        const cfg = S.cfg, A = assets(), nowS = nowSec(), st = BL.computeState(cfg, nowS, A);
        const sp = BL.scrollPlan(cfg, A, st, nowS, S.scrollMem);
        const size = BL.boardSize(cfg);
        const plan = { width: size.w, height: size.h, scenes: [], intervals: [], scroll: null, laneRow: -1,
            blinkMs: { onMs: +(cfg.scroll.blink || {}).onMs || 500, offMs: +(cfg.scroll.blink || {}).offMs || 500 } }; // 種別・行先の（点滅）の点灯/消灯の時間
        // スクロールを流す段が「最後の段」のときは、LEDの静止画には、スクロールの下に「通常の列車表示」をそのまま入れておく。
        //  (ESP32はスクロールの範囲を上から描き直すので、流している間は下の絵は見えない。
        //   1周だけのスクロールがLED側で先に終わったり、終わりの表示への切り替えデータが届くのが遅れたり・届かなかったりしても、
        //   その段が暗いままにならず、通常の表示が出る)。最後以外の段に流すときは、列車の並びがずれるので従来どおり空けておく
        const underlay = !!sp && sp.lane === cfg.layout.rows - 1 && cfg.layout.rows >= 2;
        const mk = (lang, approachShown, typeShow) => {
            const sc = BL.buildScene(cfg, A, { lang, typeShow: typeShow || "type", state: st, approachShown, scrollOn: !!sp && !underlay, scrollLane: sp ? sp.lane : undefined });
            if (underlay && sc.blinkRects) sc.blinkRects = sc.blinkRects.filter(r => r[2] < sp.lane * BL.UNIT); // スクロールの下に隠れる段の「（点滅）」は使わない
            return sc;
        };
        // LEDの切り替えは転送が終わった時点から数え直しになるので、ブラウザの「いまの位置」に合わせて途中の場面から始めさせる
        //  (転送にかかる時間ぶん先の位置を指定する)。点滅の位相も同じように合わせる
        const estMs = Math.min(3000, window.boardLastTransferMs || 700), atMs = virtualMs() + estMs;
        const startAt = sch => {
            const total = sch.reduce((a, p) => a + p.ms, 0);
            if (sch.length <= 1 || total <= 0) return null;
            let t = ((atMs % total) + total) % total;
            for (let i = 0; i < sch.length; i++) { if (t < sch[i].ms) return { idx: i, remainMs: Math.max(1, Math.round(sch[i].ms - t)) }; t -= sch[i].ms; }
            return null;
        };
        const apBlinkMode = st.mode === "approach" && (BL.approachBilingual(cfg, st) || cfg.approach.offShows !== "train");
        if (st.mode === "pass") {
            const ps = cfg.pass, en = cfg.approach.english && ps.textEn;
            plan.scenes = st.passClear ? [mk("ja", false)] : en ? [mk("ja", true), mk("ja", false), mk("en", true), mk("en", false)] : [mk("ja", true), mk("ja", false)];
            plan.intervals = st.passClear ? [0xffff] : en ? [ps.onMs, ps.offMs, ps.onMs, ps.offMs] : [ps.onMs, ps.offMs];
        } else if (apBlinkMode) {
            // 接近表示: 場面は通常表示と同じ切り替え(英語切り替えONなら 日本語○秒→英語○秒、路線名などの切り替えも含む。OFFなら日本語のまま)。
            // 接近メッセージ・接近中の段は「点灯の姿」で入れ、その範囲を点滅(onMs/offMs)させる。点滅と日英の切り替えは別の周期
            const bil = BL.approachBilingual(cfg, st);
            const sch = bil ? BL.limitBilingualSchedule(BL.displaySchedule(cfg, A, st, { forceEn: true }), 6) : [{ lang: "ja", show: "type", ms: 0xffff }];
            plan.scenes = sch.map(p => BL.buildScene(cfg, A, { lang: p.lang, messageLang: bil ? p.lang : "ja", typeShow: p.show, state: st, approachShown: true, approachBlink: true, scrollOn: !!sp, scrollLane: sp ? sp.lane : undefined }));
            plan.intervals = sch.length > 1 ? sch.map(p => Math.round(p.ms)) : [0xffff];
            const on = +cfg.approach.onMs || 900, off = +cfg.approach.offMs || 600;
            plan.blinkMs = { onMs: on, offMs: off }; // この間の点滅(接近メッセージ・（点滅）)は接近表示の時間で揃える
            plan.start = sch.length > 1 ? startAt(sch) : null;
            plan.blinkPhaseMs = Math.round(((st.approachElapsedMs || 0) + estMs) % (on + off));
        } else if (st.mode === "approach") {
            plan.scenes = [mk("ja", true), mk("ja", false)];
            plan.intervals = [cfg.approach.onMs, cfg.approach.offMs];
        } else if (st.mode === "position") {
            plan.scenes = [mk("ja", false)]; plan.intervals = [0xffff]; // 優先表示中は日本語のみ
        } else if (st.mode === "ended") {
            plan.scenes = [mk("ja", false)]; plan.intervals = [0xffff];
            if (cfg.lang.enabled) { plan.scenes.push(mk("en", false)); plan.intervals = [cfg.lang.jaSec * 1000, cfg.lang.enSec * 1000]; plan.start = startAt([{ ms: plan.intervals[0] }, { ms: plan.intervals[1] }]); }
        } else {
            // 通常表示: 日本語種別 → 日本語路線名 → 英語種別 → 英語路線名 のように、順に切り替える
            let sch = BL.displaySchedule(cfg, A, st);
            const fullCount = sch.length;
            if (sch.length > 6) sch = sch.filter(p => p.lang === "ja").slice(0, 6); // LEDは6場面まで。多いときは英語を省く
            plan.droppedScenes = fullCount - sch.length;
            plan.scenes = sch.map(p => mk(p.lang, false, p.show));
            plan.intervals = sch.length > 1 ? sch.map(p => Math.round(p.ms)) : [0xffff];
            plan.start = sch.length > 1 ? startAt(sch) : null;
            { const bp = (+(cfg.scroll.blink || {}).onMs || 500) + (+(cfg.scroll.blink || {}).offMs || 500); plan.blinkPhaseMs = Math.round(atMs % bp); }
            if (sp) { plan.scroll = sp.bm; plan.scrollOnce = !sp.loop; plan.scrollBlink = sp.bm.blink && sp.bm.blink.length ? { ranges: sp.bm.blink, onMs: +cfg.scroll.blink.onMs || 500, offMs: +cfg.scroll.blink.offMs || 500 } : null; plan.laneRow = sp.lane != null ? sp.lane : BL.laneRow(cfg); plan.scrollSpeed = cfg.scroll.speed; plan.scrollSpeedByte = BL.scrollSpeedByte(cfg.scroll.speed); }
        }
        plan.sig = signature(st, sp);
        return plan;
    }

    /* ---------- 描画 ---------- */
    function ensureBackground() {
        const cv = $("boardLedPreview");
        if (S.bg && S.bgW === cv.width && S.bgH === cv.height) return;
        const bg = document.createElement("canvas"); bg.width = cv.width; bg.height = cv.height;
        const c = bg.getContext("2d");
        c.fillStyle = "#000"; c.fillRect(0, 0, bg.width, bg.height);
        c.fillStyle = "#1b1b1b";
        const size = BL.boardSize(S.cfg);
        for (let y = 0; y < size.h; y++) for (let x = 0; x < size.w; x++) {
            c.beginPath(); c.arc(x * PITCH + R, y * PITCH + R, R, 0, Math.PI * 2); c.fill();
        }
        S.bg = bg; S.bgW = bg.width; S.bgH = bg.height;
    }

    function drawDots(ctx, bm, yDots, clipLeft, clipRight, dxDots, hide) {
        for (let y = 0; y < bm.h; y++) for (let x = 0; x < bm.w; x++) {
            const i = (y * bm.w + x) * 3, r = bm.d[i], g = bm.d[i + 1], b = bm.d[i + 2];
            if (!(r | g | b)) continue;
            const px = x + dxDots;
            if (px < clipLeft || px >= clipRight) continue;
            if (hide && hide.some(r => x >= r[0] && x < r[1] && (r.length < 4 || (y >= r[2] && y < r[3])))) continue; // 点滅の消灯中(r=[x0,x1] または [x0,x1,y0,y1])
            ctx.fillStyle = `rgb(${r},${g},${b})`;
            ctx.beginPath(); ctx.arc(px * PITCH + R, (y + yDots) * PITCH + R, R, 0, Math.PI * 2); ctx.fill();
        }
    }

    function frame() {
        S.raf = requestAnimationFrame(frame);
        if (!S.cfg || !S.fonts.kanji) return;
        const cfg = S.cfg, A = assets(), ms = virtualMs(), nowS = BL.serviceSeconds(new Date(ms));
        const st = BL.computeState(cfg, nowS, A), sp = BL.scrollPlan(cfg, A, st, nowS, S.scrollMem);

        const sig = signature(st, sp);
        if (sig !== S.lastSig) {
            S.lastSig = sig; S.sigSince = Date.now();
            // 1回だけ流すスクロールが終わっただけの切り替えは、LED側のスクロールが終わるまで待つ(転送にかかった分だけLEDは遅れて流れ始めるため、すぐ送ると文字の終わりが途中で消える)
            const onceScrollEnded = S.prevOnceScroll && !sp && st.mode === "normal";
            requestTransfer(false, onceScrollEnded ? Math.min(4000, window.boardLastTransferMs || 0) : 0);
        }
        S.prevOnceScroll = !!(sp && !sp.loop);

        const W = BL.boardSize(cfg).w, sx = sp ? BL.scrollX(sp, nowS, W, Math.max(1, +cfg.scroll.speed || 50)) : 0;
        const ph = phaseAt(st, ms), lang = ph.lang;
        const bOff = !!(sp && sp.bm.blink && sp.bm.blink.length && BL.blinkOff(cfg, ms)); // 文の一部の点滅
        // 種別・行先の（点滅）。接近表示で英語切り替えがONのときは、接近メッセージと同じ点灯・消灯(onMs/offMs)に揃える
        const sOff = ph.apBlink ? !st.approachOn : !!(S.sceneBlink && BL.blinkOff(cfg, ms));
        const key = `${sig}|${lang}|${ph.msgLang}|${ph.show}|${st.approachOn}|${sx}|${bOff}|${sOff}`;
        if (key === S.lastKey) { updateStatusText(st, sp); return; }
        S.lastKey = key;

        ensureBackground();
        const cv = $("boardLedPreview"), ctx = cv.getContext("2d");
        ctx.drawImage(S.bg, 0, 0);
        const scene = BL.buildScene(cfg, A, { lang, messageLang: ph.msgLang, typeShow: ph.show, state: st, approachShown: st.approachOn, approachBlink: ph.apBlink, scrollOn: !!sp, scrollLane: sp ? sp.lane : undefined });
        S.sceneBlink = !!(scene.blinkRects && scene.blinkRects.length);
        drawDots(ctx, scene, 0, 0, scene.w, 0, sOff ? scene.blinkRects : null);
        if (sp) drawDots(ctx, sp.bm, (sp.lane != null ? sp.lane : BL.laneRow(cfg)) * BL.UNIT, 0, scene.w, sx, bOff ? sp.bm.blink : null);
        updateStatusText(st, sp);
    }

    function updateStatusText(st, sp) {
        const el = $("boardStatusText");
        if (!el) return;
        const d = new Date(virtualMs()), pad = n => String(n).padStart(2, "0");
        const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
        const mode = { normal: "通常表示", approach: "接近表示中", position: "在線位置(優先表示)", ended: "終了(終電後)" }[st.mode]
            + (sp ? " + " + ({ nextStops: "次停車駅スクロール", preTrain: "到着前の案内スクロール" }[sp.kind] || "案内スクロール") + "(" + ((sp.lane != null ? sp.lane : 0) + 1) + "段目)" : "");
        const next = st.trains[0] ? `次: ${st.trains[0].time} ${BL.stripBlinkMark(st.trains[0].type)} ${BL.stripBlinkMark(st.trains[0].dest)}行 (あと${Math.round(st.secToDep)}秒)` : "";
        el.textContent = `仮想時刻 ${clock} ×${S.speed} / ${mode} / ${next}`;
    }

    function resize() {
        const cv = $("boardLedPreview");
        const main = cv && cv.closest("#departureBoard main");
        if (!cv || !main || main.clientWidth <= 0 || !cv.width) return;
        const maxW = Math.max(1, main.clientWidth - 90);
        const scale = Math.min(1, maxW / cv.width);
        cv.style.width = Math.floor(cv.width * scale) + "px";
        cv.style.height = Math.floor(cv.height * scale) + "px";
    }

    /* ---------- 転送要求(デバウンス) ---------- */
    function requestTransfer(force, extraDelayMs) {
        if (!isDepartureBoard) return;
        if (!force && !$("boardAutoTransfer")?.checked) return;
        clearTimeout(S.transferTimer);
        S.transferWaiting = true;
        S.transferTimer = setTimeout(() => {
            S.transferWaiting = false;
            if (typeof transferBoardToESP32 === "function") transferBoardToESP32();
        }, (force ? 30 : 60) + (extraDelayMs || 0));
    }

    /* ---------- 転送の見守り ----------
     * 表示が変わったときの転送は「変わった瞬間に1回」しか要求しない。その1回がBluetoothの取りこぼしなどで届かなかったり、
     * 再試行も尽きたりすると、次に表示が変わるまでLEDだけが古いまま(進段しない・接近表示が出ない)になっていた。
     * そこで「LEDに届いたと確認できた表示」と「いまの表示」を見比べ、違う状態が続いているときは送り直す。 */
    S.okSig = null; S.inflightSig = null; S.failCount = 0; S.nextTry = 0; S.sigSince = Date.now();
    window.boardTransferStarted = () => { S.inflightSig = S.lastSig; };
    window.boardTransferDone = () => { S.okSig = S.inflightSig; S.failCount = 0; };
    window.boardTransferFailed = () => { S.failCount++; S.nextTry = Date.now() + Math.min(8000, 1200 * S.failCount); };
    window.boardTransferReset = () => { S.okSig = null; S.failCount = 0; S.nextTry = 0; }; // 接続し直したときなど、LEDの中身が分からなくなったとき
    setInterval(() => {
        if (!isDepartureBoard || !S.cfg || !S.lastSig || !$("boardAutoTransfer")?.checked) return;
        if (typeof bleRxCharacteristic === "undefined" || !bleRxCharacteristic || typeof bleDevice === "undefined" || !bleDevice || !bleDevice.gatt || !bleDevice.gatt.connected) return;
        if (isBleTransferring || S.transferWaiting || pendingBoardTransfer) return;
        if (S.okSig === S.lastSig) return;
        if (Date.now() < S.nextTry || Date.now() - S.sigSince < 2500) return; // 変わった直後は通常の転送に任せる
        requestTransfer(false);
    }, 1000);

    /* ---------- 画面の出入り ---------- */
    function ensureUI() {
        const side = $("departureBoardSidebar");
        if (side && !side.querySelector(".esp32Setting")) {
            const div = document.createElement("div");
            div.className = "esp32Setting";
            div.style.cssText = "margin: 12px 0; padding: 12px; background: #eef6ff; border: 1px solid #007bff; border-radius: 8px;";
            div.innerHTML = `<h2 style="margin-top:0;font-size:14px;color:#007bff;">Bluetooth設定</h2>
                <button type="button" class="btConnectBtn" onclick="connectBluetooth()" style="width:100%;padding:10px;font-size:14px;font-weight:bold;background:#007bff;color:white;border:none;border-radius:4px;cursor:pointer;">Bluetooth接続</button>
                <p class="transferStatus" style="margin:8px 0 0;font-size:12px;font-weight:bold;color:#333;"></p>`;
            side.insertBefore(div, $("departureBoardBackButton"));
        }
    }

    async function openBoard(id) {
        const vs = $("vehicleSelector"), db = $("departureBoard");
        if (!vs || !db || db.dataset.transitioning === "true") return;
        db.dataset.transitioning = "true";
        isDepartureBoard = true;
        try {
            await showScreenSmoothly(db, vs);
            setVehicleSelectButton();
            ensureUI();
            setStatus("読み込み中...");
            try { await loadFonts(); } catch (e) { setStatus(e.message); }
            await selectBoard(id);
            requestAnimationFrame(resize);
            if (!S.raf) S.raf = requestAnimationFrame(frame);
        } finally { delete db.dataset.transitioning; }
    }

    async function back() {
        const vs = $("vehicleSelector"), db = $("departureBoard");
        if (!vs || !db || db.dataset.returning === "true") return;
        db.dataset.returning = "true";
        try {
            const p = showScreenSmoothly(vs, db);
            isDepartureBoard = false;
            cancelAnimationFrame(S.raf); S.raf = null;
            await p;
        } finally { delete db.dataset.returning; }
    }

    function bind() {
        $("departureBoardBtn")?.addEventListener("click", showBoardList);
        $("vehicleModeBtn")?.addEventListener("click", showVehicleList);
        $("vehicleSearchInput")?.addEventListener("input", e => { if ($("vehicleSelector")?.classList.contains("boardListMode")) filterBoardCards(e.target.value); });
        // 時刻の操作(確認用)は ?boardDebug を付けて開いたときだけ表示する
        if (/[?&]boardDebug\b/.test(location.search)) $("boardDebug")?.removeAttribute("hidden");
        $("boardClockSetBtn")?.addEventListener("click", () => {
            const v = $("boardClockInput").value; if (!v) return;
            const [h, m, sec] = v.split(":").map(Number);
            const d = new Date(); d.setHours(h, m, sec || 0, 0); setVirtual(d.getTime()); S.lastSig = "";
        });
        $("boardClockRealBtn")?.addEventListener("click", () => { S.speed = 1; $("boardSpeed").value = "1"; setVirtual(Date.now()); S.lastSig = ""; });
        $("boardClockJumpBtn")?.addEventListener("click", () => jumpBeforeNext(20));
        $("boardClockJumpPosBtn")?.addEventListener("click", () => jumpBeforeNext(185));
        $("boardSpeed")?.addEventListener("change", e => { setVirtual(virtualMs()); S.speed = Number(e.target.value) || 1; });
        $("boardTransferBtn")?.addEventListener("click", () => requestTransfer(true));
        window.addEventListener("resize", resize);
        if ("ResizeObserver" in window) {
            const main = document.querySelector("#departureBoard main");
            if (main) new ResizeObserver(resize).observe(main);
        }
    }

    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", bind); else bind();

    $("boardListBtn").onclick = () => { if (S.cfg && S.fonts.kanji) BoardLib.showList(S.cfg, assets()); };

    return { buildTransferPlan, requestTransfer, back, getConfig: () => S.cfg, showBoardList, showVehicleList };
})();

function returnFromDepartureBoard() { return BoardApp.back(); }
function buildBoardTransferPlan() { return BoardApp.buildTransferPlan(); }
function requestBoardTransfer(force) { return BoardApp.requestTransfer(force); }
