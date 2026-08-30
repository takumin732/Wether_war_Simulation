/**
 * ドクトリン（作戦方針）レイヤ
 *
 * 本システムのエージェント構成は 2 段になっている。
 *
 *   [上位] ドクトリン決定 … 気象・地形の全体像を「読んで」部隊としての方針を決める。
 *                            LLM（マルチモーダル）を接続できる層。1シナリオにつき1回。
 *   [下位] 行動選択       … 方針を重みとして、毎ティックの行動を効用比較で選ぶ。
 *                            決定論的で高速。モンテカルロ100試行×48ティックを回すのはこちら。
 *
 * この分離には理由がある。100 試行すべてで LLM を呼べば、コストと遅延に加えて
 * 「同じ入力なのに毎回違う理由で違う行動をとる」という再現不能性が生じ、
 * トレーサビリティ要件（FR-20）と監査要件（FR-24）を満たせない。
 * LLM には「方針とその根拠」という検証可能な単位を出力させ、
 * 実行の再現性は下位層が担保する。
 */

/** 無人機部隊の取りうる作戦方針 */
export const UAS_POSTURES = {
  SATURATE: {
    id: 'SATURATE',
    name: '飽和捜索',
    desc: '気象窓が開いている間に観測機・攻撃機の双方を最大限投入し、短時間で捕捉・撃破を狙う。',
    // reconFirst を低く設定すると「観測機を上げないので接触が取れず、
    // 一撃離脱型の攻撃機も投入できない」という手詰まりに陥る。
    // 攻撃性の高い方針であっても捜索を怠らないのが実際的な運用である。
    weights: { aggression: 1.0, husbandry: 0.15, reconFirst: 0.75, weatherPatience: 0.1 },
  },
  DELIBERATE: {
    id: 'DELIBERATE',
    name: '計画的捜索',
    desc: '観測機で先に捕捉してから攻撃機を出す。命中率を優先し機数を温存する。',
    weights: { aggression: 0.55, husbandry: 0.55, reconFirst: 0.9, weatherPatience: 0.45 },
  },
  HUSBAND: {
    id: 'HUSBAND',
    name: '温存・気象窓待ち',
    desc: '運用限界に近い気象では発進を見送り、条件が改善する時間帯に戦力を集中する。',
    weights: { aggression: 0.25, husbandry: 1.0, reconFirst: 0.6, weatherPatience: 1.0 },
  },
  CHOKEPOINT: {
    id: 'CHOKEPOINT',
    name: '隘路待ち伏せ',
    desc: '橋梁・道路など機動が拘束される地点に捜索を集中する。低視程下でも命中期待値が高い。',
    weights: { aggression: 0.7, husbandry: 0.5, reconFirst: 0.5, weatherPatience: 0.3, chokepointFocus: 1.0 },
  },
};

/** 機甲部隊の取りうる作戦方針 */
export const ARMOR_POSTURES = {
  RUSH: {
    id: 'RUSH',
    name: '速度突破',
    desc: '被発見を織り込んだうえで最短時間での目標到達を優先する。露出時間の総量を減らす。',
    weights: { speed: 1.0, concealment: 0.15, dispersion: 0.3, roadPreference: 0.7 },
  },
  BOUNDING: {
    id: 'BOUNDING',
    name: '躍進・隠掩蔽併用',
    desc: '遮蔽地形間を区切って前進し、探知の兆候があれば停止・隠蔽する。時間はかかる。',
    weights: { speed: 0.45, concealment: 1.0, dispersion: 0.6, roadPreference: 0.35 },
  },
  DISPERSED: {
    id: 'DISPERSED',
    name: '分散前進',
    desc: '車間を大きく取り一撃あたりの損害を抑える。統制は難しく低視程下では特に負担が大きい。',
    weights: { speed: 0.6, concealment: 0.5, dispersion: 1.0, roadPreference: 0.4 },
  },
  WEATHER_EXPLOIT: {
    id: 'WEATHER_EXPLOIT',
    name: '気象利用突進',
    desc: '低視程・強風など無人機の運用が抑制される時間帯を選んで一気に機動する。',
    weights: { speed: 0.85, concealment: 0.4, dispersion: 0.35, roadPreference: 0.5, weatherTiming: 1.0 },
  },
};

/**
 * ルールベースのドクトリン決定（LLM 不使用時の既定）。
 * ミリタリーインデックスの各項目から、その気象条件で理にかなった方針を選ぶ。
 *
 * @param {ReturnType<import('../militaryIndex.js').computeMilitaryIndex>} mi
 * @param {import('../weather.js').GroundState} ground
 * @param {ReturnType<import('../terrain.js').terrainStats>} tStats
 */
export function decideDoctrine(mi, ground, tStats, weather) {
  /* ---- 無人機側 ---- */
  let uas;
  let uasReason;
  if (mi.uas.sortieAvailability < 0.25 || mi.uas.icingRisk > 0.35) {
    uas = UAS_POSTURES.HUSBAND;
    uasReason = `出撃可能率 ${(mi.uas.sortieAvailability * 100).toFixed(0)}%${mi.uas.icingRisk > 0.35 ? `・着氷リスク ${(mi.uas.icingRisk * 100).toFixed(0)}%` : ''} — 運用限界に近く、消耗を避けて気象窓を待つ判断が合理的。`;
  } else if (mi.uas.sensorRangeM < 700) {
    // 捜索半径が崩壊しているときは、面で探すより経路の拘束点で待つ方が期待値が高い
    uas = UAS_POSTURES.CHOKEPOINT;
    uasReason = `有効捜索半径が ${Math.round(mi.uas.sensorRangeM)} m まで縮小。面的な捜索は成立しないため、機動が拘束される隘路（道路・橋梁）に捜索を集中する。`;
  } else if (mi.uas.sensorRangeM >= 1500 && mi.uas.sortieAvailability > 0.7 && mi.armor.mobilityScore > 0.62) {
    // 相手の機動性が高い＝交戦可能な時間が短い。捜索条件が良いうちに投入量を最大化する。
    // 逆に相手が遅いときに飽和投入すると、過剰撃破で限られた機数を浪費することになる。
    uas = UAS_POSTURES.SATURATE;
    uasReason = `捜索半径 ${Math.round(mi.uas.sensorRangeM)} m・出撃可能率 ${(mi.uas.sortieAvailability * 100).toFixed(0)}% と条件良好。加えて ${ground.labelJa} により相手の機動性が高く（機動性スコア ${(mi.armor.mobilityScore * 100).toFixed(0)}%）交戦可能時間が短いため、投入量を最大化する。`;
  } else {
    uas = UAS_POSTURES.DELIBERATE;
    uasReason = `捜索半径 ${Math.round(mi.uas.sensorRangeM)} m・相手の機動性スコア ${(mi.armor.mobilityScore * 100).toFixed(0)}%。交戦可能時間に余裕があるため、観測機で確実に捕捉してから小刻みに攻撃機を投入し、過剰撃破による浪費を避ける。`;
  }

  /* ---- 機甲側 ---- */
  let armor;
  let armorReason;
  const uasSuppressed = mi.uas.sortieAvailability < 0.4 || mi.uas.sensorRangeM < 900;
  if (uasSuppressed && mi.armor.mobilityScore > 0.35) {
    armor = ARMOR_POSTURES.WEATHER_EXPLOIT;
    armorReason = `対無人機環境が有利（出撃可能率 ${(mi.uas.sortieAvailability * 100).toFixed(0)}%・捜索半径 ${Math.round(mi.uas.sensorRangeM)} m）かつ自隊の機動性が確保されている。この気象窓のうちに距離を稼ぐ。`;
  } else if (mi.armor.mobilityScore < 0.3) {
    armor = ARMOR_POSTURES.BOUNDING;
    armorReason = `機動性スコア ${(mi.armor.mobilityScore * 100).toFixed(0)}% — ${ground.labelJa}により速度が出ない。速度で露出時間を削れない以上、遮蔽を使って躍進する以外に選択肢がない。`;
  } else if (mi.uas.sensorRangeM > 1200 && tStats.openPct > 55) {
    armor = ARMOR_POSTURES.DISPERSED;
    armorReason = `開豁地率 ${tStats.openPct.toFixed(0)}%・敵捜索半径 ${Math.round(mi.uas.sensorRangeM)} m。隠れる場所がないため、被発見を前提に一撃あたりの損害を抑える分散隊形をとる。`;
  } else {
    armor = ARMOR_POSTURES.RUSH;
    armorReason = `機動性スコア ${(mi.armor.mobilityScore * 100).toFixed(0)}%。露出時間の総量を最小化するため、最短経路の速度突破を選ぶ。`;
  }

  return {
    uas: { posture: uas, reason: uasReason, source: 'rule-based' },
    armor: { posture: armor, reason: armorReason, source: 'rule-based' },
  };
}

/** LLM 応答（posture id + reason）をドクトリンに束ねる */
export function doctrineFromLlm(llm, fallback) {
  const uasP = UAS_POSTURES[llm?.uas?.posture] ?? fallback.uas.posture;
  const armorP = ARMOR_POSTURES[llm?.armor?.posture] ?? fallback.armor.posture;
  return {
    uas: {
      posture: uasP,
      reason: llm?.uas?.reason || fallback.uas.reason,
      source: 'llm',
      raw: llm?.uas,
    },
    armor: {
      posture: armorP,
      reason: llm?.armor?.reason || fallback.armor.reason,
      source: 'llm',
      raw: llm?.armor,
    },
  };
}
