/**
 * 地形レイヤの導出と経路計画
 *
 * ベイク済み DEM（標高）と OSM 地物マスクから、シミュレーションが直接使う派生量
 * （傾斜・遮蔽度・通行性・機動経路）を計算する。
 *
 * 気象の影響はここに合流する:
 *   泥濘・積雪・凍結は「同じ地形の通行コストを別物に変える」。
 *   その結果、最短経路そのものが気象によって切り替わる（道路拘束 ⇄ 越野機動）。
 */

import { GRID_N } from './theaters.js';

/**
 * @typedef {Object} Terrain
 * @property {number} n
 * @property {number} cellM        セル一辺の実長(m)
 * @property {Float32Array} elev
 * @property {Float32Array} slopeDeg
 * @property {Uint8Array} road     0..3
 * @property {Uint8Array} water    0..3
 * @property {Uint8Array} forest   0/1
 * @property {Uint8Array} urban    0/1
 * @property {Float32Array} concealment 0..1（上空からの被発見しにくさ）
 * @property {Float32Array} relief  局所起伏(m)
 */

/**
 * ベイク済み JSON から派生レイヤを構築する。
 * @param {any} raw public/data/theaters/<id>.json の中身
 * @returns {Terrain}
 */
export function buildTerrain(raw) {
  const n = raw.n ?? GRID_N;
  const cellM = (raw.sizeKm * 1000) / (n - 1);
  const elev = Float32Array.from(raw.elevation);

  const road = Uint8Array.from(raw.masks.road);
  const water = Uint8Array.from(raw.masks.water);
  const forest = Uint8Array.from(raw.masks.forest);
  const urban = Uint8Array.from(raw.masks.urban);

  // --- 傾斜（中央差分） -------------------------------------------
  const slopeDeg = new Float32Array(n * n);
  const relief = new Float32Array(n * n);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const i = y * n + x;
      const xm = elev[y * n + Math.max(0, x - 1)];
      const xp = elev[y * n + Math.min(n - 1, x + 1)];
      const ym = elev[Math.max(0, y - 1) * n + x];
      const yp = elev[Math.min(n - 1, y + 1) * n + x];
      const dzdx = (xp - xm) / (2 * cellM);
      const dzdy = (yp - ym) / (2 * cellM);
      slopeDeg[i] = (Math.atan(Math.hypot(dzdx, dzdy)) * 180) / Math.PI;

      // 局所起伏（3x3 の標高レンジ）— 地形陰の目安
      let lo = Infinity;
      let hi = -Infinity;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const v = elev[clampI(y + dy, n) * n + clampI(x + dx, n)];
          lo = Math.min(lo, v);
          hi = Math.max(hi, v);
        }
      }
      relief[i] = hi - lo;
    }
  }

  // --- 遮蔽度（上空からの視認しにくさ） ---------------------------
  // 樹冠と市街地が支配的。地形起伏は上空視には効きにくいので寄与を小さくする。
  const concealment = new Float32Array(n * n);
  for (let i = 0; i < n * n; i++) {
    let c = 0.08; // 開豁地の基礎値（畝・草丈・排水路などの微地形）
    if (forest[i]) c = Math.max(c, 0.72);
    if (urban[i]) c = Math.max(c, 0.66);
    if (road[i] >= 2 && !forest[i] && !urban[i]) c = Math.min(c, 0.05); // 舗装路上は最も露出する
    c += Math.min(0.12, relief[i] / 220); // 谷筋・切通しのわずかな寄与
    concealment[i] = Math.min(0.9, c);
  }

  return { n, cellM, elev, slopeDeg, road, water, forest, urban, concealment, relief };
}

const clampI = (v, n) => Math.min(n - 1, Math.max(0, v));

/* ------------------------------------------------------------------ */
/* 通行性                                                              */
/* ------------------------------------------------------------------ */

/**
 * 地表状態に応じた、あるセルの実効走行速度 (km/h) を返す。
 * これが「気象 → 地形 → 機動」の連結点。
 *
 * @param {Terrain} T
 * @param {number} i セルインデックス
 * @param {import('./weather.js').GroundState} ground
 * @param {typeof import('./params.js').PARAMS} params
 * @returns {number} km/h（0 は通行不能）
 */
export function cellSpeedKmh(T, i, ground, params) {
  const m = params.tank.mobility;
  const onRoad = T.road[i] > 0;
  const paved = T.road[i] >= 2;

  // 水域は不通（橋梁＝道路ランク2以上が重なるセルのみ通過可）。
  // ランク3以上＝本流・湖沼のみを障害とし、小川・用水路（ランク2以下）は
  // 車両にとって決定的な障害ではないため通行可能として扱う。
  if (T.water[i] >= 3 && !paved) return 0;
  if (T.slopeDeg[i] > m.maxSlopeDeg) return 0;

  let base;
  if (onRoad) {
    // 舗装路は泥濘の影響を受けにくい。未舗装農道(rank 0)は野外に近い挙動。
    if (paved) {
      base = lerp3(m.roadDry, m.roadWet, m.roadMud, ground.mudIndex);
    } else {
      base = lerp(m.crossDry, m.crossMud, ground.mudIndex) * 1.15;
    }
  } else {
    if (ground.snowIndex > 0.001) {
      const snowSpeed = lerp(m.snowShallow, m.snowDeep, ground.snowIndex);
      const frozenGain = lerp(1.0, 1.12, ground.freezeIndex);
      base = snowSpeed * frozenGain;
    } else if (ground.freezeIndex > 0.45) {
      base = m.crossFrozen;
    } else {
      base = lerp3(m.crossDry, m.crossDamp, m.crossMud, ground.mudIndex);
    }
  }

  // 勾配ペナルティ
  const slopeFactor = Math.max(0.15, 1 - T.slopeDeg[i] * m.slopePenaltyPerDeg);
  // 森林内は迂回・障害物で減速（市街地も同様）
  const coverFactor = T.forest[i] && !onRoad ? 0.55 : T.urban[i] && !onRoad ? 0.6 : 1;

  return base * slopeFactor * coverFactor;
}

const lerp = (a, b, t) => a + (b - a) * Math.min(1, Math.max(0, t));
/** 3 点区分線形: t=0→a, t=0.5→b, t=1→c */
const lerp3 = (a, b, c, t) => (t <= 0.5 ? lerp(a, b, t * 2) : lerp(b, c, (t - 0.5) * 2));

/**
 * 越野走行1kmあたりのスタック発生率。
 * @returns {number} 0..1
 */
export function bogRatePerKm(T, i, ground, params) {
  const m = params.tank.mobility;
  if (T.road[i] >= 2) return m.bogPerKmDry * 0.15; // 舗装路上ではほぼ起きない
  let r = lerp(m.bogPerKmDry, m.bogPerKmMud, ground.mudIndex);
  if (ground.snowIndex > 0.4) r = Math.max(r, lerp(m.bogPerKmDry, m.bogPerKmSnowDeep, ground.snowIndex));
  r *= 1 - 0.85 * ground.freezeIndex; // 凍結すると沈下しない
  return Math.max(0, r);
}

/* ------------------------------------------------------------------ */
/* 経路計画（A*）                                                      */
/* ------------------------------------------------------------------ */

/** 単純なバイナリヒープ */
class MinHeap {
  constructor() {
    this.k = [];
    this.v = [];
  }
  get size() {
    return this.k.length;
  }
  push(key, val) {
    this.k.push(key);
    this.v.push(val);
    let i = this.k.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.k[p] <= this.k[i]) break;
      this.#swap(p, i);
      i = p;
    }
  }
  pop() {
    const top = this.v[0];
    const lk = this.k.pop();
    const lv = this.v.pop();
    if (this.k.length) {
      this.k[0] = lk;
      this.v[0] = lv;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let s = i;
        if (l < this.k.length && this.k[l] < this.k[s]) s = l;
        if (r < this.k.length && this.k[r] < this.k[s]) s = r;
        if (s === i) break;
        this.#swap(s, i);
        i = s;
      }
    }
    return top;
  }
  #swap(a, b) {
    [this.k[a], this.k[b]] = [this.k[b], this.k[a]];
    [this.v[a], this.v[b]] = [this.v[b], this.v[a]];
  }
}

const NEIGHBORS = [
  [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
  [1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [-1, -1, Math.SQRT2],
];

/**
 * 機動経路を A* で求める。コストは「所要時間 + 露出ペナルティ」。
 *
 * @param {Terrain} T
 * @param {number} startIdx
 * @param {number} goalIdx
 * @param {import('./weather.js').GroundState} ground
 * @param {typeof import('./params.js').PARAMS} params
 * @param {{roadBias?:number, exposureAversion?:number}} opts
 *   roadBias        道路利用への選好（0=無関心, 1=強く道路を選ぶ）
 *   exposureAversion 遮蔽の少ない経路を避ける度合い
 * @returns {{path:number[], timeH:number, distKm:number, crossCountryKm:number, roadKm:number}|null}
 */
export function planRoute(T, startIdx, goalIdx, ground, params, opts = {}) {
  const { roadBias = 0.5, exposureAversion = 0.35 } = opts;
  const n = T.n;
  const N = n * n;
  const g = new Float32Array(N).fill(Infinity);
  const came = new Int32Array(N).fill(-1);
  const closed = new Uint8Array(N);

  const gx = (i) => i % n;
  const gy = (i) => (i / n) | 0;

  // ヒューリスティック: 最良速度での直線所要時間（許容的）
  const bestKmh = Math.max(
    params.tank.mobility.roadDry,
    params.tank.mobility.crossDry,
    params.tank.mobility.crossFrozen
  );
  const h = (i) => {
    const dx = gx(i) - gx(goalIdx);
    const dy = gy(i) - gy(goalIdx);
    return (Math.hypot(dx, dy) * T.cellM) / 1000 / bestKmh;
  };

  const open = new MinHeap();
  g[startIdx] = 0;
  open.push(h(startIdx), startIdx);

  while (open.size) {
    const cur = open.pop();
    if (closed[cur]) continue;
    closed[cur] = 1;
    if (cur === goalIdx) break;

    const cx = gx(cur);
    const cy = gy(cur);
    for (const [dx, dy, diag] of NEIGHBORS) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= n || ny >= n) continue;
      const ni = ny * n + nx;
      if (closed[ni]) continue;

      const kmh = cellSpeedKmh(T, ni, ground, params);
      if (kmh <= 0.05) continue;

      const distKm = (diag * T.cellM) / 1000;
      let cost = distKm / kmh; // 所要時間(h)

      // 道路選好: 道路上の移動を割安に見せる
      if (T.road[ni] > 0) cost *= 1 - 0.35 * roadBias;
      else cost *= 1 + 0.25 * roadBias;

      // 露出回避: 遮蔽の乏しいセルにペナルティ
      cost *= 1 + exposureAversion * (1 - T.concealment[ni]);

      // スタックリスクを時間コストに換算（回収時間の期待値）
      const bog = bogRatePerKm(T, ni, ground, params) * distKm;
      cost += bog * ((params.tank.mobility.bogRecoveryTicks * params.sim.tickMinutes) / 60);

      const tentative = g[cur] + cost;
      if (tentative < g[ni]) {
        g[ni] = tentative;
        came[ni] = cur;
        open.push(tentative + h(ni), ni);
      }
    }
  }

  if (came[goalIdx] < 0 && startIdx !== goalIdx) return null;

  const path = [];
  for (let i = goalIdx; i !== -1; i = came[i]) {
    path.push(i);
    if (i === startIdx) break;
  }
  path.reverse();
  if (path[0] !== startIdx) return null;

  // 経路の実測量
  let distKm = 0;
  let roadKm = 0;
  let crossKm = 0;
  let timeH = 0;
  for (let k = 1; k < path.length; k++) {
    const a = path[k - 1];
    const b = path[k];
    const diag = gx(a) !== gx(b) && gy(a) !== gy(b) ? Math.SQRT2 : 1;
    const d = (diag * T.cellM) / 1000;
    distKm += d;
    if (T.road[b] > 0) roadKm += d;
    else crossKm += d;
    const kmh = cellSpeedKmh(T, b, ground, params);
    timeH += d / Math.max(0.5, kmh);
  }

  return { path, timeH, distKm, crossCountryKm: crossKm, roadKm };
}

/* ------------------------------------------------------------------ */
/* ユーティリティ                                                      */
/* ------------------------------------------------------------------ */

/** 緯度経度をグリッドインデックスに変換（最近傍、通行可能セルへスナップ） */
export function lonLatToIndex(T, bbox, lon, lat) {
  const n = T.n;
  const x = Math.round(((lon - bbox.west) / (bbox.east - bbox.west)) * (n - 1));
  const y = Math.round(((lat - bbox.south) / (bbox.north - bbox.south)) * (n - 1));
  return clampI(y, n) * n + clampI(x, n);
}

/** 水域を避けた最寄りの陸上セルへスナップ */
export function snapToLand(T, idx, maxRing = 8) {
  if (T.water[idx] < 3) return idx;
  const n = T.n;
  const x0 = idx % n;
  const y0 = (idx / n) | 0;
  for (let r = 1; r <= maxRing; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const x = x0 + dx;
        const y = y0 + dy;
        if (x < 0 || y < 0 || x >= n || y >= n) continue;
        const i = y * n + x;
        if (T.water[i] < 3) return i;
      }
    }
  }
  return idx;
}

/** セル間の距離(m) */
export function cellDistanceM(T, a, b) {
  const n = T.n;
  const dx = (a % n) - (b % n);
  const dy = ((a / n) | 0) - ((b / n) | 0);
  return Math.hypot(dx, dy) * T.cellM;
}

/**
 * OSINT／根拠パネル用の地形サマリー統計。
 * @param {Terrain} T
 */
export function terrainStats(T) {
  const N = T.n * T.n;
  let sumSlope = 0;
  let forest = 0;
  let urban = 0;
  let water = 0;
  let road = 0;
  let lo = Infinity;
  let hi = -Infinity;
  let openCells = 0;
  for (let i = 0; i < N; i++) {
    sumSlope += T.slopeDeg[i];
    if (T.forest[i]) forest++;
    if (T.urban[i]) urban++;
    if (T.water[i] >= 3) water++;
    if (T.road[i] > 0) road++;
    if (T.concealment[i] < 0.2) openCells++;
    lo = Math.min(lo, T.elev[i]);
    hi = Math.max(hi, T.elev[i]);
  }
  return {
    meanSlopeDeg: sumSlope / N,
    forestPct: (forest / N) * 100,
    urbanPct: (urban / N) * 100,
    waterPct: (water / N) * 100,
    roadPct: (road / N) * 100,
    openPct: (openCells / N) * 100,
    elevMinM: lo,
    elevMaxM: hi,
    reliefM: hi - lo,
  };
}
