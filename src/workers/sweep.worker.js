/**
 * 閾値探索スイープ用ワーカー
 *
 * 「気象条件の変化が攻撃手段間の優劣をどう反転させるか」を観測するために、
 * 2 軸（横=視程 / 縦=地表状態）でグリッド状にモンテカルロを回す。
 * 1 セルあたり数十〜百試行、全体で数千試行になるため、UI スレッドから分離する。
 */

import { buildTerrain, terrainStats, lonLatToIndex, snapToLand } from '../core/terrain.js';
import { deriveGroundState, synthesizeSeries } from '../core/weather.js';
import { prepareScenario, runMonteCarlo } from '../core/engine.js';
import { decideDoctrine } from '../core/agents/doctrine.js';
import { computeMilitaryIndex } from '../core/militaryIndex.js';

/** 地表状態軸の定義。気温・土壌水分・積雪深の組で「季節の顔」を作る。 */
export const GROUND_AXIS = [
  { id: 'frozen', label: '凍結 (−8℃)', patch: { temperatureC: -8, soilTempC: -8, soilMoisture: 0.34, snowDepthM: 0.02 } },
  { id: 'deepsnow', label: '深雪 (−4℃/50cm)', patch: { temperatureC: -4, soilTempC: -4, soilMoisture: 0.34, snowDepthM: 0.50 } },
  { id: 'snow', label: '積雪 (−2℃/25cm)', patch: { temperatureC: -2, soilTempC: -2, soilMoisture: 0.34, snowDepthM: 0.25 } },
  { id: 'thaw', label: '融解期 (+2℃)', patch: { temperatureC: 2, soilTempC: 2, soilMoisture: 0.40, snowDepthM: 0.03 } },
  { id: 'mud', label: '泥濘 (+5℃)', patch: { temperatureC: 5, soilTempC: 5, soilMoisture: 0.46, snowDepthM: 0 } },
  { id: 'damp', label: '湿潤 (+9℃)', patch: { temperatureC: 9, soilTempC: 9, soilMoisture: 0.32, snowDepthM: 0 } },
  { id: 'dry', label: '乾燥 (+20℃)', patch: { temperatureC: 20, soilTempC: 23, soilMoisture: 0.15, snowDepthM: 0 } },
];

/** 視程軸（km）— 対数的に配置し、変化が急な低視程側を細かく刻む */
export const VIS_AXIS = [0.1, 0.2, 0.35, 0.6, 1.0, 1.6, 2.6, 4.5, 8, 15, 25];

self.onmessage = async (ev) => {
  const { type, payload, id } = ev.data;
  try {
    if (type === 'sweep') {
      post({ type: 'result', id, payload: runSweep(payload, (d, t) => post({ type: 'progress', id, payload: { done: d, total: t } })) });
    } else if (type === 'axes') {
      post({ type: 'axes', id, payload: { groundAxis: GROUND_AXIS, visAxis: VIS_AXIS } });
    } else {
      throw new Error(`未知のメッセージ種別: ${type}`);
    }
  } catch (e) {
    post({ type: 'error', id, payload: { message: e.message, stack: String(e.stack ?? '').slice(0, 600) } });
  }
};

const post = (m) => self.postMessage(m);

function runSweep({ raw, params, baseWeather, scenario, trials = 80, visAxis = VIS_AXIS, groundAxis = GROUND_AXIS, doctrineOverride = null }, onProgress) {
  const T = buildTerrain(raw);
  const tStats = terrainStats(T);
  const ap = raw.analysisPoints;
  const idx = (p) => snapToLand(T, lonLatToIndex(T, raw.bbox, p.lon, p.lat));
  const points = { startIdx: idx(ap.armorStart), goalIdx: idx(ap.objective), launchIdx: idx(ap.uasLaunch) };

  const total = visAxis.length * groundAxis.length;
  let done = 0;
  const grid = [];

  for (const g of groundAxis) {
    const row = [];
    for (const visKm of visAxis) {
      const w = { ...baseWeather, ...g.patch, visibilityM: visKm * 1000 };
      let cell;
      try {
        const series = synthesizeSeries(w);
        const ground = deriveGroundState(series, series.length - 1, raw.profile, params);
        // 方針決定にはインデックスが先に必要なので、prepareScenario とは別にここで一度計算する
        let doctrine = decideDoctrine(computeMilitaryIndex(w, ground, tStats, params), ground, tStats, w);
        if (doctrineOverride) doctrine = applyOverride(doctrine, doctrineOverride);

        const ctx = prepareScenario({
          terrain: T, weather: w, ground, tStats, params, points, profile: raw.profile, scenario, doctrine,
        });
        const r = runMonteCarlo(ctx, trials, { collectHeat: false, seed: 314_159 });
        cell = {
          armorWinPct: r.armorWinPct,
          uasWinPct: r.uasWinPct,
          stalematePct: r.stalematePct,
          uasObjectivePct: r.uasObjectivePct,
          ci: r.ci.armor,
          groundLabel: ground.labelJa,
          mudIndex: ground.mudIndex,
          snowIndex: ground.snowIndex,
          freezeIndex: ground.freezeIndex,
          sensorRangeM: ctx.mi.uas.sensorRangeM,
          crossKmh: ctx.mi.armor.speedCrossKmh,
          uasPosture: ctx.doctrine.uas.posture.id,
          uasPostureName: ctx.doctrine.uas.posture.name,
          armorPosture: ctx.doctrine.armor.posture.id,
          armorPostureName: ctx.doctrine.armor.posture.name,
          meanLossRatio: r.meanArmorLossRatio,
          meanExpended: r.meanDroneExpended,
        };
      } catch (e) {
        cell = { error: e.message, armorWinPct: null };
      }
      row.push(cell);
      onProgress?.(++done, total);
    }
    grid.push(row);
  }

  return {
    grid,
    visAxis,
    groundAxis: groundAxis.map((g) => ({ id: g.id, label: g.label })),
    trials,
    totalTrials: total * trials,
    // 2 軸に現れない固定条件。読み取りの前提として UI に表示する。
    baseWeather,
  };
}

function applyOverride(doctrine, ov) {
  const out = { ...doctrine };
  if (ov.uasPosture) out.uas = { ...out.uas, posture: ov.uasPosture, source: 'manual' };
  if (ov.armorPosture) out.armor = { ...out.armor, posture: ov.armorPosture, source: 'manual' };
  return out;
}
