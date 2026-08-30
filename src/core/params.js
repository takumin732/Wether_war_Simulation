/**
 * 評価ロジック・閾値パラメータ（FR-08 / F-08「評価ロジックパラメータ管理機能」）
 *
 * ─────────────────────────────────────────────────────────────
 * 重要な位置づけ
 * ─────────────────────────────────────────────────────────────
 * ここに置かれた数値は「公開されている一般的な工学的性質」（リチウムポリマー電池の
 * 低温特性、小型回転翼機の耐風性能、履帯車両の接地圧と軟弱地盤の関係、
 * Koschmieder の視程則 など）から構成した **解析用モデル係数** である。
 *
 * 特定の実在装備の性能諸元ではなく、機微情報でもない。
 * 本システムの目的は「気象条件の変化が攻撃手段間の優劣をどう反転させるか」という
 * 相対的・定性的な構造を観測することであり、絶対値の予測精度を主張するものではない。
 *
 * すべての係数は UI から変更可能で、変更は監査ログに記録される（FR-24）。
 */

export const PARAMS = {
  /* ───────────── シミュレーション基盤 ───────────── */
  sim: {
    tickMinutes: 5, // 1ティックの実時間
    maxTicks: 48, // 最大 4 時間で打ち切り
    trialsDefault: 100, // モンテカルロ試行回数（FR-14 の複数シナリオ生成に対応）
    forecastSigma: {
      // 予報不確実性（FR-03）: 試行ごとに気象値へ与える標準偏差
      visibilityRel: 0.28, // 視程は相対誤差（対数正規的に効く）
      windAbs: 1.6, // m/s
      precipRel: 0.45,
      tempAbs: 1.4, // ℃
      soilMoistureAbs: 0.02, // m3/m3
    },
  },

  /* ───────────── 地表状態モデル ───────────── */
  ground: {
    // 体積含水率 (m3/m3) → 泥濘度。黒土(chernozem)は塑性限界を超えると急激に支持力を失う。
    soilMoistureDry: 0.20,
    soilMoistureSaturated: 0.42,
    // 凍結判定。地表が凍ると軟弱地盤の支持力が回復する（機甲部隊にとって有利側に反転）。
    freezeTempC: -2.0,
    freezeLagHours: 12, // 気温が下がってから地耐力が回復するまでの遅れ
    // 積雪深(m) → 走行抵抗
    snowShallowM: 0.15,
    snowDeepM: 0.45,
    // 降水の直近積算が泥濘度に上乗せする効果
    recentRainMmToMud: 0.035, // 1mm あたりの泥濘度加算
    recentRainWindowH: 24,
  },

  /* ───────────── 無人機部隊（UAS）───────────── */
  drone: {
    force: {
      // 4 時間の交戦を通じて投入しうる総機数。1 機 1 ソーティの使い捨て型を想定する。
      strikeCount: 30,
      reconCount: 3, // 捜索・観測用（回収前提）
      sortieCycleTicks: 3, // 発進〜終末までのサイクル長
      relaunchTicks: 2, // 再発進準備
    },
    wind: {
      // 巡航に支障が出始める平均風速 / 運用限界
      strikeNominalMs: 8.0,
      strikeLimitMs: 13.0,
      reconNominalMs: 11.0,
      reconLimitMs: 17.0,
      // 突風は制御余裕を直接削る。突風がこの値を超えると発進中止判断。
      gustAbortMs: 15.0,
      // 横風下での終末誘導の命中率低下（1 m/s あたり）
      terminalAccuracyPerMs: 0.045,
    },
    precip: {
      nominalMmH: 0.3, // これ以下は影響軽微
      limitMmH: 3.0, // これを超えると小型機の運用は実質困難
      opticsAttenPerMm: 0.22, // レンズ被水による光学性能低下
    },
    temp: {
      // リチウムポリマー電池の実用容量比（放電時の内部抵抗増大による）
      refC: 20,
      capacityAt0C: 0.86,
      capacityAtMinus10C: 0.71,
      capacityAtMinus20C: 0.55,
      // 着氷リスク帯（過冷却水滴）
      icingTempLoC: -12,
      icingTempHiC: 1,
      icingRhThreshold: 88, // %
      icingLossPerTick: 0.06, // 着氷帯で飛行中の機体喪失率/tick
    },
    sensor: {
      // 光学センサーの本来の識別可能距離(m)。実際の捜索半径は
      // min(この値, 気象視程 × 到達係数) で決まる（Koschmieder 的な打ち切り）。
      eoRecognitionM: 2200,
      visibilityReachFactor: 0.55, // 気象視程のうち、装甲車両大の目標を識別できる割合
      // 熱赤外(LWIR)は「霞・薄い煙・夜間」には強いが、「濃霧・降水」には強くない。
      // 霧の水滴径(10µm 前後)は LWIR の波長と同程度で、Mie 散乱により強く減衰するため。
      // したがって IR は視程の制約を外すのではなく、緩めるだけとしてモデル化する。
      irEnabled: true,
      irReachFactor: 1.5, // 可視の視程に対する到達倍率（EO の 0.55 に対して 1.5）
      irFloorM: 220, // 終末誘導レベルの最低捕捉距離
      irPrecipPenaltyPerMm: 0.28,
      // 目標背景コントラスト: 気温が低いほどエンジン排熱との温度差が大きく探知しやすい
      thermalContrastRefC: 15,
      thermalContrastPerC: 0.014,
    },
    ew: {
      // 電子戦環境（気象非依存の環境条件。シナリオ側で設定）
      linkLossBase: 0.10, // 通常時のリンク断による不発率
      jammingLevels: { low: 0.06, medium: 0.18, high: 0.34 },
    },
    engagement: {
      baseHitProb: 0.62, // 発見・接敵後の命中率（静止目標・無風・良好視程）
      movingTargetPenalty: 0.10,
      dispersedTargetPenalty: 0.08,
      smokePenalty: 0.30, // 発煙下（光学）
      smokeIrPenalty: 0.12, // 発煙下（熱赤外は貫通しやすい）
      killGivenHit: 0.45, // 命中時の機動力／戦闘力喪失率（撃破に至らない損傷を含まない）
      attritionByAirDefense: 0.09, // 攻撃進入時に迎撃される確率
    },
  },

  /* ───────────── 機甲部隊（Armor）───────────── */
  tank: {
    force: {
      vehicleCount: 10,
      // 部隊としての組織的戦闘力を失う損耗水準。おおむね 30% 前後で
      // 戦闘単位としての機能が維持できなくなるという一般的な目安による。
      abortLossRatio: 0.30,
      objectiveHoldRatio: 0.50, // 目標到達時にこれ以上残存していれば確保成功
    },
    mobility: {
      // 状態別の実効速度 (km/h)。戦術行動としての移動速度であり最大速度ではない。
      roadDry: 32,
      roadWet: 26,
      roadMud: 20, // 舗装路は泥濘の影響を受けにくい＝泥濘時は道路に拘束される
      crossDry: 20,
      crossDamp: 14,
      crossMud: 5.5,
      crossFrozen: 19, // 凍結すると開豁地の機動性が回復する
      snowShallow: 12,
      snowDeep: 5.0,
      // 戦術行動デューティ比。上の速度は「移動している間の速度」であり、
      // 実際の戦術機動は観測のための停止・障害処理・隊形整理を挟むため、
      // 区間平均の前進速度はこれを乗じた値になる。
      tacticalDutyCycle: 0.45,
      // 勾配ペナルティ（1度あたりの速度低下率）
      slopePenaltyPerDeg: 0.035,
      maxSlopeDeg: 27,
      // 走行不能（スタック）確率 / 1km 越野走行あたり
      bogPerKmDry: 0.004,
      bogPerKmMud: 0.115,
      bogPerKmSnowDeep: 0.070,
      bogRecoveryTicks: 6, // 回収に要する時間（その間は静止＝高被発見）
    },
    signature: {
      // 乾燥した地表では砂塵が立ち、遠距離からの被発見率が上がる
      dustBoostDry: 0.55,
      dustSuppressWetSnow: 0.0,
      // 積雪背景では可視コントラストが上がる（雪上の車両は目立つ）
      snowContrastBoost: 0.35,
      movingSignature: 1.0,
      haltedSignature: 0.45,
      concealedSignature: 0.20,
    },
    counterUas: {
      smokeEffectiveWindMs: 6.0, // これを超える風では発煙幕が滞留しない
      smokeDurationTicks: 3,
      jammerRangeM: 800, // 車載妨害の有効半径
      hardKillProb: 0.09, // 近接防御による無人機撃墜
    },
    crew: {
      // 人員影響（FR-06）: 低温・強風・長時間行動による効率低下
      windChillPenaltyStart: -8, // 体感温度がこれを下回ると影響開始
      fatiguePerHour: 0.035,
      lowVisNavPenalty: 0.18, // 低視程下の航法・車間維持の困難さ
    },
  },

  /* ───────────── 探知モデル（両者共通）───────────── */
  detection: {
    // 1 ティックあたりの基礎探知確率（センサー有効半径内・遮蔽なし・静止観測）
    basePerTick: 0.34,
    // 遮蔽（森林・市街地・地形陰）による低減
    concealmentWeight: 0.85,
    // 捜索範囲が目標経路をどれだけカバーできているか
    coverageWeight: 0.9,
    // 低視程時に機甲側が無人機を発見して回避行動をとれる確率
    counterDetectBase: 0.22,
  },
};

/**
 * UI で編集可能なパラメータのメタ情報（F-08）。
 * path はドット区切りで PARAMS を指す。
 */
export const PARAM_META = [
  {
    group: '無人機（UAS）',
    items: [
      { path: 'drone.wind.gustAbortMs', label: '発進中止となる突風', unit: 'm/s', min: 6, max: 25, step: 0.5,
        why: '小型回転翼機の制御余裕。突風が機体の姿勢制御能力を超えると発進を見送る。' },
      { path: 'drone.precip.limitMmH', label: '運用限界の降水強度', unit: 'mm/h', min: 0.5, max: 10, step: 0.1,
        why: '多くの小型機は防水設計ではなく、降水はモーター・電子機器・光学系を同時に損なう。' },
      { path: 'drone.sensor.eoRecognitionM', label: '光学識別距離', unit: 'm', min: 500, max: 6000, step: 100,
        why: '装甲車両大の目標を「識別」できる距離。気象視程がこれを下回ると視程側が律速する。' },
      { path: 'drone.sensor.visibilityReachFactor', label: '視程→識別距離 変換係数', unit: '', min: 0.2, max: 1.0, step: 0.05,
        why: '気象視程（対比閾値2%の水平視程）のうち、実際に目標識別が成立する割合。' },
      { path: 'drone.temp.capacityAtMinus10C', label: '−10℃での電池容量比', unit: '', min: 0.3, max: 1.0, step: 0.01,
        why: '低温では内部抵抗が増え取り出せるエネルギーが減る＝滞空時間と捜索範囲が縮む。' },
      { path: 'drone.engagement.baseHitProb', label: '基礎命中率', unit: '', min: 0.1, max: 0.95, step: 0.01,
        why: '良好条件下で接敵に成功した場合の命中率。ここから風・発煙・回避で減算される。' },
    ],
  },
  {
    group: '機甲（Armor）',
    items: [
      { path: 'tank.mobility.crossMud', label: '泥濘時の越野速度', unit: 'km/h', min: 1, max: 20, step: 0.5,
        why: '接地圧の高い重車両は塑性限界を超えた黒土で沈下し、実効速度が数分の一になる。' },
      { path: 'tank.mobility.crossFrozen', label: '凍結時の越野速度', unit: 'km/h', min: 5, max: 30, step: 0.5,
        why: '地表凍結は支持力を回復させる。泥濘期と厳冬期で機動性が反転する主要因。' },
      { path: 'tank.mobility.bogPerKmMud', label: '泥濘時スタック率', unit: '/km', min: 0, max: 0.4, step: 0.005,
        why: '越野1kmあたりの走行不能発生率。停止した車両は極めて高い被発見・被攻撃状態になる。' },
      { path: 'tank.force.abortLossRatio', label: '任務中止となる損耗率', unit: '', min: 0.15, max: 0.8, step: 0.01,
        why: '部隊としての組織的行動が維持できなくなる損耗水準。勝敗判定を最も強く左右するパラメータのひとつ。' },
      { path: 'tank.mobility.tacticalDutyCycle', label: '戦術行動デューティ比', unit: '', min: 0.2, max: 1.0, step: 0.05,
        why: '戦術機動は連続走行ではなく、観測のための停止・障害処理・隊形整理を挟む。区間平均速度はこの比率だけ低下し、その分だけ被攻撃時間が伸びる。' },
      { path: 'tank.counterUas.smokeEffectiveWindMs', label: '発煙幕が有効な上限風速', unit: 'm/s', min: 2, max: 15, step: 0.5,
        why: '風速が上がると煙幕は滞留せず、対光学遮蔽としての価値を失う。' },
      { path: 'tank.signature.dustBoostDry', label: '乾燥時の砂塵による被発見増', unit: '', min: 0, max: 1.5, step: 0.05,
        why: '乾いた地表での機動は砂塵柱を生じ、視程が良い日ほど遠距離から捕捉されやすくなる。' },
    ],
  },
  {
    group: '地表状態',
    items: [
      { path: 'ground.soilMoistureSaturated', label: '飽和とみなす体積含水率', unit: 'm³/m³', min: 0.3, max: 0.6, step: 0.01,
        why: 'これを超えると泥濘度 1.0。土壌区分によって異なるためシアター別に補正される。' },
      { path: 'ground.freezeTempC', label: '地表凍結とみなす気温', unit: '℃', min: -10, max: 2, step: 0.5,
        why: '地表が凍結して支持力が回復する目安。' },
      { path: 'ground.snowDeepM', label: '深雪とみなす積雪深', unit: 'm', min: 0.2, max: 1.0, step: 0.05,
        why: '車両下部が雪に乗り上げ、履帯の牽引力が失われ始める深さ。' },
    ],
  },
  {
    group: '探知',
    items: [
      { path: 'detection.basePerTick', label: '基礎探知確率', unit: '/tick', min: 0.05, max: 0.9, step: 0.01,
        why: 'センサー有効範囲内・遮蔽なしでの 1 ティック（既定5分）あたりの発見確率。' },
      { path: 'detection.concealmentWeight', label: '遮蔽の効き', unit: '', min: 0, max: 1, step: 0.05,
        why: '森林・市街地・地形陰による被発見率低減の強さ。' },
    ],
  },
];

/** ドット区切りパスで値を読む */
export function getParam(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

/** ドット区切りパスで値を書く（新しいオブジェクトを返す：非破壊） */
export function setParam(obj, path, value) {
  const keys = path.split('.');
  const clone = structuredClone(obj);
  let cur = clone;
  for (let i = 0; i < keys.length - 1; i++) cur = cur[keys[i]];
  cur[keys.at(-1)] = value;
  return clone;
}

/** 既定値の deep copy */
export function defaultParams() {
  return structuredClone(PARAMS);
}
