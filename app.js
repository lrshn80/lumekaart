/* Lumekaart: Estonian snow depth map.
 * Data: Keskkonnaagentuur open data API (PostgREST), element DSND
 * (snow depth, measured daily at 06:00 UTC). */
(() => {
  'use strict';

  // ---------- Configuration ----------
  const API = 'https://keskkonnaandmed.envir.ee';
  const TZ = 'Europe/Tallinn';
  const REFRESH_MS = 60 * 60 * 1000;   // re-check the API hourly
  const LOOKBACK_DAYS = 5;             // how many days back to search for readings
  const MAX_LAG_DAYS = 1;              // drop a station whose newest reading is more than this many days older than the newest reading overall
  const STALE_AFTER_DAYS = 1;          // warn when the newest measurement day is older than yesterday
  const W0 = 1000;                     // base map width (map units)
  const GRID = 2;                      // interpolation cell size (map units)
  const CACHE_KEY = 'lumekaart.cache.v1';
  const LANG_KEY = 'lumekaart.lang';

  // ---------- Text ----------
  const I18N = {
    et: {
      tagline: 'Lumikatte paksus Eesti ilmajaamades',
      measured: 'Mõõdetud',
      deepest: 'Kõige paksem',
      average: 'Keskmine',
      ofStations: 'jaamade põhjal',
      change24: 'Muutus 24h jooksul',
      col24: 'Viimane näit ja muutus 24h jooksul, cm',
      snowed: 'lund juurde',
      melted: 'lund vähemaks',
      unchanged: 'muutuseta',
      noChangeData: 'võrdlusandmed puuduvad',
      change: 'muutus 24h',
      loading: 'Laen andmeid…',
      legendCap: 'Lumikatte paksus, cm',
      stations: 'Jaamad',
      source: 'Andmed:',
      sourceNote: 'mõõdetakse kord ööpäevas kell 06 UTC',
      mapSource: 'Kaardi kontuur: Natural Earth.',
      rules: 'Ilma väärtuseta jaamu kaardil ei näidata. Jaama näit jäetakse välja, kui see on uusimast mõõtmisest rohkem kui ööpäeva vanem. 0 cm tähendab, et lund pole. Muutus 24h jooksul on kahe järjestikuse hommikuse mõõtmise vahe.',
      mapTitle: 'Lumikatte paksuse kaart',
      zoomIn: 'Suurenda', zoomOut: 'Vähenda', zoomReset: 'Algvaade',
      summary: 'Kokkuvõte',
      at: 'kell',
      noSnow: 'lund pole',
      noSnowAnywhere: 'Lund pole',
      nMore: (n) => `+${n}`,
      prevDay: 'eelmise päeva näit',
      missing: 'Andmed puuduvad: ',
      estimate: 'hinnang',
      estimateSub: 'interpoleeritud lähimate jaamade põhjal',
      measuredAt: 'mõõdetud',
      stale: 'Andmed on vanemad kui ööpäev',
      offline: 'Andmeid ei õnnestunud uuendada, näitan viimati laaditud seisu',
      noData: 'Andmed puuduvad',
      checked: (t) => `Viimati kontrollitud ${t}. Leht uueneb iga tunni järel.`,
      cm: 'cm',
    },
    en: {
      tagline: 'Snow depth at Estonian weather stations',
      measured: 'Measured',
      deepest: 'Deepest',
      average: 'Average',
      ofStations: 'across stations',
      change24: 'Change in 24h',
      col24: 'Latest reading and 24h change, cm',
      snowed: 'more snow',
      melted: 'snow melted',
      unchanged: 'no change',
      noChangeData: 'no comparison data',
      change: '24h change',
      loading: 'Loading data…',
      legendCap: 'Snow depth, cm',
      stations: 'Stations',
      source: 'Data:',
      sourceNote: 'measured once a day at 06 UTC',
      mapSource: 'Outline: Natural Earth.',
      rules: 'Stations without a value are not shown. A station is left out if its reading is more than one day older than the newest measurement. 0 cm means no snow. The 24h change is the difference between two consecutive morning measurements.',
      mapTitle: 'Snow depth map',
      zoomIn: 'Zoom in', zoomOut: 'Zoom out', zoomReset: 'Reset view',
      summary: 'Summary',
      at: '',
      noSnow: 'no snow',
      noSnowAnywhere: 'No snow',
      nMore: (n) => `+${n}`,
      prevDay: 'previous day reading',
      missing: 'No current data: ',
      estimate: 'estimate',
      estimateSub: 'interpolated from nearby stations',
      measuredAt: 'measured',
      stale: 'Data is more than a day old',
      offline: 'Could not refresh, showing the last loaded data',
      noData: 'No data available',
      checked: (t) => `Last checked ${t}. Refreshes every hour.`,
      cm: 'cm',
    },
  };

  let lang = (() => {
    try { const s = localStorage.getItem(LANG_KEY); if (s === 'et' || s === 'en') return s; } catch (_) {}
    const nav = (navigator.languages && navigator.languages[0]) || navigator.language || 'et';
    return /^et\b/i.test(nav) || !/^en\b/i.test(nav) ? 'et' : 'en';
  })();
  const T = (k, ...a) => { const v = I18N[lang][k]; return typeof v === 'function' ? v(...a) : v; };
  const locale = () => (lang === 'et' ? 'et-EE' : 'en-GB');
  const fmtNum = (v) => new Intl.NumberFormat(locale(), { maximumFractionDigits: 1 }).format(v);

  // ---------- Dates (day keys = days since epoch, calendar date of the measurement) ----------
  const DAY = 86400000;
  const dayKey = (y, m, d) => Math.round(Date.UTC(y, m - 1, d) / DAY);
  const keyToYMD = (k) => { const d = new Date(k * DAY); return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()]; };
  const tallinnTodayKey = () => {
    const p = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const [y, m, d] = p.split('-').map(Number);
    return dayKey(y, m, d);
  };
  const obsInstant = (k) => new Date(k * DAY + 6 * 3600000); // 06:00 UTC

  function fmtObs(k) {
    const dt = obsInstant(k);
    const tz = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, timeZoneName: 'short' })
      .formatToParts(dt).find((p) => p.type === 'timeZoneName');
    const tzs = tz ? ` ${tz.value}` : '';
    if (lang === 'et') {
      const d = new Intl.DateTimeFormat('et-EE', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' }).format(dt);
      const t = new Intl.DateTimeFormat('et-EE', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }).format(dt);
      return `${d} kell ${t}${tzs}`;
    }
    const d = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'short', year: 'numeric' }).format(dt);
    const t = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }).format(dt);
    return `${d}, ${t}${tzs}`;
  }
  const fmtDelta = (v) => {
    const r = Math.round(v * 10) / 10;
    if (r === 0) return '±0';
    return (r > 0 ? '+' : '\u2212') + fmtNum(Math.abs(r));
  };
  const deltaClass = (v) => { const r = Math.round(v * 10) / 10; return r > 0 ? 'up' : r < 0 ? 'down' : 'flat'; };
  const fmtShortDay = (k) => new Intl.DateTimeFormat(locale(), { timeZone: 'UTC', day: 'numeric', month: lang === 'et' ? 'numeric' : 'short' }).format(new Date(k * DAY));
  const fmtClock = (d) => new Intl.DateTimeFormat(locale(), { timeZone: TZ, hour: '2-digit', minute: '2-digit' }).format(d);

  // ---------- DOM ----------
  const $ = (id) => document.getElementById(id);
  const wrap = $('map-wrap');
  const svg = d3.select('#map');
  const tip = $('tip');

  // ---------- State ----------
  let geo = null, projection = null, H0 = 0, pxPerKm = 1;
  let model = null;        // processed data
  let surface = null;      // { values, nx, ny, dmax, color, labels }
  let s = 1;               // base -> screen scale at zoom 1
  let zt = d3.zoomIdentity;
  let pinned = null;       // { kind: 'station', st } | { kind: 'point', bx, by }
  let activeCode = null;
  let lastFetch = 0;
  let offline = false;
  let signature = '';

  // ---------- Data ----------
  async function getJSON(path, params) {
    const u = new URL(API + path);
    Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, v));
    const r = await fetch(u, { cache: 'no-store', headers: { Accept: 'application/json' } });
    if (!r.ok) throw new Error(`HTTP ${r.status} for ${path}`);
    return r.json();
  }

  async function fetchRaw() {
    const today = tallinnTodayKey();
    const days = d3.range(0, LOOKBACK_DAYS).map((i) => keyToYMD(today - i));
    const or = '(' + days.map(([y, m, d]) => `and(aasta.eq.${y},kuu.eq.${m},paev.eq.${d})`).join(',') + ')';
    const [rows, meta] = await Promise.all([
      getJSON('/f_kliima_paev', {
        element_kood: 'eq.DSND', or,
        select: 'jaam_kood,jaam_nimi,aasta,kuu,paev,vaartus,avaandmed_ts',
      }),
      getJSON('/f_kliima_jaam_vaatlus', {
        element_kood: 'eq.DSND',
        select: 'jaam_kood,jaam_nimi,jaam_nimi_eng,pikkuskraad,laiuskraad,vaatlus_periood_lopp',
      }),
    ]);
    if (!Array.isArray(rows) || !Array.isArray(meta)) throw new Error('Unexpected response');
    return { rows, meta, today, fetchedAt: Date.now() };
  }

  function processRaw(raw) {
    const todayIso = new Date(raw.today * DAY).toISOString().slice(0, 10);
    // Station coordinates: latest observation period per station.
    const meta = new Map();
    for (const m of raw.meta) {
      const lon = +m.pikkuskraad, lat = +m.laiuskraad;
      if (!isFinite(lon) || !isFinite(lat)) continue;
      const prev = meta.get(m.jaam_kood);
      if (!prev || String(m.vaatlus_periood_lopp) > String(prev.end)) {
        meta.set(m.jaam_kood, { code: m.jaam_kood, name: m.jaam_nimi, lon, lat, end: m.vaatlus_periood_lopp });
      }
    }
    // Newest valid reading per station. null / non-numeric / negative = missing, 0 = no snow.
    const latest = new Map();
    const byDay = new Map(); // code -> Map(day -> value)
    for (const r of raw.rows) {
      if (r.vaartus === null || r.vaartus === undefined || r.vaartus === '') continue;
      const v = Number(r.vaartus);
      if (!isFinite(v) || v < 0 || v > 500) continue;
      const k = dayKey(r.aasta, r.kuu, r.paev);
      if (!byDay.has(r.jaam_kood)) byDay.set(r.jaam_kood, new Map());
      byDay.get(r.jaam_kood).set(k, v);
      const p = latest.get(r.jaam_kood);
      if (!p || k > p.day) latest.set(r.jaam_kood, { code: r.jaam_kood, name: r.jaam_nimi, value: v, day: k });
    }
    const newest = latest.size ? d3.max(latest.values(), (d) => d.day) : null;

    const stations = [];
    const missing = [];
    for (const [code, rd] of latest) {
      const m = meta.get(code);
      if (!m) continue; // cannot place without coordinates
      if (rd.day < newest - MAX_LAG_DAYS) continue;
      const before = byDay.get(code).get(rd.day - 1);
      const delta = before === undefined ? null : rd.value - before;
      stations.push({ code, name: rd.name || m.name, lon: m.lon, lat: m.lat, value: rd.value, day: rd.day, prev: rd.day < newest, delta });
    }
    const included = new Set(stations.map((d) => d.code));
    for (const m of meta.values()) {
      const active = String(m.end).slice(0, 10) >= todayIso;
      if (active && !included.has(m.code)) missing.push(m.name);
    }
    missing.sort((a, b) => a.localeCompare(b, 'et'));
    stations.sort((a, b) => b.value - a.value || a.name.localeCompare(b.name, 'et'));
    const total = stations.length + missing.length;
    return { stations, missing, newest, total, today: tallinnTodayKey(), fetchedAt: raw.fetchedAt };
  }

  async function load() {
    try {
      const raw = await fetchRaw();
      lastFetch = Date.now();
      offline = false;
      try { localStorage.setItem(CACHE_KEY, JSON.stringify(raw)); } catch (_) {}
      setModel(processRaw(raw));
    } catch (err) {
      console.warn('Lumekaart: fetch failed', err);
      lastFetch = Date.now();
      offline = true;
      if (!model) {
        try {
          const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
          if (c) { setModel(processRaw(c)); return; }
        } catch (_) {}
        setModel({ stations: [], missing: [], newest: null, total: 0, today: tallinnTodayKey(), fetchedAt: 0 });
      } else {
        renderText();
      }
    } finally {
      $('loading').hidden = true;
    }
  }

  function setModel(m) {
    const sig = JSON.stringify(m.stations.map((d) => [d.code, d.value, d.day]));
    model = m;
    if (sig !== signature || !surface) {
      signature = sig;
      computeSurface();
      drawWorld();
    }
    renderText();
    drawOverlay();
    renderList();
    renderLegend();
  }

  // ---------- Map geometry ----------
  function ensureClockwise(f) {
    // d3-geo wants clockwise exterior rings; if the shape covers more than a hemisphere, it is inverted.
    if (d3.geoArea(f) > 2 * Math.PI) {
      f.geometry.coordinates.forEach((poly) => poly.forEach((ring) => ring.reverse()));
    }
    return f;
  }

  function initProjection() {
    const PAD = 22, PADT = 30;
    projection = d3.geoConicConformal().parallels([58, 59 + 1 / 3]).rotate([-24, 0]); // L-EST97 parameters
    projection.fitWidth(W0 - 2 * PAD, geo);
    const b = d3.geoPath(projection).bounds(geo);
    H0 = Math.ceil(b[1][1] - b[0][1] + PAD + PADT);
    projection.fitExtent([[PAD, PADT], [W0 - PAD, H0 - PAD]], geo);
    const a = projection([24, 58.5]), c = projection([24, 58.5 + 1 / 111.32]);
    pxPerKm = Math.hypot(a[0] - c[0], a[1] - c[1]);
  }

  const pts = () => model.stations.map((d) => { const p = projection([d.lon, d.lat]); return { d, x: p[0], y: p[1] }; });

  // Thin-plate spline through all stations (exact at each station, smooth in between).
  // Falls back to inverse-distance weighting when fewer than 3 stations or a singular system.
  function buildInterpolator(P) {
    const n = P.length;
    if (!n) return null;
    const U = 100 * pxPerKm; // work in 100 km units for conditioning
    const X = P.map((p) => p.x / U), Y = P.map((p) => p.y / U), V = P.map((p) => p.d.value);
    const nearest = (x, y) => { let m = Infinity; for (const p of P) { const d = Math.hypot(x - p.x, y - p.y); if (d < m) m = d; } return m; };
    const idw = (x, y) => {
      let num = 0, den = 0;
      for (const p of P) { const d2 = (x - p.x) ** 2 + (y - p.y) ** 2; if (d2 < 1e-6) return p.d.value; const w = 1 / d2; num += w * p.d.value; den += w; }
      return num / den;
    };
    const phi = (r) => (r > 1e-12 ? r * r * Math.log(r) : 0);
    let f = idw;
    if (n >= 3) {
      const N = n + 3;
      const A = Array.from({ length: N }, () => new Float64Array(N + 1));
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) A[i][j] = phi(Math.hypot(X[i] - X[j], Y[i] - Y[j]));
        A[i][n] = 1; A[i][n + 1] = X[i]; A[i][n + 2] = Y[i];
        A[n][i] = 1; A[n + 1][i] = X[i]; A[n + 2][i] = Y[i];
        A[i][N] = V[i];
      }
      const sol = solve(A, N);
      if (sol) {
        f = (x, y) => {
          const ux = x / U, uy = y / U;
          let v = sol[n] + sol[n + 1] * ux + sol[n + 2] * uy;
          for (let i = 0; i < n; i++) v += sol[i] * phi(Math.hypot(ux - X[i], uy - Y[i]));
          return v;
        };
      }
    }
    const vmax = d3.max(V);
    return (x, y) => ({ v: Math.max(0, Math.min(vmax * 1.15, f(x, y))), dmin: nearest(x, y) });
  }

  function solve(A, N) { // Gaussian elimination with partial pivoting on augmented matrix
    for (let c = 0; c < N; c++) {
      let piv = c;
      for (let r = c + 1; r < N; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
      if (Math.abs(A[piv][c]) < 1e-10) return null;
      [A[c], A[piv]] = [A[piv], A[c]];
      for (let r = 0; r < N; r++) {
        if (r === c) continue;
        const k = A[r][c] / A[c][c];
        if (k) for (let j = c; j <= N; j++) A[r][j] -= k * A[c][j];
      }
    }
    return Array.from({ length: N }, (_, i) => A[i][N] / A[i][i]);
  }

  let interp = null;
  const estimateAt = (x, y) => interp(x, y);

  function domainMax() {
    const mx = d3.max(model.stations, (d) => d.value) || 0;
    return Math.max(10, Math.ceil(mx / 5) * 5);
  }

  function computeSurface() {
    const nx = Math.ceil(W0 / GRID), ny = Math.ceil(H0 / GRID);
    const values = new Float64Array(nx * ny);
    const P = pts();
    const dmax = domainMax();
    const color = d3.scaleSequential(d3.interpolateBlues).domain([0, dmax]).clamp(true);
    surface = { nx, ny, values, dmax, color, labels: [], contours: [] };
    interp = buildInterpolator(P);
    if (!P.length) return;

    for (let j = 0; j < ny; j++) {
      const y = (j + 0.5) * GRID;
      for (let i = 0; i < nx; i++) {
        const x = (i + 0.5) * GRID;
        values[j * nx + i] = interp(x, y).v;
      }
    }

    // Contours
    const step = dmax <= 30 ? 5 : 10;
    const [lo, hi] = d3.extent(model.stations, (d) => d.value);
    const ths = d3.range(step, dmax, step).filter((t) => t > lo && t < hi);
    surface.contours = ths.length ? d3.contours().size([nx, ny]).thresholds(ths)(values) : [];

    // Contour label anchors (map units): try a few points along the longest rings.
    const used = [];
    for (const c of surface.contours) {
      const rings = c.coordinates.flat().sort((a, b) => b.length - a.length).slice(0, 3);
      let placed = 0;
      for (const ring of rings) {
        if (placed >= 2 || ring.length < 30) break;
        for (const f of [0.5, 0.3, 0.7, 0.15, 0.85]) {
          const q = ring[Math.floor(ring.length * f)];
          const x = q[0] * GRID, y = q[1] * GRID;
          if (!d3.geoContains(geo, projection.invert([x, y]))) continue;
          if (P.some((p) => Math.hypot(p.x - x, p.y - y) < 45)) continue;
          if (used.some((u) => Math.hypot(u.x - x, u.y - y) < 140)) continue;
          used.push({ x, y, v: c.value });
          placed++;
          break;
        }
      }
    }
    surface.labels = used;
  }

  // ---------- Drawing ----------
  let gWorld, gOverlay, imgSurface, gContours;

  function buildSvg() {
    const path = d3.geoPath(projection);
    const defs = svg.append('defs');
    defs.append('clipPath').attr('id', 'land-clip').append('path').attr('d', path(geo));
    gWorld = svg.append('g').attr('class', 'world');
    gWorld.append('path').attr('class', 'land-base').attr('d', path(geo));
    const clipped = gWorld.append('g').attr('clip-path', 'url(#land-clip)');
    imgSurface = clipped.append('image').attr('x', 0).attr('y', 0).attr('preserveAspectRatio', 'none');
    gContours = clipped.append('g');
    gWorld.append('path').attr('class', 'coast').attr('d', path(geo));
    gOverlay = svg.append('g').attr('class', 'overlay');
  }

  function drawWorld() {
    const { nx, ny, values, color } = surface;
    if (!model.stations.length) {
      imgSurface.attr('href', null);
      gContours.selectAll('*').remove();
      return;
    }
    const cv = document.createElement('canvas');
    cv.width = nx; cv.height = ny;
    const ctx = cv.getContext('2d');
    const img = ctx.createImageData(nx, ny);
    const lut = d3.range(256).map((i) => d3.rgb(color((i / 255) * surface.dmax)));
    for (let k = 0; k < values.length; k++) {
      const c = lut[Math.max(0, Math.min(255, Math.round((values[k] / surface.dmax) * 255)))];
      img.data[k * 4] = c.r; img.data[k * 4 + 1] = c.g; img.data[k * 4 + 2] = c.b;
      img.data[k * 4 + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    imgSurface.attr('href', cv.toDataURL()).attr('width', nx * GRID).attr('height', ny * GRID);

    const cpath = d3.geoPath(d3.geoIdentity().scale(GRID));
    gContours.selectAll('path').data(surface.contours).join('path').attr('class', 'contour').attr('d', cpath);
  }

  const measurer = document.createElement('canvas').getContext('2d');
  function textW(str, font) { measurer.font = font; return measurer.measureText(str).width; }
  const FONT_FAMILY = getComputedStyle(document.body).fontFamily;

  function toScreen(x, y) { return [zt.x + zt.k * s * x, zt.y + zt.k * s * y]; }
  function toBase(sx, sy) { return [(sx - zt.x) / (zt.k * s), (sy - zt.y) / (zt.k * s)]; }

  function overlaps(b, boxes) {
    for (const o of boxes) if (b.x0 < o.x1 && b.x1 > o.x0 && b.y0 < o.y1 && b.y1 > o.y0) return true;
    return false;
  }

  function drawOverlay() {
    if (!gOverlay || !model) return;
    gOverlay.selectAll('*').remove();
    const cw = +svg.attr('width'), ch = +svg.attr('height');
    const boxes = [];
    const pillFont = `700 12.5px ${FONT_FAMILY}`;
    const nameFont = `600 12.5px ${FONT_FAMILY}`;
    const showNames = cw * zt.k >= 600;
    const P = pts().map((p) => { const [sx, sy] = toScreen(p.x, p.y); return { ...p, sx, sy }; })
      .filter((p) => p.sx > -20 && p.sx < cw + 20 && p.sy > -20 && p.sy < ch + 20);

    // Keep labels away from the zoom buttons
    const zc = document.querySelector('.zoom-ctl');
    if (zc) boxes.push({ x0: zc.offsetLeft - 4, x1: zc.offsetLeft + zc.offsetWidth + 4, y0: zc.offsetTop - 4, y1: zc.offsetTop + zc.offsetHeight + 4, reserved: true });

    // Pass 1: value pills (fall back to a dot when crowded)
    const placed = [];
    for (const p of P) {
      const label = fmtNum(p.d.value);
      const w = Math.max(24, textW(label, pillFont) + 14), h = 21;
      p.sx = Math.max(w / 2 + 2, Math.min(cw - w / 2 - 2, p.sx));
      p.sy = Math.max(h / 2 + 2, Math.min(ch - h / 2 - 2, p.sy));
      const box = { x0: p.sx - w / 2 - 1, x1: p.sx + w / 2 + 1, y0: p.sy - h / 2 - 1, y1: p.sy + h / 2 + 1 };
      if (!overlaps(box, boxes)) { boxes.push(box); placed.push({ p, label, w, h, pill: true, box }); }
      else {
        const r = 5; const b2 = { x0: p.sx - r, x1: p.sx + r, y0: p.sy - r, y1: p.sy + r };
        boxes.push(b2); placed.push({ p, label, pill: false, box: b2 });
      }
    }

    // Pass 2: names
    const names = [];
    if (showNames) {
      for (const it of placed) {
        const nm = it.p.d.name;
        const w = textW(nm, nameFont) + 2, h = 15;
        const { box } = it;
        const cy = (box.y0 + box.y1) / 2, cx = (box.x0 + box.x1) / 2;
        const cands = [
          { x0: box.x1 + 4, y0: cy - h / 2, anchor: 'start' },
          { x0: box.x0 - 4 - w, y0: cy - h / 2, anchor: 'end' },
          { x0: cx - w / 2, y0: box.y0 - 2 - h, anchor: 'middle' },
          { x0: cx - w / 2, y0: box.y1 + 2, anchor: 'middle' },
        ];
        for (const c of cands) {
          const b = { x0: c.x0, x1: c.x0 + w, y0: c.y0, y1: c.y0 + h };
          if (b.x0 < 2 || b.x1 > cw - 2 || b.y0 < 2 || b.y1 > ch - 2) continue;
          if (overlaps(b, boxes)) continue;
          boxes.push(b);
          names.push({ it, b, anchor: c.anchor });
          break;
        }
      }
    }

    // Contour labels
    const gl = gOverlay.append('g');
    for (const l of surface ? surface.labels : []) {
      const [sx, sy] = toScreen(l.x, l.y);
      const t = fmtNum(l.v);
      const w = textW(t, `650 11px ${FONT_FAMILY}`);
      const b = { x0: sx - w / 2 - 3, x1: sx + w / 2 + 3, y0: sy - 8, y1: sy + 8 };
      if (b.x0 < 0 || b.x1 > cw || b.y0 < 0 || b.y1 > ch || overlaps(b, boxes)) continue;
      boxes.push(b);
      gl.append('text').attr('class', 'contour-label').attr('x', sx).attr('y', sy).attr('text-anchor', 'middle').attr('dominant-baseline', 'central').text(t);
    }

    // Names layer, then stations (stations on top)
    const gn = gOverlay.append('g');
    for (const n of names) {
      const x = n.anchor === 'start' ? n.b.x0 : n.anchor === 'end' ? n.b.x1 : (n.b.x0 + n.b.x1) / 2;
      gn.append('text').attr('class', 'st-name').attr('x', x).attr('y', (n.b.y0 + n.b.y1) / 2)
        .attr('text-anchor', n.anchor).attr('dominant-baseline', 'central').text(n.it.p.d.name);
    }

    const gs = gOverlay.append('g');
    for (const it of placed.slice().reverse()) {
      const { p } = it;
      const g = gs.append('g').attr('class', 'st' + (p.d.code === activeCode ? ' active' : ''))
        .attr('transform', `translate(${p.sx},${p.sy})`)
        .attr('tabindex', 0).attr('role', 'button')
        .attr('aria-label', `${p.d.name}: ${fmtNum(p.d.value)} cm`);
      g.append('circle').attr('class', 'st-hit').attr('r', 16);
      if (it.pill) {
        g.append('rect').attr('class', 'st-pill' + (p.d.prev ? ' prev' : '')).attr('x', -it.w / 2).attr('y', -it.h / 2)
          .attr('width', it.w).attr('height', it.h).attr('rx', it.h / 2);
        g.append('text').attr('class', 'st-val').attr('y', 0.5).text(it.label);
      } else {
        g.append('circle').attr('class', 'st-dot').attr('r', 5).attr('fill', surface.color(p.d.value));
      }
      g.on('pointerenter', (ev) => { if (ev.pointerType === 'mouse' && !pinned) showStationTip(p.d, false); })
        .on('pointerleave', (ev) => { if (ev.pointerType === 'mouse' && !pinned) hideTip(); })
        .on('click', (ev) => { ev.stopPropagation(); selectStation(p.d.code, false); })
        .on('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); selectStation(p.d.code, false); } });
    }

    if (pinned && pinned.kind === 'point') {
      const [sx, sy] = toScreen(pinned.bx, pinned.by);
      gOverlay.append('circle').attr('class', 'probe').attr('cx', sx).attr('cy', sy).attr('r', 5);
    }
    if (pinned) positionTip();
  }

  // ---------- Tooltip ----------
  let tipAnchor = null; // base coords

  function showStationTip(d, pin) {
    const [x, y] = projection([d.lon, d.lat]);
    tipAnchor = [x, y];
    tip.innerHTML = '';
    const nm = el('div', 't-name', d.name);
    const val = el('div', 't-val');
    const sw = el('span', 't-sw'); sw.style.background = surface.color(d.value);
    val.append(sw, document.createTextNode(`${fmtNum(d.value)} cm`));
    tip.append(nm, val);
    if (d.value === 0) tip.append(el('div', 't-sub', T('noSnow')));
    if (d.delta !== null) {
      const dl = el('div', 't-sub');
      dl.append(document.createTextNode(`${T('change')}: `), el('span', `delta ${deltaClass(d.delta)}`, `${fmtDelta(d.delta)} cm`));
      tip.append(dl);
    }
    if (d.prev) tip.append(el('div', 't-sub', `${T('prevDay')} (${fmtShortDay(d.day)})`));
    tip.classList.toggle('pinned', !!pin);
    tip.hidden = false;
    positionTip();
  }

  function showPointTip(bx, by, pin) {
    const r = estimateAt(bx, by);
    tipAnchor = [bx, by];
    tip.innerHTML = '';
    const val = el('div', 't-val');
    const sw = el('span', 't-sw'); sw.style.background = surface.color(r.v);
    val.append(sw, document.createTextNode(`≈ ${fmtNum(Math.round(r.v))} cm`));
    tip.append(el('div', 't-name', T('estimate')), val, el('div', 't-sub', T('estimateSub')));
    tip.classList.toggle('pinned', !!pin);
    tip.hidden = false;
    positionTip();
  }

  function positionTip() {
    if (tip.hidden || !tipAnchor) return;
    const [sx, sy] = toScreen(tipAnchor[0], tipAnchor[1]);
    const cw = wrap.clientWidth, chh = wrap.clientHeight;
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    const off = sx < -4 || sy < -4 || sx > cw + 4 || sy > chh + 4;
    tip.style.visibility = off ? 'hidden' : '';
    let left = sx - tw / 2, top = sy - th - 16;
    if (top < 6) top = sy + 18;
    left = Math.max(6, Math.min(cw - tw - 6, left));
    top = Math.max(6, Math.min(chh - th - 6, top));
    tip.style.left = `${left}px`; tip.style.top = `${top}px`;
  }

  function hideTip() { tip.hidden = true; tipAnchor = null; gOverlay && gOverlay.selectAll('.probe').remove(); }

  function clearSelection() {
    pinned = null; activeCode = null; hideTip();
    document.querySelectorAll('.stations button.active').forEach((b) => b.classList.remove('active'));
    drawOverlay();
  }

  function selectStation(code, fromList) {
    const d = model.stations.find((x) => x.code === code);
    if (!d) return;
    if (pinned && pinned.kind === 'station' && pinned.st.code === code && !fromList) { clearSelection(); return; }
    activeCode = code;
    pinned = { kind: 'station', st: d };
    document.querySelectorAll('.stations button').forEach((b) => b.classList.toggle('active', b.dataset.code === code));
    if (fromList) {
      // Make sure the station is in view
      const [x, y] = projection([d.lon, d.lat]);
      const [sx, sy] = toScreen(x, y);
      if (sx < 0 || sy < 0 || sx > +svg.attr('width') || sy > +svg.attr('height')) svg.call(zoom.transform, d3.zoomIdentity);
      const r = wrap.getBoundingClientRect();
      if (r.top < 0 || r.bottom > window.innerHeight) wrap.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    drawOverlay();
    showStationTip(d, true);
  }

  function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

  // ---------- Zoom & layout ----------
  const zoom = d3.zoom()
    .scaleExtent([1, 8])
    .filter((ev) => {
      if (ev.type === 'wheel') return ev.ctrlKey || ev.metaKey; // pinch on trackpads; plain wheel scrolls the page
      if (ev.type === 'mousedown') return !ev.button && zt.k > 1;
      return !ev.button;
    })
    .on('zoom', (ev) => {
      zt = ev.transform;
      applyTransform();
    });

  function applyTransform() {
    gWorld.attr('transform', `translate(${zt.x},${zt.y}) scale(${zt.k * s})`);
    svg.style('touch-action', zt.k > 1.001 ? 'none' : 'pan-y');
    $('zoom-reset').hidden = zt.k <= 1.001;
    svg.style('cursor', zt.k > 1.001 ? 'grab' : null);
    drawOverlay();
  }

  function layout() {
    const stage = $('map-stage');
    const stageW = stage.clientWidth;
    if (!stageW) return;
    let cw = stageW;
    if (window.innerWidth >= 760) {
      // Keep the whole map (plus legend) within the first screen
      const top = stage.getBoundingClientRect().top + window.scrollY;
      const availH = Math.max(380, window.innerHeight - top - $('legend').offsetHeight - 16);
      cw = Math.min(stageW, Math.floor((availH * W0) / H0));
    }
    wrap.style.width = `${cw}px`;
    s = cw / W0;
    const ch = Math.round(H0 * s);
    svg.attr('width', cw).attr('height', ch).attr('viewBox', `0 0 ${cw} ${ch}`);
    zoom.extent([[0, 0], [cw, ch]]).translateExtent([[0, 0], [cw, ch]]);
    zt = d3.zoomIdentity;
    svg.call(zoom.transform, zt);
    applyTransform();
  }

  // ---------- Text, chips, list, legend ----------
  function renderText() {
    document.documentElement.lang = lang;
    document.querySelectorAll('[data-i18n]').forEach((e) => { e.textContent = T(e.dataset.i18n); });
    document.querySelectorAll('.lang button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.lang === lang)));
    $('map-title').textContent = T('mapTitle');
    $('zoom-in').setAttribute('aria-label', T('zoomIn'));
    $('zoom-out').setAttribute('aria-label', T('zoomOut'));
    $('zoom-reset').setAttribute('aria-label', T('zoomReset'));
    $('chips').setAttribute('aria-label', T('summary'));
    if (!model) return;

    const st = model.stations;
    $('obs-time').textContent = model.newest != null ? fmtObs(model.newest) : '–';

    // Badge
    const badge = $('badge');
    const warnIcon = '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M8 1.5 15 14H1L8 1.5Zm0 4a.8.8 0 0 0-.8.8v3.4a.8.8 0 0 0 1.6 0V6.3A.8.8 0 0 0 8 5.5Zm0 6.1a.9.9 0 1 0 0 1.8.9.9 0 0 0 0-1.8Z"/></svg>';
    let msg = null;
    if (!st.length) msg = offline ? T('offline') : T('noData');
    else if (offline) msg = T('offline');
    else if (model.newest < model.today - STALE_AFTER_DAYS) msg = T('stale');
    if (msg) { badge.innerHTML = warnIcon; badge.append(document.createTextNode(msg)); badge.hidden = false; }
    else badge.hidden = true;

    // Chips
    if (st.length) {
      const mx = d3.max(st, (d) => d.value);
      const top = st.filter((d) => d.value === mx);
      $('chip-max').innerHTML = '';
      if (mx === 0) { $('chip-max').textContent = T('noSnowAnywhere'); $('chip-max-st').textContent = ''; }
      else {
        $('chip-max').append(document.createTextNode(fmtNum(mx)), Object.assign(el('small'), { textContent: 'cm' }));
        $('chip-max-st').textContent = top[0].name + (top.length > 1 ? ` ${T('nMore', top.length - 1)}` : '');
      }
      const avg = d3.mean(st, (d) => d.value);
      $('chip-avg').innerHTML = '';
      $('chip-avg').append(document.createTextNode(fmtNum(Math.round(avg * 10) / 10)), Object.assign(el('small'), { textContent: 'cm' }));
      // Average 24h change over stations that have both of the last two mornings
      const ds = st.filter((d) => !d.prev && d.delta !== null);
      const cd = $('chip-delta');
      cd.innerHTML = ''; cd.className = 'chip-value delta';
      if (ds.length) {
        const md = d3.mean(ds, (d) => d.delta);
        const cls = deltaClass(md);
        cd.classList.add(cls);
        cd.append(el('span', 'arrow', cls === 'up' ? '\u25B2' : cls === 'down' ? '\u25BC' : ''), document.createTextNode(fmtDelta(md)), Object.assign(el('small'), { textContent: 'cm' }));
        $('chip-delta-sub').textContent = T(cls === 'up' ? 'snowed' : cls === 'down' ? 'melted' : 'unchanged');
      } else {
        cd.textContent = '–';
        $('chip-delta-sub').textContent = T('noChangeData');
      }
    } else {
      ['chip-max', 'chip-avg', 'chip-delta'].forEach((id) => { $(id).textContent = '–'; });
      $('chip-max-st').textContent = ''; $('chip-delta-sub').textContent = '';
    }

    $('checked').textContent = lastFetch ? T('checked', fmtClock(new Date(lastFetch))) : '';
  }

  function renderList() {
    const ol = $('stations');
    ol.innerHTML = '';
    for (const d of model.stations) {
      const li = el('li');
      const b = el('button');
      b.type = 'button';
      b.dataset.code = d.code;
      if (d.code === activeCode) b.classList.add('active');
      const name = el('span', 's-name', d.name);
      if (d.prev) name.append(el('small', null, `${T('prevDay')} · ${fmtShortDay(d.day)}`));
      else if (d.value === 0) name.append(el('small', null, T('noSnow')));
      const track = el('span', 's-track');
      const bar = el('span', 's-bar');
      bar.style.width = `${(d.value / surface.dmax) * 100}%`;
      bar.style.background = surface.color(Math.max(d.value, surface.dmax * 0.12));
      if (d.value === 0) bar.style.minWidth = '0';
      track.append(bar);
      const v = el('span', 's-val', fmtNum(d.value));
      v.append(el('small', null, ' cm'));
      const dv = d.delta === null ? el('span', 's-delta none', '–') : el('span', `s-delta delta ${deltaClass(d.delta)}`, fmtDelta(d.delta));
      if (d.delta !== null) dv.setAttribute('aria-label', `${T('change')} ${fmtDelta(d.delta)} cm`);
      b.append(name, track, v, dv);
      b.addEventListener('click', () => selectStation(d.code, true));
      li.append(b);
      ol.append(li);
    }
    const ms = $('missing');
    if (model.missing.length) { ms.textContent = T('missing') + model.missing.join(', '); ms.hidden = false; }
    else ms.hidden = true;
  }

  function renderLegend() {
    const { color, dmax } = surface;
    const stops = d3.range(0, 1.0001, 0.1).map((t) => `${color(t * dmax)} ${t * 100}%`).join(', ');
    $('legend-bar').style.background = `linear-gradient(90deg, ${stops})`;
    const ticks = $('legend-ticks');
    ticks.innerHTML = '';
    const tv = d3.ticks(0, dmax, dmax > 40 ? 5 : dmax / 5 > 6 ? 6 : dmax / 5);
    if (tv[tv.length - 1] !== dmax) tv.push(dmax);
    tv.forEach((v) => {
      const sp = el('span', null, fmtNum(v));
      sp.style.left = `${(v / dmax) * 100}%`;
      ticks.append(sp);
    });
  }

  // ---------- Events ----------
  function onPointerMove(ev) {
    if (ev.pointerType !== 'mouse' || pinned || !model || !model.stations.length) return;
    if (ev.target.closest && ev.target.closest('.st')) return;
    const r = wrap.getBoundingClientRect();
    const [bx, by] = toBase(ev.clientX - r.left, ev.clientY - r.top);
    if (d3.geoContains(geo, projection.invert([bx, by]))) showPointTip(bx, by, false);
    else hideTip();
  }

  function onMapClick(ev) {
    if (ev.defaultPrevented) return; // after a drag
    if (!model || !model.stations.length) return;
    const r = wrap.getBoundingClientRect();
    const [bx, by] = toBase(ev.clientX - r.left, ev.clientY - r.top);
    if (pinned) { clearSelection(); return; }
    if (d3.geoContains(geo, projection.invert([bx, by]))) {
      pinned = { kind: 'point', bx, by };
      drawOverlay();
      showPointTip(bx, by, true);
    }
  }

  function bind() {
    document.querySelectorAll('.lang button').forEach((b) => b.addEventListener('click', () => {
      lang = b.dataset.lang;
      try { localStorage.setItem(LANG_KEY, lang); } catch (_) {}
      renderText();
      if (model) { renderList(); renderLegend(); drawOverlay(); }
      if (pinned) pinned.kind === 'station' ? showStationTip(pinned.st, true) : showPointTip(pinned.bx, pinned.by, true);
    }));
    $('zoom-in').addEventListener('click', () => svg.transition().duration(250).call(zoom.scaleBy, 1.6));
    $('zoom-out').addEventListener('click', () => svg.transition().duration(250).call(zoom.scaleBy, 1 / 1.6));
    $('zoom-reset').addEventListener('click', () => svg.transition().duration(250).call(zoom.transform, d3.zoomIdentity));
    svg.on('pointermove', onPointerMove);
    svg.on('pointerleave', (ev) => { if (ev.pointerType === 'mouse' && !pinned) hideTip(); });
    svg.on('click', onMapClick);
    document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && pinned) clearSelection(); });

    let rT = null, lastW = 0, lastH = 0;
    const relayout = () => {
      const w = $('map-stage').clientWidth, h = window.innerHeight;
      if (w === lastW && (h === lastH || window.innerWidth < 760)) return;
      lastW = w; lastH = h;
      clearTimeout(rT); rT = setTimeout(layout, 80);
    };
    new ResizeObserver(relayout).observe($('map-stage'));
    window.addEventListener('resize', relayout);

    setInterval(load, REFRESH_MS);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && Date.now() - lastFetch > REFRESH_MS) load();
    });
  }

  // ---------- Boot ----------
  async function boot() {
    renderText();
    const g = await fetch('data/estonia.geojson').then((r) => r.json());
    geo = ensureClockwise(g);
    initProjection();
    buildSvg();
    svg.call(zoom).on('dblclick.zoom', null);
    layout();
    bind();
    await load();
  }

  boot().catch((e) => {
    console.error(e);
    $('loading').hidden = true;
    const b = $('badge'); b.textContent = String(e.message || e); b.hidden = false;
  });
})();
