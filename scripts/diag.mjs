import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTerrain, terrainStats, lonLatToIndex, snapToLand } from '../src/core/terrain.js';
import { deriveGroundState, synthesizeSeries, WEATHER_PRESETS } from '../src/core/weather.js';
import { prepareScenario, runMonteCarlo } from '../src/core/engine.js';
import { defaultParams } from '../src/core/params.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const raw = JSON.parse(await fs.readFile(path.resolve(__dirname, '..', 'public', 'data', 'theaters', 'donbas-ridge.json'), 'utf8'));
const T = buildTerrain(raw);
const tStats = terrainStats(T);
const params = defaultParams();
const ap = raw.analysisPoints;
const points = {
  startIdx: snapToLand(T, lonLatToIndex(T, raw.bbox, ap.armorStart.lon, ap.armorStart.lat)),
  goalIdx: snapToLand(T, lonLatToIndex(T, raw.bbox, ap.objective.lon, ap.objective.lat)),
  launchIdx: snapToLand(T, lonLatToIndex(T, raw.bbox, ap.uasLaunch.lon, ap.uasLaunch.lat)),
};

const base = { ...WEATHER_PRESETS[0].state, temperatureC: -8, soilTempC: -8, soilMoisture: 0.34, snowDepthM: 0, windMs: 4, gustMs: 7, precipMmH: 0 };
console.log('視程   方針      捜索半径 経路km  機甲勝 無人勝 引分  平均損耗 投入 浪費  平均経過h');
for (const vis of [0.2, 0.5, 1, 1.5, 2, 4, 8, 25]) {
  const st = { ...base, visibilityM: vis * 1000 };
  const series = synthesizeSeries(st);
  const ground = deriveGroundState(series, series.length - 1, raw.profile, params);
  const ctx = prepareScenario({ terrain: T, weather: st, ground, tStats, params, points, profile: raw.profile });
  const r = runMonteCarlo(ctx, 300, { collectHeat: false });
  console.log(
    `${String(vis).padStart(4)}km ${ctx.doctrine.uas.posture.id.padEnd(10)} ${String(Math.round(ctx.mi.uas.sensorRangeM)).padStart(5)}m ` +
    `${ctx.routes.road.totalKm.toFixed(1).padStart(5)} ${r.armorWinPct.toFixed(0).padStart(6)} ${r.uasWinPct.toFixed(0).padStart(6)} ${r.stalematePct.toFixed(0).padStart(5)} ` +
    `${(r.meanArmorLossRatio * 100).toFixed(0).padStart(8)}% ${r.meanDroneExpended.toFixed(1).padStart(5)} ${r.meanDroneWasted.toFixed(1).padStart(5)} ${r.meanElapsedH.toFixed(2).padStart(9)}`
  );
}
