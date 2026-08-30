/**
 * 戦術予測エージェント（FR-13〜FR-16 / F-13〜F-16）
 *
 *  F-13 多系統統合      … 気象・ミリタリーインデックス・OSINT の3系統とシミュレーション結果を統合
 *  F-14 シナリオ生成    … 想定される帰結を複数、確率と確信度つきで生成
 *  F-15 根拠説明生成    … どの入力がどう効いたかを、感度解析の実測値として提示
 *  F-16 妥当性チェック  … 矛盾検知・外れ値検知
 *
 * ここでの「確率」はモンテカルロ試行の頻度であり、「確信度」はその推定自体の
 * 信頼できなさ（試行数・信頼区間幅・モデル前提の強さ）を別軸で表したものである。
 * 両者を混同させないため、必ず分けて提示する。
 */

import { runMonteCarlo, prepareScenario, OUTCOME } from './engine.js';
import { deriveGroundState, synthesizeSeries } from './weather.js';

/* ================================================================== */
/* 感度解析（F-15 の根拠の実測）                                        */
/* ================================================================== */

/**
 * 各気象要素を単独で振ったときに機甲部隊の攻勢成功率がどれだけ動くかを実測する。
 * 「なぜこの結果になったか」を、係数の重みではなく再実行の結果で説明するための仕組み。
 *
 * @param {object} a
 * @param {any} a.baseCtx  基準シナリオ（prepareScenario の戻り値）
 * @param {object} a.baseWeather
 * @param {object} a.raw   シアターの生データ
 * @param {object} a.params
 * @param {number} [a.trials]
 */
export function sensitivityAnalysis({ baseCtx, baseWeather, raw, params, trials = 40 }) {
  const factors = [
    { key: 'visibilityM', label: '視程', unit: 'km', fmt: (v) => `${(v / 1000).toFixed(1)} km`,
      lo: (v) => Math.max(80, v * 0.35), hi: (v) => Math.min(35000, v * 2.6) },
    { key: 'gustMs', label: '突風', unit: 'm/s', fmt: (v) => `${v.toFixed(1)} m/s`,
      lo: (v) => Math.max(0, v - 6), hi: (v) => v + 7, also: (w, v) => ({ windMs: Math.max(0, v * 0.66) }) },
    { key: 'precipMmH', label: '降水強度', unit: 'mm/h', fmt: (v) => `${v.toFixed(2)} mm/h`,
      lo: () => 0, hi: (v) => Math.max(2.5, v * 3 + 1.5) },
    { key: 'temperatureC', label: '気温', unit: '℃', fmt: (v) => `${v.toFixed(1)} ℃`,
      lo: (v) => v - 10, hi: (v) => v + 10, also: (w, v) => ({ soilTempC: v }) },
    { key: 'soilMoisture', label: '土壌水分', unit: 'm³/m³', fmt: (v) => v.toFixed(3),
      lo: (v) => Math.max(0.05, v - 0.12), hi: (v) => Math.min(0.6, v + 0.12) },
    { key: 'snowDepthM', label: '積雪深', unit: 'cm', fmt: (v) => `${(v * 100).toFixed(0)} cm`,
      lo: () => 0, hi: (v) => Math.max(0.35, v + 0.25) },
  ];

  const baseline = runMonteCarlo(baseCtx, trials, { collectHeat: false, seed: 555_001 });
  const results = [];

  for (const f of factors) {
    const v0 = baseWeather[f.key];
    const variants = [];
    for (const [dir, mk] of [['lo', f.lo], ['hi', f.hi]]) {
      const v = mk(v0);
      const patch = { [f.key]: v, ...(f.also ? f.also(baseWeather, v) : {}) };
      const w = { ...baseWeather, ...patch };
      try {
        const series = synthesizeSeries(w);
        const ground = deriveGroundState(series, series.length - 1, raw.profile, params);
        const ctx = prepareScenario({
          terrain: baseCtx.terrain, weather: w, ground, tStats: baseCtx.tStats,
          params, points: baseCtx.points, profile: raw.profile, scenario: baseCtx.scenario,
        });
        const r = runMonteCarlo(ctx, trials, { collectHeat: false, seed: 555_001 });
        variants.push({
          dir, value: v, valueLabel: f.fmt(v),
          armorWinPct: r.armorWinPct, uasWinPct: r.uasWinPct, stalematePct: r.stalematePct,
          delta: r.armorWinPct - baseline.armorWinPct,
          posture: { uas: ctx.doctrine.uas.posture.id, armor: ctx.doctrine.armor.posture.id },
          sensorRangeM: ctx.mi.uas.sensorRangeM,
          crossKmh: ctx.mi.armor.speedCrossKmh,
        });
      } catch (e) {
        variants.push({ dir, value: v, valueLabel: f.fmt(v), error: e.message });
      }
    }
    const ok = variants.filter((v) => !v.error);
    const swing = ok.length ? Math.max(...ok.map((v) => Math.abs(v.delta))) : 0;
    results.push({
      key: f.key, label: f.label, baseValue: v0, baseLabel: f.fmt(v0),
      variants, swing,
    });
  }

  results.sort((a, b) => b.swing - a.swing);
  return { baseline, factors: results, trials };
}

/* ================================================================== */
/* シナリオ生成（F-14 / F-15）                                          */
/* ================================================================== */

/**
 * @param {object} a
 * @param {any} a.mc            runMonteCarlo の結果
 * @param {any} a.ctx           prepareScenario の結果
 * @param {any} a.osint         buildOsintSummary の結果
 * @param {any} [a.sensitivity] sensitivityAnalysis の結果
 */
export function buildScenarios({ mc, ctx, osint, sensitivity = null }) {
  const mi = ctx.mi;
  const g = ctx.ground;
  const P = ctx.params;

  /** 確信度: 統計的な精度 × モデル前提の強さ */
  const ciWidth = mc.ci.armor[1] - mc.ci.armor[0];
  const statConfidence = ciWidth < 12 ? 'high' : ciWidth < 22 ? 'medium' : 'low';

  const scenarios = [];

  /* --- シナリオ 1: 機甲部隊の目標確保 --- */
  {
    const drivers = [];
    if (mi.armor.mobilityScore > 0.55) drivers.push(`${g.labelJa}により越野機動が ${mi.armor.speedCrossKmh.toFixed(1)} km/h 維持され、露出時間を短縮できている`);
    if (mi.uas.sensorRangeM < 900) drivers.push(`敵の有効捜索半径が ${Math.round(mi.uas.sensorRangeM)} m まで縮小し、面的な捜索が成立していない`);
    if (mi.uas.sortieAvailability < 0.5) drivers.push(`出撃可能率 ${(mi.uas.sortieAvailability * 100).toFixed(0)}% — 気象が無人機の運用そのものを抑制している`);
    if (mc.meanDroneWasted > 2.5) drivers.push(`1試行あたり平均 ${mc.meanDroneWasted.toFixed(1)} 機が目標を再捕捉できず浪費されている`);
    if (!drivers.length) drivers.push('決定的な有利要因はなく、交戦の偶然性が結果を左右している');

    scenarios.push({
      id: 'ARMOR_SEIZE',
      side: 'armor',
      title: '機甲部隊が時間内に目標を確保する',
      probability: mc.armorWinPct,
      ci: mc.ci.armor,
      confidence: statConfidence,
      narrative:
        `${P.sim.maxTicks * P.sim.tickMinutes / 60} 時間の想定交戦時間内に、残存 ${(P.tank.force.objectiveHoldRatio * 100).toFixed(0)}% 以上を保って目標地点に到達する帰結。` +
        `平均損耗率 ${(mc.meanArmorLossRatio * 100).toFixed(0)}%、平均所要 ${mc.meanElapsedH.toFixed(1)} 時間。`,
      drivers,
    });
  }

  /* --- シナリオ 2: 無人機部隊による撃退 --- */
  {
    const drivers = [];
    if (mi.uas.sensorRangeM > 1500) drivers.push(`有効捜索半径 ${Math.round(mi.uas.sensorRangeM)} m（律速: ${mi.uas.sensorSource}）が確保され、経路上での捕捉が繰り返し成立している`);
    if (mi.uas.sortieAvailability > 0.7) drivers.push(`出撃可能率 ${(mi.uas.sortieAvailability * 100).toFixed(0)}% — 気象による発進制約がほとんどない`);
    if (mi.armor.dust > 0.15) drivers.push(`乾燥した地表による砂塵シグネチャが被発見率を ${(mi.armor.dust * 100).toFixed(0)}% 押し上げている`);
    if (mi.armor.snowContrast > 0.05) drivers.push(`積雪背景とのコントラストが被発見率を ${(mi.armor.snowContrast * 100).toFixed(0)}% 押し上げている`);
    if (mi.armor.smokeEffectiveness < 0.4) drivers.push(`風速 ${ctx.weather.windMs.toFixed(1)} m/s では発煙幕が滞留せず、対光学遮蔽が機能していない`);
    if (!drivers.length) drivers.push('個別に決定的な要因はないが、交戦回数の累積が損耗閾値に到達している');

    scenarios.push({
      id: 'UAS_DEFEAT',
      side: 'uas',
      title: '無人機部隊が機甲部隊を損耗閾値まで追い込み任務を中止させる',
      probability: mc.uasWinPct,
      ci: mc.ci.uas,
      confidence: statConfidence,
      narrative:
        `損耗率が ${(P.tank.force.abortLossRatio * 100).toFixed(0)}% を超え、機甲部隊が組織的行動を維持できなくなる帰結。` +
        `1試行あたり平均 ${mc.meanDroneExpended.toFixed(1)} 機を投入している。`,
      drivers,
    });
  }

  /* --- シナリオ 3: 膠着 --- */
  {
    const drivers = [];
    if (mi.armor.speedCrossKmh < 8) drivers.push(`越野速度 ${mi.armor.speedCrossKmh.toFixed(1)} km/h では、想定時間内に ${ctx.routes.cross.totalKm.toFixed(1)} km の機動距離を消化できない`);
    if (mi.armor.bogPerKm > 0.06) drivers.push(`越野1kmあたり ${(mi.armor.bogPerKm * 100).toFixed(1)}% のスタック発生率が、前進のたびに ${P.tank.mobility.bogRecoveryTicks * P.sim.tickMinutes} 分の停止を強いている`);
    if (mc.meanProgress < 0.8 && mc.stalematePct > 20) drivers.push(`平均進出率が ${(mc.meanProgress * 100).toFixed(0)}% にとどまっている`);
    if (!drivers.length) drivers.push('時間切れは限定的で、多くの試行で決着している');

    scenarios.push({
      id: 'STALL',
      side: 'neutral',
      title: '想定時間内に決着せず、機甲部隊は目標に到達しない',
      probability: mc.stalematePct,
      ci: null,
      confidence: statConfidence,
      narrative:
        `撃退されるほどの損耗は生じないが、地表状態による機動制約のために目標到達が間に合わない帰結。` +
        `機甲部隊の作戦目的の観点では不達成であり、阻止側の目的は達成されている。`,
      drivers,
    });
  }

  scenarios.sort((a, b) => b.probability - a.probability);

  /* --- 統合された根拠（F-15） --- */
  const evidence = {
    weatherFactors: [...mi.uas.notes, ...mi.armor.notes, ...mi.personnel.notes]
      .slice()
      .sort((a, b) => Math.abs(b.impact) - Math.abs(a.impact)),
    groundReasons: g.reasons,
    doctrine: {
      uas: { posture: ctx.doctrine.uas.posture, reason: ctx.doctrine.uas.reason, source: ctx.doctrine.uas.source },
      armor: { posture: ctx.doctrine.armor.posture, reason: ctx.doctrine.armor.reason, source: ctx.doctrine.armor.source },
    },
    terrain: osint?.findings ?? [],
    sensitivity,
  };

  return { scenarios, evidence, statConfidence, ciWidth };
}

/* ================================================================== */
/* 妥当性チェック（F-16）                                               */
/* ================================================================== */

/**
 * 生成結果の矛盾・外れ値を検知する。
 * 「通った」ことより「何を見たか」が重要なので、全項目を結果とともに返す。
 */
export function validateForecast({ mc, ctx, params }) {
  const checks = [];
  const mi = ctx.mi;

  const add = (name, status, detail) => checks.push({ name, status, detail });

  // --- 統計的な十分性 ---
  const ciWidth = mc.ci.armor[1] - mc.ci.armor[0];
  add(
    '試行数の十分性',
    ciWidth < 22 ? 'pass' : 'warn',
    `${mc.trials} 試行での 95% 信頼区間幅は ${ciWidth.toFixed(1)} ポイント。` +
      (ciWidth < 22 ? '条件間の比較に耐える精度。' : '幅が広く、僅差の比較には試行数を増やす必要がある。')
  );

  // --- 分類の網羅性 ---
  const sum = mc.armorWinPct + mc.uasWinPct + mc.stalematePct;
  add('帰結分類の網羅性', Math.abs(sum - 100) < 0.01 ? 'pass' : 'fail', `3分類の合計 ${sum.toFixed(2)}%。`);

  // --- 矛盾検知: 発進できないのに無人機が勝っている ---
  if (mi.uas.sortieBlockedByWind || mi.uas.sortieAvailability <= 0.001) {
    add(
      '運用可否と結果の整合',
      mc.uasWinPct < 0.5 ? 'pass' : 'fail',
      mc.uasWinPct < 0.5
        ? `突風 ${ctx.weather.gustMs.toFixed(1)} m/s により発進不可と評価されており、無人機側の勝率 ${mc.uasWinPct.toFixed(1)}% は整合している。`
        : `発進不可と評価されているのに無人機側の勝率が ${mc.uasWinPct.toFixed(1)}% ある。交戦ロジックに矛盾がある可能性。`
    );
  } else {
    add('運用可否と結果の整合', 'pass', `出撃可能率 ${(mi.uas.sortieAvailability * 100).toFixed(0)}% — 発進制約による矛盾はない。`);
  }

  // --- 外れ値検知: 進出率が全試行でゼロに近い ---
  const zeroProgress = mc.trialSummaries.filter((t) => t.progress < 0.02).length;
  add(
    '機動の成立',
    zeroProgress < mc.trials * 0.5 ? 'pass' : 'warn',
    zeroProgress === 0
      ? '全試行で機動が発生している。'
      : `${zeroProgress}/${mc.trials} 試行で進出率がほぼゼロ。${zeroProgress >= mc.trials * 0.5 ? '経路が実質的に不通である可能性がある（地表状態が極端、または始点が孤立）。' : '一部試行で初期から拘束されている。'}`
  );

  // --- 外れ値検知: 全試行が同一の帰結 ---
  const distinct = Object.values(mc.counts).filter((c) => c > 0).length;
  add(
    '結果の分散',
    distinct > 1 ? 'pass' : 'warn',
    distinct > 1
      ? `${distinct} 種類の帰結が出現しており、条件が決定的すぎることはない。`
      : '全試行が同一の帰結。この気象条件では結果が一意に決まっており、確率的な評価の余地がない。'
  );

  // --- 前提の強さ ---
  add(
    'モデル前提の明示',
    'info',
    '評価係数は公知の工学的性質から構成した解析用の仮定であり、特定装備の実測諸元ではない。絶対値ではなく条件間の相対比較にのみ用いること。'
  );

  // --- パラメータ改変の検知 ---
  add(
    'パラメータの由来',
    'info',
    `既定値からの変更は監査ログに記録される。現在の主要値: 損耗中止閾値 ${(params.tank.force.abortLossRatio * 100).toFixed(0)}%、` +
      `突風中止閾値 ${params.drone.wind.gustAbortMs} m/s、光学識別距離 ${params.drone.sensor.eoRecognitionM} m。`
  );

  const worst = checks.some((c) => c.status === 'fail') ? 'fail' : checks.some((c) => c.status === 'warn') ? 'warn' : 'pass';
  return { checks, overall: worst };
}

export { OUTCOME };
