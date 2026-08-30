/**
 * ミリタリーインデックスエージェント（FR-05〜FR-08 / F-05〜F-08）
 *
 *  F-05 装備影響評価  … 無人機・装甲車両・光学/熱赤外センサーの運用可否と性能低下度
 *  F-06 人員影響評価  … 体感温度・低視程下の航法負荷・疲労
 *  F-07 影響度指標化  … カテゴリ別 0–100 スコアとして出力
 *  F-08 パラメータ管理 … 係数はすべて params.js 由来（UI から変更可）
 *
 * 各評価には必ず notes[] として「どの気象要素が、どれだけ、なぜ効いたか」を残す。
 * これが根拠パネル（要求5）と説明可能性要件（FR-15 / 7.4）の一次ソースになる。
 */

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const lerp = (a, b, t) => a + (b - a) * clamp01(t);

/**
 * @typedef {Object} IndexNote
 * @property {string} factor  気象要素名
 * @property {string} value   観測値の表示文字列
 * @property {number} impact  -1..+1（負=不利、正=有利）
 * @property {string} effect  何が起きるか
 * @property {string} why     物理的・工学的な理由
 */

/**
 * 気象・地表状態から両兵科のミリタリーインデックスを算出する。
 *
 * @param {import('./weather.js').WeatherState} w
 * @param {import('./weather.js').GroundState} ground
 * @param {ReturnType<import('./terrain.js').terrainStats>} tStats
 * @param {typeof import('./params.js').PARAMS} params
 */
export function computeMilitaryIndex(w, ground, tStats, params) {
  return {
    uas: uasIndex(w, ground, tStats, params),
    armor: armorIndex(w, ground, tStats, params),
    personnel: personnelIndex(w, ground, params),
  };
}

/* ================================================================== */
/* 無人機（UAS）                                                       */
/* ================================================================== */

function uasIndex(w, ground, tStats, params) {
  const P = params.drone;
  /** @type {IndexNote[]} */
  const notes = [];

  /* --- 風 ---------------------------------------------------------- */
  // 平均風は巡航効率と滞空時間を、突風は制御余裕（＝発進可否）を支配する。
  const windDeg = clamp01((w.windMs - P.wind.strikeNominalMs) / (P.wind.strikeLimitMs - P.wind.strikeNominalMs));
  const gustDeg = clamp01((w.gustMs - P.wind.gustAbortMs * 0.7) / (P.wind.gustAbortMs * 0.45));
  const windFactor = clamp01(1 - Math.max(windDeg, gustDeg * 0.9));
  const sortieBlockedByWind = w.gustMs >= P.wind.gustAbortMs;

  notes.push({
    factor: '風速 / 突風',
    value: `平均 ${w.windMs.toFixed(1)} m/s・突風 ${w.gustMs.toFixed(1)} m/s`,
    impact: -(1 - windFactor),
    effect: sortieBlockedByWind
      ? `突風が発進中止閾値 ${P.wind.gustAbortMs} m/s を超過 — 発進見送り`
      : `巡航・終末誘導能力を ${((1 - windFactor) * 100).toFixed(0)}% 低下`,
    why: '小型回転翼機は推力に対する余剰が小さく、突風は姿勢制御余裕を直接削る。向かい風は消費電力を増やし滞空時間を縮める。',
  });

  /* --- 降水 -------------------------------------------------------- */
  const precipDeg = clamp01((w.precipMmH - P.precip.nominalMmH) / (P.precip.limitMmH - P.precip.nominalMmH));
  const precipFactor = clamp01(1 - precipDeg);
  const opticsWet = clamp01(w.precipMmH * P.precip.opticsAttenPerMm);
  if (w.precipMmH > 0.05) {
    notes.push({
      factor: '降水強度',
      value: `${w.precipMmH.toFixed(2)} mm/h`,
      impact: -precipDeg,
      effect: precipDeg >= 1
        ? '運用限界を超過 — 発進不可'
        : `出撃可能率 ${((1 - precipDeg) * 100).toFixed(0)}%、光学性能 −${(opticsWet * 100).toFixed(0)}%`,
      why: '小型機の多くは防水設計ではない。レンズ被水は最も早く効く劣化要因で、モーター・電子機器の浸水がこれに続く。',
    });
  }

  /* --- 気温（電池） ------------------------------------------------ */
  const batteryFactor = batteryCapacity(w.temperatureC, P.temp);
  if (w.temperatureC < 12) {
    notes.push({
      factor: '気温（電池容量）',
      value: `${w.temperatureC.toFixed(1)} ℃`,
      impact: -(1 - batteryFactor),
      effect: `実用容量 ${(batteryFactor * 100).toFixed(0)}% — 滞空時間と捜索半径が同率で縮小`,
      why: 'リチウムポリマー電池は低温で内部抵抗が増大し、取り出せるエネルギーが減る。飛行時間の短縮は捜索面積の縮小に直結する。',
    });
  }

  /* --- 着氷 -------------------------------------------------------- */
  const inIcingBand = w.temperatureC >= P.temp.icingTempLoC && w.temperatureC <= P.temp.icingTempHiC;
  const icingRisk = inIcingBand && w.humidityPct >= P.temp.icingRhThreshold
    ? clamp01((w.humidityPct - P.temp.icingRhThreshold) / (100 - P.temp.icingRhThreshold)) *
      clamp01(0.4 + 0.6 * (w.cloudLowPct / 100))
    : 0;
  if (icingRisk > 0.05) {
    notes.push({
      factor: '着氷リスク',
      value: `${w.temperatureC.toFixed(1)}℃ / RH ${w.humidityPct.toFixed(0)}% / 下層雲 ${w.cloudLowPct.toFixed(0)}%`,
      impact: -icingRisk,
      effect: `飛行中の機体喪失率 +${(icingRisk * P.temp.icingLossPerTick * 100).toFixed(1)}%/tick`,
      why: '過冷却水滴がプロペラ前縁に着氷すると揚力が失われる。除氷装置を持たない小型機では回復手段がない。',
    });
  }

  /* --- センサー有効距離 -------------------------------------------- */
  // 光学(EO)は気象視程に打ち切られる。熱赤外(IR)は霞を貫くが降水には弱い。
  const eoRangeM = Math.min(P.sensor.eoRecognitionM, w.visibilityM * P.sensor.visibilityReachFactor);
  const irPenalty = clamp01(w.precipMmH * P.sensor.irPrecipPenaltyPerMm + (w.snowfallMmH ?? 0) * 0.22);
  const irRangeM = P.sensor.irEnabled
    ? Math.max(
        P.sensor.irFloorM,
        Math.min(P.sensor.eoRecognitionM, w.visibilityM * P.sensor.irReachFactor) * (1 - 0.45 * irPenalty)
      )
    : 0;
  const sensorRangeM = Math.max(eoRangeM, irRangeM);
  const sensorSource = irRangeM > eoRangeM ? '熱赤外(IR)' : '可視光学(EO)';
  // 発煙幕への耐性は「その交戦距離で熱赤外がまだ使えるか」で決まる。
  // EO/IR を併載する機体は煙が張られれば赤外に切り替えるため、
  // 視程が良いこと自体が煙に弱くなる理由にはならない（両者は独立な軸である）。
  // 降水・降雪で赤外が劣化しているときにだけ、煙の効果が可視光学寄りに戻る。
  const irShare = clamp01(irRangeM / Math.max(1, sensorRangeM));

  notes.push({
    factor: '気象視程',
    value: `${(w.visibilityM / 1000).toFixed(2)} km（${w.visibilitySource === 'observed' ? '実測/解析値' : '導出値'}）`,
    impact: (sensorRangeM / P.sensor.eoRecognitionM) * 2 - 1,
    effect: `有効捜索半径 ${Math.round(sensorRangeM)} m（律速: ${sensorSource}）`,
    why: '装甲車両大の目標を識別できる距離は「センサー本来の分解能」と「大気の透過」の小さい方で決まる。視程が識別距離を下回った瞬間から、捜索は面ではなく点になる。',
  });

  /* --- 熱コントラスト（背景との温度差） ---------------------------- */
  const thermalContrast = clamp01(
    0.5 + (P.sensor.thermalContrastRefC - w.temperatureC) * P.sensor.thermalContrastPerC + ground.snowIndex * 0.12
  );
  if (Math.abs(thermalContrast - 0.5) > 0.06) {
    notes.push({
      factor: '熱コントラスト',
      value: `気温 ${w.temperatureC.toFixed(1)}℃${ground.snowIndex > 0.1 ? ' / 積雪背景' : ''}`,
      impact: (thermalContrast - 0.5) * 2,
      effect: `熱赤外での目標検出しやすさ ${(thermalContrast * 100).toFixed(0)}%`,
      why: '低温ほど機関部の排熱と背景の温度差が大きくなり、熱赤外での識別が容易になる。低温は電池には不利だがセンサーには有利という、方向の異なる二つの効果が同時に働く。',
    });
  }

  /* --- 統合 -------------------------------------------------------- */
  const sortieAvailability = sortieBlockedByWind
    ? 0
    : clamp01(windFactor * 0.55 + precipFactor * 0.45) * (precipDeg >= 1 ? 0 : 1);

  const enduranceFactor = batteryFactor * lerp(1, 0.82, windDeg);
  const searchRadiusM = sensorRangeM * Math.sqrt(Math.max(0.25, enduranceFactor));
  const hitModifier = clamp01(
    1 - Math.max(0, w.windMs - 3) * P.wind.terminalAccuracyPerMs - opticsWet * 0.5
  );

  const score = Math.round(
    100 *
      clamp01(
        0.34 * sortieAvailability +
          0.30 * clamp01(sensorRangeM / P.sensor.eoRecognitionM) +
          0.18 * enduranceFactor +
          0.18 * hitModifier
      ) *
      (1 - 0.5 * icingRisk)
  );

  return {
    score,
    sortieAvailability,
    windFactor,
    precipFactor,
    batteryFactor,
    enduranceFactor,
    icingRisk,
    sensorRangeM,
    sensorSource,
    eoRangeM,
    irRangeM,
    irShare,
    searchRadiusM,
    thermalContrast,
    hitModifier,
    opticsWet,
    sortieBlockedByWind,
    notes,
    verdict: verdictOf(score),
  };
}

/** 低温での実用電池容量比（区分線形） */
function batteryCapacity(tempC, T) {
  if (tempC >= T.refC) return 1;
  if (tempC >= 0) return lerp(T.capacityAt0C, 1, tempC / T.refC);
  if (tempC >= -10) return lerp(T.capacityAtMinus10C, T.capacityAt0C, (tempC + 10) / 10);
  if (tempC >= -20) return lerp(T.capacityAtMinus20C, T.capacityAtMinus10C, (tempC + 20) / 10);
  return Math.max(0.3, T.capacityAtMinus20C - (-20 - tempC) * 0.012);
}

/* ================================================================== */
/* 機甲（Armor）                                                       */
/* ================================================================== */

function armorIndex(w, ground, tStats, params) {
  const P = params.tank;
  /** @type {IndexNote[]} */
  const notes = [];
  const m = P.mobility;

  /* --- 機動性 ------------------------------------------------------ */
  const speedRoad = ground.mudIndex > 0.5 ? lerp(m.roadWet, m.roadMud, (ground.mudIndex - 0.5) * 2) : lerp(m.roadDry, m.roadWet, ground.mudIndex * 2);
  let speedCross;
  if (ground.snowIndex > 0.001) speedCross = lerp(m.snowShallow, m.snowDeep, ground.snowIndex);
  else if (ground.freezeIndex > 0.45) speedCross = m.crossFrozen;
  else speedCross = ground.mudIndex <= 0.5 ? lerp(m.crossDry, m.crossDamp, ground.mudIndex * 2) : lerp(m.crossDamp, m.crossMud, (ground.mudIndex - 0.5) * 2);

  const bogPerKm = (() => {
    let r = lerp(m.bogPerKmDry, m.bogPerKmMud, ground.mudIndex);
    if (ground.snowIndex > 0.4) r = Math.max(r, lerp(m.bogPerKmDry, m.bogPerKmSnowDeep, ground.snowIndex));
    return r * (1 - 0.85 * ground.freezeIndex);
  })();

  const mobilityScore = clamp01(speedCross / m.crossDry) * (1 - clamp01(bogPerKm / 0.15) * 0.45);

  notes.push({
    factor: '地表状態',
    value: `${ground.labelJa}（泥濘 ${(ground.mudIndex * 100).toFixed(0)}% / 積雪 ${(ground.snowIndex * 100).toFixed(0)}% / 凍結 ${(ground.freezeIndex * 100).toFixed(0)}%）`,
    impact: mobilityScore * 2 - 1,
    effect: `越野 ${speedCross.toFixed(1)} km/h・道路 ${speedRoad.toFixed(1)} km/h、越野1kmあたりのスタック率 ${(bogPerKm * 100).toFixed(1)}%`,
    why: '履帯車両でも接地圧は乗用車の数倍あり、塑性限界を超えた黒土では沈下する。舗装路は影響を受けにくいため、泥濘期の機動は道路に拘束され経路が予測されやすくなる。地表凍結はこの制約を解除する。',
  });

  if (ground.freezeIndex > 0.3) {
    notes.push({
      factor: '地表凍結',
      value: `凍結度 ${(ground.freezeIndex * 100).toFixed(0)}%`,
      impact: +ground.freezeIndex * 0.8,
      effect: `越野機動が回復（泥濘期比 ${(speedCross / Math.max(1, m.crossMud)).toFixed(1)}倍）、経路選択の自由度が拡大`,
      why: '凍結した地表は支持力を回復し、道路外の機動が再び成立する。同じ地形・同じ部隊でも、気温が数度動くだけで戦術的な選択肢の数が変わる。',
    });
  }

  /* --- シグネチャ（被発見しやすさ） -------------------------------- */
  const dryness = clamp01(1 - Math.max(ground.mudIndex, ground.snowIndex > 0.05 ? 1 : 0));
  const dust = dryness * P.signature.dustBoostDry;
  const snowContrast = ground.snowIndex > 0.1 ? P.signature.snowContrastBoost * clamp01(ground.snowIndex * 2) : 0;
  const signatureFactor = clamp01(1 + dust + snowContrast) / 1.9; // 0..1 正規化

  if (dust > 0.05) {
    notes.push({
      factor: '砂塵シグネチャ',
      value: `地表乾燥度 ${(dryness * 100).toFixed(0)}%`,
      impact: -dust,
      effect: `被発見率 +${(dust * 100).toFixed(0)}%`,
      why: '乾いた地表での機動は砂塵柱を生じ、車体そのものより先に発見される。視程が良い日ほどこの効果が遠距離まで届く。',
    });
  }
  if (snowContrast > 0.02) {
    notes.push({
      factor: '積雪背景コントラスト',
      value: `積雪指数 ${(ground.snowIndex * 100).toFixed(0)}%`,
      impact: -snowContrast,
      effect: `可視・熱赤外いずれでも被発見率 +${(snowContrast * 100).toFixed(0)}%`,
      why: '白い背景に対して車両は可視でも熱赤外でも際立つ。積雪は機動を鈍らせると同時に隠れ場所も奪う。',
    });
  }

  /* --- 対無人機（発煙・視程） -------------------------------------- */
  const smokeEffectiveness = clamp01(1 - Math.max(0, w.windMs - 2) / Math.max(0.1, P.counterUas.smokeEffectiveWindMs));
  notes.push({
    factor: '発煙幕の有効性',
    value: `風速 ${w.windMs.toFixed(1)} m/s`,
    impact: smokeEffectiveness * 2 - 1,
    effect: `対光学遮蔽としての有効度 ${(smokeEffectiveness * 100).toFixed(0)}%`,
    why: '煙幕は無風〜微風でこそ滞留する。強風下では張った先から流され、光学妨害としての価値を失う。',
  });

  // 低視程は機甲側にとって「隠れ蓑」として働く
  const visShelter = clamp01(1 - w.visibilityM / 4000);
  if (visShelter > 0.05) {
    notes.push({
      factor: '低視程による遮蔽効果',
      value: `視程 ${(w.visibilityM / 1000).toFixed(2)} km`,
      impact: +visShelter,
      effect: `上空からの捜索被発見率 −${(visShelter * 60).toFixed(0)}%`,
      why: '視程の悪化は光学捜索を無効化する。機甲部隊にとって霧・降雪は追加の装甲に等しい。',
    });
  }

  /* --- 統合 -------------------------------------------------------- */
  const score = Math.round(
    100 *
      clamp01(
        0.45 * mobilityScore +
          0.20 * (1 - signatureFactor) +
          0.15 * smokeEffectiveness +
          0.20 * visShelter
      )
  );

  return {
    score,
    speedRoadKmh: speedRoad,
    speedCrossKmh: speedCross,
    bogPerKm,
    mobilityScore,
    signatureFactor,
    dust,
    snowContrast,
    smokeEffectiveness,
    visShelter,
    notes,
    verdict: verdictOf(score),
  };
}

/* ================================================================== */
/* 人員（FR-06）                                                       */
/* ================================================================== */

function personnelIndex(w, ground, params) {
  const P = params.tank.crew;
  const notes = [];

  // 体感温度（JAG/TI 風冷式、風速は 10m 値を使用）
  const v = Math.max(1.4, w.windMs * 3.6); // km/h
  const windChillC =
    w.temperatureC <= 10 && v >= 4.8
      ? 13.12 + 0.6215 * w.temperatureC - 11.37 * Math.pow(v, 0.16) + 0.3965 * w.temperatureC * Math.pow(v, 0.16)
      : w.temperatureC;

  const coldStress = clamp01((P.windChillPenaltyStart - windChillC) / 22);
  const heatStress = clamp01((w.temperatureC - 30) / 12);
  const visNav = clamp01(1 - w.visibilityM / 3000) * P.lowVisNavPenalty;
  const wetStress = clamp01(w.precipMmH / 3) * 0.15;

  if (coldStress > 0.03) {
    notes.push({
      factor: '体感温度',
      value: `${windChillC.toFixed(1)} ℃（気温 ${w.temperatureC.toFixed(1)}℃ / 風速 ${w.windMs.toFixed(1)} m/s）`,
      impact: -coldStress,
      effect: `露出下での行動効率 −${(coldStress * 100).toFixed(0)}%（車外作業・回収作業の所要時間が増大）`,
      why: '風冷による体温喪失は指先の巧緻性を先に奪う。スタックした車両の回収や整備といった車外作業の時間が伸び、その間の被発見時間も伸びる。',
    });
  }
  if (visNav > 0.02) {
    notes.push({
      factor: '低視程下の航法負荷',
      value: `視程 ${(w.visibilityM / 1000).toFixed(2)} km`,
      impact: -visNav,
      effect: `隊形維持・車間統制の効率 −${(visNav * 100).toFixed(0)}%`,
      why: '低視程は無人機から隠してくれる一方、自部隊の車間維持・地物照合も難しくする。隠蔽と統制はトレードオフの関係にある。',
    });
  }
  if (heatStress > 0.03) {
    notes.push({
      factor: '高温ストレス',
      value: `${w.temperatureC.toFixed(1)} ℃`,
      impact: -heatStress,
      effect: `車内環境の悪化により持続行動時間 −${(heatStress * 100).toFixed(0)}%`,
      why: '密閉された装甲車内は外気温を大きく上回る。乗員の持久力低下は判断速度の低下として現れる。',
    });
  }

  const efficiency = clamp01(1 - coldStress * 0.5 - heatStress * 0.4 - visNav - wetStress);
  return {
    score: Math.round(efficiency * 100),
    windChillC,
    coldStress,
    heatStress,
    visNavPenalty: visNav,
    efficiency,
    notes,
    verdict: verdictOf(Math.round(efficiency * 100)),
  };
}

/* ================================================================== */

function verdictOf(score) {
  if (score >= 78) return { level: 'optimal', ja: '良好', hint: '設計性能をほぼ発揮できる' };
  if (score >= 58) return { level: 'degraded', ja: '一部制約', hint: '運用は可能だが性能低下を織り込む必要がある' };
  if (score >= 33) return { level: 'marginal', ja: '著しい制約', hint: '限定的な運用のみ成立する' };
  if (score >= 12) return { level: 'severe', ja: '運用困難', hint: '任務達成は期待しにくい' };
  return { level: 'nogo', ja: '運用不可', hint: '運用限界を超過している' };
}

export const INDEX_CATEGORY_JA = {
  uas: '無人機（UAS）',
  armor: '機甲（Armor）',
  personnel: '人員（Personnel）',
};
