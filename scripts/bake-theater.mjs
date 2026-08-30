#!/usr/bin/env node
/**
 * シアター地形データのベイク処理
 *
 * 取得元（いずれも公開・APIキー不要）:
 *   - 標高: OpenTopoData / Mapzen Terrain Tiles (SRTM 等の統合 DEM) を第一候補、
 *           Open-Meteo Elevation API (Copernicus DEM GLO-90) をフォールバック
 *   - 地物: OpenStreetMap Overpass API (© OpenStreetMap contributors, ODbL 1.0)
 *
 * 出力: public/data/theaters/<id>.json
 *
 * 使い方:
 *   node scripts/bake-theater.mjs                # 全シアター（既存はスキップ）
 *   node scripts/bake-theater.mjs --all --force  # 全シアター強制再取得
 *   node scripts/bake-theater.mjs donbas-ridge
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { THEATERS, GRID_N } from '../src/core/theaters.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(__dirname, '..', 'public', 'data', 'theaters');
const CACHE_DIR = path.resolve(__dirname, '..', '.cache');

const OPENTOPO_URL = 'https://api.opentopodata.org/v1/mapzen';
const OPENMETEO_ELEV_URL = 'https://api.open-meteo.com/v1/elevation';
const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

const args = process.argv.slice(2);
const force = args.includes('--force');
const explicit = args.filter((a) => !a.startsWith('--'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/* 標高グリッド                                                        */
/* ------------------------------------------------------------------ */

const UA = { 'User-Agent': 'meteo-tactical-mas/1.0 (hackathon research build)' };

/** OpenTopoData: 100座標/リクエスト・1リクエスト/秒 */
async function elevationBatchOpenTopo(chunk) {
  const locs = chunk.map((p) => `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`).join('|');
  const res = await fetch(`${OPENTOPO_URL}?locations=${locs}`, { headers: UA });
  if (!res.ok) throw new Error(`OpenTopoData HTTP ${res.status}`);
  const json = await res.json();
  if (!Array.isArray(json.results) || json.results.length !== chunk.length) {
    throw new Error(`OpenTopoData returned ${json.results?.length} of ${chunk.length}`);
  }
  return json.results.map((r) => r.elevation);
}

/** Open-Meteo Elevation（フォールバック） */
async function elevationBatchOpenMeteo(chunk) {
  const lats = chunk.map((p) => p.lat.toFixed(5)).join(',');
  const lons = chunk.map((p) => p.lon.toFixed(5)).join(',');
  const res = await fetch(`${OPENMETEO_ELEV_URL}?latitude=${lats}&longitude=${lons}`, { headers: UA });
  if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}`);
  const json = await res.json();
  if (!Array.isArray(json.elevation) || json.elevation.length !== chunk.length) {
    throw new Error(`Open-Meteo returned ${json.elevation?.length} of ${chunk.length}`);
  }
  return json.elevation;
}

/**
 * 標高グリッドを取得する。
 * - 429 / 5xx は指数バックオフ（最大 90 秒）で待機して再試行
 * - 取得済みバッチは .cache に保存し、中断しても再開できる
 */
async function fetchElevationGrid(theaterId, bbox, n) {
  /** @type {{lat:number, lon:number}[]} */
  const pts = [];
  for (let j = 0; j < n; j++) {
    const lat = bbox.south + ((bbox.north - bbox.south) * j) / (n - 1);
    for (let i = 0; i < n; i++) {
      const lon = bbox.west + ((bbox.east - bbox.west) * i) / (n - 1);
      pts.push({ lat, lon });
    }
  }

  const BATCH = 100;
  const cachePath = path.join(CACHE_DIR, `elev-${theaterId}-${n}.json`);
  await fs.mkdir(CACHE_DIR, { recursive: true });

  /** @type {(number|null)[]} */
  let out = new Array(pts.length).fill(null);
  let source = 'OpenTopoData / Mapzen Terrain Tiles';
  try {
    const cached = JSON.parse(await fs.readFile(cachePath, 'utf8'));
    if (Array.isArray(cached.values) && cached.values.length === pts.length) {
      out = cached.values;
      source = cached.source ?? source;
      const have = out.filter((v) => v !== null).length;
      if (have) console.log(`    キャッシュから ${have}/${pts.length} 点を再開`);
    }
  } catch {
    /* キャッシュ無し */
  }

  const providers = [
    { name: 'OpenTopoData / Mapzen Terrain Tiles', fn: elevationBatchOpenTopo, pace: 1100 },
    { name: 'Open-Meteo Elevation (Copernicus DEM GLO-90)', fn: elevationBatchOpenMeteo, pace: 2500 },
  ];
  let providerIdx = 0;

  const total = pts.length;
  for (let s = 0; s < total; s += BATCH) {
    const chunk = pts.slice(s, s + BATCH);
    if (out.slice(s, s + chunk.length).every((v) => v !== null)) continue;

    let ok = false;
    let backoff = 3000;
    for (let attempt = 0; attempt < 7 && !ok; attempt++) {
      const provider = providers[providerIdx];
      try {
        const values = await provider.fn(chunk);
        for (let k = 0; k < chunk.length; k++) out[s + k] = values[k];
        source = provider.name;
        ok = true;
        await sleep(provider.pace);
      } catch (e) {
        const rateLimited = /429|HTTP 5\d\d/.test(e.message);
        process.stdout.write(`\n    ${provider.name}: ${e.message} — ${rateLimited ? `${(backoff / 1000).toFixed(0)}秒待機` : '別ソースへ切替'}\n`);
        if (rateLimited) {
          await sleep(backoff);
          backoff = Math.min(backoff * 2, 90_000);
          // 2回連続で詰まったら別プロバイダへ
          if (attempt >= 2) providerIdx = (providerIdx + 1) % providers.length;
        } else {
          providerIdx = (providerIdx + 1) % providers.length;
          await sleep(1500);
        }
      }
    }
    if (!ok) {
      await fs.writeFile(cachePath, JSON.stringify({ values: out, source }));
      throw new Error(`標高取得に失敗（オフセット ${s}）。進捗はキャッシュ済み — 再実行で再開します。`);
    }

    const done = out.filter((v) => v !== null).length;
    await fs.writeFile(cachePath, JSON.stringify({ values: out, source }));
    process.stdout.write(`\r    標高 ${done}/${total} (${((done / total) * 100).toFixed(0)}%) [${source.split(' ')[0]}]      `);
  }
  process.stdout.write('\n');
  return { values: out.map((v) => (Number.isFinite(v) ? v : 0)), source };
}

/* ------------------------------------------------------------------ */
/* OSM 地物                                                            */
/* ------------------------------------------------------------------ */

const OVERPASS_QUERY = (bbox) => `
[out:json][timeout:180];
(
  way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|track)$"](${bbox.south},${bbox.west},${bbox.north},${bbox.east});
  way["waterway"~"^(river|stream|canal|ditch)$"](${bbox.south},${bbox.west},${bbox.north},${bbox.east});
  way["natural"="water"](${bbox.south},${bbox.west},${bbox.north},${bbox.east});
  way["landuse"="reservoir"](${bbox.south},${bbox.west},${bbox.north},${bbox.east});
  way["landuse"="forest"](${bbox.south},${bbox.west},${bbox.north},${bbox.east});
  way["natural"="wood"](${bbox.south},${bbox.west},${bbox.north},${bbox.east});
  way["landuse"~"^(residential|industrial|retail|farmyard)$"](${bbox.south},${bbox.west},${bbox.north},${bbox.east});
);
out geom;
`;

async function fetchOSM(bbox) {
  const body = 'data=' + encodeURIComponent(OVERPASS_QUERY(bbox));
  let lastErr;
  for (const endpoint of OVERPASS_ENDPOINTS) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': 'meteo-tactical-mas/1.0 (hackathon research build)',
          },
          body,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
      } catch (e) {
        lastErr = e;
        console.warn(`\n    Overpass ${endpoint} 失敗 (${e.message}) — リトライ`);
        await sleep(4000);
      }
    }
  }
  throw lastErr;
}

/** 道路クラス → 通行性ランク */
function roadRank(tags) {
  const h = tags.highway;
  if (['motorway', 'trunk', 'primary'].includes(h)) return 3;
  if (['secondary', 'tertiary'].includes(h)) return 2;
  if (['unclassified', 'residential'].includes(h)) return 1;
  return 0; // track（未舗装農道）— 泥濘に極めて弱い
}

function classifyWay(tags) {
  if (tags.highway) return { kind: 'road', rank: roadRank(tags), name: tags.name };
  if (tags.waterway) return { kind: 'river', rank: tags.waterway === 'river' ? 2 : 1, name: tags.name };
  if (tags.natural === 'water' || tags.landuse === 'reservoir') return { kind: 'waterbody', rank: 2 };
  if (tags.landuse === 'forest' || tags.natural === 'wood') return { kind: 'forest', rank: 1 };
  if (['residential', 'industrial', 'retail', 'farmyard'].includes(tags.landuse)) return { kind: 'urban', rank: 1 };
  return null;
}

/** Douglas–Peucker 簡略化（度単位の許容誤差） */
function simplify(points, tol) {
  if (points.length < 3) return points;
  let maxD = 0;
  let idx = 0;
  const [ax, ay] = points[0];
  const [bx, by] = points[points.length - 1];
  for (let i = 1; i < points.length - 1; i++) {
    const [px, py] = points[i];
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let d;
    if (len2 === 0) {
      d = Math.hypot(px - ax, py - ay);
    } else {
      const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
      d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
    }
    if (d > maxD) {
      maxD = d;
      idx = i;
    }
  }
  if (maxD <= tol) return [points[0], points[points.length - 1]];
  return [
    ...simplify(points.slice(0, idx + 1), tol).slice(0, -1),
    ...simplify(points.slice(idx), tol),
  ];
}

/* ------------------------------------------------------------------ */
/* ラスタライズ                                                        */
/* ------------------------------------------------------------------ */

function makeRasterizer(bbox, n) {
  const toGrid = (lon, lat) => [
    ((lon - bbox.west) / (bbox.east - bbox.west)) * (n - 1),
    ((lat - bbox.south) / (bbox.north - bbox.south)) * (n - 1),
  ];

  /** 線分を太さ付きでラスタライズ */
  function stampLine(buf, pts, value, radius) {
    for (let i = 0; i < pts.length - 1; i++) {
      const [x0, y0] = toGrid(pts[i][0], pts[i][1]);
      const [x1, y1] = toGrid(pts[i + 1][0], pts[i + 1][1]);
      const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) * 2));
      for (let s = 0; s <= steps; s++) {
        const x = x0 + ((x1 - x0) * s) / steps;
        const y = y0 + ((y1 - y0) * s) / steps;
        for (let dy = -radius; dy <= radius; dy++) {
          for (let dx = -radius; dx <= radius; dx++) {
            const gx = Math.round(x + dx);
            const gy = Math.round(y + dy);
            if (gx < 0 || gy < 0 || gx >= n || gy >= n) continue;
            const idx = gy * n + gx;
            if (buf[idx] < value) buf[idx] = value;
          }
        }
      }
    }
  }

  /** 閉多角形を塗る（偶奇規則） */
  function fillPolygon(buf, ring, value) {
    const g = ring.map(([lon, lat]) => toGrid(lon, lat));
    let minY = Infinity;
    let maxY = -Infinity;
    for (const [, y] of g) {
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
    const y0 = Math.max(0, Math.floor(minY));
    const y1 = Math.min(n - 1, Math.ceil(maxY));
    for (let py = y0; py <= y1; py++) {
      const xs = [];
      for (let i = 0, j = g.length - 1; i < g.length; j = i++) {
        const [xi, yi] = g[i];
        const [xj, yj] = g[j];
        if (yi > py !== yj > py) xs.push(xi + ((py - yi) / (yj - yi)) * (xj - xi));
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const sx = Math.max(0, Math.ceil(xs[k]));
        const ex = Math.min(n - 1, Math.floor(xs[k + 1]));
        for (let px = sx; px <= ex; px++) {
          const idx = py * n + px;
          if (buf[idx] < value) buf[idx] = value;
        }
      }
    }
  }

  return { toGrid, stampLine, fillPolygon };
}

/* ------------------------------------------------------------------ */
/* メイン                                                              */
/* ------------------------------------------------------------------ */

async function bake(theater) {
  const n = GRID_N;
  const bbox = theater.bbox;
  const outPath = path.join(OUT_DIR, `${theater.id}.json`);

  if (!force) {
    try {
      await fs.access(outPath);
      console.log(`  → ${theater.id}: 既存データあり（--force で再取得）`);
      return;
    } catch {
      /* まだ無い */
    }
  }

  console.log(`\n■ ${theater.name} (${theater.id})`);
  console.log(`    bbox S${bbox.south.toFixed(4)} W${bbox.west.toFixed(4)} N${bbox.north.toFixed(4)} E${bbox.east.toFixed(4)}`);

  const { values: elevation, source: elevSource } = await fetchElevationGrid(theater.id, bbox, n);

  console.log('    OSM 地物を取得中…');
  const osm = await fetchOSM(bbox);
  console.log(`    OSM 要素 ${osm.elements?.length ?? 0} 件`);

  // ---- 地物ベクタ整理 -------------------------------------------------
  const vectors = { roads: [], rivers: [], forests: [], urban: [], water: [] };
  // ---- マスク（0..3 のランク） ---------------------------------------
  const roadMask = new Uint8Array(n * n);
  const waterMask = new Uint8Array(n * n);
  const forestMask = new Uint8Array(n * n);
  const urbanMask = new Uint8Array(n * n);

  const rast = makeRasterizer(bbox, n);
  const TOL = (bbox.east - bbox.west) / (n * 3); // グリッド1/3セル相当

  for (const el of osm.elements ?? []) {
    if (el.type !== 'way' || !el.geometry) continue;
    const cls = classifyWay(el.tags ?? {});
    if (!cls) continue;
    let pts = el.geometry.map((g) => [g.lon, g.lat]);
    if (pts.length < 2) continue;
    pts = simplify(pts, TOL);

    const closed =
      pts.length > 3 &&
      Math.abs(pts[0][0] - pts[pts.length - 1][0]) < 1e-9 &&
      Math.abs(pts[0][1] - pts[pts.length - 1][1]) < 1e-9;

    switch (cls.kind) {
      case 'road':
        vectors.roads.push({ r: cls.rank, p: round6(pts) });
        rast.stampLine(roadMask, pts, cls.rank || 1, cls.rank >= 3 ? 1 : 0);
        break;
      case 'river':
        vectors.rivers.push({ r: cls.rank, p: round6(pts) });
        rast.stampLine(waterMask, pts, cls.rank + 1, cls.rank >= 2 ? 1 : 0);
        break;
      case 'waterbody':
        vectors.water.push({ p: round6(pts) });
        if (closed) rast.fillPolygon(waterMask, pts, 3);
        else rast.stampLine(waterMask, pts, 3, 1);
        break;
      case 'forest':
        vectors.forests.push({ p: round6(pts) });
        if (closed) rast.fillPolygon(forestMask, pts, 1);
        break;
      case 'urban':
        vectors.urban.push({ p: round6(pts) });
        if (closed) rast.fillPolygon(urbanMask, pts, 1);
        break;
    }
  }

  // 道路が水域を横切る箇所＝橋梁／渡河点として通行可能に戻す
  const crossings = [];
  for (let i = 0; i < n * n; i++) {
    if (roadMask[i] >= 2 && waterMask[i] >= 2) {
      crossings.push(i);
    }
  }

  const stats = {
    elevMin: Math.min(...elevation),
    elevMax: Math.max(...elevation),
    roadCells: roadMask.reduce((a, v) => a + (v > 0 ? 1 : 0), 0),
    waterCells: waterMask.reduce((a, v) => a + (v > 0 ? 1 : 0), 0),
    forestCells: forestMask.reduce((a, v) => a + (v > 0 ? 1 : 0), 0),
    urbanCells: urbanMask.reduce((a, v) => a + (v > 0 ? 1 : 0), 0),
    crossings: crossings.length,
  };

  const payload = {
    schema: 'meteo-tactical-mas/theater@1',
    id: theater.id,
    name: theater.name,
    nameEn: theater.nameEn,
    bakedAt: new Date().toISOString(),
    bbox,
    n,
    sizeKm: theater.sizeKm,
    center: theater.center,
    profile: theater.profile,
    analysisPoints: theater.analysisPoints,
    elevSource,
    elevation: elevation.map((v) => Math.round(v)),
    masks: {
      road: Array.from(roadMask),
      water: Array.from(waterMask),
      forest: Array.from(forestMask),
      urban: Array.from(urbanMask),
    },
    crossings,
    vectors,
    stats,
    sources: [
      {
        label: '標高 (DEM)',
        via: elevSource,
        url: elevSource.startsWith('OpenTopoData')
          ? 'https://www.opentopodata.org/datasets/mapzen/'
          : 'https://open-meteo.com/en/docs/elevation-api',
        license: elevSource.startsWith('OpenTopoData')
          ? 'Mapzen Terrain Tiles (SRTM/NED/EU-DEM 等の統合) — CC BY 4.0 / パブリックドメイン混在'
          : 'ESA / Copernicus — 無償・再配布可',
      },
      {
        label: 'OpenStreetMap（道路・河川・森林・市街地）',
        via: 'Overpass API',
        url: 'https://www.openstreetmap.org/copyright',
        license: '© OpenStreetMap contributors, ODbL 1.0',
      },
    ],
  };

  await fs.mkdir(OUT_DIR, { recursive: true });
  await fs.writeFile(outPath, JSON.stringify(payload));
  const kb = ((await fs.stat(outPath)).size / 1024).toFixed(0);
  console.log(`    ✔ 保存 ${path.relative(process.cwd(), outPath)} (${kb} KB)`);
  console.log(`      標高 ${stats.elevMin}–${stats.elevMax}m / 道路${stats.roadCells} 水域${stats.waterCells} 森林${stats.forestCells} 市街${stats.urbanCells} 渡河点${stats.crossings}`);
}

const round6 = (pts) => pts.map(([a, b]) => [Number(a.toFixed(5)), Number(b.toFixed(5))]);

const targets = explicit.length
  ? THEATERS.filter((t) => explicit.includes(t.id))
  : THEATERS;

if (!targets.length) {
  console.error('該当するシアターがありません:', explicit.join(', '));
  process.exit(1);
}

for (const t of targets) {
  try {
    await bake(t);
  } catch (e) {
    console.error(`\n  ✖ ${t.id} 失敗: ${e.message}`);
    process.exitCode = 1;
  }
}
console.log('\n完了。');
