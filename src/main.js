/**
 * 気象×戦況マルチエージェント勝敗シミュレーター — アプリケーション配線
 */

import { THEATERS } from './core/theaters.js';
import { defaultParams, PARAM_META, getParam, setParam } from './core/params.js';
import { WEATHER_PRESETS, dewPointFromRh, GROUND_LABEL_JA, weatherCodeJa } from './core/weather.js';
import { cellSpeedKmh } from './core/terrain.js';
import { UAS_POSTURES, ARMOR_POSTURES, decideDoctrine } from './core/agents/doctrine.js';
import { VLM_DEFAULTS, listVlmModels, verifyVision, requestVlmDoctrine } from './core/agents/vlmDoctrine.js';
import { SOURCE_REGISTRY } from './core/osint.js';
import { AuditLog, Orchestrator, STAGES, ROLES } from './core/orchestrator.js';
import { createScene, OVERLAY_MODES } from './viz/scene.js';
import { renderWinGauge, renderIndexBars, renderSweep, renderSensitivity, renderTrialStrip, SIDE_COLOR } from './viz/charts.js';
import { TRACEABILITY, STATUS_JA } from './ui/traceability.js';
import { buildReportHtml, buildResultJson, download } from './ui/report.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
// UI に描画の機会を与えるための譲渡。requestAnimationFrame は非表示タブでは
// 発火しないため、描画の有無に依存しない setTimeout を使う。
const yieldToUi = () => new Promise((r) => setTimeout(r, 0));

/* ================================================================== */
/* アプリ状態                                                          */
/* ================================================================== */

const app = {
  theaterId: THEATERS[0].id,
  raw: null,
  params: defaultParams(),
  weatherMode: 'live',
  isoDateTime: '2023-11-15T06:00',
  presetId: WEATHER_PRESETS[1].id,
  manualState: structuredClone(WEATHER_PRESETS[1].state),
  scenario: { ewLevel: 'medium', trials: 100 },
  doctrineOverride: { uas: '', armor: '' },
  doSensitivity: true,
  useVlm: false,
  vlmSettings: { ...VLM_DEFAULTS },
  vlmResult: null,
  role: 'analyst',
  sweep: null,
  playing: false,
  playTimer: 0,
  busy: false,
};

const audit = new AuditLog();
const orch = new Orchestrator({ audit });
let scene = null;
let sweepWorker = null;

/* ================================================================== */
/* 初期化                                                              */
/* ================================================================== */

async function init() {
  scene = createScene($('#scene'));

  buildTheaterSelect();
  buildWeatherModeUI();
  buildPresetUI();
  buildSliders();
  buildPostureSelects();
  buildParamEditor();
  buildOverlayButtons();
  buildQuickDates();
  wireControls();
  renderTraceability();
  renderSourcesTab();
  renderPipeline();
  renderReviewTab();

  // 直近の利用可能な過去日時を初期値にする
  $('#weather-datetime').value = app.isoDateTime;

  await loadTheater(app.theaterId);
  await run('terrain');
}

/* ================================================================== */
/* シアター                                                            */
/* ================================================================== */

function buildTheaterSelect() {
  const sel = $('#theater-select');
  sel.innerHTML = THEATERS.map((t) => `<option value="${t.id}">${t.name}</option>`).join('');
  sel.value = app.theaterId;
  sel.addEventListener('change', async () => {
    app.theaterId = sel.value;
    await loadTheater(app.theaterId);
    await run('terrain');
  });
}

async function loadTheater(id) {
  $('#scene-status').hidden = false;
  $('#scene-status').textContent = '地形データを読み込み中…';
  const url = `${import.meta.env.BASE_URL}data/theaters/${id}.json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`地形データを読み込めません (${res.status}) — 'npm run bake' を実行してください`);
  app.raw = await res.json();
  audit.append('input', 'user', `対象エリアを ${app.raw.name} に設定`, { id, bakedAt: app.raw.bakedAt });
  renderTheaterInfo();
}

function renderTheaterInfo() {
  const r = app.raw;
  const s = r.stats;
  $('#theater-info').innerHTML = `
    <div><span>範囲</span><b>${r.sizeKm} × ${r.sizeKm} km</b></div>
    <div><span>解像度</span><b>${r.n}×${r.n}（約${Math.round((r.sizeKm * 1000) / (r.n - 1))}m）</b></div>
    <div><span>標高</span><b>${s.elevMin}–${s.elevMax} m</b></div>
    <div><span>比高</span><b>${s.elevMax - s.elevMin} m</b></div>
    <div><span>地形</span><b>${r.profile.terrainType}</b></div>
    <div><span>土壌</span><b>${r.profile.soilClass}</b></div>`;
  $('#theater-note').textContent = r.profile.note;
}

/* ================================================================== */
/* 気象 UI                                                             */
/* ================================================================== */

function buildWeatherModeUI() {
  $$('#weather-mode button').forEach((b) => {
    b.addEventListener('click', () => {
      app.weatherMode = b.dataset.mode;
      $$('#weather-mode button').forEach((x) => x.classList.toggle('is-active', x === b));
      $('#weather-live').hidden = app.weatherMode !== 'live';
      $('#weather-manual').hidden = app.weatherMode !== 'manual';
    });
  });
  $('#weather-datetime').addEventListener('change', (e) => {
    app.isoDateTime = e.target.value;
  });
}

function buildQuickDates() {
  const presets = [
    { label: '晩秋の泥濘期', dt: '2023-11-15T06:00' },
    { label: '厳冬期', dt: '2024-01-10T06:00' },
    { label: '融解期', dt: '2024-03-08T09:00' },
    { label: '盛夏', dt: '2023-07-22T12:00' },
    { label: '初冬の初雪', dt: '2023-12-01T06:00' },
  ];
  const host = $('#quick-dates');
  host.innerHTML = '';
  for (const p of presets) {
    const b = document.createElement('button');
    b.textContent = p.label;
    b.title = p.dt + ' UTC';
    b.addEventListener('click', () => {
      app.isoDateTime = p.dt;
      $('#weather-datetime').value = p.dt;
      run('weather');
    });
    host.appendChild(b);
  }
  const now = document.createElement('button');
  now.textContent = '直近';
  now.addEventListener('click', () => {
    const d = new Date(Date.now() - 4 * 3600_000);
    d.setUTCMinutes(0, 0, 0);
    const v = d.toISOString().slice(0, 16);
    app.isoDateTime = v;
    $('#weather-datetime').value = v;
    run('weather');
  });
  host.appendChild(now);
}

function buildPresetUI() {
  const sel = $('#weather-preset');
  sel.innerHTML = WEATHER_PRESETS.map((p) => `<option value="${p.id}">${p.name}</option>`).join('');
  sel.value = app.presetId;
  const apply = () => {
    const p = WEATHER_PRESETS.find((x) => x.id === sel.value);
    app.presetId = p.id;
    app.manualState = structuredClone(p.state);
    $('#preset-hint').textContent = p.hint;
    syncSliders();
  };
  sel.addEventListener('change', () => {
    apply();
    run('weather');
  });
  apply();
}

const SLIDER_DEFS = [
  { key: 'visibilityM', label: '視程', min: 50, max: 30000, step: 50, fmt: (v) => (v >= 1000 ? `${(v / 1000).toFixed(1)} km` : `${v.toFixed(0)} m`), log: true },
  { key: 'temperatureC', label: '気温', min: -28, max: 38, step: 0.5, fmt: (v) => `${v.toFixed(1)} ℃` },
  { key: 'windMs', label: '平均風速', min: 0, max: 26, step: 0.5, fmt: (v) => `${v.toFixed(1)} m/s` },
  { key: 'gustMs', label: '突風', min: 0, max: 36, step: 0.5, fmt: (v) => `${v.toFixed(1)} m/s` },
  { key: 'precipMmH', label: '降水強度', min: 0, max: 12, step: 0.1, fmt: (v) => `${v.toFixed(1)} mm/h` },
  { key: 'humidityPct', label: '相対湿度', min: 10, max: 100, step: 1, fmt: (v) => `${v.toFixed(0)} %` },
  { key: 'cloudCoverPct', label: '雲量', min: 0, max: 100, step: 5, fmt: (v) => `${v.toFixed(0)} %` },
  { key: 'snowDepthM', label: '積雪深', min: 0, max: 0.9, step: 0.01, fmt: (v) => `${(v * 100).toFixed(0)} cm` },
  { key: 'soilMoisture', label: '土壌体積含水率', min: 0.05, max: 0.6, step: 0.005, fmt: (v) => `${v.toFixed(3)} m³/m³` },
];

function buildSliders() {
  const host = $('#weather-sliders');
  host.innerHTML = '';
  for (const d of SLIDER_DEFS) {
    const row = document.createElement('div');
    row.className = 'slider-row';
    row.innerHTML = `<label for="sl-${d.key}"><span>${d.label}</span><b id="slv-${d.key}"></b></label>`;
    const input = document.createElement('input');
    input.type = 'range';
    input.id = `sl-${d.key}`;
    if (d.log) {
      input.min = 0;
      input.max = 1000;
      input.step = 1;
    } else {
      input.min = d.min;
      input.max = d.max;
      input.step = d.step;
    }
    input.addEventListener('input', () => {
      const v = d.log ? fromLog(Number(input.value), d.min, d.max) : Number(input.value);
      app.manualState[d.key] = v;
      if (d.key === 'temperatureC') app.manualState.soilTempC = v;
      if (d.key === 'windMs' && app.manualState.gustMs < v) {
        app.manualState.gustMs = v * 1.4;
        syncSliders();
      }
      app.manualState.dewPointC = dewPointFromRh(app.manualState.temperatureC, app.manualState.humidityPct);
      $(`#slv-${d.key}`).textContent = d.fmt(v);
    });
    input.addEventListener('change', () => run('weather'));
    row.appendChild(input);
    host.appendChild(row);
  }
  syncSliders();
}

const toLog = (v, min, max) => (Math.log(Math.max(min, v) / min) / Math.log(max / min)) * 1000;
const fromLog = (t, min, max) => min * Math.pow(max / min, t / 1000);

function syncSliders() {
  for (const d of SLIDER_DEFS) {
    const input = $(`#sl-${d.key}`);
    if (!input) continue;
    const v = app.manualState[d.key] ?? 0;
    input.value = d.log ? toLog(v, d.min, d.max) : v;
    $(`#slv-${d.key}`).textContent = d.fmt(v);
  }
}

function renderWeatherReadout() {
  const w = orch.state.weather;
  const g = orch.state.ground;
  const meta = orch.state.weatherMeta;
  if (!w) return;
  $('#weather-readout').innerHTML = `
    <div><span>気温</span><b>${w.temperatureC.toFixed(1)} ℃</b></div>
    <div><span>視程</span><b>${(w.visibilityM / 1000).toFixed(2)} km</b></div>
    <div><span>風/突風</span><b>${w.windMs.toFixed(1)}/${w.gustMs.toFixed(1)} m/s</b></div>
    <div><span>降水</span><b>${w.precipMmH.toFixed(2)} mm/h</b></div>
    <div><span>湿度</span><b>${w.humidityPct.toFixed(0)} %</b></div>
    <div><span>積雪</span><b>${(w.snowDepthM * 100).toFixed(0)} cm</b></div>
    <div><span>土壌水分</span><b>${w.soilMoisture.toFixed(3)}</b></div>
    <div><span>天気</span><b>${weatherCodeJa(w.weatherCode)}</b></div>
    <div class="full"><span>地表状態</span><b>${GROUND_LABEL_JA[g.label]}（泥濘${(g.mudIndex * 100).toFixed(0)}/積雪${(g.snowIndex * 100).toFixed(0)}/凍結${(g.freezeIndex * 100).toFixed(0)}）</b></div>
    <div class="full"><span>出典</span><b style="font-size:10px">${meta?.endpoint ?? '—'}</b></div>
    <div class="full"><span>視程の由来</span><b style="font-size:10px">${w.visibilitySource === 'observed' ? 'モデル解析値（実測相当）' : '相対湿度・降水からの導出値'}</b></div>`;
}

/* ================================================================== */
/* 方針・パラメータ                                                    */
/* ================================================================== */

function buildPostureSelects() {
  const u = $('#uas-posture');
  for (const p of Object.values(UAS_POSTURES)) u.appendChild(new Option(p.name, p.id));
  const a = $('#armor-posture');
  for (const p of Object.values(ARMOR_POSTURES)) a.appendChild(new Option(p.name, p.id));
  u.addEventListener('change', () => {
    app.doctrineOverride.uas = u.value;
    run('doctrine');
  });
  a.addEventListener('change', () => {
    app.doctrineOverride.armor = a.value;
    run('doctrine');
  });
}

function buildParamEditor() {
  const host = $('#param-editor');
  host.innerHTML = '';
  for (const grp of PARAM_META) {
    const h = document.createElement('h4');
    h.textContent = grp.group;
    h.style.cssText = 'font-size:11px;color:var(--fg-2);margin:10px 0 5px';
    host.appendChild(h);
    for (const item of grp.items) {
      const row = document.createElement('div');
      row.className = 'slider-row';
      const v = getParam(app.params, item.path);
      row.innerHTML = `<label title="${item.why.replace(/"/g, '&quot;')}"><span>${item.label}</span><b id="pv-${cssId(item.path)}">${fmtParam(v, item.unit)}</b></label>`;
      const input = document.createElement('input');
      input.type = 'range';
      input.min = item.min;
      input.max = item.max;
      input.step = item.step;
      input.value = v;
      input.title = item.why;
      input.addEventListener('input', () => {
        $(`#pv-${cssId(item.path)}`).textContent = fmtParam(Number(input.value), item.unit);
      });
      input.addEventListener('change', () => {
        const nv = Number(input.value);
        app.params = setParam(app.params, item.path, nv);
        audit.append('param', ROLES[app.role].name, `パラメータ変更: ${item.label} = ${nv}${item.unit}`, { path: item.path, from: v, to: nv, why: item.why });
        run('index');
      });
      row.appendChild(input);
      const why = document.createElement('p');
      why.className = 'note';
      why.textContent = item.why;
      row.appendChild(why);
      host.appendChild(row);
    }
  }
}

const cssId = (p) => p.replace(/\./g, '-');
const fmtParam = (v, unit) => `${Number(v).toString()}${unit ? ` ${unit}` : ''}`;

/* ================================================================== */
/* 3D オーバーレイ                                                     */
/* ================================================================== */

function buildOverlayButtons() {
  const host = $('#overlay-buttons');
  host.innerHTML = '';
  for (const m of Object.values(OVERLAY_MODES)) {
    const b = document.createElement('button');
    b.className = 'hud-btn' + (m.id === 'landcover' ? ' is-active' : '');
    b.textContent = m.name;
    b.title = m.hint;
    b.dataset.mode = m.id;
    b.addEventListener('click', () => {
      scene.setOverlay(m.id);
      $$('#overlay-buttons .hud-btn').forEach((x) => x.classList.toggle('is-active', x === b));
      renderOverlayLegend();
    });
    host.appendChild(b);
  }
}

function renderOverlayLegend() {
  const m = OVERLAY_MODES[scene.overlay];
  const host = $('#overlay-legend');
  let body = '';
  if (scene.overlay === 'landcover') {
    body = `<div class="lg-items">
      <span><i style="background:#4e6048"></i>低地</span>
      <span><i style="background:#bab08e"></i>高地</span>
      <span><i style="background:#2e5836"></i>森林</span>
      <span><i style="background:#7e7a76"></i>市街</span>
      <span><i style="background:#264a74"></i>水域</span>
      <span><i style="background:#f8e4b0"></i>道路</span></div>`;
  } else if (scene.overlay === 'trafficability') {
    const g = orch.state.ground;
    body = `<div class="lg-scale"><i style="background:#80222c"></i><i style="background:#b06028"></i><i style="background:#baa83e"></i><i style="background:#60a860"></i><i style="background:#4ac8a8"></i></div>
      <div class="lg-ends"><span>不通 / 極低速</span><span>30 km/h</span></div>
      <div style="margin-top:3px">現在の地表状態: <b>${g ? GROUND_LABEL_JA[g.label] : '—'}</b> — 地表状態を変えると同じ地形の通行性が変わります</div>`;
  } else if (scene.overlay === 'concealment') {
    body = `<div class="lg-scale"><i style="background:#2e3a48"></i><i style="background:#3a5c60"></i><i style="background:#428c60"></i><i style="background:#78d68a"></i></div>
      <div class="lg-ends"><span>露出（遮蔽なし）</span><span>遮蔽良好</span></div>`;
  } else {
    body = `<div class="lg-scale"><i style="background:#280a50"></i><i style="background:#961e5a"></i><i style="background:#e66428"></i><i style="background:#ffeb8c"></i></div>
      <div class="lg-ends"><span>低</span><span>高（全試行の集積）</span></div>`;
  }
  host.innerHTML = `<div class="lg-title">${m.name}</div><div>${m.hint}</div>${body}`;
}

/* ================================================================== */
/* 実行                                                                */
/* ================================================================== */

function currentInput() {
  return {
    raw: app.raw,
    params: app.params,
    weatherInput:
      app.weatherMode === 'live'
        ? { mode: 'live', isoDateTime: app.isoDateTime, state: app.manualState }
        : { mode: 'manual', state: app.manualState },
    fallbackState: app.manualState,
    scenario: app.scenario,
    doctrineOverride: app.doctrineOverride,
    skipSensitivity: !app.doSensitivity,
    onStage: (id) => {
      markStageRunning(id);
    },
  };
}

async function run(from = 'terrain') {
  if (app.busy) return;
  if (!ROLES[app.role].can.run && from !== 'terrain') {
    banner('warn', `役割「${ROLES[app.role].name}」にはシミュレーション実行の権限がありません。`);
    return;
  }
  if (!app.raw) return;

  app.busy = true;
  setBusy(true);
  stopPlayback();
  banner(null);

  const needScene = from === 'terrain';
  const input = currentInput();

  try {
    input.onStage = async (id) => {
      markStageRunning(id);
      // 地形段階が終わった時点で 3D を先に立ち上げ、残りの段階を待たずに見せる
      if (needScene && id === 'weather' && orch.state.terrain) {
        scene.setTheater(app.raw, orch.state.terrain);
        $('#scene-status').hidden = true;
        renderOverlayLegend();
        renderPipeline();
      }
      // 方針決定の直前でローカル VLM に問い合わせる。この時点で気象・影響評価・
      // OSINT は確定しており、3D ビューも描画済みなので画像を添付できる。
      if (id === 'doctrine' && app.useVlm) {
        input.doctrineFromAgent = await callVlmDoctrine();
      }
      await yieldToUi();
    };

    await orch.run(input, from);
    afterRun();
  } catch (e) {
    console.error(e);
    banner('err', `実行エラー: ${e.message}`);
    renderPipeline();
  } finally {
    app.busy = false;
    setBusy(false);
  }
}

function setBusy(b) {
  $('#run-btn').disabled = b;
  $('#run-btn').textContent = b ? '実行中…' : 'シミュレーション実行';
}

function afterRun() {
  const S = orch.state;
  scene.setTrafficFn(makeTrafficFn());
  scene.setRoutes(S.ctx?.routes);
  if (S.mc?.heat) scene.setHeat(S.mc.heat);
  renderOverlayLegend();

  // VLM が有効な場合は経路 45% 地点にドローン FPV マーカーを表示する。
  // 俯瞰ビュー上でドローンがどこを飛んでいるかを示す視野錐台ビジュアライザーも同時に更新。
  if (app.useVlm && S.ctx?.routes) {
    const altM = S.weather?.visibilityM < 2000 ? 50 : 80;
    scene.autoFpv(S.ctx.routes, 0.45, altM);
  } else {
    scene.hideFpv();
  }

  renderWeatherReadout();
  renderWinGauge($('#win-gauge'), S.mc);
  renderTrialStrip($('#trial-strip'), S.mc);
  renderIndexBars($('#index-bars'), S.mi);
  renderVlmPanel();
  renderDoctrinePanel();
  renderScenarios();
  renderEvidenceFactors();
  renderSensitivity($('#sensitivity'), S.sensitivity);
  renderGroundReasons();
  renderIndexNotes();
  renderActionLog();
  renderOsint();
  renderPipeline();
  renderValidity();
  renderAudit();
  renderReviewTab();
  renderFooterSources();
  setupPlayback();

  // 自動決定された方針をセレクトに反映（上書き指定がない場合）
  if (!app.doctrineOverride.uas) $('#uas-posture').value = '';
  if (!app.doctrineOverride.armor) $('#armor-posture').value = '';
}

/* ================================================================== */
/* ローカル VLM 方針エージェント                                        */
/* ================================================================== */

/**
 * 方針決定をローカル VLM に委ねる。
 * 到達できない・読み取れないときは null を返し、orchestrator はルールベースの
 * 判断にそのまま進む。方針を推測で補完することはしない。
 */
async function callVlmDoctrine() {
  const S = orch.state;
  setVlmStatus('busy', `${app.vlmSettings.model} に問い合わせ中…（俯瞰 + ドローンFPV画像 + 気象・地形サマリー）`);

  const fallback = decideDoctrine(S.mi, S.ground, S.tStats, S.weather);
  const routes = S.ctx?.routes
    ? { roadKm: S.ctx.routes.road.totalKm, crossKm: S.ctx.routes.cross.totalKm }
    : { roadKm: 0, crossKm: 0 };

  // --- 画像1: 俯瞰3Dビュー ---
  let imageDataUrl = null;
  try {
    imageDataUrl = scene.captureDataUrl(768, 'image/png');
  } catch {
    /* 画像なしでも続行する（その事実は結果に残る） */
  }

  // --- 画像2: 無人機の一人称視点（FPV）---
  // 機動経路の 45% 地点の上空から、機甲部隊の進行方向を見た映像を描画する。
  // 低視程時に高度を下げるのは、雲底・霧の下に潜って可視性を確保するという
  // 実際の低空運用の振る舞いに合わせるため。
  // 気象視程は霧としてこの画像に反映されるので、モデルは「数値としての視程」と
  // 「画像として見える視程」の両方を同じ条件として受け取る。
  let fpvDataUrl = null;
  let fpvMeta = null;
  try {
    const route = S.ctx?.routes?.road ?? S.ctx?.routes?.cross;
    if (!route) throw new Error('機動経路が未算出');

    const FPV_PROGRESS = 0.45;
    const altM = S.weather?.visibilityM < 2000 ? 50 : 80;
    const last = route.path.length - 1;
    const k = Math.max(0, Math.min(last, Math.round(FPV_PROGRESS * last)));
    const kLook = Math.min(last, k + Math.max(3, Math.round(last * 0.12)));

    fpvDataUrl = scene.renderFpv({
      fromIdx: route.path[k],
      lookIdx: route.path[kLook],
      altM,
      visibilityM: S.weather?.visibilityM ?? null,
    });

    // 方位はグリッド座標系から求める（+y が北、+x が東）
    const n = S.terrain.n;
    const dx = (route.path[kLook] % n) - (route.path[k] % n);
    const dy = Math.floor(route.path[kLook] / n) - Math.floor(route.path[k] / n);
    const azimuthDeg = dx === 0 && dy === 0 ? 0 : (Math.round((Math.atan2(dx, dy) * 180) / Math.PI) + 360) % 360;
    fpvMeta = { altM, azimuthDeg, progressPct: FPV_PROGRESS * 100, visibilityM: S.weather?.visibilityM ?? null };
  } catch (err) {
    // FPV が撮れなくても俯瞰画像だけで続行する。撮れなかった事実は残す。
    audit.append('error', 'FPV描画', `FPV 画像を生成できませんでした（${err.message}）。俯瞰画像のみで継続します。`, null);
    fpvDataUrl = null;
    fpvMeta = null;
  }

  const result = await requestVlmDoctrine({
    settings: app.vlmSettings,
    imageDataUrl,
    fpvDataUrl,
    fpvMeta,
    fallbackDoctrine: fallback,
    context: {
      overlay: OVERLAY_MODES[scene.overlay]?.name ?? '地表被覆',
      theater: { name: app.raw.name, sizeKm: app.raw.sizeKm, terrainType: app.raw.profile.terrainType },
      terrain: S.tStats,
      weather: S.weather,
      ground: S.ground,
      militaryIndex: S.mi,
      force: {
        strikeCount: app.params.drone.force.strikeCount,
        reconCount: app.params.drone.force.reconCount,
        vehicleCount: app.params.tank.force.vehicleCount,
        abortLossRatio: app.params.tank.force.abortLossRatio,
      },
      routes,
      sim: { maxTicks: app.params.sim.maxTicks, tickMinutes: app.params.sim.tickMinutes },
      postures: {
        uas: Object.values(UAS_POSTURES),
        armor: Object.values(ARMOR_POSTURES),
      },
    },
  });

  app.vlmResult = result;

  if (result.status === 'unreachable') {
    setVlmStatus('err', result.message);
    audit.append('error', 'ローカルVLM', `VLM に到達できずルールベースへ: ${result.message}`, null);
    return null;
  }

  const imgNote = [
    result.imageAttached ? '俯瞰画像あり' : '俯瞰画像なし',
    result.fpvAttached ? `FPV画像あり（高度${result.fpvMeta?.altM ?? '?'}m）` : 'FPV画像なし',
  ].join('・');
  const kind = result.status === 'ok' ? 'ok' : 'off';
  setVlmStatus(kind, `${result.message}（${result.model} / 推論 ${(result.inferenceMs / 1000).toFixed(1)} 秒 / ${imgNote}）`);
  audit.append(
    'output',
    'ローカルVLM方針エージェント',
    `VLM 応答を ${result.status} として解釈（無人機=${result.interpretation.uas?.id ?? '読取不能'} / 機甲=${result.interpretation.armor?.id ?? '読取不能'}）`,
    {
      model: result.model,
      inferenceMs: result.inferenceMs,
      imageAttached: result.imageAttached,
      fpvAttached: result.fpvAttached,
      fpvMeta: result.fpvMeta,
      overlay: OVERLAY_MODES[scene.overlay]?.name,
      matched: result.interpretation.matched,
      evalCounts: result.evalCounts,
      rawReply: result.raw,
      note: '推論に要した実時間はシミュレーション時間には加算されていません。',
    }
  );

  // unparsed のときは方針を作らずルールベースへ戻す
  return result.status === 'unparsed' ? null : result.doctrine;
}

/**
 * Ollama への接続と、指定モデルのビジョン対応を確認する。
 * ビジョン非対応のモデルを黙って通さないのが要点（画像を無視して答えられてしまう）。
 */
async function checkVlmConnection() {
  setVlmStatus('busy', 'ローカル VLM（Ollama）を確認中…');
  const tags = await listVlmModels(app.vlmSettings.baseUrl);

  if (!tags.available) {
    setVlmStatus(
      'err',
      `Ollama に接続できません（${tags.reason}）。"ollama serve" を起動し、視覚対応モデルを "ollama pull" してください。接続できるまではルールベース判断で動作します。`
    );
    return false;
  }

  $('#vlm-model-list').innerHTML = tags.models.map((m) => `<option value="${m.name}">${m.sizeGB.toFixed(1)} GB</option>`).join('');

  if (!tags.models.length) {
    setVlmStatus('off', 'Ollama は起動していますが、モデルが1つもありません。"ollama pull <視覚対応モデル>" を実行してください。');
    return false;
  }
  if (!tags.models.some((m) => m.name === app.vlmSettings.model)) {
    setVlmStatus(
      'off',
      `モデル「${app.vlmSettings.model}」が見つかりません。利用可能: ${tags.models.map((m) => m.name).join(', ')}`
    );
    return false;
  }

  const vision = await verifyVision(app.vlmSettings.model, app.vlmSettings.baseUrl);
  if (!vision.ok) {
    setVlmStatus('err', vision.reason);
    audit.append('error', 'ローカルVLM', `ビジョン対応の確認に失敗: ${vision.reason}`, null);
    return false;
  }

  setVlmStatus('ok', `${app.vlmSettings.model} 使用可能（capabilities: ${vision.capabilities.join(', ')}）。次回の実行から方針判断に使用します。`);
  audit.append('input', 'ローカルVLM', `モデル ${app.vlmSettings.model} のビジョン対応を確認`, { capabilities: vision.capabilities });
  if (orch.state.mi) run('doctrine');
  return true;
}

function setVlmStatus(kind, msg) {
  const el = $('#vlm-status');
  el.className = `vlm-status ${kind}`;
  el.textContent = msg;
}

/** VLM の生の返答と、そこから何を読み取ったかを並べて見せる */
function renderVlmPanel() {
  const host = $('#vlm-panel');
  const r = app.vlmResult;
  if (!app.useVlm || !r || r.status === 'unreachable') {
    host.innerHTML = '';
    return;
  }
  const badge =
    r.status === 'ok'
      ? '<span class="vlm-badge">読取成功</span>'
      : r.status === 'partial'
        ? '<span class="vlm-badge warn">一部のみ読取</span>'
        : '<span class="vlm-badge warn">unparsed</span>';

  host.innerHTML = `<div class="vlm-card">
    <h4><span class="vlm-badge">ローカルVLM</span>${badge}
      <span class="vlm-meta">${escapeHtml(r.model)} ／ 推論 ${(r.inferenceMs / 1000).toFixed(1)} 秒${r.evalCounts?.responseTokens ? ` ／ 出力 ${r.evalCounts.responseTokens} tok` : ''}</span></h4>
    <div class="vlm-verdict">
      ${escapeHtml(r.message)}<br>
      読み取り: 無人機部隊 = <b>${r.interpretation.uas ? escapeHtml(r.interpretation.uas.name) : '読み取れず'}</b>、
      機甲部隊 = <b>${r.interpretation.armor ? escapeHtml(r.interpretation.armor.name) : '読み取れず'}</b>
      ${r.imageAttached ? '' : '<br><b style="color:var(--warn)">画像を添付できませんでした</b>'}
    </div>
    <div class="vlm-raw-head">モデルの生の返答（出力スキーマは強制していません）</div>
    <div class="vlm-raw">${escapeHtml(r.raw || '（空の返答）')}</div>
  </div>`;
}

/* ================================================================== */
/* 作戦方針パネル                                                      */
/* ================================================================== */

/**
 * 両エージェントが選んだ作戦方針と、その理由を最上部に置く。
 * 勝率という結果より先に「どういう判断が結果を作ったか」を見せるための配置。
 */
function renderDoctrinePanel() {
  const host = $('#doctrine-panel');
  const d = orch.state.doctrine;
  if (!d) {
    host.innerHTML = '';
    return;
  }
  const srcJa = {
    'rule-based': 'ルールベース判断',
    manual: 'ユーザーによる手動指定',
    vlm: 'ローカル VLM の判断',
  };
  const row = (side, color, label, x) => `
    <div class="dc-row" style="border-left-color:${color}">
      <div class="dc-head"><span class="dc-side">${label}</span>
        <b>${escapeHtml(x.posture.name)}</b>
        <span class="dc-src">${srcJa[x.source] ?? x.source}</span></div>
      <div class="dc-desc">${escapeHtml(x.posture.desc)}</div>
      <div class="dc-why">${escapeHtml(x.reason)}</div>
    </div>`;
  host.innerHTML = `<div class="dc-card">
    <h4>作戦方針の決定 <small>F-13 — 気象・地形・影響評価の3系統を統合</small></h4>
    ${row('uas', SIDE_COLOR.uas, '無人機部隊', d.uas)}
    ${row('armor', SIDE_COLOR.armor, '機甲部隊', d.armor)}
  </div>`;
}

function makeTrafficFn() {
  const S = orch.state;
  if (!S.terrain || !S.ground) return null;
  return (i) => cellSpeedKmh(S.terrain, i, S.ground, app.params);
}

/* ================================================================== */
/* 描画: 根拠タブ                                                      */
/* ================================================================== */

function renderScenarios() {
  const host = $('#scenarios');
  const fc = orch.state.forecast;
  if (!fc) {
    host.innerHTML = '';
    return;
  }
  const confJa = { high: '高（区間が狭い）', medium: '中', low: '低（試行数を増やすべき）' };
  host.innerHTML = fc.scenarios
    .map(
      (s) => `<div class="scenario side-${s.side}">
        <div class="scenario-head">
          <span class="scenario-title">${s.title}</span>
          <span class="scenario-prob" style="color:${s.side === 'armor' ? SIDE_COLOR.armor : s.side === 'uas' ? SIDE_COLOR.uas : SIDE_COLOR.stalemate}">${s.probability.toFixed(1)}%</span>
        </div>
        <div class="scenario-meta">${s.ci ? `95%CI ${s.ci[0].toFixed(1)}–${s.ci[1].toFixed(1)}% ／ ` : ''}確信度: ${confJa[s.confidence]}</div>
        <div class="scenario-narr">${s.narrative}</div>
        <ul>${s.drivers.map((d) => `<li>${d}</li>`).join('')}</ul>
      </div>`
    )
    .join('');
}

function renderEvidenceFactors() {
  const host = $('#evidence-factors');
  const fc = orch.state.forecast;
  if (!fc) {
    host.innerHTML = '';
    return;
  }
  host.innerHTML = fc.evidence.weatherFactors
    .map((f) => {
      const pct = Math.min(100, Math.abs(f.impact) * 100);
      const neg = f.impact < 0;
      return `<div class="factor ${neg ? 'neg' : 'pos'}">
        <div class="factor-head"><span class="factor-name">${f.factor}</span><span class="factor-val">${f.value}</span></div>
        <div class="factor-effect">${f.effect}</div>
        <div class="factor-why">${f.why}</div>
        <div class="impact-bar"><i style="width:${pct}%;background:${neg ? 'var(--err)' : 'var(--ok)'};${neg ? 'right:50%' : 'left:50%'}"></i></div>
      </div>`;
    })
    .join('');
}

function renderGroundReasons() {
  const g = orch.state.ground;
  $('#ground-reasons').innerHTML = g
    ? `<div class="callout"><b>${GROUND_LABEL_JA[g.label]}</b><ul style="margin:5px 0 0;padding-left:16px">${g.reasons.map((r) => `<li>${r}</li>`).join('')}</ul></div>`
    : '';
}

function renderIndexNotes() {
  const mi = orch.state.mi;
  if (!mi) return;
  const groups = [
    ['無人機（UAS）', mi.uas.notes],
    ['機甲（Armor）', mi.armor.notes],
    ['人員（Personnel）', mi.personnel.notes],
  ];
  $('#index-notes').innerHTML = groups
    .map(
      ([name, notes]) =>
        `<h4 style="font-size:11px;color:var(--fg-2);margin:10px 0 5px">${name}</h4>` +
        (notes.length
          ? notes
              .map(
                (f) => `<div class="factor ${f.impact < 0 ? 'neg' : 'pos'}">
                  <div class="factor-head"><span class="factor-name">${f.factor}</span><span class="factor-val">${f.value}</span></div>
                  <div class="factor-effect">${f.effect}</div>
                  <div class="factor-why">${f.why}</div></div>`
              )
              .join('')
          : '<p class="muted">この条件では顕著な影響は評価されていません。</p>')
    )
    .join('');
}

/* ================================================================== */
/* 描画: 行動ログ                                                      */
/* ================================================================== */

function renderActionLog() {
  const host = $('#action-log');
  const rep = orch.state.mc?.representative;
  if (!rep?.trace) {
    host.innerHTML = '<p class="muted">未実行</p>';
    return;
  }
  const dt = app.params.sim.tickMinutes;
  host.innerHTML = rep.trace
    .map((t, i) => {
      const mm = String(t.tick * dt).padStart(3, ' ');
      return `<div class="log-tick ${t.events.length ? 'has-event' : ''}" data-i="${i}">
        <div class="log-head">
          <span class="log-t">+${mm}分</span>
          <span class="log-act uas"><i></i>${t.uas.actionName}</span>
          <span class="log-act armor"><i></i>${t.armor.actionName}</span>
          <span class="log-prog">残${t.armor.alive} ${(t.progress * 100).toFixed(0)}%</span>
        </div>
        <div class="log-body" hidden>
          ${logSide('無人機部隊エージェント', t.uas)}
          ${logSide('機甲部隊エージェント', t.armor)}
          ${t.events.length ? `<ul class="log-events">${t.events.map((e) => `<li>${e}</li>`).join('')}</ul>` : ''}
        </div>
      </div>`;
    })
    .join('');

  host.querySelectorAll('.log-head').forEach((h) => {
    h.addEventListener('click', () => {
      const body = h.nextElementSibling;
      body.hidden = !body.hidden;
    });
  });
}

function logSide(title, d) {
  return `<div class="log-col">
    <h4>${title} — 選択: <b>${d.actionName}</b>（効用 ${d.utility}／選択確率 ${(d.probability * 100).toFixed(0)}%）</h4>
    <ul class="log-factors">${d.factors
      .map((f) => `<li><span class="fl">${f.label}</span><span class="fv">${f.value >= 0 ? '+' : ''}${f.value}</span><span class="fn">${f.note}</span></li>`)
      .join('')}</ul>
    <div class="log-considered">${d.considered
      .map((c) => `<span class="${c.id === d.action ? 'picked' : ''}">${c.name} ${c.utility}</span>`)
      .join('')}</div>
  </div>`;
}

/* ================================================================== */
/* 描画: OSINT                                                         */
/* ================================================================== */

function renderOsint() {
  const o = orch.state.osint;
  if (!o) return;
  $('#osint-findings').innerHTML = o.findings
    .map(
      (f) => `<div class="finding">
        <div class="finding-head"><span class="tag">${f.tag}</span><span class="conf conf-${f.confidence}">確信度 ${f.confidence}</span></div>
        <div class="finding-text">${f.text}</div>
        <div class="finding-basis">根拠: ${f.basis}</div>
      </div>`
    )
    .join('') + (o.notes.length ? `<div class="callout">${o.notes.join('<br>')}</div>` : '');

  $('#osint-geo').innerHTML = Object.entries(o.geoTags)
    .map(
      ([k, v]) => `<div class="finding"><div class="finding-head"><span class="tag">${k}</span></div>
        <div class="finding-text">${v.role}</div>
        <div class="finding-basis">${v.lat.toFixed(4)}°N, ${v.lon.toFixed(4)}°E</div></div>`
    )
    .join('') +
    `<div class="finding"><div class="finding-head"><span class="tag">時系列</span></div>
      <div class="finding-text">地形・地物の取得時点: ${new Date(o.timeline.terrainBakedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC（要素数 ${o.timeline.osmElements}）</div>
      <div class="finding-basis">${o.timeline.note}</div></div>`;

  $('#osint-disclaimer').innerHTML = `<b>本サマリーの範囲</b><br>${o.disclaimer}`;
}

/* ================================================================== */
/* 描画: トレース / 検証 / 監査                                         */
/* ================================================================== */

function markStageRunning(id) {
  const node = document.querySelector(`.stage[data-id="${id}"]`);
  if (node) {
    node.className = 'stage running';
    node.querySelector('.stage-ms').textContent = '…';
  }
}

function renderPipeline() {
  const host = $('#pipeline');
  host.innerHTML = STAGES.map((s) => {
    const t = orch.trace[s.id];
    const digest = t.digest
      ? `<dl class="stage-digest">${Object.entries(t.digest).map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`
      : '';
    return `<div class="stage ${t.status}" data-id="${s.id}">
      <span class="stage-dot"></span>
      <div>
        <div class="stage-name">${s.name} <span class="stage-fns">${s.fns.join(' / ')}</span></div>
        <div class="stage-desc">${s.desc}</div>
        ${t.fallback ? `<div class="stage-fb">⚠ ${t.fallback}</div>` : ''}
        ${t.error ? `<div class="stage-err">✕ ${t.error}</div>` : ''}
        ${digest}
      </div>
      <span class="stage-ms">${t.status === 'idle' ? '—' : `${t.ms} ms`}</span>
    </div>`;
  }).join('');
}

function renderValidity() {
  const v = orch.state.validity;
  const host = $('#validity');
  if (!v) {
    host.innerHTML = '';
    return;
  }
  const mark = { pass: '✓', warn: '△', fail: '✕', info: 'ⓘ' };
  host.innerHTML = v.checks
    .map(
      (c) => `<div class="check-row">
        <span class="check-icon check-${c.status}">${mark[c.status]}</span>
        <div><span class="check-name">${c.name}</span><br><span class="check-detail">${c.detail}</span></div>
      </div>`
    )
    .join('');
}

function renderAudit() {
  const host = $('#audit-log');
  const rows = audit.entries
    .slice(-140)
    .reverse()
    .map(
      (e) => `<div class="audit-row"><span>${e.seq}</span><span class="audit-kind">${e.kind}</span><span class="audit-actor">${e.actor}</span><span>${escapeHtml(e.summary)}</span></div>`
    )
    .join('');
  host.className = 'audit';
  host.innerHTML = rows || '<div class="audit-row"><span></span><span></span><span></span><span>記録なし</span></div>';
}

const escapeHtml = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

/* ================================================================== */
/* 描画: 承認 / 出典 / トレーサビリティ                                 */
/* ================================================================== */

function renderReviewTab() {
  const r = orch.review;
  const role = ROLES[app.role];
  const badge = $('#review-badge');
  badge.className = `badge badge-${r.status}`;
  badge.textContent = r.status === 'approved' ? '承認済み' : r.status === 'rejected' ? '差戻し' : '未承認の分析仮説';

  $('#review-state').innerHTML = `
    <div class="callout">
      <b>現在の状態: ${r.status === 'approved' ? '承認済み' : r.status === 'rejected' ? '差し戻し' : '未承認（分析仮説）'}</b><br>
      ${r.by ? `操作者: ${r.by} ／ 日時: ${r.at}<br>` : ''}
      ${r.note ? `所見: ${escapeHtml(r.note)}<br>` : ''}
      現在の役割「${role.name}」: ${role.note}
    </div>`;

  $('#approve-btn').disabled = !role.can.approve;
  $('#reject-btn').disabled = !role.can.approve;
  $('#param-editor').style.opacity = role.can.editParams ? '1' : '.45';
  $('#param-editor').style.pointerEvents = role.can.editParams ? 'auto' : 'none';
}

function renderSourcesTab() {
  $('#sources-list').innerHTML = SOURCE_REGISTRY.map(
    (s) => `<div class="source">
      <div class="source-head"><span class="source-title">${s.label}</span><span class="rel rel-${s.reliability}">${s.reliability}</span></div>
      <div class="source-detail">${s.detail}</div>
      <div class="source-meta">取得: ${s.access} ／ ライセンス: ${s.license}${s.url ? ` ／ <a href="${s.url}" target="_blank" rel="noopener">出典</a>` : ''}</div>
      <div class="source-meta">格付けの根拠: ${s.reliabilityWhy}</div>
    </div>`
  ).join('');
}

function renderTraceability() {
  $('#traceability').innerHTML = `<table class="trace-table">
    <thead><tr><th>ID</th><th>機能名</th><th>状況</th><th>備考</th></tr></thead>
    <tbody>${TRACEABILITY.map(
      (t) => `<tr><td>${t.id}<br><small>${t.fr}</small></td><td>${t.name}</td>
        <td><span class="st st-${t.status}">${STATUS_JA[t.status]}</span></td>
        <td>${t.note}<br><small>${t.where}</small></td></tr>`
    ).join('')}</tbody></table>`;
}

function renderFooterSources() {
  const S = orch.state;
  const srcs = S.raw?.sources ?? [];
  $('#footer-sources').innerHTML =
    `<div class="src-line"><b>気象:</b> ${S.weatherMeta?.endpoint ?? '—'} — Open-Meteo（<a href="https://open-meteo.com/" target="_blank" rel="noopener">open-meteo.com</a>, CC BY 4.0）。ECMWF IFS / GFS ブレンド。視程・突風・土壌水分・積雪深を含む。</div>` +
    srcs
      .map(
        (s) => `<div class="src-line"><b>${s.label}:</b> ${s.via} — ${s.license}${s.url ? `（<a href="${s.url}" target="_blank" rel="noopener">出典</a>）` : ''}</div>`
      )
      .join('') +
    `<div class="src-line"><b>評価係数:</b> 公知の工学的性質（リチウムポリマー電池の低温特性、小型回転翼機の耐風性能、履帯車両の接地圧と軟弱地盤の関係、大気消散と視程の関係など）から構成した解析用モデル係数。特定装備の実測諸元ではない。</div>` +
    `<div class="src-line"><b>3D 表示:</b> Three.js（MIT）／ <b>実行:</b> セッション ${audit.sessionId}</div>`;
}

/* ================================================================== */
/* 再生                                                                */
/* ================================================================== */

function setupPlayback() {
  const rep = orch.state.mc?.representative;
  const wrap = $('#playback');
  if (!rep?.trace?.length) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  const range = $('#play-range');
  range.max = rep.trace.length - 1;
  range.value = 0;
  showPlaybackFrame(0);
  range.oninput = () => {
    stopPlayback();
    showPlaybackFrame(Number(range.value));
  };
  $('#play-btn').onclick = () => (app.playing ? stopPlayback() : startPlayback());
}

function startPlayback() {
  const rep = orch.state.mc?.representative;
  if (!rep) return;
  app.playing = true;
  $('#play-btn').textContent = '⏸ 停止';
  const range = $('#play-range');
  app.playTimer = setInterval(() => {
    let v = Number(range.value) + 1;
    if (v > Number(range.max)) v = 0;
    range.value = v;
    showPlaybackFrame(v);
  }, 320);
}

function stopPlayback() {
  app.playing = false;
  clearInterval(app.playTimer);
  const btn = $('#play-btn');
  if (btn) btn.textContent = '▶ 再生';
}

function showPlaybackFrame(i) {
  const S = orch.state;
  const rep = S.mc?.representative;
  if (!rep) return;
  const t = rep.trace[i];
  if (!t) return;
  scene.setPlayback(S.ctx.routes, t.armor.routeKey, t.progress, t.armor.alive, app.params.tank.force.vehicleCount);
  $('#play-readout').innerHTML =
    `<b>+${t.tick * app.params.sim.tickMinutes} 分</b> ／ 進出 ${(t.progress * 100).toFixed(0)}% ／ 残存 ${t.armor.alive} 両 ／ 脅威度 ${(t.threatLevel * 100).toFixed(0)}%<br>` +
    `<span style="color:${SIDE_COLOR.uas}">無人機</span>: ${t.uas.actionName}（残${t.uas.readyStrike}機・観測${t.uas.airborneRecon}機）　` +
    `<span style="color:${SIDE_COLOR.armor}">機甲</span>: ${t.armor.actionName}${t.armor.bogged ? '（スタック中）' : ''}` +
    (t.events.length ? `<span class="ev">▸ ${t.events.join(' ／ ')}</span>` : '');
}

/* ================================================================== */
/* スイープ                                                            */
/* ================================================================== */

function ensureWorker() {
  if (sweepWorker) return sweepWorker;
  sweepWorker = new Worker(new URL('./workers/sweep.worker.js', import.meta.url), { type: 'module' });
  return sweepWorker;
}

function runSweep() {
  if (!orch.state.weather) {
    banner('warn', '先にシミュレーションを実行してください。');
    return;
  }
  const trials = Number($('#sweep-trials').value);
  const w = ensureWorker();
  const prog = $('#sweep-progress');
  prog.hidden = false;
  const bar = prog.querySelector('i');
  const txt = prog.querySelector('span');
  $('#sweep-btn').disabled = true;

  const onMsg = (ev) => {
    const { type, payload } = ev.data;
    if (type === 'progress') {
      const pct = (payload.done / payload.total) * 100;
      bar.style.width = `${Math.max(4, pct * 1.6)}px`;
      txt.textContent = `スイープ実行中 ${payload.done}/${payload.total} セル（${payload.done * trials} 試行）`;
    } else if (type === 'result') {
      app.sweep = payload;
      prog.hidden = true;
      $('#sweep-btn').disabled = false;
      w.removeEventListener('message', onMsg);
      renderSweep($('#sweep'), payload, { onHover: showSweepDetail });
      renderSweepInsight(payload);
      audit.append('output', 'MASエンジン', `閾値スイープ完了（${payload.totalTrials} 試行）`, {
        cells: payload.grid.length * payload.grid[0].length,
        trialsPerCell: payload.trials,
      });
      renderAudit();
    } else if (type === 'error') {
      prog.hidden = true;
      $('#sweep-btn').disabled = false;
      w.removeEventListener('message', onMsg);
      banner('err', `スイープ失敗: ${payload.message}`);
    }
  };
  w.addEventListener('message', onMsg);
  w.postMessage({
    type: 'sweep',
    payload: {
      raw: app.raw,
      params: app.params,
      baseWeather: orch.state.weather,
      scenario: app.scenario,
      trials,
    },
  });
}

function showSweepDetail(cell, meta) {
  const host = $('#sweep-detail');
  if (!cell) return;
  if (cell.error) {
    host.innerHTML = `<h4>算出できず</h4><p class="muted">${cell.error}</p>`;
    return;
  }
  host.innerHTML = `
    <h4>視程 ${meta.visKm < 1 ? `${meta.visKm * 1000} m` : `${meta.visKm} km`} ／ ${meta.ground.label}</h4>
    <dl>
      <dt>機甲 攻勢成功率</dt><dd style="color:${SIDE_COLOR.armor}"><b>${cell.armorWinPct.toFixed(0)}%</b>（95%CI ${cell.ci[0].toFixed(0)}–${cell.ci[1].toFixed(0)}）</dd>
      <dt>無人機 阻止成功率</dt><dd style="color:${SIDE_COLOR.uas}"><b>${cell.uasObjectivePct.toFixed(0)}%</b></dd>
      <dt>内訳</dt><dd>機甲勝 ${cell.armorWinPct.toFixed(0)} / 無人機勝 ${cell.uasWinPct.toFixed(0)} / 引分 ${cell.stalematePct.toFixed(0)}</dd>
      <dt>地表状態</dt><dd>${cell.groundLabel}</dd>
      <dt>泥濘/積雪/凍結</dt><dd>${(cell.mudIndex * 100).toFixed(0)} / ${(cell.snowIndex * 100).toFixed(0)} / ${(cell.freezeIndex * 100).toFixed(0)}</dd>
      <dt>有効捜索半径</dt><dd>${Math.round(cell.sensorRangeM)} m</dd>
      <dt>越野速度</dt><dd>${cell.crossKmh.toFixed(1)} km/h</dd>
      <dt>無人機の方針</dt><dd>${cell.uasPostureName}</dd>
      <dt>機甲の方針</dt><dd>${cell.armorPostureName}</dd>
      <dt>平均損耗</dt><dd>${(cell.meanLossRatio * 100).toFixed(0)}%</dd>
      <dt>平均投入機数</dt><dd>${cell.meanExpended.toFixed(1)}</dd>
    </dl>`;
}

/** スイープ結果から反転閾値を読み取って言語化する */
function renderSweepInsight(sweep) {
  const host = $('#sweep-insight');
  const out = [];

  // 2 軸に現れない条件（風・降水・湿度・雲量）は基準シナリオの値で固定される。
  // これらは結果を大きく左右するので、何が固定されているかを必ず示す。
  const b = sweep.baseWeather ?? orch.state.weather;
  const fixed = b
    ? `<div class="ins" style="border-left-color:var(--warn)"><b>固定した条件</b>：平均風 ${b.windMs.toFixed(1)} / 突風 ${b.gustMs.toFixed(1)} m/s、降水 ${b.precipMmH.toFixed(2)} mm/h、相対湿度 ${b.humidityPct.toFixed(0)}%、下層雲 ${b.cloudLowPct.toFixed(0)}%。` +
      `これらは軸に現れませんが結果を大きく左右します（特に湿度が高いまま気温を下げると着氷リスクが立ち、寒冷側の行が一様に機甲有利へ寄ります）。</div>`
    : '';
  for (let r = 0; r < sweep.grid.length; r++) {
    const row = sweep.grid[r];
    const label = sweep.groundAxis[r].label;
    let flip = null;
    for (let c = 1; c < row.length; c++) {
      const a = row[c - 1]?.armorWinPct;
      const b = row[c]?.armorWinPct;
      if (a == null || b == null) continue;
      if ((a - 50) * (b - 50) < 0) {
        // 線形補間で 50% を跨ぐ視程を求める
        const va = sweep.visAxis[c - 1];
        const vb = sweep.visAxis[c];
        const f = (50 - a) / (b - a);
        flip = { visKm: va + (vb - va) * f, from: a, to: b };
        break;
      }
    }
    if (flip) {
      out.push(
        `<div class="ins"><b>${label}</b>：視程 <b>${flip.visKm < 1 ? `${(flip.visKm * 1000).toFixed(0)} m` : `${flip.visKm.toFixed(1)} km`}</b> 付近で優劣が反転（${flip.from.toFixed(0)}% → ${flip.to.toFixed(0)}%）。これより視程が悪ければ機甲部隊が、良ければ無人機部隊が優位。</div>`
      );
    } else {
      const valid = row.filter((c) => c.armorWinPct != null);
      const mean = valid.reduce((a, c) => a + c.armorWinPct, 0) / Math.max(1, valid.length);
      // 反転しない理由を、そのセルで選ばれた方針から読み取る
      const postures = {};
      for (const c of valid) postures[c.uasPostureName] = (postures[c.uasPostureName] ?? 0) + 1;
      const dominant = Object.entries(postures).sort((a, b) => b[1] - a[1])[0];
      const why =
        mean < 50
          ? '地表状態が機動を強く制約しており、視程の改善では覆せない。'
          : dominant && dominant[1] > valid.length * 0.6 && dominant[0] === '温存・気象窓待ち'
            ? `視程以外の要因（着氷・突風・降水）で無人機の運用そのものが抑制されており、全域で方針が「${dominant[0]}」に固定されている。視程を良くしても飛べない。`
            : 'この地表状態では機甲部隊が一貫して優位。';
      out.push(`<div class="ins"><b>${label}</b>：視程を ${sweep.visAxis[0]}km〜${sweep.visAxis.at(-1)}km まで振っても反転しない（平均 ${mean.toFixed(0)}%）。${why}</div>`);
    }
  }
  host.innerHTML = `<h4 style="font-size:11.5px;margin:0 0 6px">読み取り</h4>${fixed}${out.join('')}`;
}

/* ================================================================== */
/* その他の配線                                                        */
/* ================================================================== */

function wireControls() {
  $('#run-btn').addEventListener('click', () => run('weather'));

  $('#trials').addEventListener('input', (e) => {
    app.scenario.trials = Number(e.target.value);
    $('#trials-val').textContent = e.target.value;
  });
  $('#trials').addEventListener('change', () => run('simulate'));

  $('#ew-level').addEventListener('change', (e) => {
    app.scenario.ewLevel = e.target.value;
    run('doctrine');
  });

  $('#do-sensitivity').addEventListener('change', (e) => {
    app.doSensitivity = e.target.checked;
    if (orch.state.mc) run('forecast');
  });

  $('#vlm-model').addEventListener('change', (e) => {
    app.vlmSettings.model = e.target.value.trim() || VLM_DEFAULTS.model;
  });

  $('#use-vlm').addEventListener('change', async (e) => {
    app.useVlm = e.target.checked;
    $('#vlm-fields').hidden = !app.useVlm;
    if (!app.useVlm) {
      app.vlmResult = null;
      renderVlmPanel();
      scene.hideFpv(); // 俯瞰ビューからドローン位置マーカーを消す
      setVlmStatus('', 'ルールベース判断を使用中');
      scene.hideFpv(); // VLM OFF → FPV マーカーも非表示
      audit.append('input', 'user', 'ローカル VLM による方針判断を無効化', null);
      return;
    }
    // VLM ON → 経路が既に確定していればすぐにマーカーを表示
    const S = orch.state;
    if (S.ctx?.routes) {
      const altM = S.weather?.visibilityM < 2000 ? 50 : 80;
      scene.autoFpv(S.ctx.routes, 0.45, altM);
    }
    audit.append('input', 'user', 'ローカル VLM による方針判断を有効化', { model: app.vlmSettings.model });
    await checkVlmConnection();
  });

  $('#vlm-check').addEventListener('click', () => checkVlmConnection());

  $('#role-select').addEventListener('change', (e) => {
    app.role = e.target.value;
    audit.append('review', 'user', `役割を「${ROLES[app.role].name}」に切替`, null);
    renderReviewTab();
    renderAudit();
  });

  $('#params-block').querySelector('.collapsible-head').addEventListener('click', () => {
    $('#params-block').classList.toggle('is-closed');
  });
  $('#params-block').classList.add('is-closed');

  $('#param-reset').addEventListener('click', () => {
    app.params = defaultParams();
    buildParamEditor();
    audit.append('param', ROLES[app.role].name, 'パラメータを既定値に戻しました', null);
    run('index');
  });

  $('#view-reset').addEventListener('click', () => scene.resetView());
  $('#view-top').addEventListener('click', () => scene.topView());
  $('#view-capture').addEventListener('click', () => {
    const a = document.createElement('a');
    a.href = scene.captureDataUrl(1920);
    a.download = `view-${app.raw?.id ?? 'scene'}-${scene.overlay}.png`;
    a.click();
    audit.append('export', ROLES[app.role].name, `3Dビューを画像として保存（${OVERLAY_MODES[scene.overlay].name}）`, null);
    renderAudit();
  });
  $('#exag').addEventListener('change', (e) => {
    $('#exag-val').textContent = e.target.value;
    scene.setExaggeration(Number(e.target.value));
    scene.setRoutes(orch.state.ctx?.routes);
  });

  $$('#tabs button').forEach((b) => {
    b.addEventListener('click', () => {
      $$('#tabs button').forEach((x) => x.classList.toggle('is-active', x === b));
      $$('.tab-body').forEach((p) => (p.hidden = p.id !== `tab-${b.dataset.tab}`));
    });
  });

  $('#sweep-btn').addEventListener('click', runSweep);
  $('#drawer-toggle').addEventListener('click', () => {
    const d = $('#drawer');
    d.classList.toggle('is-closed');
    $('#drawer-toggle').textContent = d.classList.contains('is-closed') ? '展開する' : '折りたたむ';
  });

  $('#approve-btn').addEventListener('click', () => {
    orch.approve(ROLES[app.role].name, $('#review-note').value);
    renderReviewTab();
    renderAudit();
    banner('info', '結果を承認しました。以降のレポートには承認済みの表示が入ります。');
  });
  $('#reject-btn').addEventListener('click', () => {
    orch.reject(ROLES[app.role].name, $('#review-note').value);
    renderReviewTab();
    renderAudit();
    banner('warn', '結果を差し戻しました。');
  });

  $('#export-audit-json').addEventListener('click', () => {
    audit.append('export', ROLES[app.role].name, '監査ログを JSON で出力', null);
    download(`audit-${audit.sessionId}.json`, audit.toJSON(), 'application/json');
    renderAudit();
  });
  $('#export-audit-csv').addEventListener('click', () => {
    audit.append('export', ROLES[app.role].name, '監査ログを CSV で出力', null);
    download(`audit-${audit.sessionId}.csv`, '﻿' + audit.toCSV(), 'text/csv');
    renderAudit();
  });

  $('#export-report').addEventListener('click', () => {
    if (!orch.state.mc) return banner('warn', '先にシミュレーションを実行してください。');
    const html = buildReportHtml({ state: orch.state, review: orch.review, trace: orch.trace, params: app.params, audit, sweep: app.sweep });
    audit.append('export', ROLES[app.role].name, `統合レポートを出力（承認状態: ${orch.review.status}）`, null);
    download(`report-${app.raw.id}-${(orch.state.weather.timeIso || '').slice(0, 13).replace(/[:T]/g, '')}.html`, html, 'text/html');
    renderAudit();
  });
  $('#export-json').addEventListener('click', () => {
    if (!orch.state.mc) return banner('warn', '先にシミュレーションを実行してください。');
    audit.append('export', ROLES[app.role].name, '結果データを JSON で出力', null);
    download(`result-${app.raw.id}.json`, buildResultJson({ state: orch.state, review: orch.review, trace: orch.trace, params: app.params, audit, sweep: app.sweep }), 'application/json');
    renderAudit();
  });
}

function banner(kind, msg) {
  const b = $('#banner');
  if (!kind) {
    b.hidden = true;
    return;
  }
  b.hidden = false;
  b.className = `banner ${kind}`;
  b.textContent = msg;
}

/* ================================================================== */

// 起動はモジュール全体の評価が終わってから（下方で宣言される定数を init が参照するため）
init()
  .then(() => {
    // 開発時のみ、コンソールから状態を覗けるようにする（本番ビルドには含まれない）
    if (import.meta.env.DEV) window.__sim = { app, orch, audit, get scene() { return scene; } };
  })
  .catch((e) => {
    console.error(e);
    banner('err', `初期化に失敗しました: ${e.message}`);
  });
