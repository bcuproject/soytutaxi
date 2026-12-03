/*! "Call Sofía" button — visitors book their transfer by talking to the AI assistant from the browser.
 * Add to any website with one line, before </body>:
 *   <script src="https://bcuproject.github.io/soytutaxi/widget.js" async></script>
 * Options (attributes on the same script tag, all optional):
 *   data-color="#f5b800"        button colour
 *   data-label="Llamar a Sofía" text on the floating button
 *   data-position="right"       "right" or "left"
 *   data-lang="es"              "es" or "en" (default: the page's language)
 *   data-button="false"         no floating button (open it from your own buttons only)
 *   data-whatsapp="5491163692528"  WhatsApp shown when the call can't connect
 * Open it from your own button or link: href="#llamar", or data-sofia-call on any element, or window.SofiaCall.open()
 */
(function () {
  "use strict";
  if (window.SofiaCall) return;
  var script = document.currentScript || (function () { var s = document.getElementsByTagName("script"); return s[s.length - 1]; })();
  var attr = function (k, d) { var v = script && script.getAttribute("data-" + k); return v == null || v === "" ? d : v; };
  var ENDPOINT = attr("endpoint", "https://sxjhtsyguacfyixaeydz.supabase.co/functions/v1/whatsapp/web-call");
  var LK_SRC = "https://cdn.jsdelivr.net/npm/livekit-client@2.26.0/dist/livekit-client.umd.js";
  var ACCENT = attr("color", "#f5b800");
  var SIDE = attr("position", "right") === "left" ? "left" : "right";
  var WA = attr("whatsapp", "5491163692528").replace(/\D/g, "");
  var LANG = /^en/i.test(attr("lang", document.documentElement.lang || navigator.language || "es")) ? "en" : "es";
  var T = {
    es: { label: "Llamar a Sofía", title: "Sofía", sub: "Asistente de traslados · Ezeiza y Aeroparque",
          intro: "Reservá tu traslado hablando: decile a Sofía de dónde a dónde, el día y la hora, y te da el precio al instante.",
          phone: "Tu WhatsApp", phoneHelp: "Te mandamos la confirmación y los datos del chofer.", phonePh: "11 2345 6789",
          call: "Llamar", mic: "Usa el micrófono de tu dispositivo.", connecting: "Conectando…", waiting: "Llamando a Sofía…",
          talking: "Sofía está hablando", listening: "Te escucho…", mute: "Silenciar", unmute: "Activar micrófono", hang: "Colgar",
          ended: "Llamada finalizada", again: "Volver a llamar", badPhone: "Revisá el número: con código de área (ej. 11 2345 6789) o con + y código de país.",
          noMic: "Necesitamos permiso para usar el micrófono. Habilitalo en tu navegador y probá de nuevo.",
          busy: "Hiciste varias llamadas seguidas. Probá de nuevo en un rato o escribinos por WhatsApp.",
          fail: "No pudimos conectar la llamada. Probá de nuevo o escribinos por WhatsApp.", wa: "Escribir por WhatsApp", close: "Cerrar",
          quiet: "No te escuchamos. Revisá que el micrófono no esté silenciado.",
          privacy: "La llamada puede grabarse y transcribirse para gestionar tu reserva." },
    en: { label: "Call Sofía", title: "Sofía", sub: "Transfer assistant · Ezeiza & Aeroparque",
          intro: "Book your transfer by voice: tell Sofía where from and to, the day and time, and she'll give you the price right away.",
          phone: "Your WhatsApp", phoneHelp: "We'll send the confirmation and driver details there.", phonePh: "+44 7700 900123",
          call: "Call", mic: "Uses your device's microphone.", connecting: "Connecting…", waiting: "Calling Sofía…",
          talking: "Sofía is speaking", listening: "Listening…", mute: "Mute", unmute: "Unmute", hang: "Hang up",
          ended: "Call ended", again: "Call again", badPhone: "Check the number: include the country code, e.g. +44 7700 900123.",
          noMic: "We need permission to use your microphone. Allow it in your browser and try again.",
          busy: "You've made several calls in a row. Try again later or message us on WhatsApp.",
          fail: "We couldn't connect the call. Try again or message us on WhatsApp.", wa: "Message us on WhatsApp", close: "Close",
          quiet: "We can't hear you. Check that your microphone isn't muted.",
          privacy: "The call may be recorded and transcribed to handle your booking." },
  }[LANG];
  var LABEL = attr("label", T.label);
  var store = { get: function (k) { try { return localStorage.getItem("sofia-call:" + k) || ""; } catch (e) { return ""; } },
                set: function (k, v) { try { localStorage.setItem("sofia-call:" + k, v); } catch (e) { /* private mode */ } } };

  // ----------------------------------------------------------------------------- DOM
  var host = document.createElement("div");
  host.id = "sofia-call";
  var root = host.attachShadow ? host.attachShadow({ mode: "open" }) : host;
  root.innerHTML = "<style>" + css() + "</style>" +
    (attr("button", "true") === "false" ? "" : '<button class="fab" aria-label="' + esc(LABEL) + '"><span class="ico">' + phoneSvg() + "</span><span>" + esc(LABEL) + "</span></button>") +
    '<section class="panel" role="dialog" aria-label="' + esc(LABEL) + '" hidden>' +
      '<button class="x" aria-label="' + esc(T.close) + '">' + closeSvg() + "</button>" +
      '<div class="who"><div class="avatar"><span class="ring"></span><span class="ring r2"></span><div class="face">' + headsetSvg() + "</div></div>" +
        "<b>" + esc(T.title) + "</b><small>" + esc(T.sub) + "</small></div>" +
      '<div class="view intro"><p>' + esc(T.intro) + "</p>" +
        '<form><label>' + esc(T.phone) + '<input type="tel" inputmode="tel" autocomplete="tel" placeholder="' + esc(T.phonePh) + '" required></label>' +
        '<small class="help">' + esc(T.phoneHelp) + "</small>" +
        '<button class="go" type="submit">' + phoneSvg() + esc(T.call) + "</button></form>" +
        '<small class="fine">🎙️ ' + esc(T.mic) + " " + esc(T.privacy) + "</small></div>" +
      '<div class="view live" hidden><div class="state"></div><div class="time">0:00</div>' +
        '<div class="ctl"><button class="mute" aria-label="' + esc(T.mute) + '">' + micSvg() + "</button>" +
        '<button class="hang" aria-label="' + esc(T.hang) + '">' + hangSvg() + "</button></div></div>" +
      '<div class="view done" hidden><p class="msg"></p><button class="go again">' + phoneSvg() + esc(T.again) + "</button>" +
        '<a class="wa" target="_blank" rel="noopener" href="https://wa.me/' + WA + '">' + esc(T.wa) + "</a></div>" +
    "</section>";
  var $ = function (s) { return root.querySelector(s); };
  var fab = $(".fab"), panel = $(".panel"), input = $("input"), stateEl = $(".state"), timeEl = $(".time"), muteBtn = $(".mute");
  var room = null, timer = null, started = 0, waitTimer = null, muted = false, audioEls = [], micTrack = null, attempt = 0;
  input.value = store.get("phone");

  if (fab) fab.addEventListener("click", function () { panel.hidden ? open() : close(); });
  $(".x").addEventListener("click", close);
  $("form").addEventListener("submit", function (e) { e.preventDefault(); call(); });
  $(".again").addEventListener("click", function () { show("intro"); });
  $(".hang").addEventListener("click", function () { hangUp(); });
  muteBtn.addEventListener("click", toggleMute);
  document.addEventListener("click", function (e) {
    var a = e.target && e.target.closest && e.target.closest('a[href="#llamar"], a[href="#call"], [data-sofia-call]');
    if (a) { e.preventDefault(); open(); }
  });
  function mount() { document.body.appendChild(host); if (/#llamar$/.test(location.hash)) open(); }
  if (document.body) mount(); else document.addEventListener("DOMContentLoaded", mount);

  function open() { panel.hidden = false; if (fab) fab.classList.add("on"); if (!room) setTimeout(function () { input.focus(); }, 60); loadLiveKit().catch(function () { /* retried on call */ }); }
  function close() { if (room) return; panel.hidden = true; if (fab) fab.classList.remove("on"); }
  function show(v) { ["intro", "live", "done"].forEach(function (n) { $("." + n).hidden = n !== v; }); panel.classList.toggle("incall", v === "live"); }
  function finish(msg, offerWa) {
    cleanup(); $(".msg").textContent = msg; $(".wa").hidden = !offerWa; show("done");
  }

  // ----------------------------------------------------------------------------- the call
  var lkPromise = null;
  function loadLiveKit() {
    if (window.LivekitClient) return Promise.resolve(window.LivekitClient);
    if (lkPromise) return lkPromise;
    lkPromise = new Promise(function (ok, fail) {
      var s = document.createElement("script"); s.src = LK_SRC; s.async = true;
      s.onload = function () { window.LivekitClient ? ok(window.LivekitClient) : fail(new Error("livekit")); };
      s.onerror = function () { lkPromise = null; fail(new Error("livekit")); };
      document.head.appendChild(s);
    });
    return lkPromise;
  }

  function call() {
    var phone = input.value.trim();
    if (phone.replace(/\D/g, "").length < 10) { input.setCustomValidity(T.badPhone); input.reportValidity(); return; }
    input.setCustomValidity("");
    store.set("phone", phone);
    show("live"); status(T.connecting); timeEl.textContent = "";
    var mine = ++attempt;   // a hang-up while connecting cancels this attempt
    // The microphone first, and this same track is the one the call sends. Before (3 Dec), the widget opened the
    // microphone, closed it, started the ringtone's AudioContext and then let LiveKit open the microphone a second
    // time: every website call from 2 Dec reached Sofía with no voice in it (WhatsApp calls were fine, and a test
    // call with the same server and a synthetic microphone was heard), so the browser side now opens it once.
    var mic = navigator.mediaDevices && navigator.mediaDevices.getUserMedia
      ? navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
          .then(function (stream) {
            if (mine !== attempt) { stream.getTracks().forEach(function (t) { t.stop(); }); return; }
            micTrack = stream.getAudioTracks()[0] || null;
            if (!micTrack) throw new Error("nomic");
            ring.start();   // only once the microphone is open, so the ringtone never holds the audio device first
          }, function () { throw new Error("nomic"); })
      : Promise.reject(new Error("nomic"));
    // The LiveKit library and the call token meanwhile (Sofía starts picking up while the visitor allows the mic).
    var token = fetch(ENDPOINT, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ phone: phone, lang: LANG }) }).then(function (r) { return r.json().then(function (j) { return { s: r.status, j: j }; }); });
    Promise.all([loadLiveKit(), token, mic])
      .then(function (res) {
        var LK = res[0], r = res[1];
        if (mine !== attempt || !micTrack) return;   // hung up while connecting
        if (r.s === 400) { cleanup(); show("intro"); input.setCustomValidity(T.badPhone); input.reportValidity(); return; }
        if (r.s === 429) return finish(T.busy, true);
        if (r.s !== 200 || !r.j.token) return finish(T.fail, true);
        return connect(LK, r.j.url, r.j.token);
      })
      .catch(function (e) { finish(e && e.message === "nomic" ? T.noMic : T.fail, e && e.message !== "nomic"); });
  }

  function connect(LK, url, token) {
    room = new LK.Room({ adaptiveStream: false, dynacast: false });
    room.on(LK.RoomEvent.TrackSubscribed, function (track) {
      if (track.kind !== "audio") return;
      var el = track.attach(); el.style.display = "none"; root.appendChild(el); audioEls.push(el);
      setTimeout(ring.stop, 4000);   // safety: never ring over Sofía
      agentHere();
    });
    room.on(LK.RoomEvent.ParticipantConnected, function () { agentHere(); });
    room.on(LK.RoomEvent.ActiveSpeakersChanged, function (speakers) {
      if (!started) return;
      var agent = speakers.some(function (p) { return p !== room.localParticipant; });
      if (agent) ring.stop();
      status(agent ? T.talking : meter.quiet() ? T.quiet : T.listening);
      panel.classList.toggle("speaking", agent);
    });
    room.on(LK.RoomEvent.Disconnected, function () { if (room) finish(T.ended, false); });
    room.on(LK.RoomEvent.ParticipantDisconnected, function () {
      if (room && room.remoteParticipants.size === 0) setTimeout(function () { if (room && room.remoteParticipants.size === 0) hangUp(); }, 1500);
    });
    return room.connect(url, token).then(function () {
      status(T.waiting);
      waitTimer = setTimeout(function () { if (!started) finish(T.fail, true); }, 20000);
      // Publish the track the visitor already allowed (no second getUserMedia).
      micTrack.addEventListener("ended", function () { console.warn("[sofia-call] microphone track ended"); status(T.quiet); });
      meter.start(micTrack);
      return room.localParticipant.publishTrack(micTrack, { source: LK.Track.Source.Microphone, name: "microphone" });
    }).then(function () { return room.startAudio(); });
  }

  function agentHere() {
    if (started) return;
    started = Date.now(); clearTimeout(waitTimer);
    status(T.listening);
    meter.watch();
    timer = setInterval(function () {
      var s = Math.floor((Date.now() - started) / 1000);
      timeEl.textContent = Math.floor(s / 60) + ":" + ("0" + (s % 60)).slice(-2);
    }, 500);
  }

  function hangUp() { if (room) { var r = room; room = null; r.disconnect(); } finish(T.ended, false); }
  function cleanup() {
    attempt++;
    ring.stop();
    clearInterval(timer); clearTimeout(waitTimer); timer = null; started = 0; muted = false;
    muteBtn.classList.remove("off"); muteBtn.setAttribute("aria-label", T.mute);
    panel.classList.remove("speaking");
    audioEls.forEach(function (el) { el.remove(); }); audioEls = [];
    if (room) { var r = room; room = null; try { r.disconnect(); } catch (e) { /* already closed */ } }
    meter.stop();
    if (micTrack) { try { micTrack.stop(); } catch (e) { /* stopped */ } micTrack = null; }
  }
  function toggleMute() {
    if (!room) return;
    muted = !muted;
    room.localParticipant.setMicrophoneEnabled(!muted);
    muteBtn.classList.toggle("off", muted);
    muteBtn.setAttribute("aria-label", muted ? T.unmute : T.mute);
  }
  function status(t) { stateEl.textContent = t; }

  // Microphone level: if the visitor's microphone sends nothing but silence once Sofía has answered, say so on the
  // panel (and in the console) instead of leaving them talking to nobody.
  var meter = (function () {
    var ac = null, an = null, data = null, iv = null, peak = 0, since = 0, warned = false;
    function level() {
      if (!an) return 0;
      an.getFloatTimeDomainData(data);
      var sum = 0; for (var i = 0; i < data.length; i++) sum += data[i] * data[i];
      return Math.sqrt(sum / data.length);
    }
    return {
      start: function (track) {
        try {
          var AC = window.AudioContext || window.webkitAudioContext; if (!AC) return;
          ac = new AC(); an = ac.createAnalyser(); an.fftSize = 1024; data = new Float32Array(an.fftSize);
          ac.createMediaStreamSource(new MediaStream([track])).connect(an);
          if (ac.state === "suspended" && ac.resume) ac.resume();
        } catch (e) { ac = null; an = null; }
      },
      watch: function () {
        if (iv || !an) return;
        since = Date.now(); peak = 0; warned = false;
        iv = setInterval(function () {
          peak = Math.max(peak, level());
          if (!warned && !muted && peak < 0.004 && Date.now() - since > 12000) {
            warned = true;
            console.warn("[sofia-call] no sound from the microphone in 12 s (peak " + peak.toFixed(4) + ")");
            status(T.quiet);
          }
        }, 250);
      },
      quiet: function () { return warned && peak < 0.004; },
      stop: function () {
        clearInterval(iv); iv = null; an = null; peak = 0; warned = false;
        if (ac) { var a = ac; ac = null; try { a.close(); } catch (e) { /* closed */ } }
      },
    };
  })();

  // Ringback while Sofía picks up (425 Hz like Argentine phones, 1 s on / 2 s off; first ring right away).
  var ring = (function () {
    var ac = null, gain = null, osc = null, iv = null;
    function beep() {
      if (!ac) return;
      var t = ac.currentTime;
      gain.gain.cancelScheduledValues(t);
      gain.gain.setValueAtTime(0, t);
      gain.gain.linearRampToValueAtTime(0.07, t + 0.03);
      gain.gain.setValueAtTime(0.07, t + 0.97);
      gain.gain.linearRampToValueAtTime(0, t + 1.0);
    }
    return {
      start: function () {
        try {
          var AC = window.AudioContext || window.webkitAudioContext; if (!AC || ac) return;
          ac = new AC(); gain = ac.createGain(); gain.gain.value = 0; gain.connect(ac.destination);
          osc = ac.createOscillator(); osc.frequency.value = 425; osc.connect(gain); osc.start();
          if (ac.state === "suspended" && ac.resume) ac.resume();   // started after the click (mic prompt first)
          beep(); iv = setInterval(beep, 3000);
        } catch (e) { ac = null; }
      },
      stop: function () {
        clearInterval(iv); iv = null;
        if (!ac) return;
        var a = ac; ac = null;
        try { gain.gain.setValueAtTime(0, a.currentTime); osc.stop(a.currentTime + 0.05); } catch (e) { /* stopped */ }
        setTimeout(function () { try { a.close(); } catch (e) { /* closed */ } }, 200);
      },
    };
  })();
  window.addEventListener("pagehide", function () { if (room) room.disconnect(); });

  // ----------------------------------------------------------------------------- look
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function contrast(hex) {
    var h = hex.replace("#", ""); if (h.length === 3) h = h.replace(/./g, "$&$&");
    var n = parseInt(h, 16); if (isNaN(n)) return "#111";
    return (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255 > 0.6 ? "#111827" : "#ffffff";
  }
  function css() {
    var ink = contrast(ACCENT);
    return ":host{all:initial}*{box-sizing:border-box;font-family:system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif}" +
      "[hidden]{display:none!important}" +
      ".fab{position:fixed;" + SIDE + ":20px;bottom:20px;z-index:2147483646;display:flex;align-items:center;gap:10px;border:0;cursor:pointer;" +
        "background:" + ACCENT + ";color:" + ink + ";padding:0 22px 0 18px;height:56px;border-radius:28px;font-size:15px;font-weight:700;" +
        "box-shadow:0 10px 30px rgba(0,0,0,.35),0 2px 6px rgba(0,0,0,.2);transition:transform .15s}" +
      ".fab:hover{transform:translateY(-2px)}.fab .ico{width:22px;height:22px;display:flex}.fab svg{width:100%;height:100%}" +
      ".fab.on{display:none}" +
      ".panel{position:fixed;" + SIDE + ":20px;bottom:20px;z-index:2147483647;width:340px;background:#0d1014;color:#fff;border-radius:22px;" +
        "padding:26px 22px 20px;box-shadow:0 24px 60px rgba(0,0,0,.5);animation:up .22s ease-out;border:1px solid #1f252d}" +
      "@keyframes up{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}" +
      ".x{position:absolute;top:12px;right:12px;width:32px;height:32px;border:0;border-radius:8px;background:none;color:#8b95a1;cursor:pointer;padding:7px}" +
      ".x:hover{background:#1f252d;color:#fff}.x svg{width:100%;height:100%}.incall .x{display:none}" +
      ".who{display:flex;flex-direction:column;align-items:center;text-align:center;gap:2px}" +
      ".who b{font-size:20px;margin-top:12px}.who small{font-size:12.5px;color:#8b95a1}" +
      ".avatar{position:relative;width:86px;height:86px}" +
      ".face{position:absolute;inset:0;border-radius:50%;background:" + ACCENT + ";color:" + ink + ";display:flex;align-items:center;justify-content:center;padding:22px}" +
      ".face svg{width:100%;height:100%}" +
      ".ring{position:absolute;inset:0;border-radius:50%;border:2px solid " + ACCENT + ";opacity:0}" +
      ".incall .ring{animation:pulse 2.4s ease-out infinite}.incall .r2{animation-delay:1.2s}" +
      ".speaking .ring{animation-duration:1.1s}.speaking .r2{animation-delay:.55s}" +
      "@keyframes pulse{0%{transform:scale(1);opacity:.7}100%{transform:scale(1.6);opacity:0}}" +
      ".view{margin-top:18px}.view p{margin:0 0 14px;font-size:14px;line-height:1.5;color:#d5dae0;text-align:center}" +
      "label{display:block;font-size:13px;font-weight:600;color:#d5dae0}" +
      "input{display:block;width:100%;margin-top:6px;padding:12px 14px;font-size:16px;border-radius:12px;border:1px solid #2b333d;background:#151a20;color:#fff;outline:none}" +
      "input:focus{border-color:" + ACCENT + ";box-shadow:0 0 0 3px " + ACCENT + "33}" +
      ".help{display:block;font-size:12px;color:#8b95a1;margin-top:6px}" +
      ".go{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;margin-top:14px;height:50px;border:0;border-radius:25px;cursor:pointer;" +
        "background:#16a34a;color:#fff;font-size:16px;font-weight:700}.go:hover{background:#15803d}.go svg{width:20px;height:20px}" +
      ".fine{display:block;margin-top:12px;font-size:11.5px;line-height:1.4;color:#6b7480;text-align:center}" +
      ".live{text-align:center}.state{font-size:15px;color:#d5dae0;min-height:22px}.time{font-size:13px;color:#8b95a1;margin-top:4px;font-variant-numeric:tabular-nums;min-height:18px}" +
      ".ctl{display:flex;justify-content:center;gap:22px;margin-top:20px}" +
      ".ctl button{width:58px;height:58px;border-radius:50%;border:0;cursor:pointer;padding:16px;display:flex}" +
      ".ctl svg{width:100%;height:100%}.mute{background:#1f252d;color:#fff}.mute.off{background:#fff;color:#0d1014}" +
      ".hang{background:#dc2626;color:#fff}.hang:hover{background:#b91c1c}" +
      ".done{text-align:center}.done .msg{font-size:15px}" +
      ".wa{display:block;margin-top:12px;font-size:14px;color:" + ACCENT + ";text-decoration:none;font-weight:600}" +
      "@media (max-width:520px){.panel{left:10px;right:10px;bottom:10px;width:auto}.fab{" + SIDE + ":14px;bottom:14px}}";
  }
  function phoneSvg() { return '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25 11.4 11.4 0 0 0 3.6.57 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.45.57 3.57a1 1 0 0 1-.25 1z"/></svg>'; }
  function hangSvg() { return '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 9c-1.6 0-3.15.25-4.6.72v3.1a1 1 0 0 1-.56.9 11.5 11.5 0 0 0-2.66 1.85 1 1 0 0 1-1.4 0L.29 13.08a1 1 0 0 1 0-1.41C3.34 8.78 7.46 7 12 7s8.66 1.78 11.71 4.67a1 1 0 0 1 0 1.41l-2.48 2.49a1 1 0 0 1-1.4 0 11.3 11.3 0 0 0-2.67-1.85 1 1 0 0 1-.56-.9v-3.1A15 15 0 0 0 12 9z"/></svg>'; }
  function micSvg() { return '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11z"/></svg>'; }
  function headsetSvg() { return '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2a9 9 0 0 0-9 9v6a3 3 0 0 0 3 3h2v-8H5v-1a7 7 0 0 1 14 0v1h-3v8h3v1h-6v2h6a2 2 0 0 0 2-2v-9a9 9 0 0 0-9-9z"/></svg>'; }
  function closeSvg() { return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>'; }

  window.SofiaCall = { open: open, close: close, hangUp: hangUp };
})();
