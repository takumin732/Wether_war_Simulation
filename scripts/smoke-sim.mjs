#!/usr/bin/env node
/** エンジンのヘッドレス健全性確認（UI 抜きで挙動を検証する） */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTerrain, terrainStats, lonLatToIndex, snapToLand } from '../src/core/terrain.js';
import { deriveGroundState, synthesizeSeries, WEATHER_PRESETS, GROUND_LABEL_JA } from '../src/core/weather.js';
import { prepareScenario, runMonteCarlo } from '../src/core/engine.js';
import { defaultParams } from '../src/core/params.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const id = process.argv[2] ?? 'donbas-ridge';
const raw = JSON.parse(await fs.readFile(path.resolve(__dirname, '..', 'public', 'data', 'theaters', `${id}.json`), 'utf8'));

const T = buildTerrain(raw);
const tStats = terrainStats(T);
const params = defaultParams();
const ap = raw.analysisPoints;
const points = {
  startIdx: snapToLand(T, lonLatToIndex(T, raw.bbox, ap.armorStart.lon, ap.armorStart.lat)),
  goalIdx: snapToLand(T, lonLatToIndex(T, raw.bbox, ap.objective.lon, ap.objective.lat)),
  launchIdx: snapToLand(T, lonLatToIndex(T, raw.bbox, ap.uasLaunch.lon, ap.uasLaunch.lat)),
};

console.log(`シアター: ${raw.name}  標高 ${tStats.elevMinM}–${tStats.elevMaxM}m  森林${tStats.forestPct.toFixed(1)}% 市街${tStats.urbanPct.toFixed(1)}% 開豁${tStats.openPct.toFixed(1)}%`);
console.log('');

function run(state, label, trials = 100) {
  const series = synthesizeSeries(state);
  const ground = deriveGroundState(series, series.length - 1, raw.profile, params);
  const ctx = prepareScenario({ terrain: T, weather: state, ground, tStats, params, points, profile: raw.profile });
  const t0 = performance.now();
  const res = runMonteCarlo(ctx, trials, { collectHeat: false });
  const ms = performance.now() - t0;
  console.log(
    `${label.padEnd(22)} | 機甲勝率 ${res.armorWinPct.toFixed(0).padStart(3)}%  無人機勝率 ${res.uasWinPct.toFixed(0).padStart(3)}%  引分 ${res.stalematePct.toFixed(0).padStart(3)}% ` +
    `| 地表 ${GROUND_LABEL_JA[ground.label].padEnd(16)} | UASidx ${String(ctx.mi.uas.score).padStart(3)} ARMidx ${String(ctx.mi.armor.score).padStart(3)} ` +
    `| 捜索半径 ${Math.round(ctx.mi.uas.sensorRangeM)}m 越野 ${ctx.mi.armor.speedCrossKmh.toFixed(1)}km/h ` +
    `| 方針 U:${ctx.doctrine.uas.posture.id} A:${ctx.doctrine.armor.posture.id} | ${ms.toFixed(0)}ms`
  );
  return { res, ctx, ground };
}

console.log('── プリセット別 ──────────────────────────────────────');
for (const p of WEATHER_PRESETS) run(p.state, p.name);

console.log('');
console.log('── 視程スイープ（他条件は泥濘期に固定）───────────────');
const base = WEATHER_PRESETS.find((p) => p.id === 'rasputitsa').state;
for (const visKm of [0.15, 0.4, 0.8, 1.5, 3, 6, 12, 25]) {
  run({ ...base, visibilityM: visKm * 1000 }, `視程 ${visKm} km`, 60);
}

console.log('');
console.log('── 気温スイープ（湿潤土壌・視程15km固定）─────────────');
const wet = { ...WEATHER_PRESETS[1].state, visibilityM: 15000, soilMoisture: 0.44 };
for (const t of [12, 6, 2, -1, -4, -8, -15]) {
  run({ ...wet, temperatureC: t, soilTempC: t }, `気温 ${t}℃`, 60);
}

console.log('');
console.log('── 2次元スイープ: 機甲部隊の攻勢成功率 % ─────────────');
const visAxis = [0.2, 0.5, 1, 2, 4, 8, 16, 25];
const groundAxis = [
  { label: '凍結 -8℃', patch: { temperatureC: -8, soilTempC: -8, soilMoisture: 0.34, snowDepthM: 0 } },
  { label: '乾燥 +18℃', patch: { temperatureC: 18, soilTempC: 20, soilMoisture: 0.14, snowDepthM: 0 } },
  { label: '湿潤 +8℃', patch: { temperatureC: 8, soilTempC: 8, soilMoisture: 0.33, snowDepthM: 0 } },
  { label: '泥濘 +5℃', patch: { temperatureC: 5, soilTempC: 5, soilMoisture: 0.45, snowDepthM: 0 } },
  { label: '積雪 -3℃', patch: { temperatureC: -3, soilTempC: -3, soilMoisture: 0.34, snowDepthM: 0.30 } },
];
const b2 = WEATHER_PRESETS[0].state;
process.stdout.write('地表\\視程   ' + visAxis.map((v) => `${v}km`.padStart(6)).join('') + '\n');
const t0 = performance.now();
for (const g of groundAxis) {
  const row = [];
  for (const vis of visAxis) {
    const st = { ...b2, ...g.patch, visibilityM: vis * 1000, windMs: 4, gustMs: 7, precipMmH: 0 };
    const series = synthesizeSeries(st);
    const ground = deriveGroundState(series, series.length - 1, raw.profile, params);
    const ctx = prepareScenario({ terrain: T, weather: st, ground, tStats, params, points, profile: raw.profile });
    const res = runMonteCarlo(ctx, 150, { collectHeat: false });
    row.push(res.armorWinPct.toFixed(0).padStart(6));
  }
  console.log(g.label.padEnd(12) + row.join(''));
}
console.log(`(${((performance.now() - t0) / 1000).toFixed(1)} 秒 / ${visAxis.length * groundAxis.length * 60} 試行)`);
