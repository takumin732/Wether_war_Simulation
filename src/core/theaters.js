/**
 * 対象エリア（シアター）定義
 *
 * 本システムが扱うのは「公開されている地理情報（標高・河川・道路・土地被覆）」のみである。
 * 部隊配置・兵力・作戦計画といった実在の軍事情報は一切含まず、
 * 地形サンプルとして公知のジオメトリのみを利用する（要件定義書 3.2 / 4章）。
 *
 * spawn / objective / launch は「地形上の任意の解析点」であり、
 * 実在の部隊位置を示すものではない。地形条件の違いを比較するための仮想的な始点・終点である。
 */

/** 1度あたりのメートル数（緯度） */
const M_PER_DEG_LAT = 111_320;

/**
 * 中心座標と一辺の長さ(km)から矩形 AOI を作る。
 * @param {number} lat 中心緯度
 * @param {number} lon 中心経度
 * @param {number} sizeKm 一辺(km)
 */
function boxAround(lat, lon, sizeKm) {
  const halfLat = (sizeKm * 1000) / 2 / M_PER_DEG_LAT;
  const halfLon = halfLat / Math.cos((lat * Math.PI) / 180);
  return {
    south: lat - halfLat,
    north: lat + halfLat,
    west: lon - halfLon,
    east: lon + halfLon,
  };
}

/** グリッド解像度（N×N のサンプル点）。125m 前後の間隔になる。 */
export const GRID_N = 96;

/** @type {Array<import('./types.js').TheaterDef>} */
export const THEATERS = [
  {
    id: 'donbas-ridge',
    name: 'ドンバス丘陵回廊',
    nameEn: 'Donbas Ridge Corridor',
    center: { lat: 48.5900, lon: 37.9500 },
    sizeKm: 12,
    get bbox() {
      return boxAround(this.center.lat, this.center.lon, this.sizeKm);
    },
    // 地形の性格（OSINT エージェントの公知情報サマリーに使用）
    profile: {
      terrainType: '丘陵＋運河・道路網',
      soilClass: 'chernozem-loam',
      // 融雪・降雨後に泥濘化しやすい黒土。凍結時は逆に機動性が回復する。
      mudSusceptibility: 0.95,
      canopyBias: 0.10,
      note: '南北に走る尾根線と運河・幹線道路が機動経路を制約する回廊地形。市街地と防風林帯が遮蔽を提供する。',
    },
    // 解析用の仮想始点・終点（地形比較のための座標であり実部隊位置ではない）
    analysisPoints: {
      // 機甲部隊の進出開始点（東側低地）
      armorStart: { lat: 48.5620, lon: 38.0100 },
      // 争点となる地形目標（西側高地）
      objective: { lat: 48.6120, lon: 37.8900 },
      // 無人機部隊の運用拠点（目標後方）
      uasLaunch: { lat: 48.6250, lon: 37.8700 },
    },
  },
  {
    id: 'steppe-open',
    name: 'ザポリージャ開豁ステップ',
    nameEn: 'Zaporizhzhia Open Steppe',
    center: { lat: 47.4450, lon: 35.8300 },
    sizeKm: 12,
    get bbox() {
      return boxAround(this.center.lat, this.center.lon, this.sizeKm);
    },
    profile: {
      terrainType: '平坦な開豁地（農地ステップ）',
      soilClass: 'chernozem-heavy',
      mudSusceptibility: 1.0,
      canopyBias: 0.03,
      note: '起伏が乏しく遮蔽が極めて少ない農地。視程が確保されれば長距離の光学探知が成立しやすい。',
    },
    analysisPoints: {
      armorStart: { lat: 47.4050, lon: 35.8650 },
      objective: { lat: 47.4820, lon: 35.8000 },
      uasLaunch: { lat: 47.4930, lon: 35.7850 },
    },
  },
  {
    id: 'river-crossing',
    name: 'オスキル川渡河域',
    nameEn: 'Oskil River Crossing',
    center: { lat: 49.7100, lon: 37.6100 },
    sizeKm: 12,
    get bbox() {
      return boxAround(this.center.lat, this.center.lon, this.sizeKm);
    },
    profile: {
      terrainType: '河川・氾濫原＋橋梁ボトルネック',
      soilClass: 'alluvial',
      mudSusceptibility: 1.05,
      canopyBias: 0.22,
      note: '河川と氾濫原が機動を橋梁・浅瀬に強制する。河畔林が遮蔽となる一方、渡河点は極端な集中点になる。',
    },
    analysisPoints: {
      armorStart: { lat: 49.6800, lon: 37.6700 },
      objective: { lat: 49.7400, lon: 37.5550 },
      uasLaunch: { lat: 49.7500, lon: 37.5400 },
    },
  },
];

/** @param {string} id */
export function getTheater(id) {
  return THEATERS.find((t) => t.id === id) ?? THEATERS[0];
}

/** 緯度経度 → グリッド座標(0..GRID_N-1, 小数) */
export function lonLatToGrid(bbox, lon, lat, n = GRID_N) {
  const gx = ((lon - bbox.west) / (bbox.east - bbox.west)) * (n - 1);
  const gy = ((lat - bbox.south) / (bbox.north - bbox.south)) * (n - 1);
  return { gx, gy };
}

/** AOI の実寸(m) */
export function theaterExtentMeters(theater) {
  return { width: theater.sizeKm * 1000, height: theater.sizeKm * 1000 };
}

/** セル一辺の実寸(m) */
export function cellSizeMeters(theater, n = GRID_N) {
  return (theater.sizeKm * 1000) / (n - 1);
}
