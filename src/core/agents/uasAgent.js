/**
 * 無人機部隊エージェント（UAS Agent）
 *
 * 毎ティック、観測 → 効用評価 → 行動選択 を行う。
 * 効用の内訳をそのまま返すので、「なぜその判断に至ったか」を根拠パネルで再現できる。
 */

/** 取りうる行動 */
export const UAS_ACTIONS = {
  SORTIE_STRIKE: { id: 'SORTIE_STRIKE', name: '攻撃機発進', short: '攻撃発進' },
  SORTIE_RECON: { id: 'SORTIE_RECON', name: '観測機発進（捜索）', short: '捜索発進' },
  HOLD: { id: 'HOLD', name: '待機（気象窓待ち）', short: '待機' },
  RELOCATE: { id: 'RELOCATE', name: '発進位置の推進', short: '拠点推進' },
  RECOVER: { id: 'RECOVER', name: '回収・再装填', short: '再装填' },
};

const clamp01 = (v) => Math.min(1, Math.max(0, v));

/**
 * @param {object} obs 観測
 * @param {object} obs.mi          ミリタリーインデックス（uas 部分）
 * @param {number} obs.readyStrike 発進可能な攻撃機数
 * @param {number} obs.readyRecon  発進可能な観測機数
 * @param {number} obs.airborne    現在飛行中の機数
 * @param {number} obs.contactAge  最終接触からの経過ティック（未接触は Infinity）
 * @param {number} obs.targetDistM 拠点から推定目標位置までの距離(m)
 * @param {number} obs.reachM      拠点から到達可能な距離(m)
 * @param {number} obs.ticksLeft   残ティック
 * @param {number} obs.enemyProgress 目標に対する敵の進出率 0..1
 * @param {boolean} obs.onChokepoint 推定目標が隘路上にいるか
 * @param {object} doctrine ドクトリン（posture.weights）
 * @param {() => number} rand
 */
export function decideUas(obs, doctrine, rand) {
  const W = doctrine.posture.weights;
  const mi = obs.mi;
  /** @type {{action:object, utility:number, factors:{label:string,value:number,note:string}[]}[]} */
  const options = [];

  const hasContact = obs.contactAge <= 6;
  const contactQuality = hasContact ? clamp01(1 - obs.contactAge / 7) : 0;
  const inReach = obs.targetDistM <= obs.reachM;
  const urgency = clamp01(obs.enemyProgress * 1.2) * clamp01(1 - obs.ticksLeft / 24 + 0.4);

  /* ---------------- 攻撃機発進 ---------------- */
  {
    const f = [];
    let u = 0;

    const availability = mi.sortieAvailability;
    f.push({ label: '出撃可能率', value: availability, note: `気象による発進可否 ${(availability * 100).toFixed(0)}%` });
    u += availability * 1.6;

    f.push({ label: '接触の鮮度', value: contactQuality, note: hasContact ? `${obs.contactAge}ティック前の接触` : '有効な接触なし' });
    u += contactQuality * 1.5 * (0.4 + 0.6 * W.aggression);

    // 一撃離脱型の機体は投入すれば戻らない。目標位置が不明なまま出せば、
    // 到達時点で捕捉できず丸ごと無駄になる。視程が悪いほどこの損失が支配的になる。
    if (!hasContact) {
      f.push({ label: '目標位置の不確実性', value: -1, note: '有効な接触がないまま投入すると再捕捉に失敗し全機が浪費される' });
      u -= 2.6;
    }

    const stockRatio = obs.readyStrike / Math.max(1, obs.totalStrike);
    f.push({ label: '残存攻撃機', value: stockRatio, note: `${obs.readyStrike} 機（保有比 ${(stockRatio * 100).toFixed(0)}%）` });
    // 温存志向が強いほど、残数が減ったときに出し渋る
    u += (stockRatio - 0.5) * W.husbandry * 0.9;
    if (obs.readyStrike <= 0) u = -99;

    f.push({ label: '緊要度', value: urgency, note: `敵進出率 ${(obs.enemyProgress * 100).toFixed(0)}% / 残 ${obs.ticksLeft} ティック` });
    u += urgency * 1.3;

    const hitExpect = mi.hitModifier;
    f.push({ label: '期待命中率係数', value: hitExpect, note: `風・被水補正後 ${(hitExpect * 100).toFixed(0)}%` });
    u += (hitExpect - 0.5) * 1.1;

    if (!inReach) {
      f.push({ label: '到達可否', value: 0, note: `目標まで ${(obs.targetDistM / 1000).toFixed(1)} km > 到達限界 ${(obs.reachM / 1000).toFixed(1)} km` });
      u -= 2.2;
    }
    if (mi.icingRisk > 0.15) {
      f.push({ label: '着氷リスク', value: -mi.icingRisk, note: `喪失率 +${(mi.icingRisk * 100).toFixed(0)}%` });
      u -= mi.icingRisk * 2.0 * (0.5 + W.husbandry);
    }
    if (mi.sortieBlockedByWind) {
      f.push({ label: '突風による発進中止', value: -1, note: '運用限界超過' });
      u = -99;
    }
    options.push({ action: UAS_ACTIONS.SORTIE_STRIKE, utility: u, factors: f });
  }

  /* ---------------- 観測機発進 ---------------- */
  {
    const f = [];
    let u = 0;
    const needContact = 1 - contactQuality;
    f.push({ label: '接触の必要性', value: needContact, note: hasContact ? '接触は維持されている' : '目標位置が不明 — 再捕捉が必要' });
    u += needContact * 1.8 * (0.4 + 0.6 * W.reconFirst);

    f.push({ label: '出撃可能率', value: mi.sortieAvailability, note: `${(mi.sortieAvailability * 100).toFixed(0)}%` });
    u += mi.sortieAvailability * 1.1;

    const searchValue = clamp01(mi.searchRadiusM / 2000);
    f.push({ label: '捜索半径', value: searchValue, note: `${Math.round(mi.searchRadiusM)} m（${mi.sensorSource}）` });
    u += searchValue * 1.4;

    if (obs.readyRecon <= 0) u = -99;
    if (mi.sortieBlockedByWind) u = -99;
    if (obs.airborneRecon > 0) u -= 1.4; // すでに上げている

    options.push({ action: UAS_ACTIONS.SORTIE_RECON, utility: u, factors: f });
  }

  /* ---------------- 待機 ---------------- */
  {
    const f = [];
    let u = 0.25; // 常に選べる基準値

    const badWeather = 1 - mi.sortieAvailability;
    f.push({ label: '気象による抑制', value: badWeather, note: `出撃可能率 ${(mi.sortieAvailability * 100).toFixed(0)}%` });
    u += badWeather * 2.2 * W.weatherPatience;

    f.push({ label: '温存志向', value: W.husbandry, note: `方針「${doctrine.posture.name}」` });
    u += W.husbandry * 0.4;

    // 敵が目標に迫っているのに待つのは損
    f.push({ label: '待機の機会損失', value: -urgency, note: `敵進出率 ${(obs.enemyProgress * 100).toFixed(0)}%` });
    u -= urgency * 2.4;

    if (mi.icingRisk > 0.2) u += mi.icingRisk * 1.6;
    options.push({ action: UAS_ACTIONS.HOLD, utility: u, factors: f });
  }

  /* ---------------- 拠点推進 ---------------- */
  {
    const f = [];
    let u = -0.4;
    if (!inReach) {
      const deficit = clamp01((obs.targetDistM - obs.reachM) / 3000);
      f.push({ label: '到達距離の不足', value: deficit, note: `${((obs.targetDistM - obs.reachM) / 1000).toFixed(1)} km 不足` });
      u += deficit * 2.6;
    }
    // 低温で航続が縮んでいるときも前進が効く
    if (mi.enduranceFactor < 0.8) {
      f.push({ label: '航続低下の補償', value: 1 - mi.enduranceFactor, note: `航続係数 ${(mi.enduranceFactor * 100).toFixed(0)}%` });
      u += (1 - mi.enduranceFactor) * 1.2;
    }
    if (obs.relocations >= 2) u -= 1.5;
    options.push({ action: UAS_ACTIONS.RELOCATE, utility: u, factors: f });
  }

  /* ---------------- 再装填 ---------------- */
  {
    const f = [];
    let u = -0.2;
    if (obs.recoverable > 0) {
      f.push({ label: '回収可能機', value: obs.recoverable / Math.max(1, obs.totalRecon), note: `${obs.recoverable} 機` });
      u += 0.9;
    }
    options.push({ action: UAS_ACTIONS.RECOVER, utility: u, factors: f });
  }

  return pick(options, rand, 0.35);
}

/**
 * Softmax による確率的選択。
 * 完全な argmax にしないのは、同条件でも指揮官の判断がばらつく現実を
 * モンテカルロの分散として取り込むため。temperature が小さいほど決定論的。
 */
export function pick(options, rand, temperature = 0.35) {
  const viable = options.filter((o) => o.utility > -50);
  const pool = viable.length ? viable : options;
  const max = Math.max(...pool.map((o) => o.utility));
  const exps = pool.map((o) => Math.exp((o.utility - max) / temperature));
  const sum = exps.reduce((a, b) => a + b, 0);
  let r = rand() * sum;
  let chosen = pool[pool.length - 1];
  for (let i = 0; i < pool.length; i++) {
    r -= exps[i];
    if (r <= 0) {
      chosen = pool[i];
      break;
    }
  }
  return {
    action: chosen.action,
    utility: chosen.utility,
    factors: chosen.factors,
    probability: exps[pool.indexOf(chosen)] / sum,
    considered: options.map((o) => ({ id: o.action.id, name: o.action.name, utility: o.utility })),
  };
}
