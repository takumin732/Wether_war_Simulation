/**
 * 気象予報エージェント（FR-01〜FR-04 / F-01〜F-04）
 *
 *  F-01 気象データ取得        … 複数の公開エンドポイントから取得（APIキー不要）
 *  F-02 地域・期間指定予報生成 … シアター中心座標と日時を指定して時系列を取得
 *  F-03 予報不確実性算出       … アンサンブル代替として係数付き摂動 σ を付与
 *  F-04 正規化・構造化出力     … 下流エージェント共通スキーマ WeatherState に変換
 *
 * データソース:
 *   - Open-Meteo Forecast API           (直近90日〜+16日 / ECMWF IFS・GFS 等のブレンド)
 *   - Open-Meteo Historical Forecast API (2022-01-01〜 / 当時の解析・予報値のアーカイブ)
 *   いずれも CC BY 4.0、非商用利用は APIキー不要。
 */

import { PARAMS } from './params.js';

const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';
const HISTORICAL_URL = 'https://historical-forecast-api.open-meteo.com/v1/forecast';

const HOURLY_VARS = [
  'temperature_2m',
  'relative_humidity_2m',
  'dew_point_2m',
  'precipitation',
  'rain',
  'snowfall',
  'snow_depth',
  'cloud_cover',
  'cloud_cover_low',
  'visibility',
  'wind_speed_10m',
  'wind_direction_10m',
  'wind_gusts_10m',
  'soil_moisture_0_to_7cm',
  'soil_temperature_0cm',
  'weather_code',
].join(',');

/**
 * @typedef {Object} WeatherState 正規化済み気象状態（FR-04 の共通スキーマ）
 * @property {string} timeIso
 * @property {number} temperatureC
 * @property {number} dewPointC
 * @property {number} humidityPct
 * @property {number} precipMmH        降水強度 mm/h
 * @property {number} snowfallMmH      降雪（水当量 mm/h）
 * @property {number} snowDepthM
 * @property {number} cloudCoverPct
 * @property {number} cloudLowPct
 * @property {number} visibilityM
 * @property {'observed'|'derived'} visibilitySource
 * @property {number} windMs
 * @property {number} gustMs
 * @property {number} windDirDeg
 * @property {number} soilMoisture     体積含水率 m3/m3
 * @property {number} soilTempC
 * @property {number} weatherCode      WMO コード
 */

/* ------------------------------------------------------------------ */
/* 取得                                                                */
/* ------------------------------------------------------------------ */

/** 日付文字列 YYYY-MM-DD をローカルのずれ無しで得る */
function ymd(d) {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

/**
 * 指定シアター・指定日時の気象時系列を取得する。
 * 地表状態（凍結の遅れ・直近降水の積算）を評価するため、対象時刻の前 48 時間を含めて取得する。
 *
 * @param {{center:{lat:number,lon:number}}} theater
 * @param {string} isoDateTime 例 "2023-11-10T06:00"
 * @returns {Promise<{series: WeatherState[], targetIndex: number, meta: object}>}
 */
export async function fetchWeatherSeries(theater, isoDateTime) {
  const target = new Date(`${isoDateTime}:00Z`.replace(/(:\d\d):00Z$/, '$1:00Z'));
  if (Number.isNaN(target.getTime())) throw new Error(`日時の書式が不正です: ${isoDateTime}`);

  const start = new Date(target.getTime() - 48 * 3600_000);
  const end = new Date(target.getTime() + 12 * 3600_000);

  const daysAgo = (Date.now() - target.getTime()) / 86_400_000;
  // 直近 90 日以内（および未来）は Forecast API、それ以前は Historical Forecast API
  const useForecast = daysAgo < 88;
  const base = useForecast ? FORECAST_URL : HISTORICAL_URL;

  const url =
    `${base}?latitude=${theater.center.lat.toFixed(4)}&longitude=${theater.center.lon.toFixed(4)}` +
    `&hourly=${HOURLY_VARS}` +
    `&start_date=${ymd(start)}&end_date=${ymd(end)}` +
    `&wind_speed_unit=ms&timezone=UTC`;

  const res = await fetch(url);
  if (!res.ok) throw new Error(`気象APIエラー HTTP ${res.status}`);
  const json = await res.json();
  if (!json.hourly?.time?.length) throw new Error('気象APIが空の時系列を返しました');

  const series = normalizeSeries(json);
  const wantIso = target.toISOString().slice(0, 13); // "YYYY-MM-DDTHH"
  let targetIndex = series.findIndex((s) => s.timeIso.slice(0, 13) === wantIso);
  if (targetIndex < 0) targetIndex = Math.min(48, series.length - 1);

  return {
    series,
    targetIndex,
    meta: {
      endpoint: useForecast ? 'Open-Meteo Forecast API' : 'Open-Meteo Historical Forecast API',
      endpointUrl: base,
      model: json.hourly_units ? 'best_match (ECMWF IFS / GFS ブレンド)' : 'unknown',
      requestedAt: new Date().toISOString(),
      lat: json.latitude,
      lon: json.longitude,
      gridElevationM: json.elevation,
      license: 'Open-Meteo — CC BY 4.0',
      attributionUrl: 'https://open-meteo.com/',
    },
  };
}

/** API レスポンスを WeatherState[] に正規化する（F-04） */
function normalizeSeries(json) {
  const h = json.hourly;
  const n = h.time.length;
  /** @type {WeatherState[]} */
  const out = [];
  for (let i = 0; i < n; i++) {
    const tempC = num(h.temperature_2m?.[i], 0);
    const rh = clamp(num(h.relative_humidity_2m?.[i], 70), 1, 100);
    const precip = Math.max(0, num(h.precipitation?.[i], 0));
    const snowfallCm = Math.max(0, num(h.snowfall?.[i], 0)); // cm
    const observedVis = h.visibility?.[i];

    const visibilityM = Number.isFinite(observedVis)
      ? observedVis
      : deriveVisibility({ rh, precipMmH: precip, snowfallCmH: snowfallCm, tempC, dewPointC: num(h.dew_point_2m?.[i], tempC - 3) });

    out.push({
      timeIso: h.time[i] + (h.time[i].endsWith('Z') ? '' : 'Z'),
      temperatureC: tempC,
      dewPointC: num(h.dew_point_2m?.[i], tempC - 3),
      humidityPct: rh,
      precipMmH: precip,
      snowfallMmH: snowfallCm, // cm/h（表示用。水当量換算は概ね 1/10）
      snowDepthM: Math.max(0, num(h.snow_depth?.[i], 0)),
      cloudCoverPct: clamp(num(h.cloud_cover?.[i], 50), 0, 100),
      cloudLowPct: clamp(num(h.cloud_cover_low?.[i], 30), 0, 100),
      visibilityM: clamp(visibilityM, 30, 40000),
      visibilitySource: Number.isFinite(observedVis) ? 'observed' : 'derived',
      windMs: Math.max(0, num(h.wind_speed_10m?.[i], 0)),
      gustMs: Math.max(0, num(h.wind_gusts_10m?.[i], num(h.wind_speed_10m?.[i], 0) * 1.5)),
      windDirDeg: num(h.wind_direction_10m?.[i], 0),
      soilMoisture: clamp(num(h.soil_moisture_0_to_7cm?.[i], 0.25), 0.02, 0.65),
      soilTempC: num(h.soil_temperature_0cm?.[i], tempC),
      weatherCode: num(h.weather_code?.[i], 0),
    });
  }
  return out;
}

const num = (v, fallback) => (Number.isFinite(v) ? v : fallback);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const clamp01 = (v) => clamp(v, 0, 1);

/**
 * 視程が API から得られない場合の導出モデル（出典を明示して "derived" とラベルする）。
 *
 * 消散係数の加算則 1/V = 1/V_haze + k_rain·R^0.75 + k_snow·S^0.7 を用いる。
 *  - V_haze は相対湿度からの経験式（Gultepe et al. 2006 の RH–視程関係を単純化）
 *  - 降雪は同じ降水強度でも降雨よりはるかに強く視程を削る
 */
export function deriveVisibility({ rh, precipMmH, snowfallCmH, tempC, dewPointC }) {
  // 湿度由来のもや・霧
  const hazeKm = clamp(-41.5 * Math.log(rh / 100) * 1.0 + 0.9, 0.06, 35);
  let invV = 1 / hazeKm;

  // 気温と露点の差が小さいと放射霧が成立しやすい
  const spread = tempC - dewPointC;
  if (spread < 1.0) invV += (1.0 - Math.max(0, spread)) * 1.6;

  if (precipMmH > 0.02) invV += 0.24 * Math.pow(precipMmH, 0.75);
  if (snowfallCmH > 0.02) invV += 1.35 * Math.pow(snowfallCmH, 0.7);

  return clamp(1000 / invV, 40, 35000);
}

/* ------------------------------------------------------------------ */
/* 地表状態の導出                                                      */
/* ------------------------------------------------------------------ */

/**
 * @typedef {Object} GroundState
 * @property {'DRY'|'DAMP'|'MUD'|'FROZEN'|'SNOW'|'DEEP_SNOW'} label
 * @property {string} labelJa
 * @property {number} mudIndex   0=堅固 1=完全泥濘
 * @property {number} snowIndex  0=無雪 1=深雪
 * @property {number} freezeIndex 0=非凍結 1=完全凍結
 * @property {number} recentRain24hMm
 * @property {string[]} reasons  導出根拠（根拠パネル表示用）
 */

/**
 * 気象時系列から対象時刻の地表状態を導出する。
 * 泥濘（рас­путица）は瞬間値ではなく履歴で決まるため、前 24〜48 時間を参照する。
 *
 * @param {WeatherState[]} series
 * @param {number} idx 対象時刻のインデックス
 * @param {{mudSusceptibility:number}} profile シアター土壌プロファイル
 * @param {typeof PARAMS} params
 * @returns {GroundState}
 */
export function deriveGroundState(series, idx, profile, params = PARAMS) {
  const g = params.ground;
  const now = series[idx];
  const reasons = [];

  // --- 直近降水 ---------------------------------------------------
  const win = Math.min(g.recentRainWindowH, idx);
  let rain24 = 0;
  for (let i = idx - win; i <= idx; i++) rain24 += series[i]?.precipMmH ?? 0;

  // --- 凍結の進行度（気温が閾値を下回った持続時間で評価） ----------
  const lag = Math.min(g.freezeLagHours, idx);
  let coldHours = 0;
  let tempSum = 0;
  for (let i = idx - lag; i <= idx; i++) {
    const t = series[i]?.soilTempC ?? series[i]?.temperatureC ?? 0;
    tempSum += t;
    if (t <= g.freezeTempC) coldHours++;
  }
  const meanT = tempSum / (lag + 1);
  const duration = lag > 0 ? coldHours / (lag + 1) : now.temperatureC <= g.freezeTempC ? 1 : 0;
  const depth = clamp01((g.freezeTempC - meanT) / 6); // 何度下回っているか
  const freezeIndex = clamp01(duration * (0.35 + 0.65 * depth));

  // --- 泥濘度 -----------------------------------------------------
  const smNorm = clamp01((now.soilMoisture - g.soilMoistureDry) / (g.soilMoistureSaturated - g.soilMoistureDry));
  const rainBoost = Math.min(0.35, rain24 * g.recentRainMmToMud);
  const rawMud = clamp01((smNorm + rainBoost) * (profile?.mudSusceptibility ?? 1));
  const mudIndex = clamp01(rawMud * (1 - 0.92 * freezeIndex));

  // --- 積雪 -------------------------------------------------------
  const snowIndex = now.snowDepthM <= 0.02 ? 0 : clamp01(now.snowDepthM / g.snowDeepM);

  // --- ラベル判定 -------------------------------------------------
  /** @type {GroundState['label']} */
  let label;
  if (now.snowDepthM >= g.snowDeepM) label = 'DEEP_SNOW';
  else if (now.snowDepthM >= g.snowShallowM) label = 'SNOW';
  else if (freezeIndex > 0.45) label = 'FROZEN';
  else if (mudIndex > 0.62) label = 'MUD';
  else if (mudIndex > 0.30) label = 'DAMP';
  else label = 'DRY';

  reasons.push(`土壌体積含水率 ${now.soilMoisture.toFixed(3)} m³/m³ → 正規化泥濘 ${(smNorm * 100).toFixed(0)}%`);
  if (rain24 > 0.2) reasons.push(`直近${win}時間の積算降水 ${rain24.toFixed(1)} mm → 泥濘度 +${(rainBoost * 100).toFixed(0)}pt`);
  if (freezeIndex > 0.05) {
    reasons.push(
      `過去${lag}時間のうち ${coldHours}時間が ${g.freezeTempC}℃ 以下（平均地温 ${meanT.toFixed(1)}℃）→ 凍結度 ${(freezeIndex * 100).toFixed(0)}%。地耐力が回復し泥濘度を ${(rawMud * 100).toFixed(0)}% → ${(mudIndex * 100).toFixed(0)}% に低減`
    );
  }
  if (now.snowDepthM > 0.02) reasons.push(`積雪深 ${(now.snowDepthM * 100).toFixed(0)} cm → 積雪指数 ${(snowIndex * 100).toFixed(0)}%`);
  if (!reasons.length) reasons.push('降水・凍結・積雪のいずれも顕著でなく、地表は堅固と評価');

  return {
    label,
    labelJa: GROUND_LABEL_JA[label],
    mudIndex,
    snowIndex,
    freezeIndex,
    recentRain24hMm: rain24,
    reasons,
  };
}

export const GROUND_LABEL_JA = {
  DRY: '乾燥・堅固',
  DAMP: '湿潤',
  MUD: '泥濘（ラスプチッツァ）',
  FROZEN: '凍結',
  SNOW: '積雪',
  DEEP_SNOW: '深雪',
};

/* ------------------------------------------------------------------ */
/* 手動シナリオ用プリセット                                            */
/* ------------------------------------------------------------------ */

/**
 * ユーザーが手動で気象条件を組み立てるときの出発点。
 * 実データを使わずに「気象条件をパラメータとして動かす」ための入力（要求2）。
 */
export const WEATHER_PRESETS = [
  {
    id: 'clear-cold-frozen',
    name: '厳冬・晴天・地表凍結',
    hint: '視程良好かつ地面が固い。両者ともに能力を発揮しやすい条件。',
    state: mkState({ temperatureC: -9, humidityPct: 72, visibilityM: 20000, windMs: 3.5, gustMs: 6, precipMmH: 0, snowDepthM: 0.06, soilMoisture: 0.30, soilTempC: -7, cloudCoverPct: 10 }),
  },
  {
    id: 'rasputitsa',
    name: '泥濘期（ラスプチッツァ）',
    hint: '気温が氷点上、土壌が飽和。重車両の越野機動が困難になる典型条件。',
    state: mkState({ temperatureC: 5, humidityPct: 92, visibilityM: 9000, windMs: 4, gustMs: 7, precipMmH: 0.6, snowDepthM: 0, soilMoisture: 0.44, soilTempC: 4, cloudCoverPct: 90 }),
  },
  {
    id: 'dense-fog',
    name: '濃霧',
    hint: '視程数百メートル。光学捜索が成立せず、無人機の捜索半径が崩壊する。',
    state: mkState({ temperatureC: 2, humidityPct: 99, visibilityM: 260, windMs: 1.5, gustMs: 3, precipMmH: 0.1, snowDepthM: 0, soilMoisture: 0.36, soilTempC: 2, cloudCoverPct: 100 }),
  },
  {
    id: 'gale',
    name: '強風・突風',
    hint: '突風が小型機の運用限界を超え、発進そのものが抑制される。',
    state: mkState({ temperatureC: 6, humidityPct: 65, visibilityM: 24000, windMs: 12, gustMs: 19, precipMmH: 0, snowDepthM: 0, soilMoisture: 0.26, soilTempC: 6, cloudCoverPct: 40 }),
  },
  {
    id: 'wet-snow',
    name: '湿雪・低視程',
    hint: '降雪が視程と光学系を同時に損ない、積雪が越野機動も鈍らせる複合条件。',
    state: mkState({ temperatureC: -1, humidityPct: 95, visibilityM: 1200, windMs: 7, gustMs: 12, precipMmH: 1.4, snowfallMmH: 1.2, snowDepthM: 0.28, soilMoisture: 0.34, soilTempC: -1, cloudCoverPct: 100 }),
  },
  {
    id: 'summer-dry',
    name: '盛夏・乾燥',
    hint: '地表が固く砂塵が立つ。視程は良いが機動が砂塵で露見しやすい。',
    state: mkState({ temperatureC: 29, humidityPct: 40, visibilityM: 26000, windMs: 5, gustMs: 9, precipMmH: 0, snowDepthM: 0, soilMoisture: 0.13, soilTempC: 34, cloudCoverPct: 15 }),
  },
];

function mkState(partial) {
  /** @type {WeatherState} */
  const base = {
    timeIso: new Date().toISOString(),
    temperatureC: 5,
    dewPointC: 3,
    humidityPct: 80,
    precipMmH: 0,
    snowfallMmH: 0,
    snowDepthM: 0,
    cloudCoverPct: 50,
    cloudLowPct: 30,
    visibilityM: 15000,
    visibilitySource: 'derived',
    windMs: 4,
    gustMs: 7,
    windDirDeg: 270,
    soilMoisture: 0.28,
    soilTempC: 5,
    weatherCode: 0,
  };
  const s = { ...base, ...partial };
  // 露点は湿度と整合させる（Magnus 式の逆算）
  s.dewPointC = dewPointFromRh(s.temperatureC, s.humidityPct);
  return s;
}

/** Magnus 式による露点計算 */
export function dewPointFromRh(tempC, rhPct) {
  const a = 17.625;
  const b = 243.04;
  const rh = clamp(rhPct, 1, 100) / 100;
  const g = Math.log(rh) + (a * tempC) / (b + tempC);
  return (b * g) / (a - g);
}

/**
 * 手動プリセットから 48 時間分の擬似時系列を作る。
 * 地表状態の導出は履歴を必要とするため、指定条件が一定時間継続していたものとして扱う。
 */
export function synthesizeSeries(state, hours = 49) {
  const out = [];
  const t0 = Date.now() - hours * 3600_000;
  for (let i = 0; i < hours; i++) {
    out.push({ ...state, timeIso: new Date(t0 + i * 3600_000).toISOString() });
  }
  return out;
}

/**
 * 予報不確実性に基づく摂動（FR-03）。
 * 試行ごとに気象値をわずかに揺らし、「予報が外れうる幅」を勝率の分散に反映させる。
 * @param {WeatherState} w
 * @param {() => number} rand 0..1 の一様乱数
 */
export function perturbWeather(w, rand, sigma = PARAMS.sim.forecastSigma) {
  const g = () => {
    // Box–Muller
    const u = Math.max(1e-9, rand());
    const v = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  return {
    ...w,
    visibilityM: clamp(w.visibilityM * Math.exp(g() * sigma.visibilityRel), 30, 40000),
    windMs: Math.max(0, w.windMs + g() * sigma.windAbs),
    gustMs: Math.max(0, w.gustMs + g() * sigma.windAbs * 1.4),
    precipMmH: Math.max(0, w.precipMmH * (1 + g() * sigma.precipRel)),
    temperatureC: w.temperatureC + g() * sigma.tempAbs,
    soilMoisture: clamp(w.soilMoisture + g() * sigma.soilMoistureAbs, 0.02, 0.65),
  };
}

/** WMO 天気コード → 日本語 */
export function weatherCodeJa(code) {
  const map = {
    0: '快晴', 1: '晴れ', 2: '薄曇', 3: '曇り',
    45: '霧', 48: '着氷性の霧',
    51: '霧雨(弱)', 53: '霧雨(並)', 55: '霧雨(強)',
    56: '着氷性霧雨(弱)', 57: '着氷性霧雨(強)',
    61: '雨(弱)', 63: '雨(並)', 65: '雨(強)',
    66: '着氷性の雨(弱)', 67: '着氷性の雨(強)',
    71: '雪(弱)', 73: '雪(並)', 75: '雪(強)', 77: '霧雪',
    80: 'にわか雨(弱)', 81: 'にわか雨(並)', 82: 'にわか雨(激)',
    85: 'にわか雪(弱)', 86: 'にわか雪(強)',
    95: '雷雨', 96: '雷雨(雹弱)', 99: '雷雨(雹強)',
  };
  return map[code] ?? `コード${code}`;
}
