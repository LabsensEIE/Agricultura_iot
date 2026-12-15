/* Labsens PUCV dashboard — live connection status + Supabase + Capturas gallery */
(() => {
  'use strict';
  const $ = (s, root=document) => root.querySelector(s);
  const $$ = (s, root=document) => [...root.querySelectorAll(s)];

  // Umbral en minutos para considerar que la Raspberry Pi tiene conexión/reporte reciente
  const RPI_ONLINE_MINUTES = 15;
  // Intervalo de actualización automática desde Supabase (ms)
  const LIVE_POLL_MS = 10000;
  // Umbral en horas sin observar un fruto en cámara fija para estimar cosecha o caída
  const ABSENCE_THRESHOLD_HOURS = 48;

  const state = {
    simulation: false,
    connected: false,
    lastError: '',
    lastDataDate: null,
    client: null,
    table: 'sensor_readings',
    observationsTable: 'plant_observations',
    deviceId: '',
    readings: [],
    filtered: [],
    observations: [],
    filteredObservations: [],
    modalIndex: -1,
    page: 1,
    pageSize: 10,
    charts: {},
    timer: null,
    liveTimer: null,
    thresholds: { temp: 30, hum: 45, vpd: 1.4, rad: 150 },
    current: null,
    tutorialIndex: 0
  };

  const fmt = (n, digits=1) => Number(n).toFixed(digits);
  const now = () => new Date();
  const dateLabel = d => new Intl.DateTimeFormat('es-CL', { day:'2-digit', month:'short', year:'numeric' }).format(d);
  const stamp = d => new Intl.DateTimeFormat('es-CL', { day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit', second:'2-digit' }).format(d);
  const isoDate = d => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));

  let toastTimer;
  function toast(message) {
    const el = $('#toast');
    if (!el) return;
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
  }

  function setDotState(selector, mode) {
    const el = $(selector);
    if (!el) return;
    el.classList.remove('ok', 'warn', 'offline');
    el.classList.add(mode);
  }

  function randomAround(base, spread, min=0) { return Math.max(min, base + (Math.random() - 0.5) * spread); }
  function calcVpd(temp, hum) { const svp = 0.6108 * Math.exp((17.27 * temp) / (temp + 237.3)); return svp * (1 - hum / 100); }

  function makeReading(date, overrides={}) {
    const hour = date.getHours();
    const daylight = Math.max(0, Math.sin((hour - 6) / 12 * Math.PI));
    const temp = overrides.temp ?? randomAround(22.5 + daylight * 4.2, 1.8, 10);
    const hum = overrides.hum ?? Math.min(95, Math.max(35, randomAround(75 - daylight * 8, 7, 20)));
    const vpd = overrides.vpd ?? calcVpd(temp, hum);
    const rad = overrides.rad ?? Math.max(0, Math.round(randomAround(daylight * 650, 100, 0)));
    return { date: new Date(date), temp: Number(temp), hum: Number(hum), vpd: Number(vpd), rad: Number(rad), status: 'normal' };
  }

  function seedReadings() {
    const arr = [];
    const t = now();
    for (let i = 119; i >= 0; i--) {
      arr.push(makeReading(new Date(t.getTime() - i * 60000)));
    }
    return arr;
  }

  function parseObservationDetails(row) {
    let meta = {};
    if (typeof row.notes === 'string' && row.notes.trim().startsWith('{')) {
      try { meta = JSON.parse(row.notes); } catch (_) { meta = {}; }
    }
    const count = Number(row.fruit_count ?? 0);
    const colors = Array.isArray(meta.colors) ? meta.colors.map(c => String(c).trim()).filter(Boolean) : [];
    const sizes = Array.isArray(meta.sizes) ? meta.sizes.map(s => String(s).trim()).filter(Boolean) : [];
    const missing = Array.isArray(meta.missing_fruits) ? meta.missing_fruits : [];

    let colorSummary = meta.color_summary || '';
    if (!colorSummary && colors.length > 0) {
      const uniqueColors = [...new Set(colors.map(c => c.toLowerCase()))];
      if (uniqueColors.length === 1) {
        colorSummary = `Todos del mismo color (${uniqueColors[0]})`;
      } else {
        colorSummary = `Colores: ${uniqueColors.join(', ')}`;
      }
    }

    const sizeSummary = meta.size_summary || (sizes.length > 0
      ? `Tamaños: ${[...new Set(sizes)].join(', ')}`
      : 'Sin desglose de tamaño');

    const prolongedMissing = missing.filter(m => Number(m.hours_absent ?? 0) >= ABSENCE_THRESHOLD_HOURS);
    let absenceSummary = 'Sin frutos ausentes reportados.';
    let hasProlongedAbsence = false;
    if (prolongedMissing.length > 0) {
      hasProlongedAbsence = true;
      absenceSummary = `${prolongedMissing.length} fruto(s) dejaron de verse por ≥ ${ABSENCE_THRESHOLD_HOURS} h en cámara fija: se asume probable cosecha o caída.`;
    } else if (missing.length > 0) {
      absenceSummary = `${missing.length} fruto(s) no visible(s) recientemente; aún bajo el umbral de ${ABSENCE_THRESHOLD_HOURS} h para estimar cosecha o caída.`;
    }

    const plainNote = typeof row.notes === 'string' && !row.notes.trim().startsWith('{') ? row.notes : '';
    const summaryText = meta.summary ||
      `${count} fruto(s) detectado(s).${colorSummary ? ` ${colorSummary}.` : ''}${plainNote ? ` ${plainNote}` : ''}`;

    return {
      count,
      colorSummary: colorSummary || 'Color no registrado',
      sizeSummary,
      absenceSummary,
      hasProlongedAbsence,
      summaryText,
      searchBlob: `${row.image_path || ''} ${summaryText} ${colorSummary} ${sizeSummary} ${absenceSummary}`.toLowerCase()
    };
  }

  function getStatus(r) {
    return r.temp > state.thresholds.temp || r.hum < state.thresholds.hum || r.vpd > state.thresholds.vpd || r.rad < state.thresholds.rad
      ? 'warning' : 'normal';
  }
  function evaluate(r) { r.status = getStatus(r); return r; }
  function setText(id, value) { const el = $('#' + id); if (el) el.textContent = value; }

  function updateClock() {
    $('#todayLabel').textContent = dateLabel(now());
    $('#settingsUpdated').textContent = now().toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit' });
    updateConnectionUI();
  }

  function computeLatestTimestamp() {
    const dates = [];
    if (state.readings.length) {
      const maxR = state.readings.reduce((a, b) => (a.date > b.date ? a : b));
      dates.push(maxR.date);
    }
    if (state.observations.length) {
      const maxO = state.observations.reduce((a, b) => (a.date > b.date ? a : b));
      dates.push(maxO.date);
    }
    if (!dates.length) return null;
    return dates.reduce((a, b) => (a > b ? a : b));
  }

  function updateConnectionUI() {
    const latest = computeLatestTimestamp();
    state.lastDataDate = latest;
    const latestText = latest ? stamp(latest) : '—';

    const supabaseOk = Boolean(state.connected && state.client);
    const diffMin = latest ? (Date.now() - latest.getTime()) / 60000 : Infinity;
    const rpiOnline = supabaseOk && latest !== null && diffMin <= RPI_ONLINE_MINUTES;

    // Pills superiores
    const supPill = $('#supabasePill');
    const rpiPill = $('#rpiPill');
    if (supPill) {
      supPill.classList.toggle('offline', !supabaseOk);
      supPill.classList.remove('warn');
    }
    setText('liveLabel', supabaseOk ? 'SUPABASE CONECTADO' : (state.simulation ? 'SIMULACIÓN ACTIVA' : 'SIN CONEXIÓN SUPABASE'));

    if (rpiPill) {
      rpiPill.classList.toggle('offline', !supabaseOk || (!rpiOnline && !latest));
      rpiPill.classList.toggle('warn', supabaseOk && !rpiOnline && Boolean(latest));
    }
    setText('rpiLabel', rpiOnline ? 'RPi EN LÍNEA' : (!supabaseOk ? 'RPi: SIN ENLACE' : (latest ? 'RPi SIN CONEXIÓN RECIENTE' : 'RPi: SIN DATOS')));

    // Luces / puntos de estado (verde = ok, ámbar = warn, rojo = offline)
    const dotMode = supabaseOk ? (rpiOnline ? 'ok' : 'warn') : (state.simulation ? 'ok' : 'offline');
    const rpiDotMode = rpiOnline ? 'ok' : (supabaseOk && latest ? 'warn' : 'offline');

    setDotState('#sidebarDot', dotMode);
    setDotState('#supabasePillDot', supabaseOk ? 'ok' : 'offline');
    setDotState('#rpiPillDot', rpiDotMode);
    setDotState('#updatedDot', dotMode);
    setDotState('#deviceStatusDot', rpiDotMode);
    setDotState('#modbusDot', dotMode);
    setDotState('#modeDot', dotMode);

    const analyticsPill = $('#analyticsPill');
    if (analyticsPill) {
      analyticsPill.classList.toggle('offline', !supabaseOk);
      analyticsPill.classList.toggle('warn', supabaseOk && !rpiOnline);
      setDotState('#analyticsPill .pulse-dot', rpiDotMode);
    }

    // Sidebar
    setText('sidebarConnection', supabaseOk ? 'Supabase: Conectado' : (state.simulation ? 'Simulación local (no real)' : 'Supabase: No conectado'));
    setText('sidebarRpiStatus', rpiOnline ? 'Raspberry Pi: En línea (con red)' : (!supabaseOk ? 'Raspberry Pi: Sin enlace a Supabase' : (latest ? 'Raspberry Pi: Sin conexión / sin red' : 'Raspberry Pi: Sin datos aún')));
    setText('sidebarLastData', `Último dato: ${latestText}`);
    if ($('#sidebarSignalBar')) {
      $('#sidebarSignalBar').style.width = rpiOnline ? '85%' : (supabaseOk ? '35%' : '0%');
      $('#sidebarSignalBar').style.background = dotMode === 'offline' ? '#d96e63' : (dotMode === 'warn' ? '#d4a05b' : '#6dbd88');
    }
    setText('sidebarLatency', latest ? latest.toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit' }) : '—');

    // Home, Analytics, Historial, Capturas y Configuraciones
    setText('lastUpdated', latestText);
    setText('heroLastData', `Último dato: ${latestText}`);
    setText('homeLastReadingLabel', `Último dato: ${latestText}`);
    setText('chartStatusText', supabaseOk ? (rpiOnline ? 'Lecturas sincronizadas con Supabase' : 'Esperando reporte reciente de Raspberry Pi') : (state.simulation ? 'Simulación local activa' : 'Sin conexión a Supabase'));
    setText('latencyValue', latestText);
    setText('cycleValue', rpiOnline ? 'En línea' : (!supabaseOk ? 'Sin conexión' : (latest ? 'Sin reporte reciente' : 'Sin datos')));
    setText('supabaseStateDetail', supabaseOk ? 'Conectado' : 'No conectado');
    setText('rpiStateDetail', rpiOnline ? 'En línea' : (!supabaseOk ? 'Sin enlace' : (latest ? 'Sin conexión' : 'Sin dato')));
    setText('modbusStatus', supabaseOk ? (rpiOnline ? 'Raspberry Pi reportando a Supabase' : `Sin reporte reciente (último: ${latestText})`) : 'No conectado a Supabase');

    const devLink = $('.device-link');
    if (devLink) {
      devLink.classList.remove('warn', 'offline');
      if (dotMode !== 'ok') devLink.classList.add(dotMode);
    }

    const badge = $('#deviceStatusBadge');
    if (badge) {
      badge.classList.toggle('offline', !supabaseOk || (!rpiOnline && !latest));
      badge.classList.toggle('warn', supabaseOk && !rpiOnline && Boolean(latest));
    }
    setText('deviceStatusText', rpiOnline ? 'En línea' : (!supabaseOk ? 'Sin enlace' : (latest ? 'Desconectada' : 'Sin datos')));

    setText('analyticsPillText', supabaseOk ? (rpiOnline ? 'RPi EN LÍNEA' : 'SIN REPORTE RECIENTE') : 'SIN CONEXIÓN SUPABASE');
    setText('analyticsConnSummary', supabaseOk ? 'Supabase conectado' : 'No conectado');
    setText('analyticsLastSeen', `Último dato: ${latestText}`);
    setText('hourlyModeLabel', supabaseOk ? `Último dato: ${latestText}` : 'No conectado a Supabase');

    setText('historyLastSeen', latestText);
    setText('historySource', supabaseOk ? 'Supabase' : (state.simulation ? 'Simulación local' : 'No conectado a Supabase'));
    setText('capturesSource', supabaseOk ? `Supabase · Último: ${latestText}` : (state.simulation ? 'Simulación local' : 'No conectado a Supabase'));

    setText('infoSupabaseStatus', supabaseOk ? 'Conectado' : 'No conectado');
    setText('infoRpiStatus', rpiOnline ? 'En línea' : (!supabaseOk ? 'Sin enlace' : (latest ? 'Sin conexión / sin red' : 'Sin dato')));
    setText('infoLastData', latestText);
    setText('modeStateText', supabaseOk ? 'Conectado a Supabase' : (state.simulation ? 'Simulación local activa' : 'No conectado a Supabase · Simulación desactivada'));

    // Aviso principal
    const notice = $('#globalConnectionNotice');
    if (notice) {
      notice.classList.remove('error', 'ok');
      if (!supabaseOk && !state.simulation) {
        notice.classList.add('error');
        notice.innerHTML = state.lastError
          ? `No se muestran datos porque no se pudo conectar a Supabase (${esc(state.lastError)}). Revisa la configuración en <b>Configuraciones</b>.`
          : 'No se muestran datos porque la página <b>no está conectada a Supabase</b>. Conéctala en <b>Configuraciones</b> para ver datos de la Raspberry Pi.';
      } else if (state.simulation && !supabaseOk) {
        notice.innerHTML = `Modo simulación local activado (no proviene de la Raspberry Pi ni de Supabase). Último dato simulado: <b>${esc(latestText)}</b>.`;
      } else if (!rpiOnline) {
        notice.innerHTML = `Conectado a Supabase, pero la <b>Raspberry Pi no reporta en línea</b> (posible corte de internet/energía). Último dato obtenido: <b>${esc(latestText)}</b>.`;
      } else {
        notice.classList.add('ok');
        notice.innerHTML = `<b>Supabase conectado</b> · <b>Raspberry Pi en línea</b> · Último dato obtenido: <b>${esc(latestText)}</b>.`;
      }
    }
  }

  function clearVisualData() {
    ['tempValue', 'humValue', 'vpdValue', 'radValue', 'avgTemp', 'avgHum', 'avgVpd', 'analyticsVpd', 'vpdMarkerLabel', 'vpdTempFactor', 'vpdHumFactor'].forEach(id => setText(id, '—'));
    ['tempTrend', 'humTrend', 'vpdTrend', 'radTrend'].forEach(id => setText(id, '—'));
    setText('vpdZoneBadge', '● Sin conexión');
    setText('vpdDescription', 'No se muestran datos porque no estás conectado a Supabase.');
    const marker = $('#vpdMarker');
    if (marker) marker.style.left = '0%';

    Object.keys(state.charts).forEach(id => {
      if (state.charts[id]) {
        state.charts[id].destroy();
        delete state.charts[id];
      }
    });

    setText('alertCount', '00 EVENTOS');
    setText('notificationCount', '0');
    $('#alertsList').innerHTML = `<div class="alert-item"><span class="alert-icon">!</span><div class="alert-copy"><b>No conectado a Supabase</b><small>Sin datos disponibles. Conecta Supabase en Configuraciones.</small></div><span class="alert-time">—</span></div>`;
    $('#hourlyTable').innerHTML = `<tr><td colspan="6" style="text-align:center;padding:24px;color:#98a69b">No hay datos porque no estás conectado a Supabase.</td></tr>`;
    renderHistory();
    renderCaptures();
  }

  function updateKPIs() {
    if (!state.current || (!state.connected && !state.simulation)) {
      clearVisualData();
      updateConnectionUI();
      return;
    }
    const c = state.current;
    setText('tempValue', fmt(c.temp, 1));
    setText('humValue', fmt(c.hum, 1));
    setText('vpdValue', fmt(c.vpd, 2));
    setText('radValue', Math.round(c.rad));
    setText('analyticsVpd', fmt(c.vpd, 2));
    setText('vpdMarkerLabel', fmt(c.vpd, 2));
    setText('vpdTempFactor', `${fmt(c.temp, 1)} °C`);
    setText('vpdHumFactor', `${fmt(c.hum, 1)} %`);

    const marker = $('#vpdMarker');
    if (marker) marker.style.left = `${Math.max(2, Math.min(98, c.vpd / 2.5 * 100))}%`;

    const zone = c.vpd >= 0.8 && c.vpd <= 1.2;
    setText('vpdZoneBadge', zone ? '● Zona objetivo' : c.vpd < 0.8 ? '● VPD bajo' : '● VPD elevado');
    setText('vpdDescription', zone
      ? 'El valor actual está dentro de la banda objetivo referencial para crecimiento vegetativo.'
      : c.vpd < 0.8
        ? 'La demanda evaporativa es baja. Revisa humedad y temperatura.'
        : 'La demanda evaporativa está elevada. Revisa ventilación, temperatura y disponibilidad hídrica.');
    if ($('#vpdZoneBadge')) {
      $('#vpdZoneBadge').style.color = zone ? '#4f8a5c' : '#b87e4b';
      $('#vpdZoneBadge').style.background = zone ? '#edf7eb' : '#fff2e7';
    }

    const alertCount = state.readings.filter(r => r.status === 'warning').length;
    setText('notificationCount', Math.min(alertCount, 9));
    setText('alertCount', `${String(alertCount).padStart(2, '0')} EVENTOS`);
    updateConnectionUI();
  }

  function makeGradient(ctx, color) {
    const g = ctx.createLinearGradient(0, 0, 0, 200);
    g.addColorStop(0, color + '28');
    g.addColorStop(1, color + '00');
    return g;
  }

  function chartDefaults() {
    return {
      responsive: true,
      maintainAspectRatio: false,
      animation: { duration: 300 },
      interaction: { intersect: false, mode: 'index' },
      plugins: {
        legend: { display: false },
        tooltip: { backgroundColor: '#183a2b', padding: 10, titleFont: { family: 'DM Sans' }, bodyFont: { family: 'DM Sans' }, displayColors: true }
      },
      scales: {
        x: { grid: { display: false }, ticks: { color: '#9aa89e', font: { size: 9 }, maxTicksLimit: 7 }, border: { display: false } },
        y: { grid: { color: '#edf2ed' }, ticks: { color: '#9aa89e', font: { size: 9 } }, border: { display: false } }
      }
    };
  }

  function createLineChart(id, datasets, labels, extra={}) {
    const canvas = $('#' + id);
    if (!canvas || !window.Chart) return;
    if (state.charts[id]) state.charts[id].destroy();
    const ctx = canvas.getContext('2d');
    const ds = datasets.map(d => ({ ...d, fill: d.fill ?? true, backgroundColor: d.fill === false ? 'transparent' : makeGradient(ctx, d.borderColor), borderWidth: d.borderWidth || 2, pointRadius: 0, tension: 0.36 }));
    state.charts[id] = new Chart(ctx, { type: 'line', data: { labels, datasets: ds }, options: { ...chartDefaults(), ...extra } });
  }

  function refreshCharts() {
    if (!state.readings.length || (!state.connected && !state.simulation)) return;
    const recent = state.readings.slice(-60);
    const labels = recent.map((r, i) => i % 10 === 0 ? r.date.toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit' }) : '');
    createLineChart('homeChart', [
      { label: 'Temperatura °C', data: recent.map(r => r.temp), borderColor: '#4e8a62' },
      { label: 'Humedad %', data: recent.map(r => r.hum), borderColor: '#7db8ca', fill: false }
    ], labels);

    const analyticsCount = Number($('#analyticsRange')?.value || 24);
    const subset = state.readings.slice(-Math.min(state.readings.length, analyticsCount * 5));
    const alabels = subset.map((r, i) => i % Math.max(1, Math.floor(subset.length / 8)) === 0 ? r.date.toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit' }) : '');
    const norm = key => subset.map(r => key === 'temp' ? r.temp / 45 * 100 : key === 'hum' ? r.hum : key === 'vpd' ? r.vpd / 2.5 * 100 : r.rad / 800 * 100);
    createLineChart('analyticsChart', [
      { label: 'Temperatura normalizada', data: norm('temp'), borderColor: '#4e8a62' },
      { label: 'Humedad', data: norm('hum'), borderColor: '#7db8ca', fill: false },
      { label: 'VPD normalizado', data: norm('vpd'), borderColor: '#9a8ac8', fill: false },
      { label: 'Radiación normalizada', data: norm('rad'), borderColor: '#d9a05c', fill: false }
    ], alabels, {
      scales: {
        x: { grid: { display: false }, ticks: { color: '#9aa89e', font: { size: 9 }, maxTicksLimit: 8 }, border: { display: false } },
        y: { min: 0, max: 100, grid: { color: '#edf2ed' }, ticks: { color: '#9aa89e', font: { size: 9 }, callback: v => v + '%' }, border: { display: false } }
      }
    });

    ['temp', 'hum', 'vpd', 'rad'].forEach(key => {
      const readings = state.readings.slice(-18);
      const colors = { temp: '#4e8a62', hum: '#7db8ca', vpd: '#9a8ac8', rad: '#d9a05c' };
      const canvas = $('#spark' + ({ temp: 'Temp', hum: 'Hum', vpd: 'Vpd', rad: 'Rad' }[key]));
      if (!canvas || !window.Chart) return;
      const id = canvas.id;
      if (state.charts[id]) state.charts[id].destroy();
      state.charts[id] = new Chart(canvas, {
        type: 'line',
        data: { labels: readings.map((_, i) => i), datasets: [{ data: readings.map(r => r[key]), borderColor: colors[key], borderWidth: 1.8, pointRadius: 0, tension: 0.4, fill: true, backgroundColor: makeGradient(canvas.getContext('2d'), colors[key]) }] },
        options: { responsive: true, maintainAspectRatio: false, animation: false, plugins: { legend: { display: false }, tooltip: { enabled: false } }, scales: { x: { display: false }, y: { display: false } } }
      });
    });
  }

  function renderAlerts() {
    if (!state.current || (!state.connected && !state.simulation)) return;
    const c = state.current, items = [];
    if (c.temp > state.thresholds.temp) items.push({ icon: '!', title: 'Temperatura por encima del umbral', desc: `Actual ${fmt(c.temp)} °C · límite ${state.thresholds.temp} °C`, time: 'Último dato', type: 'warning' });
    if (c.hum < state.thresholds.hum) items.push({ icon: '!', title: 'Humedad relativa baja', desc: `Actual ${fmt(c.hum)} % · mínimo ${state.thresholds.hum} %`, time: 'Último dato', type: 'warning' });
    if (c.vpd > state.thresholds.vpd) items.push({ icon: '!', title: 'VPD elevado', desc: `Actual ${fmt(c.vpd, 2)} kPa · límite ${state.thresholds.vpd} kPa`, time: 'Último dato', type: 'warning' });
    if (c.rad < state.thresholds.rad) items.push({ icon: '!', title: 'Radiación bajo el umbral', desc: `Actual ${Math.round(c.rad)} µmol/m²/s · mínimo ${state.thresholds.rad}`, time: 'Último dato', type: 'warning' });
    if (!items.length) items.push({ icon: '✓', title: 'Variables dentro de los umbrales', desc: 'No se detectan condiciones críticas en la última lectura.', time: 'Último dato', type: 'info' });
    $('#alertsList').innerHTML = items.slice(0, 3).map(i => `<div class="alert-item"><span class="alert-icon ${i.type === 'info' ? 'info' : ''}">${i.icon}</span><div class="alert-copy"><b>${esc(i.title)}</b><small>${esc(i.desc)}</small></div><span class="alert-time">${esc(i.time)}</span></div>`).join('');
  }

  function renderHourly() {
    if (!state.readings.length || (!state.connected && !state.simulation)) return;
    const rows = [];
    for (let h = 0; h < 6; h++) {
      const start = now();
      start.setHours(start.getHours() - 5 + h, 0, 0, 0);
      const subset = state.readings.filter(r => r.date.getHours() === start.getHours()).slice(-12);
      const avg = k => subset.length ? subset.reduce((s, r) => s + r[k], 0) / subset.length : 0;
      const r = { temp: avg('temp'), hum: avg('hum'), vpd: avg('vpd'), rad: avg('rad') };
      const warning = r.temp > state.thresholds.temp || r.hum < state.thresholds.hum || r.vpd > state.thresholds.vpd;
      rows.push(`<tr><td>${String(start.getHours()).padStart(2, '0')}:00 – ${String((start.getHours() + 1) % 24).padStart(2, '0')}:00</td><td>${fmt(r.temp)} °C</td><td>${fmt(r.hum)} %</td><td>${fmt(r.vpd, 2)} kPa</td><td>${Math.round(r.rad)} µmol</td><td><span class="state-pill ${warning ? 'warning' : ''}">● ${warning ? 'Revisar' : 'Normal'}</span></td></tr>`);
    }
    $('#hourlyTable').innerHTML = rows.join('');
    const last = state.readings.slice(-60);
    const avg = k => last.reduce((s, r) => s + r[k], 0) / (last.length || 1);
    setText('avgTemp', `${fmt(avg('temp'))} °C`);
    setText('avgHum', `${fmt(avg('hum'))} %`);
    setText('avgVpd', `${fmt(avg('vpd'), 2)} kPa`);
  }

  function renderHistory() {
    if (!state.connected && !state.simulation) {
      state.filtered = [];
      $('#historyTable').innerHTML = `<tr><td colspan="6" style="text-align:center;padding:30px;color:#98a69b">No se muestran registros porque no estás conectado a Supabase.</td></tr>`;
      setText('historyTotal', 0);
      setText('tableInfo', 'No conectado a Supabase · 0 registros');
      if ($('#pagination')) $('#pagination').innerHTML = '';
      return;
    }

    const from = $('#dateFrom')?.value || '', to = $('#dateTo')?.value || '', variable = $('#variableFilter')?.value || 'all', status = $('#statusFilter')?.value || 'all', q = ($('#historySearch')?.value || '').trim().toLowerCase();
    state.filtered = [...state.readings].reverse().filter(r => {
      const matchesDate = (!from || isoDate(r.date) >= from) && (!to || isoDate(r.date) <= to);
      const matchesStatus = status === 'all' || r.status === status;
      const matchesText = !q || stamp(r.date).toLowerCase().includes(q) || r.status.toLowerCase().includes(q);
      return matchesDate && matchesStatus && matchesText;
    });

    const total = state.filtered.length;
    const pages = Math.max(1, Math.ceil(total / state.pageSize));
    state.page = Math.min(state.page, pages);
    const pageRows = state.filtered.slice((state.page - 1) * state.pageSize, state.page * state.pageSize);

    $('#historyTable').innerHTML = pageRows.length
      ? pageRows.map(r => `<tr><td>${esc(stamp(r.date))}</td><td>${variable === 'all' || variable === 'temp' ? fmt(r.temp) + ' °C' : '—'}</td><td>${variable === 'all' || variable === 'hum' ? fmt(r.hum) + ' %' : '—'}</td><td>${variable === 'all' || variable === 'vpd' ? fmt(r.vpd, 2) + ' kPa' : '—'}</td><td>${variable === 'all' || variable === 'rad' ? Math.round(r.rad) + ' µmol' : '—'}</td><td><span class="state-pill ${r.status === 'warning' ? 'warning' : ''}">● ${r.status === 'warning' ? 'Alerta' : 'Normal'}</span></td></tr>`).join('')
      : '<tr><td colspan="6" style="text-align:center;padding:30px;color:#98a69b">No hay registros con estos filtros.</td></tr>';

    setText('historyTotal', total);
    setText('tableInfo', total ? `Mostrando ${(state.page - 1) * state.pageSize + 1}–${Math.min(state.page * state.pageSize, total)} de ${total} registros` : 'Sin registros');
    const p = $('#pagination');
    if (p) {
      p.innerHTML = `<button class="page-btn" data-page="${state.page - 1}" ${state.page === 1 ? 'disabled' : ''}>‹</button>` +
        Array.from({ length: pages }, (_, i) => i + 1).filter(n => n === 1 || n === pages || Math.abs(n - state.page) <= 1).map((n, i, a) => `${i > 0 && n - a[i - 1] > 1 ? '<span style="padding:7px 2px">…</span>' : ''}<button class="page-btn ${n === state.page ? 'active' : ''}" data-page="${n}">${n}</button>`).join('') +
        `<button class="page-btn" data-page="${state.page + 1}" ${state.page === pages ? 'disabled' : ''}>›</button>`;
    }
  }

  function resolveImageSrc(o) {
    const raw = String(o.previewUrl || o.imagePath || '').trim();
    if (/^https?:\/\//i.test(raw)) return raw;
    const cleaned = raw.replace(/^gdrive:/i, '').trim();
    if (/^[a-zA-Z0-9_-]{15,}$/.test(cleaned)) {
      return `https://drive.google.com/thumbnail?id=${cleaned}&sz=w1200`;
    }
    return '';
  }

  function renderCaptures() {
    const grid = $('#capturesGrid');
    if (!grid) return;

    if (!state.connected && !state.simulation) {
      state.filteredObservations = [];
      setText('capturesTotal', 0);
      setText('capturesFruitsTotal', 0);
      setText('capturesInfo', 'No se muestran capturas porque no estás conectado a Supabase.');
      grid.innerHTML = '<div class="capture-empty">No hay datos ni galería disponible porque la página no está conectada a Supabase. Configura la conexión en <b>Configuraciones</b>.</div>';
      return;
    }

    const from = $('#capDateFrom')?.value || '', to = $('#capDateTo')?.value || '', q = ($('#capSearch')?.value || '').trim().toLowerCase(), minFruits = Number($('#capMinFruits')?.value || 0);
    state.filteredObservations = state.observations.filter(o => {
      const okDate = (!from || isoDate(o.date) >= from) && (!to || isoDate(o.date) <= to);
      const okFruits = (Number(o.fruitCount) || 0) >= minFruits;
      const okText = !q || o.details.searchBlob.includes(q) || stamp(o.date).toLowerCase().includes(q);
      return okDate && okFruits && okText;
    });

    setText('capturesTotal', state.filteredObservations.length);
    setText('capturesFruitsTotal', state.filteredObservations.reduce((acc, o) => acc + (Number(o.fruitCount) || 0), 0));
    setText('capturesInfo', state.filteredObservations.length
      ? `Mostrando ${state.filteredObservations.length} de ${state.observations.length} capturas`
      : '0 capturas coinciden con el filtro');

    if (!state.filteredObservations.length) {
      grid.innerHTML = '<div class="capture-empty">No hay capturas que coincidan con los filtros actuales.</div>';
      return;
    }

    grid.innerHTML = state.filteredObservations.map((o, idx) => {
      const imgSrc = resolveImageSrc(o);
      const fileName = String(o.imagePath || 'captura').split('/').pop() || 'captura';
      const thumbHtml = imgSrc
        ? `<img src="${esc(imgSrc)}" alt="${esc(fileName)}" loading="lazy" onerror="this.parentElement.innerHTML='<div class=\\'capture-drive-placeholder\\'><span>☁ Google Drive</span><b>${esc(fileName)}</b><small>${esc(o.imagePath)}</small></div>'">`
        : `<div class="capture-drive-placeholder"><span>☁ Google Drive</span><b>${esc(fileName)}</b><small>${esc(o.imagePath)}</small></div>`;

      const absenceBadge = o.details.hasProlongedAbsence
        ? `<span class="capture-meta-badge alert">Posible cosecha/caída</span>`
        : `<span class="capture-meta-badge">${esc(o.details.colorSummary)}</span>`;

      return `
        <article class="capture-card" data-open-modal="${idx}">
          <div class="capture-thumb">
            ${thumbHtml}
            <div class="capture-overlay-top">
              <span class="capture-fruit-badge">◈ ${Number(o.fruitCount) || 0} frutos</span>
              ${absenceBadge}
            </div>
            <div class="capture-overlay-bottom">${esc(o.details.sizeSummary)}</div>
          </div>
          <div class="capture-body">
            <div class="capture-meta"><span>#${esc(String(o.id || idx + 1))}</span><span>${esc(stamp(o.date))}</span></div>
            <h4 class="capture-title">${esc(fileName)}</h4>
            <p class="capture-notes">${esc(o.details.summaryText)}</p>
            <div class="capture-path" title="${esc(o.imagePath)}">${esc(o.imagePath)}</div>
            <div class="capture-actions">
              <button class="secondary-button" data-copy-path="${esc(o.imagePath)}" type="button">Copiar ruta</button>
              <button class="text-button" data-inspect-cap="${idx}" type="button" style="padding:0">Ver detalle →</button>
            </div>
          </div>
        </article>`;
    }).join('');
  }

  function openCaptureModal(idx) {
    if (idx < 0 || idx >= state.filteredObservations.length) return;
    state.modalIndex = idx;
    const item = state.filteredObservations[idx];
    const imgSrc = resolveImageSrc(item);
    const modal = $('#captureModal');
    if (!modal) return;

    setText('capModalTitle', `Captura #${item.id || idx + 1} · ${item.fruitCount} fruto(s)`);
    setText('capModalDate', `Registrada: ${stamp(item.date)}`);
    const imgEl = $('#capModalImg');
    if (imgEl) {
      imgEl.src = imgSrc || '';
      imgEl.alt = item.details.summaryText;
    }
    setText('capModalCounter', `${idx + 1} / ${state.filteredObservations.length}`);
    setText('capModalSummary', item.details.summaryText);
    setText('capModalColorSize', `${item.details.colorSummary} · ${item.details.sizeSummary}`);
    setText('capModalAbsence', item.details.absenceSummary);
    setText('capModalPath', item.imagePath || 'Sin ruta registrada');

    $('#capModalPrev').disabled = idx === 0;
    $('#capModalNext').disabled = idx === state.filteredObservations.length - 1;

    modal.classList.add('open');
    modal.setAttribute('aria-hidden', 'false');
  }

  function closeCaptureModal() {
    const modal = $('#captureModal');
    if (!modal) return;
    modal.classList.remove('open');
    modal.setAttribute('aria-hidden', 'true');
    state.modalIndex = -1;
  }

  async function loadObservationsFromSupabase() {
    if (!state.connected || !state.client) return;
    try {
      let query = state.client.from(state.observationsTable).select('*').order('captured_at', { ascending: false }).limit(50);
      if (state.deviceId) query = query.eq('device_id', state.deviceId);
      let { data, error } = await query;
      if (error) {
        let fallback = state.client.from(state.observationsTable).select('*').order('id', { ascending: false }).limit(50);
        if (state.deviceId) fallback = fallback.eq('device_id', state.deviceId);
        const res = await fallback;
        if (res.error) throw res.error;
        data = res.data;
      }
      state.observations = (data || []).map(row => {
        const mapped = {
          id: row.id,
          date: new Date(row.captured_at || row.created_at || row.recorded_at || now()),
          fruitCount: Number(row.fruit_count ?? 0),
          imagePath: row.image_path || '',
          notes: row.notes || '',
          previewUrl: row.image_url || row.public_url || ''
        };
        mapped.details = parseObservationDetails(mapped);
        return mapped;
      });
      updateConnectionUI();
      renderCaptures();
    } catch (err) {
      toast(`No se pudieron cargar observaciones: ${err.message || 'revisa tabla/RLS'}`);
    }
  }

  async function fetchLiveSupabaseData(silent = true) {
    if (!state.connected || !state.client) return;
    try {
      let q = state.client.from(state.table).select('*').order('recorded_at', { ascending: false }).limit(120);
      if (state.deviceId) q = q.eq('device_id', state.deviceId);
      let { data, error } = await q;

      if (error) {
        let fallback = state.client.from(state.table).select('*').order('id', { ascending: false }).limit(120);
        if (state.deviceId) fallback = fallback.eq('device_id', state.deviceId);
        const res = await fallback;
        if (res.error) throw res.error;
        data = res.data;
      }

      const mapped = (data || []).map(row => {
        const d = new Date(row.recorded_at || row.created_at || row.timestamp || now());
        const tVal = Number(row.temperature ?? row.temp ?? row.temp_c);
        const hVal = Number(row.humidity ?? row.hum ?? row.humidity_percent);
        if (!Number.isFinite(tVal) || !Number.isFinite(hVal)) return null;
        const vVal = Number(row.vpd ?? calcVpd(tVal, hVal));
        const rVal = Number(row.par ?? row.radiation ?? row.radiation_par ?? row.rad ?? 0);
        return evaluate(makeReading(d, { temp: tVal, hum: hVal, vpd: vVal, rad: rVal }));
      }).filter(Boolean);

      state.readings = mapped.sort((a, b) => a.date - b.date);
      state.current = state.readings.length
        ? { temp: state.readings[state.readings.length - 1].temp, hum: state.readings[state.readings.length - 1].hum, vpd: state.readings[state.readings.length - 1].vpd, rad: state.readings[state.readings.length - 1].rad }
        : null;

      await loadObservationsFromSupabase();
      updateStatuses();
      refreshCharts();
      if (!silent) toast(`Sincronizado · ${state.readings.length} lecturas`);
    } catch (err) {
      if (!silent) toast(`Error al actualizar Supabase: ${err.message || 'revisa red/RLS'}`);
      updateConnectionUI();
    }
  }

  async function requestRemoteCapture() {
    if (!state.connected || !state.client || !state.deviceId) {
      toast('Conecta Supabase y define Device ID en Configuraciones para enviar capture_now.');
      return;
    }
    try {
      const { error } = await state.client.from('device_commands').insert({
        device_id: state.deviceId,
        command_type: 'capture_now',
        payload: { source: 'github_dashboard' },
        status: 'pending'
      });
      if (error) throw error;
      toast('Comando capture_now enviado a la Raspberry Pi.');
      setTimeout(loadObservationsFromSupabase, 2500);
    } catch (err) {
      toast(`Error enviando comando: ${err.message || 'revisa RLS en device_commands'}`);
    }
  }

  function updateStatuses() {
    state.readings.forEach(evaluate);
    updateKPIs();
    renderAlerts();
    renderHourly();
    renderHistory();
    renderCaptures();
  }

  function addReading() {
    if (!state.simulation) return;
    const prev = state.current || { temp: 24, hum: 68, rad: 400 };
    const temp = randomAround(prev.temp, 0.7, 10);
    const hum = Math.min(95, Math.max(30, randomAround(prev.hum, 2, 20)));
    const rad = Math.max(0, Math.round(randomAround(prev.rad, 35, 0)));
    const r = evaluate(makeReading(now(), { temp, hum, vpd: calcVpd(temp, hum), rad }));
    state.readings.push(r);
    if (state.readings.length > 1000) state.readings.shift();
    state.current = { temp: r.temp, hum: r.hum, vpd: r.vpd, rad: r.rad };
    updateStatuses();
    refreshCharts();
  }

  function goPage(name) {
    const valid = ['home', 'analytics', 'capturas', 'tutorial', 'historial', 'configuraciones'];
    if (!valid.includes(name)) name = 'home';
    $$('.page-section').forEach(p => p.classList.toggle('active', p.id === 'page-' + name));
    $$('.nav-link').forEach(a => a.classList.toggle('active', a.dataset.page === name));
    const crumbs = { home: 'Overview', analytics: 'Analytics', capturas: 'Capturas', tutorial: 'Tutorial', historial: 'Historial', configuraciones: 'Configuraciones' };
    setText('pageCrumb', crumbs[name]);
    location.hash = name;
    $('#sidebar').classList.remove('open');
    if (name === 'analytics') setTimeout(refreshCharts, 50);
    if (name === 'historial') renderHistory();
    if (name === 'capturas') {
      renderCaptures();
      if (state.connected) loadObservationsFromSupabase();
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  const tutorials = [
    { title: 'Conexión física y sensores', intro: 'El nodo edge en Raspberry Pi combina sensores ambientales y captura de imágenes con persistencia local.', heading: 'Checklist de hardware y nodo', code: 'AHTx0 (I2C: SDA/SCL)  →  GPIO Raspberry Pi\nSonda PAR (RS485 4800) →  Adaptador USB-RS485 (/dev/ttyUSB0)\nCámara / /tmp/invernadero_ram/inbox → rclone (gdrive:Invernadero_IoT/capturas)', bullets: ['SQLite en modo WAL guarda lecturas locales aunque se corte el Wi-Fi o Supabase.', 'El directorio en RAM (/tmp/invernadero_ram/inbox) agiliza pruebas y evita desgaste temprano de la microSD.', 'Cada ciclo calcula VPD (kPa) a partir de temperatura (°C) y humedad relativa (%).'], goPage: 'home', goLabel: 'Ver resumen en vivo →', tip: 'En Home puedes revisar si Supabase está conectado, si la Raspberry Pi reporta en línea y la hora del último dato.' },
    { title: 'Servicio systemd y operación continua', intro: 'Con systemd, demo_node.py arranca solo al encender la Raspberry Pi y se recupera automáticamente ante fallos.', heading: 'Comandos de control en Raspberry Pi', code: 'sudo systemctl status invernadero-demo.service\nsudo systemctl restart invernadero-demo.service\njournalctl -u invernadero-demo.service -f', bullets: ['No necesitas dejar VS Code abierto ni ejecutar python3 a mano para que siga sincronizando.', 'health_loop reporta CPU, RAM, espacio libre, temperatura del SoC y versión a device_health.', 'commands_loop revisa device_commands de forma periódica para ejecutar órdenes remotas.'], goPage: 'configuraciones', goLabel: 'Ir a Configuraciones →', tip: 'En Configuraciones puedes conectar Supabase y ajustar los umbrales de alerta.' },
    { title: 'Cómo usar Capturas y sus filtros', intro: 'La pestaña Capturas muestra las observaciones guardadas en plant_observations y las rutas subidas a Google Drive.', heading: 'Filtros y visor en Capturas', code: '1. Desde / Hasta: acota observaciones por fecha de captura.\n2. Buscar archivo, color o nota: filtra por color, tamaño, nombre o nota.\n3. Mín. frutos: muestra solo capturas con fruit_count mayor o igual al valor elegido.', bullets: ['Haz clic en cualquier tarjeta para abrir el visor ampliado y navegar con Anterior / Siguiente.', 'Si todos los frutos comparten color, se resume agrupado en vez de repetir por cada fruto.', 'Si un fruto deja de aparecer tras el umbral configurado en cámara fija, se avisa como posible cosecha o caída.'], goPage: 'capturas', goLabel: 'Probar pestaña Capturas →', tip: 'Conecta Supabase para cargar las observaciones reales de plant_observations.' },
    { title: 'Cómo filtrar y exportar en Historial', intro: 'El Historial reúne las mediciones cronológicas y te permite acotarlas antes de descargar un CSV para análisis.', heading: 'Uso rápido de filtros en Historial', code: '- Rango de fechas (Desde / Hasta) para aislar una ventana específica.\n- Variable: muestra u oculta columnas (Temperatura, Humedad, VPD, Radiación PAR).\n- Estado: filtra entre Normal y Alerta según tus umbrales configurados.\n- Exportar CSV: descarga los registros filtrados actuales.', bullets: ['Si no estás conectado a Supabase, no se muestran datos simulados.', 'Al conectar Supabase, el historial toma las lecturas desde tu tabla configurada.'], goPage: 'historial', goLabel: 'Abrir Historial →', tip: 'Usa "Limpiar filtros" para restablecer los filtros activos.' },
    { title: 'Conectar Supabase y publicar en GitHub Pages', intro: 'Conecta tu proyecto de Supabase con clave pública (anon) para mostrar datos reales en tu sitio alojado en GitHub.', heading: 'SQL y parámetros de conexión', code: '-- Tablas principales usadas por el nodo y el dashboard:\n-- sensor_readings, plant_observations, device_health, device_commands\n\n-- En Configuraciones ingresa:\n-- 1. Project URL (https://xxxx.supabase.co)\n-- 2. Anon / Publishable Key\n-- 3. Tablas: sensor_readings y plant_observations', bullets: ['Asegúrate de tener políticas RLS de lectura (SELECT) habilitadas para el rol anon en las tablas consultadas.', 'Despliega index.html, styles.css y app.js en la rama/carpeta configurada de GitHub Pages.'], goPage: 'configuraciones', goLabel: 'Configurar conexión →', tip: 'Recuerda nunca subir claves service_role ni archivos .env al repositorio de GitHub.' }
  ];

  function renderTutorial(index) {
    state.tutorialIndex = index;
    const t = tutorials[index];
    $('#tutorialContent').innerHTML = `<span class="step-count">PASO ${String(index + 1).padStart(2, '0')} / 05</span><h3>${t.title}</h3><p>${t.intro}</p><h4>${t.heading}</h4><pre><code id="tutorialCodeBlock">${esc(t.code)}</code></pre><p class="copy-hint">Guía interactiva · selecciona un paso o prueba la sección directamente en la app.</p><h4>Buenas prácticas</h4><ul>${t.bullets.map(b => `<li style="font-size:10px;color:#7e8e82;line-height:1.7;margin:7px 0">${esc(b)}</li>`).join('')}</ul>${t.tip ? `<div class="tutorial-tip-card"><b>💡 Tip práctico:</b> ${esc(t.tip)}</div>` : ''}<div class="tutorial-actions"><div class="tutorial-nav-group"><button class="secondary-button" id="prevTutorial" ${index === 0 ? 'disabled' : ''}>← Anterior</button><button class="primary-button" id="nextTutorial">${index === 4 ? 'Volver al inicio' : 'Siguiente paso →'}</button></div><div class="tutorial-nav-group"><button class="secondary-button" id="copyTutorialCode" type="button">Copiar bloque</button>${t.goPage ? `<button class="primary-button" id="jumpTutorialSection" type="button">${esc(t.goLabel)}</button>` : ''}</div></div>`;
    $$('.tutorial-step').forEach(b => b.classList.toggle('active', Number(b.dataset.step) === index));
    $('#prevTutorial').addEventListener('click', () => renderTutorial(Math.max(0, index - 1)));
    $('#nextTutorial').addEventListener('click', () => renderTutorial(index === 4 ? 0 : index + 1));
    $('#copyTutorialCode')?.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(t.code); toast('Bloque copiado al portapapeles.'); }
      catch { toast('Selecciona y copia el bloque manualmente.'); }
    });
    $('#jumpTutorialSection')?.addEventListener('click', () => goPage(t.goPage));
  }

  async function runSupabaseConnection(url, key, table, obsTable, devId, silent = false) {
    const msg = $('#supabaseMessage');
    if (!url || !key) {
      if (!silent && msg) {
        msg.textContent = 'Ingresa URL y clave pública.';
        msg.style.color = '#c58954';
        toast('Completa la URL y la clave pública de Supabase.');
      }
      return;
    }
    if (!/^https:\/\/[a-zA-Z0-9.-]+/.test(url)) {
      if (!silent && msg) {
        msg.textContent = 'La URL no parece válida.';
        msg.style.color = '#c58954';
      }
      return;
    }
    if (!window.supabase?.createClient) {
      if (msg) msg.textContent = 'No se pudo cargar el SDK de Supabase.';
      return;
    }
    if (msg) {
      msg.textContent = 'Probando conexión…';
      msg.style.color = '#8a9a8f';
    }
    state.lastError = '';

    try {
      const client = window.supabase.createClient(url, key);
      let q = client.from(table).select('*').order('recorded_at', { ascending: false }).limit(120);
      if (devId) q = q.eq('device_id', devId);
      let { data, error } = await q;

      if (error) {
        let fb = client.from(table).select('*').order('id', { ascending: false }).limit(120);
        if (devId) fb = fb.eq('device_id', devId);
        const fbRes = await fb;
        if (fbRes.error) throw fbRes.error;
        data = fbRes.data;
      }

      state.client = client;
      state.connected = true;
      state.simulation = false;
      if ($('#simulationToggle')) $('#simulationToggle').checked = false;
      state.table = table;
      state.observationsTable = obsTable;
      state.deviceId = devId;

      const mapped = (data || []).map(row => {
        const d = new Date(row.recorded_at || row.created_at || row.timestamp || now());
        const tVal = Number(row.temperature ?? row.temp ?? row.temp_c);
        const hVal = Number(row.humidity ?? row.hum ?? row.humidity_percent);
        if (!Number.isFinite(tVal) || !Number.isFinite(hVal)) return null;
        const vVal = Number(row.vpd ?? calcVpd(tVal, hVal));
        const rVal = Number(row.par ?? row.radiation ?? row.radiation_par ?? row.rad ?? 0);
        return evaluate(makeReading(d, { temp: tVal, hum: hVal, vpd: vVal, rad: rVal }));
      }).filter(Boolean);

      state.readings = mapped.sort((a, b) => a.date - b.date);
      state.current = state.readings.length
        ? { temp: state.readings[state.readings.length - 1].temp, hum: state.readings[state.readings.length - 1].hum, vpd: state.readings[state.readings.length - 1].vpd, rad: state.readings[state.readings.length - 1].rad }
        : null;

      await loadObservationsFromSupabase();

      if ($('#rememberConfig')?.checked) {
        localStorage.setItem('labsensSupabaseConfig', JSON.stringify({ url, key, table, observationsTable: obsTable, deviceId: devId }));
      }
      if (msg) {
        msg.textContent = `Conectado · ${state.readings.length} lecturas reales`;
        msg.style.color = '#4f8a5c';
      }
      if (!silent) toast('Conectado a Supabase.');
      updateStatuses();
      refreshCharts();
    } catch (err) {
      state.connected = false;
      state.client = null;
      state.lastError = err.message || 'error de conexión o permisos';
      if (!state.simulation) {
        state.readings = [];
        state.observations = [];
        state.current = null;
      }
      if (msg) {
        msg.textContent = `No conectado a Supabase: ${state.lastError}`;
        msg.style.color = '#c16e55';
      }
      if (!silent) toast('No se pudo conectar a Supabase.');
      clearVisualData();
      updateConnectionUI();
    }
  }

  async function connectSupabase(e) {
    e.preventDefault();
    const url = $('#supabaseUrl').value.trim();
    const key = $('#supabaseKey').value.trim();
    const table = $('#tableName').value.trim() || 'sensor_readings';
    const obsTable = $('#observationsTableName')?.value.trim() || 'plant_observations';
    const devId = $('#deviceIdInput')?.value.trim() || '';
    await runSupabaseConnection(url, key, table, obsTable, devId, false);
  }

  function exportCSV() {
    const rows = state.filtered.length ? state.filtered : state.readings;
    if (!rows.length) {
      toast('No hay datos reales para exportar.');
      return;
    }
    const header = ['recorded_at', 'temperature_c', 'humidity_percent', 'vpd_kpa', 'radiation_umol_m2_s', 'status'];
    const lines = [header.join(','), ...rows.map(r => [r.date.toISOString(), fmt(r.temp, 2), fmt(r.hum, 2), fmt(r.vpd, 3), Math.round(r.rad), r.status].join(','))];
    const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `labsens-historial-${isoDate(now())}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    toast(`CSV exportado · ${rows.length} registros`);
  }

  function wire() {
    $$('.nav-link').forEach(a => a.addEventListener('click', e => { e.preventDefault(); goPage(a.dataset.page); }));
    $$('[data-go]').forEach(b => b.addEventListener('click', () => goPage(b.dataset.go)));
    $('#mobileMenu').addEventListener('click', () => $('#sidebar').classList.toggle('open'));
    document.addEventListener('click', e => {
      if (window.innerWidth <= 800 && $('#sidebar').classList.contains('open') && !$('#sidebar').contains(e.target) && !$('#mobileMenu').contains(e.target)) {
        $('#sidebar').classList.remove('open');
      }
    });
    $('#notificationBtn').addEventListener('click', () => { goPage('home'); $('#alertsList').scrollIntoView({ behavior: 'smooth', block: 'center' }); });
    $('#analyticsRange').addEventListener('change', refreshCharts);
    $$('.tutorial-step').forEach(b => b.addEventListener('click', () => renderTutorial(Number(b.dataset.step))));

    ['dateFrom', 'dateTo', 'variableFilter', 'statusFilter', 'historySearch'].forEach(id => $('#' + id)?.addEventListener('input', () => { state.page = 1; renderHistory(); }));
    $('#clearFilters').addEventListener('click', () => {
      $('#dateFrom').value = '';
      $('#dateTo').value = '';
      $('#variableFilter').value = 'all';
      $('#statusFilter').value = 'all';
      if ($('#historySearch')) $('#historySearch').value = '';
      state.page = 1;
      renderHistory();
    });
    $('#pagination').addEventListener('click', e => {
      const b = e.target.closest('[data-page]');
      if (!b || b.disabled) return;
      state.page = Number(b.dataset.page);
      renderHistory();
    });

    ['capDateFrom', 'capDateTo', 'capSearch', 'capMinFruits'].forEach(id => $('#' + id)?.addEventListener('input', renderCaptures));
    $('#clearCaptureFilters')?.addEventListener('click', () => {
      if ($('#capDateFrom')) $('#capDateFrom').value = '';
      if ($('#capDateTo')) $('#capDateTo').value = '';
      if ($('#capSearch')) $('#capSearch').value = '';
      if ($('#capMinFruits')) $('#capMinFruits').value = '0';
      renderCaptures();
    });

    $('#refreshCapturas')?.addEventListener('click', () => {
      if (state.connected) loadObservationsFromSupabase();
      else toast('No conectado a Supabase.');
    });
    $('#triggerCaptureCmd')?.addEventListener('click', requestRemoteCapture);

    $('#capturesGrid')?.addEventListener('click', async e => {
      const copyBtn = e.target.closest('[data-copy-path]');
      if (copyBtn) {
        e.stopPropagation();
        try { await navigator.clipboard.writeText(copyBtn.dataset.copyPath); toast('Ruta copiada.'); }
        catch { toast(copyBtn.dataset.copyPath); }
        return;
      }
      const inspectBtn = e.target.closest('[data-inspect-cap]');
      if (inspectBtn) {
        e.stopPropagation();
        openCaptureModal(Number(inspectBtn.dataset.inspectCap));
        return;
      }
      const card = e.target.closest('[data-open-modal]');
      if (card) {
        openCaptureModal(Number(card.dataset.openModal));
      }
    });

    $('#capModalClose')?.addEventListener('click', closeCaptureModal);
    $('#capModalPrev')?.addEventListener('click', () => openCaptureModal(state.modalIndex - 1));
    $('#capModalNext')?.addEventListener('click', () => openCaptureModal(state.modalIndex + 1));
    $('#captureModal')?.addEventListener('click', e => { if (e.target === $('#captureModal')) closeCaptureModal(); });
    document.addEventListener('keydown', e => {
      if (!$('#captureModal')?.classList.contains('open')) return;
      if (e.key === 'Escape') closeCaptureModal();
      if (e.key === 'ArrowLeft') openCaptureModal(state.modalIndex - 1);
      if (e.key === 'ArrowRight') openCaptureModal(state.modalIndex + 1);
    });

    $('#exportCsv').addEventListener('click', exportCSV);
    $('#supabaseForm').addEventListener('submit', connectSupabase);

    $('#simulationToggle').addEventListener('change', e => {
      state.simulation = e.target.checked;
      if (state.simulation) {
        state.readings = seedReadings();
        state.readings.forEach(evaluate);
        state.current = { temp: state.readings[state.readings.length - 1].temp, hum: state.readings[state.readings.length - 1].hum, vpd: state.readings[state.readings.length - 1].vpd, rad: state.readings[state.readings.length - 1].rad };
        toast('Simulación local activada manualmente.');
        updateStatuses();
        refreshCharts();
      } else if (!state.connected) {
        state.readings = [];
        state.observations = [];
        state.current = null;
        clearVisualData();
        updateConnectionUI();
        toast('Simulación desactivada. Sin conexión a Supabase.');
      } else {
        updateStatuses();
      }
    });

    const configPairs = [['tempThreshold', 'tempThresholdLabel', 'temp'], ['humThreshold', 'humThresholdLabel', 'hum'], ['vpdThreshold', 'vpdThresholdLabel', 'vpd'], ['radThreshold', 'radThresholdLabel', 'rad']];
    configPairs.forEach(([input, label, key]) => $('#' + input).addEventListener('input', e => {
      state.thresholds[key] = Number(e.target.value);
      setText(label, e.target.value);
      if (state.connected || state.simulation) updateStatuses();
    }));

    $('#supabaseUrl').addEventListener('input', () => {
      if ($('#supabaseMessage').textContent.startsWith('No conectado')) $('#supabaseMessage').textContent = 'No conectado a Supabase';
    });
    window.addEventListener('hashchange', () => goPage(location.hash.replace('#', '') || 'home'));
  }

  function restoreConfig() {
    try {
      const saved = JSON.parse(localStorage.getItem('labsensSupabaseConfig') || 'null');
      if (saved) {
        $('#supabaseUrl').value = saved.url || '';
        $('#supabaseKey').value = saved.key || '';
        $('#tableName').value = saved.table || 'sensor_readings';
        if ($('#observationsTableName')) $('#observationsTableName').value = saved.observationsTable || 'plant_observations';
        if ($('#deviceIdInput')) $('#deviceIdInput').value = saved.deviceId || '';
        $('#rememberConfig').checked = true;
        if (saved.url && saved.key) {
          runSupabaseConnection(
            saved.url,
            saved.key,
            saved.table || 'sensor_readings',
            saved.observationsTable || 'plant_observations',
            saved.deviceId || '',
            true
          );
        }
      }
    } catch {}
  }

  function init() {
    state.simulation = false;
    if ($('#simulationToggle')) $('#simulationToggle').checked = false;
    state.readings = [];
    state.observations = [];
    state.current = null;

    wire();
    renderTutorial(0);
    clearVisualData();
    updateClock();
    restoreConfig();
    setInterval(updateClock, 30000);
    state.timer = setInterval(addReading, 5000);
    state.liveTimer = setInterval(() => {
      if (state.connected && state.client) {
        fetchLiveSupabaseData(true);
      }
    }, LIVE_POLL_MS);
    if (location.hash && location.hash !== '#home') goPage(location.hash.slice(1));
  }

  document.addEventListener('DOMContentLoaded', init);
})();