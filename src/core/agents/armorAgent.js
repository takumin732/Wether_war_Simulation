/**
 * 機甲部隊エージェント（Armor Agent）
 *
 * 無人機部隊エージェントと同じく、毎ティック 観測 → 効用評価 → 行動選択 を行う。
 * 両者は互いの状態を「完全には」観測できない（被探知の兆候・気象という共通環境を通じてのみ
 * 相互作用する）。この不完全情報が、両エージェントの判断の食い違いを生み、
 * 気象条件によって優劣が入れ替わる構造の源になっている。
 */

import { pick } from './uasAgent.js';

export const ARMOR_ACTIONS = {
  ADVANCE_ROAD: { id: 'ADVANCE_ROAD', name: '道路機動（速度優先）', short: '道路前進' },
  ADVANCE_CROSS: { id: 'ADVANCE_CROSS', name: '越野機動（経路秘匿）', short: '越野前進' },
  BOUND_COVER: { id: 'BOUND_COVER', name: '遮蔽間躍進', short: '躍進' },
  HALT_CONCEAL: { id: 'HALT_CONCEAL', name: '停止・隠掩蔽', short: '停止隠蔽' },
  SMOKE_SCREEN: { id: 'SMOKE_SCREEN', name: '発煙・離脱', short: '発煙' },
  DISPERSE: { id: 'DISPERSE', name: '疎開隊形へ移行', short: '疎開' },
  WITHDRAW: { id: 'WITHDRAW', name: '後退・任務中止', short: '後退' },
};

const clamp01 = (v) => Math.min(1, Math.max(0, v));

/**
 * @param {object} obs
 * @param {object} obs.mi            ミリタリーインデックス（armor 部分）
 * @param {object} obs.uasMi         無人機側インデックス（気象という共通環境から推定できる範囲）
 * @param {number} obs.aliveRatio    残存率
 * @param {number} obs.progress      経路進捗 0..1
 * @param {number} obs.ticksLeft
 * @param {number} obs.threatLevel   被探知・被攻撃の兆候 0..1
 * @param {number} obs.cellConcealment 現在セルの遮蔽度
 * @param {number} obs.aheadConcealment 前方セルの遮蔽度
 * @param {boolean} obs.onRoad
 * @param {boolean} obs.dispersed
 * @param {boolean} obs.smokeActive
 * @param {number} obs.bogRisk       現在地周辺の越野スタック率/km
 * @param {number} obs.crewEfficiency
 * @param {object} doctrine
 * @param {() => number} rand
 */
export function decideArmor(obs, doctrine, rand) {
  const W = doctrine.posture.weights;
  const mi = obs.mi;
  const options = [];

  // 敵の運用可能性の推定。気象は双方が共有する情報なので、
  // 機甲側も「今日は無人機が飛びにくい」ことは判断材料にできる。
  const estimatedUasThreat = clamp01(
    obs.uasMi.sortieAvailability * 0.55 + clamp01(obs.uasMi.sensorRangeM / 2200) * 0.45
  );
  // 「残り距離を残り時間で割った所要速度」が達成可能速度に迫るほど、停止の代償が跳ね上がる。
  // 単なる経過時間ではなく、地表状態で変わる達成可能速度との比で切迫を測るのが要点で、
  // 泥濘によって達成可能速度が落ちれば、同じ残り時間でも切迫度は上がる。
  const timePressure = clamp01(obs.scheduleUrgency ?? clamp01(1 - obs.ticksLeft / 30) * (1 - obs.progress));
  const infeasible = (obs.scheduleUrgency ?? 0) >= 1.25;

  /* ---------------- 道路機動 ---------------- */
  {
    const f = [];
    let u = 0;
    const speedGain = clamp01(mi.speedRoadKmh / 32);
    f.push({ label: '道路速度', value: speedGain, note: `${mi.speedRoadKmh.toFixed(1)} km/h` });
    u += speedGain * 1.6 * (0.4 + 0.6 * W.speed);

    f.push({ label: '道路選好（方針）', value: W.roadPreference, note: `方針「${doctrine.posture.name}」` });
    u += W.roadPreference * 0.7;

    // 道路上は遮蔽が乏しく、隘路は待ち伏せの好適地。敵の捜索能力が高いほど不利。
    f.push({ label: '経路の予測されやすさ', value: -estimatedUasThreat, note: `推定敵捜索能力 ${(estimatedUasThreat * 100).toFixed(0)}%` });
    u -= estimatedUasThreat * 1.5 * (0.3 + 0.7 * W.concealment);

    f.push({
      label: '時間的切迫',
      value: timePressure,
      note: `残 ${obs.remainingKm?.toFixed(1) ?? '?'} km を残 ${obs.ticksLeft} ティックで — 所要 ${((obs.remainingKm ?? 0) / Math.max(0.01, obs.ticksLeft * 5 / 60)).toFixed(1)} km/h に対し達成可能 ${obs.achievableKmh?.toFixed(1) ?? '?'} km/h`,
    });
    u += timePressure * 2.2;

    if (obs.bogged) u = -99;
    options.push({ action: ARMOR_ACTIONS.ADVANCE_ROAD, utility: u, factors: f });
  }

  /* ---------------- 越野機動 ---------------- */
  {
    const f = [];
    let u = 0;
    const speedGain = clamp01(mi.speedCrossKmh / 22);
    f.push({ label: '越野速度', value: speedGain, note: `${mi.speedCrossKmh.toFixed(1)} km/h` });
    u += speedGain * 1.5 * (0.4 + 0.6 * W.speed);

    f.push({ label: 'スタックリスク', value: -clamp01(obs.bogRisk / 0.15), note: `${(obs.bogRisk * 100).toFixed(1)}%/km` });
    u -= clamp01(obs.bogRisk / 0.12) * 1.9;

    f.push({ label: '経路の非予測性', value: 1 - estimatedUasThreat * 0.5, note: '道路外は待ち伏せ点を絞りにくい' });
    u += 0.55 * (0.3 + 0.7 * W.concealment);

    f.push({ label: '時間的切迫', value: timePressure, note: `所要速度に対する余裕の欠如 ${(timePressure * 100).toFixed(0)}%` });
    u += timePressure * 1.5;

    if (mi.speedCrossKmh < 6) {
      f.push({ label: '泥濘・深雪による機動不能', value: -1, note: `${mi.speedCrossKmh.toFixed(1)} km/h では前進の価値がない` });
      u -= 1.6;
    }
    if (obs.bogged) u = -99;
    options.push({ action: ARMOR_ACTIONS.ADVANCE_CROSS, utility: u, factors: f });
  }

  /* ---------------- 遮蔽間躍進 ---------------- */
  {
    const f = [];
    let u = -0.1;
    f.push({ label: '前方の遮蔽', value: obs.aheadConcealment, note: `遮蔽度 ${(obs.aheadConcealment * 100).toFixed(0)}%` });
    u += obs.aheadConcealment * 2.0 * W.concealment;

    f.push({ label: '脅威度', value: obs.threatLevel, note: `被探知の兆候 ${(obs.threatLevel * 100).toFixed(0)}%` });
    u += obs.threatLevel * 1.2 * W.concealment;

    f.push({ label: '速度の犠牲', value: -0.45, note: '躍進は移動効率が約 55% に低下する' });
    u -= 0.9 * W.speed + timePressure * 1.1;

    if (obs.bogged) u = -99;
    options.push({ action: ARMOR_ACTIONS.BOUND_COVER, utility: u, factors: f });
  }

  /* ---------------- 停止・隠掩蔽 ---------------- */
  {
    const f = [];
    let u = -0.3;
    f.push({ label: '脅威度', value: obs.threatLevel, note: `被探知の兆候 ${(obs.threatLevel * 100).toFixed(0)}%` });
    u += obs.threatLevel * 2.3 * (0.4 + 0.6 * W.concealment);

    f.push({ label: '現在地の遮蔽', value: obs.cellConcealment, note: `遮蔽度 ${(obs.cellConcealment * 100).toFixed(0)}%` });
    u += obs.cellConcealment * 1.6;

    // 敵の気象窓が閉じかけているなら、待てば安全に動ける
    const waitPays = 1 - estimatedUasThreat;
    f.push({ label: '気象窓の見通し', value: waitPays, note: `推定敵捜索能力 ${(estimatedUasThreat * 100).toFixed(0)}%` });
    u += waitPays * 0.5;

    f.push({
      label: '停止の機会損失',
      value: -timePressure,
      note: `所要速度が達成可能速度の ${((obs.scheduleUrgency ?? 0) * 100).toFixed(0)}% に達しており、停止した分は取り戻せない`,
    });
    u -= timePressure * 3.0;

    options.push({ action: ARMOR_ACTIONS.HALT_CONCEAL, utility: u, factors: f });
  }

  /* ---------------- 発煙 ---------------- */
  {
    const f = [];
    let u = -1.2;
    if (obs.threatLevel > 0.3 && !obs.smokeActive) {
      f.push({ label: '発煙の有効性', value: mi.smokeEffectiveness, note: `風速による滞留度 ${(mi.smokeEffectiveness * 100).toFixed(0)}%` });
      f.push({ label: '脅威度', value: obs.threatLevel, note: `${(obs.threatLevel * 100).toFixed(0)}%` });
      u += mi.smokeEffectiveness * obs.threatLevel * 3.4;
      if (mi.smokeEffectiveness < 0.3) {
        f.push({ label: '強風による失効', value: -1, note: '煙幕が滞留せず遮蔽にならない' });
        u -= 1.2;
      }
    }
    options.push({ action: ARMOR_ACTIONS.SMOKE_SCREEN, utility: u, factors: f });
  }

  /* ---------------- 疎開 ---------------- */
  {
    const f = [];
    let u = -1.0;
    if (!obs.dispersed) {
      f.push({ label: '疎開志向（方針）', value: W.dispersion, note: `方針「${doctrine.posture.name}」` });
      f.push({ label: '被発見リスク', value: estimatedUasThreat, note: `推定敵捜索能力 ${(estimatedUasThreat * 100).toFixed(0)}%` });
      u += W.dispersion * estimatedUasThreat * 2.6;
      // 低視程下の疎開は統制を失いやすい
      const navPenalty = obs.crewEfficiency;
      f.push({ label: '統制維持能力', value: navPenalty, note: `人員効率 ${(navPenalty * 100).toFixed(0)}%` });
      u -= (1 - navPenalty) * 1.5;
    }
    options.push({ action: ARMOR_ACTIONS.DISPERSE, utility: u, factors: f });
  }

  /* ---------------- 後退 ---------------- */
  {
    const f = [];
    let u = -3.0;
    const attrition = 1 - obs.aliveRatio;
    if (attrition > 0.25) {
      f.push({ label: '損耗率', value: -attrition, note: `${(attrition * 100).toFixed(0)}%` });
      u += attrition * 5.0;
    }
    if (infeasible && obs.progress < 0.6) {
      f.push({
        label: '達成見込み',
        value: -1,
        note: `所要速度が達成可能速度の ${((obs.scheduleUrgency ?? 0) * 100).toFixed(0)}% — ${mi.speedCrossKmh.toFixed(1)} km/h の機動力では残時間内に到達不能`,
      });
      u += 2.2;
    }
    options.push({ action: ARMOR_ACTIONS.WITHDRAW, utility: u, factors: f });
  }

  return pick(options, rand, 0.32);
}
