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
  const WEATHER_URL = 'data/weather.json';   // written by .github/workflows/weather.yml
  const WEATHER_REFRESH_MS = 10 * 60 * 1000;
  const WEATHER_MAX_AGE_MIN = 60;            // older live weather is not shown
  const LANG_KEY = 'lumekaart.lang';

  // ---------- Text ----------
  const I18N = {
    et: {
      appName: 'Lumekaart',
      docTitle: 'Lumekaart · Lumikatte paksus Eestis',
      docDesc: 'Eesti lumikatte paksuse kaart ilmajaamade andmetel: lumikatte paksus, muutus 24h jooksul ning hetke temperatuur ja ilm.',
      tagline: 'Lumikatte paksus ilmajaamades',
      measured: 'Mõõdetud',
      deepest: 'Kõige paksem',
      average: 'Keskmine',
      change24: 'Muutus 24h jooksul',
      noChangeData: 'võrdlusandmed puuduvad',
      change: '24h',
      loading: 'Laen andmeid…',
      stations: 'Jaamad',
      source: 'Andmed:',
      mapSource: 'Kaardi kontuur: Natural Earth.',
      weatherSource: 'Ilmavaatlused:',
      wind: 'tuul',
      mapTitle: 'Lumikatte paksuse kaart',
      summary: 'Kokkuvõte',
      at: 'kell',
      noSnow: 'lund pole',
      noSnowAnywhere: 'Lund pole',
      nMore: (n) => `+${n}`,
      missing: 'Andmed puuduvad: ',
      measuredAt: 'mõõdetud',
      stale: (d) => `Lumeandmed on ${d} seisuga, uuemaid pole veel avaldatud`,
      asOf: (d) => `${d} seisuga`,
      offline: 'Andmeid ei õnnestunud uuendada, näitan viimati laaditud seisu',
      noData: 'Andmed puuduvad',
      cm: 'cm',
    },
    en: {
      appName: 'Snow Map',
      docTitle: 'Snow Map Estonia · Snow depth across Estonia',
      docDesc: 'Snow depth map of Estonia from weather station data: current snow depth, 24h change, and live temperature and weather.',
      tagline: 'Snow depth at weather stations',
      measured: 'Measured',
      deepest: 'Deepest',
      average: 'Average',
      change24: 'Change in 24h',
      noChangeData: 'no comparison data',
      change: '24h',
      loading: 'Loading data…',
      stations: 'Stations',
      source: 'Data:',
      mapSource: 'Outline: Natural Earth.',
      weatherSource: 'Live weather:',
      wind: 'wind',
      mapTitle: 'Snow depth map',
      summary: 'Summary',
      at: '',
      noSnow: 'no snow',
      noSnowAnywhere: 'No snow',
      nMore: (n) => `+${n}`,
      missing: 'No current data: ',
      measuredAt: 'measured',
      stale: (d) => `Snow data is from ${d}, nothing newer has been published yet`,
      asOf: (d) => `as of ${d}`,
      offline: 'Could not refresh, showing the last loaded data',
      noData: 'No data available',
      cm: 'cm',
    },
  };

  let lang = (() => {
    // An explicit ?lang= in the URL wins, so each language has its own shareable, indexable address
    const q = new URLSearchParams(location.search).get('lang');
    if (q === 'et' || q === 'en') return q;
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
  const deltaArrow = (v) => { const c = deltaClass(v); return c === 'up' ? '\u25B2 ' : c === 'down' ? '\u25BC ' : ''; };
  const deltaClass = (v) => { const r = Math.round(v * 10) / 10; return r > 0 ? 'up' : r < 0 ? 'down' : 'flat'; };
  // A reading counts as outdated when it was measured before yesterday morning (Tallinn date)
  const isStaleDay = (k) => model && k < model.today - STALE_AFTER_DAYS;
  const fmtShortDay = (k) => new Intl.DateTimeFormat(locale(), { timeZone: 'UTC', day: 'numeric', month: lang === 'et' ? 'numeric' : 'short' }).format(new Date(k * DAY));

  // ---------- DOM ----------
  const $ = (id) => document.getElementById(id);
  const wrap = $('map-wrap');
  const svg = d3.select('#map');
  const tip = $('tip');

  // ---------- State ----------
  let geo = null, projection = null, H0 = 0, pxPerKm = 1;
  let model = null;        // processed data
  let surface = null;      // { values, nx, ny, dmax, color, labels }
  let s = 1;               // base -> screen scale
  const zt = d3.zoomIdentity; // fixed view (no zoom)
  let pinned = null;       // { st } of the station whose popup is open
  let activeCode = null;
  let lastFetch = 0;
  let offline = false;
  let signature = '';
  let weather = null;      // { fetched: Date, byName: Map, list: [] }

  // ---------- Live weather (ilmateenistus.ee observations) ----------
  const PHENOMENA_ET = {
    'Clear': 'Selge', 'Few clouds': 'Vähene pilvisus', 'Variable clouds': 'Vahelduv pilvisus',
    'Cloudy with clear spells': 'Pilves selgimistega', 'Overcast': 'Pilves',
    'Light snow shower': 'Nõrk hooglumi', 'Moderate snow shower': 'Mõõdukas hooglumi', 'Heavy snow shower': 'Tugev hooglumi',
    'Light shower': 'Nõrk hoogvihm', 'Moderate shower': 'Mõõdukas hoogvihm', 'Heavy shower': 'Tugev hoogvihm',
    'Light rain': 'Nõrk vihm', 'Moderate rain': 'Mõõdukas vihm', 'Heavy rain': 'Tugev vihm',
    'Glaze': 'Jäide', 'Light sleet': 'Nõrk lörtsisadu', 'Moderate sleet': 'Mõõdukas lörtsisadu',
    'Light snowfall': 'Nõrk lumesadu', 'Moderate snowfall': 'Mõõdukas lumesadu', 'Heavy snowfall': 'Tugev lumesadu',
    'Blowing snow': 'Üldtuisk', 'Drifting snow': 'Pinnatuisk', 'Hail': 'Rahe',
    'Mist': 'Uduvine', 'Fog': 'Udu', 'Thunder': 'Äike', 'Thunderstorm': 'Äikesetorm',
  };
  const phenomenonText = (p) => (!p ? null : lang === 'et' ? PHENOMENA_ET[p] || null : p);

  async function loadWeather() {
    try {
      const r = await fetch(`${WEATHER_URL}?t=${Math.floor(Date.now() / 60000)}`, { cache: 'no-cache' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      const list = (j.stations || []).filter((w) => typeof w.temp === 'number');
      weather = { loadedAt: Date.now(), fetched: new Date(j.fetched), byName: new Map(list.map((w) => [w.name, w])), list };
      drawOverlay();
      if (pinned) showStationTip(pinned.st, true);
    } catch (err) {
      console.warn('Lumekaart: live weather unavailable', err);
    }
  }

  function weatherFor(d) {
    if (!weather || !(Date.now() - weather.fetched < WEATHER_MAX_AGE_MIN * 60000)) return null;
    const w = weather.byName.get(d.name);
    if (w) return w;
    // Fall back to an observation site within 3 km
    let best = null, bd = 3;
    for (const o of weather.list) {
      if (o.lat == null || o.lon == null) continue;
      const km = Math.hypot((o.lon - d.lon) * 111.32 * Math.cos((d.lat * Math.PI) / 180), (o.lat - d.lat) * 110.57);
      if (km < bd) { bd = km; best = o; }
    }
    return best;
  }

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
    renderMissing();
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

  function overlaps(b, boxes) {
    for (const o of boxes) if (b.x0 < o.x1 && b.x1 > o.x0 && b.y0 < o.y1 && b.y1 > o.y0) return true;
    return false;
  }

  function drawOverlay() {
    if (!gOverlay || !model) return;
    gOverlay.selectAll('*').remove();
    const cw = +svg.attr('width'), ch = +svg.attr('height');
    const boxes = [];
    const compact = cw < 420;
    const pillPx = compact ? 11.5 : 12.5;
    const pillFont = `700 ${pillPx}px ${FONT_FAMILY}`;
    const nameFont = `600 12.5px ${FONT_FAMILY}`;
    const showNames = cw >= 600;
    const P = pts().map((p) => { const [sx, sy] = toScreen(p.x, p.y); return { ...p, sx, sy }; })
      .filter((p) => p.sx > -20 && p.sx < cw + 20 && p.sy > -20 && p.sy < ch + 20);

    // Pass 1: value pills on their stations where there is room
    const placed = [];
    const pillBox = (cx, cy, w, h) => ({ x0: cx - w / 2 - 1, x1: cx + w / 2 + 1, y0: cy - h / 2 - 1, y1: cy + h / 2 + 1 });
    const inFrame = (b) => b.x0 >= 1 && b.x1 <= cw - 1 && b.y0 >= 1 && b.y1 <= ch - 1;
    const crowded = [];
    for (const p of P) {
      const label = fmtNum(p.d.value);
      const wx = weatherFor(p.d);
      const melting = !!wx && wx.temp > 0;
      const w = Math.max(compact ? 21 : 24, textW(label, pillFont) + (compact ? 11 : 14) + (melting ? (compact ? 8 : 9) : 0)), h = compact ? 18 : 21;
      p.sx = Math.max(w / 2 + 2, Math.min(cw - w / 2 - 2, p.sx));
      p.sy = Math.max(h / 2 + 2, Math.min(ch - h / 2 - 2, p.sy));
      const box = pillBox(p.sx, p.sy, w, h);
      if (!overlaps(box, boxes)) { boxes.push(box); placed.push({ p, label, w, h, melting, px: p.sx, py: p.sy, box }); }
      else crowded.push({ p, label, w, h, melting });
    }
    // Pass 1b: crowded stations get their pill nudged aside, with a short leader line to the station
    for (const it of crowded) {
      const { p, w, h } = it;
      const dx = w / 2 + 10, dy = h + 6;
      const cands = [];
      for (const k of [1, 1.6, 2.2]) {
        cands.push([0, dy * k], [0, -dy * k], [(dx + w / 2) * k, 0], [-(dx + w / 2) * k, 0], [dx * k, dy * k], [-dx * k, dy * k], [dx * k, -dy * k], [-dx * k, -dy * k]);
      }
      let done = false;
      for (const [ox, oy] of cands) {
        const box = pillBox(p.sx + ox, p.sy + oy, w, h);
        if (!inFrame(box) || overlaps(box, boxes)) continue;
        boxes.push(box);
        placed.push({ ...it, px: p.sx + ox, py: p.sy + oy, box, leader: true });
        done = true;
        break;
      }
      if (!done) { // last resort: keep it on the station, drawn on top
        const box = pillBox(p.sx, p.sy, w, h);
        boxes.push(box);
        placed.push({ ...it, px: p.sx, py: p.sy, box });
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
    for (const l of surface && cw >= 600 ? surface.labels : []) {
      const [sx, sy] = toScreen(l.x, l.y);
      const t = fmtNum(l.v);
      const w = textW(t, `650 11px ${FONT_FAMILY}`);
      const b = { x0: sx - w / 2 - 3, x1: sx + w / 2 + 3, y0: sy - 8, y1: sy + 8 };
      if (b.x0 < 0 || b.x1 > cw || b.y0 < 0 || b.y1 > ch || overlaps(b, boxes)) continue;
      boxes.push(b);
      gl.append('text').attr('class', 'contour-label').attr('x', sx).attr('y', sy).attr('text-anchor', 'middle').attr('dy', '0.35em').text(t);
    }

    // Names layer, then stations (stations on top)
    const gn = gOverlay.append('g');
    for (const n of names) {
      const x = n.anchor === 'start' ? n.b.x0 : n.anchor === 'end' ? n.b.x1 : (n.b.x0 + n.b.x1) / 2;
      gn.append('text').attr('class', 'st-name').attr('x', x).attr('y', (n.b.y0 + n.b.y1) / 2)
        .attr('text-anchor', n.anchor).attr('dy', '0.35em').text(n.it.p.d.name);
    }

    const gs = gOverlay.append('g');
    for (const it of placed.slice().reverse()) {
      const { p } = it;
      const g = gs.append('g').attr('class', 'st' + (p.d.code === activeCode ? ' active' : ''))
        .attr('transform', `translate(${it.px},${it.py})`)
        .attr('tabindex', 0).attr('role', 'button')
        .attr('aria-label', `${p.d.name}: ${fmtNum(p.d.value)} cm`);
      if (it.leader) {
        const lx = p.sx - it.px, ly = p.sy - it.py;
        g.append('line').attr('class', 'st-leader').attr('x1', 0).attr('y1', 0).attr('x2', lx).attr('y2', ly);
        g.append('circle').attr('class', 'st-anchor').attr('cx', lx).attr('cy', ly).attr('r', 2.5);
      }
      g.append('rect').attr('class', 'st-hit').attr('x', -it.w / 2 - 6).attr('y', -it.h / 2 - 6).attr('width', it.w + 12).attr('height', it.h + 12);
      g.append('rect').attr('class', 'st-pill' + (isStaleDay(p.d.day) || p.d.prev ? ' stale' : '')).attr('x', -it.w / 2).attr('y', -it.h / 2)
        .attr('width', it.w).attr('height', it.h).attr('rx', it.h / 2);
      const tv = g.append('text').attr('class', 'st-val' + (isStaleDay(p.d.day) || p.d.prev ? ' stale' : '')).attr('y', 0).attr('dy', '0.35em').style('font-size', `${pillPx}px`);
      tv.append('tspan').text(it.label);
      if (it.melting) tv.append('tspan').attr('class', 'st-melt').attr('dx', 1.5).attr('dy', '-0.2em').text('\u25BC');
      g.on('pointerenter', (ev) => { if (ev.pointerType === 'mouse' && !pinned) showStationTip(p.d, false); })
        .on('pointerleave', (ev) => { if (ev.pointerType === 'mouse' && !pinned) hideTip(); })
        .on('click', (ev) => { ev.stopPropagation(); selectStation(p.d.code); })
        .on('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); selectStation(p.d.code); } });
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
      dl.append(document.createTextNode(`${T('change')}: `), el('span', `delta ${deltaClass(d.delta)}`, `${deltaArrow(d.delta)}${fmtDelta(d.delta)} cm`));
      tip.append(dl);
    }
    // Only when this station alone is behind; if all data is old the header warning already says so
    if ((isStaleDay(d.day) || d.prev) && !isStaleDay(model.newest)) tip.append(el('div', 't-stale', T('asOf', fmtShortDay(d.day))));
    const w = weatherFor(d);
    if (w) {
      const box = el('div', 't-wx');
      const line = el('div', 't-wx-main');
      line.append(el('span', w.temp > 0 ? 't-temp melting' : 't-temp', `${fmtNum(w.temp)} °C`));
      if (w.wind != null) line.append(el('span', 't-wind', `${T('wind')} ${fmtNum(Math.round(w.wind))} m/s`));
      box.append(line);
      const ph = phenomenonText(w.phenomenon);
      if (ph) box.append(el('div', 't-sub', ph));
      tip.append(box);
    }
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

  function hideTip() { tip.hidden = true; tipAnchor = null; }

  function clearSelection() {
    pinned = null; activeCode = null; hideTip();
    drawOverlay();
  }

  function selectStation(code) {
    const d = model.stations.find((x) => x.code === code);
    if (!d) return;
    if (pinned && pinned.st.code === code) { clearSelection(); return; }
    activeCode = code;
    pinned = { st: d };
    drawOverlay();
    showStationTip(d, true);
  }

  function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

  // ---------- Layout ----------
  function applyTransform() {
    gWorld.attr('transform', `scale(${s})`);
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
    applyTransform();
  }

  // ---------- Text, chips, list, legend ----------
  function renderText() {
    document.documentElement.lang = lang;
    document.title = T('docTitle');
    document.querySelector('meta[name="description"]').setAttribute('content', T('docDesc'));
    const canon = document.querySelector('link[rel="canonical"]');
    if (canon) canon.href = lang === 'en' ? canon.href.split('?')[0] + '?lang=en' : canon.href.split('?')[0];
    document.querySelectorAll('[data-i18n]').forEach((e) => { e.textContent = T(e.dataset.i18n); });
    document.querySelectorAll('.lang button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.lang === lang)));
    $('map-title').textContent = T('mapTitle');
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
    else if (isStaleDay(model.newest)) msg = T('stale', fmtShortDay(model.newest));
    if (msg) { badge.innerHTML = warnIcon; badge.append(document.createTextNode(msg)); badge.hidden = false; }
    else badge.hidden = true;
    // The warning already names the date, so the 'Mõõdetud' line would only repeat it
    $('obs').hidden = !!msg && st.length > 0 && isStaleDay(model.newest) && !offline;

    // Chips (tinted like the badge when the snow data is outdated)
    $('chips').classList.toggle('stale', !!st.length && isStaleDay(model.newest));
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
        $('chip-delta-sub').textContent = '';
      } else {
        cd.textContent = '–';
        $('chip-delta-sub').textContent = T('noChangeData');
      }
    } else {
      ['chip-max', 'chip-avg', 'chip-delta'].forEach((id) => { $(id).textContent = '–'; });
      $('chip-max-st').textContent = ''; $('chip-delta-sub').textContent = '';
    }

  }

  function renderMissing() {
    const ms = $('missing');
    if (model.missing.length) { ms.textContent = T('missing') + model.missing.join(', ') + '.'; ms.hidden = false; }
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
      const sp = el('span', null, v === dmax ? `${fmtNum(v)} cm` : fmtNum(v));
      sp.style.left = `${(v / dmax) * 100}%`;
      ticks.append(sp);
    });
  }

  // ---------- Events ----------
  function onMapClick() {
    if (pinned) clearSelection();
  }

  function bind() {
    document.querySelectorAll('.lang button').forEach((b) => b.addEventListener('click', () => {
      lang = b.dataset.lang;
      try { localStorage.setItem(LANG_KEY, lang); } catch (_) {}
      const u = new URL(location.href);
      if (lang === 'en') u.searchParams.set('lang', 'en'); else u.searchParams.delete('lang');
      history.replaceState(null, '', u);
      renderText();
      if (model) { renderMissing(); renderLegend(); drawOverlay(); }
      if (pinned) showStationTip(pinned.st, true);
    }));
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
    setInterval(loadWeather, WEATHER_REFRESH_MS);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastFetch > REFRESH_MS) load();
      if (!weather || Date.now() - weather.loadedAt > WEATHER_REFRESH_MS) loadWeather();
    });
  }

  // ---------- Boot ----------
  async function boot() {
    renderText();
    const g = await fetch('data/estonia.geojson').then((r) => r.json());
    geo = ensureClockwise(g);
    initProjection();
    buildSvg();
    layout();
    bind();
    loadWeather();
    await load();
  }

  boot().catch((e) => {
    console.error(e);
    $('loading').hidden = true;
    const b = $('badge'); b.textContent = String(e.message || e); b.hidden = false;
  });
})();
