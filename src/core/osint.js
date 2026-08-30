/**
 * OSINT エージェント（FR-09〜FR-12 / F-09〜F-12）
 *
 * ── 実装範囲についての明示 ──────────────────────────
 * 要件定義書 FR-09 は「報道・SNS公開投稿・公開地図/衛星データ等」からの収集を求めている。
 * 本デモが扱うのはこのうち **公開地図・標高データのみ** である。
 *
 * 報道・SNS の収集を実装していないのは、技術的な制約（ブラウザからの CORS）だけでなく、
 * 実在の進行中の紛争を題材とする本作品において、
 *   - 部隊配置や損害に関する未検証の投稿を取り込むと中立性・正確性を担保できない
 *   - 個人の投稿から位置を特定する処理は要件定義書 3.2「個人を特定する監視・追跡機能」に抵触する
 * という理由による。地理・地形という検証可能で静的な公知情報に範囲を限定している。
 *
 * このモジュールは、その限定された入力に対して
 *   F-10 地理タグ付け・時系列整理 / F-11 信頼度評価・出典記録 / F-12 状況サマリー生成
 * を実際に行う。
 */

import { terrainStats } from './terrain.js';

/**
 * 情報源ごとの信頼度評価（F-11）。
 * 信頼度は「検証可能性」と「更新頻度」の2軸で素朴に格付けする。
 */
export const SOURCE_REGISTRY = [
  {
    id: 'dem',
    label: '標高データ（DEM）',
    detail: 'Mapzen Terrain Tiles（SRTM / NED / EU-DEM 等の統合）',
    access: 'OpenTopoData API',
    url: 'https://www.opentopodata.org/datasets/mapzen/',
    license: 'CC BY 4.0 / パブリックドメイン混在',
    reliability: 'A',
    reliabilityWhy: '公的機関の測地成果に由来し、第三者が同一座標で再取得して検証できる。地形は短期間で変化しない。',
    volatility: '静的',
  },
  {
    id: 'osm',
    label: '地物データ（道路・河川・森林・市街地）',
    detail: 'OpenStreetMap（Overpass API 経由）',
    access: 'Overpass API',
    url: 'https://www.openstreetmap.org/copyright',
    license: '© OpenStreetMap contributors, ODbL 1.0',
    reliability: 'B',
    reliabilityWhy: '有志による編集のため網羅性・更新時期に地域差がある。幹線道路・河川の位置は概ね信頼できるが、農道や小規模構造物の欠落があり得る。紛争地では橋梁の現況が反映されていない可能性がある。',
    volatility: '準静的',
  },
  {
    id: 'weather',
    label: '気象データ',
    detail: 'Open-Meteo（ECMWF IFS / GFS ブレンド、および当時の解析値アーカイブ）',
    access: 'Open-Meteo Forecast / Historical Forecast API',
    url: 'https://open-meteo.com/',
    license: 'CC BY 4.0',
    reliability: 'A',
    reliabilityWhy: '数値予報モデルの出力であり、生成過程が公開され再現可能。ただし予報値である以上、実況との差は原理的に残る（FR-03 の不確実性として明示的に扱う）。',
    volatility: '高頻度更新',
  },
  {
    id: 'doctrine',
    label: '評価係数（ミリタリーインデックス）',
    detail: '電池の低温特性・小型回転翼機の耐風性能・軟弱地盤と接地圧の関係など、一般に公開された工学的性質から構成したモデル係数',
    access: 'アプリ内 params.js',
    url: null,
    license: '本システム内で定義（UI から変更可能・監査ログに記録）',
    reliability: 'C',
    reliabilityWhy: '特定装備の実測諸元ではなく、公知の物理・工学的傾向から組み立てた解析用の仮定である。絶対値の予測ではなく、条件間の相対比較にのみ用いること。',
    volatility: 'ユーザー可変',
  },
  {
    id: 'not-used',
    label: '【不使用】報道・SNS 公開投稿',
    detail: '本デモでは収集していない',
    access: '—',
    url: null,
    license: '—',
    reliability: '—',
    reliabilityWhy: '未検証情報の混入により中立性・正確性を担保できず、また個人の投稿からの位置特定は要件定義書 3.2 の対象外範囲（個人を特定する監視・追跡機能）に抵触するため、意図的にスコープ外としている。',
    volatility: '—',
  },
];

/**
 * 前線状況サマリーの構造化生成（F-12）。
 * 「地形が機動と観測にどういう制約を課すか」を、後段の戦術予測が使える形に落とす。
 *
 * @param {any} raw ベイク済みシアターデータ
 * @param {import('./terrain.js').Terrain} T
 * @param {{startIdx:number,goalIdx:number,launchIdx:number}} points
 * @param {object} routes prepareScenario が返す経路
 */
export function buildOsintSummary(raw, T, points, routes = null) {
  const s = terrainStats(T);
  const n = T.n;
  const toLonLat = (idx) => ({
    lon: raw.bbox.west + ((idx % n) / (n - 1)) * (raw.bbox.east - raw.bbox.west),
    lat: raw.bbox.south + (Math.floor(idx / n) / (n - 1)) * (raw.bbox.north - raw.bbox.south),
  });

  /** @type {{key:string, text:string, tag:string, confidence:'高'|'中'|'低', basis:string}[]} */
  const findings = [];

  findings.push({
    key: 'relief',
    tag: '地形',
    text: `標高 ${s.elevMinM}–${s.elevMaxM} m、比高 ${s.reliefM} m、平均傾斜 ${s.meanSlopeDeg.toFixed(1)}°。`,
    confidence: '高',
    basis: 'DEM の直接集計。第三者が同一 bbox で再現できる。',
  });

  const openness =
    s.openPct > 65
      ? '遮蔽が乏しく、上空からの観測に対してほぼ露出した地形である'
      : s.openPct > 45
        ? '遮蔽と開豁地が混在し、経路の取り方によって露出度が大きく変わる'
        : '樹林・市街が広く分布し、経路次第で相当程度の遮蔽が得られる';
  findings.push({
    key: 'cover',
    tag: '遮蔽',
    text: `森林 ${s.forestPct.toFixed(1)}%・市街 ${s.urbanPct.toFixed(1)}%・遮蔽の乏しい開豁地 ${s.openPct.toFixed(1)}%。${openness}。`,
    confidence: s.forestPct + s.urbanPct > 3 ? '中' : '低',
    basis: 'OSM の landuse / natural タグの面的集計。紛争地では土地被覆の現況が編集に反映されていない可能性があり、実際の遮蔽はこれより少ない場合がある。',
  });

  findings.push({
    key: 'network',
    tag: 'インフラ',
    text: `道路網が全セルの ${s.roadPct.toFixed(1)}% を覆う。水域 ${s.waterPct.toFixed(1)}%、道路と水域が交差する渡河点候補 ${raw.crossings?.length ?? 0} 箇所。`,
    confidence: '中',
    basis: 'OSM highway / waterway の交差判定。橋梁の現況（供用状態）は公開地図からは判定できないため、通行可能性の推定にとどまる。',
  });

  if (routes) {
    const r = routes.road;
    const c = routes.cross;
    findings.push({
      key: 'route',
      tag: '機動',
      text:
        `道路経由の機動距離は ${r.distKm.toFixed(1)} km（うち道路 ${r.roadKm.toFixed(1)} km）、` +
        `越野経路は ${c.distKm.toFixed(1)} km（うち越野 ${c.crossCountryKm.toFixed(1)} km）。` +
        (c.distKm > r.distKm * 1.25
          ? '越野経路は道路経路より大きく遠回りとなり、地表状態が悪化した場合に機動の選択肢が実質的に道路のみに収束する。'
          : '道路経路と越野経路の距離差は小さく、地表条件が良ければ経路選択の自由度が保たれる。'),
      confidence: '中',
      basis: '地形・地物データ上での A* 経路計画による導出値。実地の障害（地雷原・破壊された構造物など）は公開情報からは把握できず、考慮していない。',
    });
  }

  const notes = [];
  if (raw.profile?.note) notes.push(raw.profile.note);
  notes.push(
    `土壌区分は ${raw.profile?.soilClass ?? '不明'}、泥濘化しやすさの係数は ${raw.profile?.mudSusceptibility ?? 1.0}。`
  );

  return {
    theater: { id: raw.id, name: raw.name, nameEn: raw.nameEn },
    bbox: raw.bbox,
    // F-10: 地理タグ付け。解析点は座標として明示し、実部隊位置ではないことを併記する。
    geoTags: {
      armorStart: { ...toLonLat(points.startIdx), role: '機甲部隊の進出開始点（解析用の仮想始点）' },
      objective: { ...toLonLat(points.goalIdx), role: '争点となる地形目標（解析用の仮想終点）' },
      uasLaunch: { ...toLonLat(points.launchIdx), role: '無人機部隊の運用拠点（解析用の仮想拠点）' },
    },
    // F-10: 時系列。各情報の「いつ時点のものか」を保持する。
    timeline: {
      terrainBakedAt: raw.bakedAt,
      osmElements: (raw.vectors?.roads?.length ?? 0) + (raw.vectors?.rivers?.length ?? 0) + (raw.vectors?.forests?.length ?? 0) + (raw.vectors?.urban?.length ?? 0),
      note: '地形・地物は取得時点のスナップショットであり、以後の変化は反映されない。気象のみが日時指定で可変。',
    },
    stats: s,
    findings,
    notes,
    sources: SOURCE_REGISTRY,
    disclaimer:
      '本サマリーは公開されている地理・地形情報のみを構造化したものである。部隊の所在・規模・行動に関する情報は一切含まない。解析点は地形条件を比較するために置かれた座標であり、実在の部隊位置を示すものではない。',
  };
}
