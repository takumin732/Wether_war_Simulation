/**
 * マルチエージェント・シミュレーションエンジン（要求3）
 *
 * 1 試行 = 1 回の交戦経過。既定で 5 分刻み × 48 ティック（4 時間）。
 * これをモンテカルロ的に複数回（既定 100 回）繰り返し、結果の分布から勝率を算出する。
 *
 * ── 試行間で何が変わるか ──────────────────────────────
 *  (a) 予報の不確実性（FR-03）: 気象値に σ を与えて摂動する
 *  (b) 指揮判断のばらつき: 行動選択が softmax による確率的選択である
 *  (c) 交戦の偶然性: 探知・命中・スタックの各判定が確率事象である
 *
 * ── 試行間で変えないもの ────────────────────────────
 *  経路計画は「作戦準備の段階で予報に基づいて立てられる」ものとして、
 *  シナリオごとに 1 回だけ計算する。実際に遭遇する気象（摂動後）は
 *  その計画の上で経験される。計画と実際のずれ自体が結果の分散に寄与する。
 */

import { planRoute, cellSpeedKmh, bogRatePerKm, cellDistanceM } from './terrain.js';
import { computeMilitaryIndex } from './militaryIndex.js';
import { perturbWeather } from './weather.js';
import { decideUas, UAS_ACTIONS } from './agents/uasAgent.js';
import { decideArmor, ARMOR_ACTIONS } from './agents/armorAgent.js';
import { decideDoctrine } from './agents/doctrine.js';

/* ------------------------------------------------------------------ */
/* 乱数（seed 固定で完全再現可能 — FR-20 トレーサビリティ）            */
/* ------------------------------------------------------------------ */

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const clamp01 = (v) => Math.min(1, Math.max(0, v));

/* ------------------------------------------------------------------ */
/* シナリオ準備                                                        */
/* ------------------------------------------------------------------ */

/**
 * 1 つの気象条件に対するシミュレーション文脈を組み立てる。
 * 経路計画・ドクトリン決定はここで一度だけ行う。
 *
 * @param {object} a
 * @param {import('./terrain.js').Terrain} a.terrain
 * @param {import('./weather.js').WeatherState} a.weather
 * @param {import('./weather.js').GroundState} a.ground
 * @param {object} a.tStats
 * @param {object} a.params
 * @param {{startIdx:number, goalIdx:number, launchIdx:number}} a.points
 * @param {object} [a.scenario]  { ewLevel: 'low'|'medium'|'high' }
 * @param {object} [a.doctrine]  外部から与える作戦方針。未指定ならルールベースで決定する。
 */
export function prepareScenario({ terrain, weather, ground, tStats, params, points, profile = null, scenario = {}, doctrine = null }) {
  const mi = computeMilitaryIndex(weather, ground, tStats, params);
  const doc = doctrine ?? decideDoctrine(mi, ground, tStats, weather);

  // 2 種類の機動経路を用意する。機甲エージェントは毎ティックどちらの性格で
  // 動くかを選ぶが、地理的な経路自体はこの 2 本から選ばれる。
  const roadRoute = planRoute(terrain, points.startIdx, points.goalIdx, ground, params, {
    roadBias: 0.9,
    exposureAversion: 0.1,
  });
  const crossRoute = planRoute(terrain, points.startIdx, points.goalIdx, ground, params, {
    roadBias: 0.05,
    exposureAversion: 0.75,
  });

  const routes = {};
  for (const [k, r] of Object.entries({ road: roadRoute, cross: crossRoute })) {
    if (!r) continue;
    // 累積距離を前計算しておく（毎ティックの位置解決を O(log n) にする）
    const cum = new Float64Array(r.path.length);
    for (let i = 1; i < r.path.length; i++) {
      cum[i] = cum[i - 1] + cellDistanceM(terrain, r.path[i - 1], r.path[i]) / 1000;
    }
    routes[k] = { ...r, cum, totalKm: cum[cum.length - 1] };
  }

  if (!routes.road && !routes.cross) {
    throw new Error('通行可能な経路が見つかりません（地表状態が厳しすぎるか、始点／終点が水域上です）');
  }
  // 片方しか通れない場合は同じものを両方に割り当てる
  routes.road ??= routes.cross;
  routes.cross ??= routes.road;

  return { terrain, weather, ground, tStats, params, points, profile, scenario, mi, doctrine: doc, routes };
}

/**
 * 発煙幕による減殺量。熱赤外がその距離でまだ使える割合（irShare）だけ、
 * 煙の効果は光学向けの値から赤外向けの値へ寄る。
 */
function smokeCutOf(mi, P) {
  const share = mi.uas.irShare ?? 0;
  return P.drone.engagement.smokePenalty + (P.drone.engagement.smokeIrPenalty - P.drone.engagement.smokePenalty) * share;
}

/** 累積距離から経路上のセルを引く */
function cellAtKm(route, km) {
  const cum = route.cum;
  let lo = 0;
  let hi = cum.length - 1;
  if (km <= 0) return route.path[0];
  if (km >= cum[hi]) return route.path[hi];
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] < km) lo = mid + 1;
    else hi = mid;
  }
  return route.path[lo];
}

/**
 * 摂動後の気象に対して地表状態を再評価する。
 * 降水履歴と凍結の進行度はシナリオ準備時のものを保持し、
 * 土壌水分と気温の摂動だけを反映する（履歴は「起きてしまったこと」なので揺らがない）。
 */
function reviseGround(base, w, profile, params) {
  const g = params.ground;
  const smNorm = clamp01((w.soilMoisture - g.soilMoistureDry) / (g.soilMoistureSaturated - g.soilMoistureDry));
  const rainBoost = Math.min(0.35, base.recentRain24hMm * g.recentRainMmToMud);
  // 摂動後の気温が凍結閾値を跨ぐ場合のみ凍結度を補正する
  let freezeIndex = base.freezeIndex;
  if (w.temperatureC > g.freezeTempC + 2) freezeIndex *= 0.6;
  else if (w.temperatureC < g.freezeTempC - 2) freezeIndex = Math.min(1, freezeIndex * 1.15 + 0.05);

  const rawMud = clamp01((smNorm + rainBoost) * (profile?.mudSusceptibility ?? 1));
  return {
    ...base,
    mudIndex: clamp01(rawMud * (1 - 0.92 * freezeIndex)),
    freezeIndex,
  };
}

/* ------------------------------------------------------------------ */
/* 1 試行                                                              */
/* ------------------------------------------------------------------ */

export const OUTCOME = {
  ARMOR_WIN: 'ARMOR_WIN',
  UAS_WIN: 'UAS_WIN',
  STALEMATE: 'STALEMATE',
};

export const OUTCOME_JA = {
  ARMOR_WIN: '機甲部隊の勝利（目標確保）',
  UAS_WIN: '無人機部隊の勝利（機甲部隊の任務中止）',
  STALEMATE: '決着せず（時間切れ）',
};

/**
 * 1 試行を実行する。
 * @param {ReturnType<typeof prepareScenario>} ctx
 * @param {number} seed
 * @param {{trace?: boolean, heat?: {engage:Float32Array, kill:Float32Array, detect:Float32Array}}} opts
 */
export function runTrial(ctx, seed, opts = {}) {
  const rand = mulberry32(seed);
  const { terrain: T, params: P, routes, doctrine } = ctx;
  const trace = opts.trace ? [] : null;
  const heat = opts.heat ?? null;

  // --- 気象の摂動と再評価 ------------------------------------------
  const w = perturbWeather(ctx.weather, rand, P.sim.forecastSigma);
  const ground = reviseGround(ctx.ground, w, ctx.profile, P);
  const mi = computeMilitaryIndex(w, ground, ctx.tStats, P);

  // --- 部隊状態 ----------------------------------------------------
  const totalTanks = P.tank.force.vehicleCount;
  const armor = {
    alive: totalTanks,
    km: 0,
    route: routes.road,
    routeKey: 'road',
    bogged: 0,
    smokeTicks: 0,
    dispersed: false,
    halted: false,
    withdrew: false,
    fatigue: 0,
    lastSwitchTick: -99,
  };

  const uas = {
    readyStrike: P.drone.force.strikeCount,
    readyRecon: P.drone.force.reconCount,
    airborneRecon: 0,
    reconTicksLeft: 0,
    inbound: [], // [{count, arriveTick}]
    expended: 0,
    wasted: 0,
    lostToWeather: 0,
    lostToAD: 0,
    relocations: 0,
    reachBonusM: 0,
    contactAge: Infinity,
    contactCell: -1,
  };

  const ewLevel = ctx.scenario.ewLevel ?? 'medium';
  const ewLoss = clamp01(P.drone.ew.linkLossBase + (P.drone.ew.jammingLevels[ewLevel] ?? 0.18));

  const maxTicks = P.sim.maxTicks;
  const dtH = P.sim.tickMinutes / 60;
  const launchIdx = ctx.points.launchIdx;

  let outcome = OUTCOME.STALEMATE;
  let endTick = maxTicks;
  let threatLevel = 0;

  for (let tick = 0; tick < maxTicks; tick++) {
    const curCell = cellAtKm(armor.route, armor.km);
    const aheadCell = cellAtKm(armor.route, Math.min(armor.route.totalKm, armor.km + 0.6));
    const progress = clamp01(armor.km / armor.route.totalKm);
    const aliveRatio = armor.alive / totalTanks;
    const ticksLeft = maxTicks - tick;

    /* ---------- 無人機エージェントの判断 ---------- */
    const targetDistM = uas.contactCell >= 0 ? cellDistanceM(T, launchIdx, uas.contactCell) : cellDistanceM(T, launchIdx, curCell);
    const reachM = mi.uas.searchRadiusM * 2.4 + 4200 * mi.uas.enduranceFactor + uas.reachBonusM;

    const uasObs = {
      mi: mi.uas,
      readyStrike: uas.readyStrike,
      totalStrike: P.drone.force.strikeCount,
      readyRecon: uas.readyRecon,
      totalRecon: P.drone.force.reconCount,
      airborne: uas.airborneRecon + uas.inbound.reduce((a, b) => a + b.count, 0),
      airborneRecon: uas.airborneRecon,
      contactAge: uas.contactAge,
      targetDistM,
      reachM,
      ticksLeft,
      enemyProgress: progress,
      onChokepoint: T.road[curCell] >= 2,
      relocations: uas.relocations,
      recoverable: 0,
    };
    const uasDecision = decideUas(uasObs, doctrine.uas, rand);

    /* ---------- 機甲エージェントの判断 ---------- */
    const bogRisk = bogRatePerKm(T, curCell, ground, P);
    const crewEff = mi.personnel.efficiency * (1 - armor.fatigue);

    // 所要進出速度 ÷ 達成可能速度。1 を超えると「もう止まっている余裕はない」、
    // さらに大きければ「どう動いても間に合わない」ことを意味する。
    const remainingKm = Math.max(0, armor.route.totalKm - armor.km);
    const remainingH = Math.max(0.01, ticksLeft * dtH);
    const achievableKmh = Math.max(
      0.5,
      Math.max(mi.armor.speedRoadKmh, mi.armor.speedCrossKmh) * P.tank.mobility.tacticalDutyCycle * crewEff
    );
    const scheduleUrgency = Math.min(1.4, remainingKm / remainingH / achievableKmh);

    const armorObs = {
      mi: mi.armor,
      uasMi: mi.uas,
      aliveRatio,
      progress,
      ticksLeft,
      threatLevel,
      cellConcealment: T.concealment[curCell],
      aheadConcealment: T.concealment[aheadCell],
      onRoad: T.road[curCell] > 0,
      dispersed: armor.dispersed,
      smokeActive: armor.smokeTicks > 0,
      bogged: armor.bogged > 0,
      bogRisk,
      crewEfficiency: crewEff,
      scheduleUrgency,
      remainingKm,
      achievableKmh,
    };
    const armorDecision = decideArmor(armorObs, doctrine.armor, rand);

    /* ---------- 無人機の行動実行 ---------- */
    switch (uasDecision.action.id) {
      case UAS_ACTIONS.SORTIE_STRIKE.id: {
        // 方針の攻撃性に応じて 1 波あたりの投入機数を決める
        const wave = Math.max(1, Math.round(1 + 3 * doctrine.uas.posture.weights.aggression * mi.uas.sortieAvailability));
        const count = Math.min(wave, uas.readyStrike);
        if (count > 0) {
          uas.readyStrike -= count;
          uas.inbound.push({ count, arriveTick: tick + 1 });
        }
        break;
      }
      case UAS_ACTIONS.SORTIE_RECON.id:
        if (uas.readyRecon > 0) {
          uas.readyRecon -= 1;
          uas.airborneRecon += 1;
          // 滞空時間は電池の温度特性で決まる
          uas.reconTicksLeft = Math.max(2, Math.round(8 * mi.uas.enduranceFactor));
        }
        break;
      case UAS_ACTIONS.RELOCATE.id:
        uas.relocations += 1;
        uas.reachBonusM += 1800;
        break;
      case UAS_ACTIONS.RECOVER.id:
        break;
      default:
        break;
    }

    /* ---------- 機甲の行動実行 ---------- */
    let movingSignature = P.tank.signature.haltedSignature;
    let moveFactor = 0;
    let useRoute = armor.routeKey;

    if (armor.bogged > 0) {
      armor.bogged -= 1;
      movingSignature = 0.8; // 停止した被拘束車両は極めて目立つ
    } else {
      switch (armorDecision.action.id) {
        case ARMOR_ACTIONS.ADVANCE_ROAD.id:
          useRoute = 'road';
          moveFactor = 1.0;
          movingSignature = P.tank.signature.movingSignature;
          break;
        case ARMOR_ACTIONS.ADVANCE_CROSS.id:
          useRoute = 'cross';
          moveFactor = 1.0;
          movingSignature = P.tank.signature.movingSignature * 0.92;
          break;
        case ARMOR_ACTIONS.BOUND_COVER.id:
          moveFactor = 0.55;
          movingSignature = P.tank.signature.movingSignature * 0.6;
          break;
        case ARMOR_ACTIONS.HALT_CONCEAL.id:
          moveFactor = 0;
          armor.halted = true;
          movingSignature = P.tank.signature.concealedSignature;
          break;
        case ARMOR_ACTIONS.SMOKE_SCREEN.id:
          armor.smokeTicks = P.tank.counterUas.smokeDurationTicks;
          moveFactor = 0.4;
          movingSignature = P.tank.signature.movingSignature * 0.7;
          break;
        case ARMOR_ACTIONS.DISPERSE.id:
          armor.dispersed = true;
          moveFactor = 0.5;
          movingSignature = P.tank.signature.movingSignature * 0.85;
          break;
        case ARMOR_ACTIONS.WITHDRAW.id:
          armor.withdrew = true;
          break;
      }
    }

    if (armor.withdrew) {
      outcome = OUTCOME.UAS_WIN;
      endTick = tick;
      if (trace) trace.push(mkTrace(tick, uasDecision, armorDecision, armor, uas, progress, threatLevel, ['機甲部隊が任務中止を決断']));
      break;
    }

    // 経路切替（泥濘時は越野経路が事実上使えないため道路に張り付く）。
    // 実際の部隊が毎5分ごとに経路を乗り換えることはないので、切替には間隔を設ける。
    if (useRoute !== armor.routeKey && moveFactor > 0 && tick - armor.lastSwitchTick >= 4) {
      armor.lastSwitchTick = tick;
      armor.routeKey = useRoute;
      const nextRoute = routes[useRoute];
      // 進捗率を保って別経路へ移す（同一の作戦目標に向かう別ルート）
      armor.km = progress * nextRoute.totalKm;
      armor.route = nextRoute;
    }

    const events = [];

    // 移動
    if (moveFactor > 0) {
      const kmh =
        cellSpeedKmh(T, curCell, ground, P) *
        P.tank.mobility.tacticalDutyCycle *
        crewEff *
        (armor.dispersed ? 0.88 : 1);
      const stepKm = kmh * dtH * moveFactor;
      // 越野走行時のみスタック判定
      if (T.road[curCell] === 0 && stepKm > 0) {
        const pBog = 1 - Math.pow(1 - bogRisk, stepKm);
        if (rand() < pBog) {
          armor.bogged = P.tank.mobility.bogRecoveryTicks;
          events.push(`スタック発生（${(bogRisk * 100).toFixed(1)}%/km、${P.tank.mobility.bogRecoveryTicks}ティック拘束）`);
        }
      }
      armor.km = Math.min(armor.route.totalKm, armor.km + stepKm);
    }
    armor.fatigue = Math.min(0.45, armor.fatigue + P.tank.crew.fatiguePerHour * dtH);
    if (armor.smokeTicks > 0) armor.smokeTicks -= 1;

    /* ---------- 探知判定 ---------- */
    const cell = cellAtKm(armor.route, armor.km);
    const inboundCount = uas.inbound.reduce((a, b) => a + b.count, 0);
    const searchStrength = uas.airborneRecon * 1.0 + inboundCount * 0.5;

    if (searchStrength > 0) {
      let coverage = Math.pow(clamp01(mi.uas.searchRadiusM / 1800), 1.1);
      // 隘路重視の方針では、道路上の目標に対して捜索効率が上がる
      if (doctrine.uas.posture.weights.chokepointFocus && T.road[cell] >= 2) coverage = clamp01(coverage * 1.8);

      let exposure = movingSignature;
      exposure *= 1 + mi.armor.dust + mi.armor.snowContrast;
      exposure *= 1 - P.detection.concealmentWeight * T.concealment[cell];
      if (armor.smokeTicks > 0) {
        exposure *= 1 - smokeCutOf(mi, P) * mi.armor.smokeEffectiveness;
      }
      exposure *= 0.55 + 0.45 * mi.uas.thermalContrast;

      const pOne = clamp01(P.detection.basePerTick * coverage * exposure * P.detection.coverageWeight);
      const pDetect = 1 - Math.pow(1 - pOne, searchStrength);

      if (rand() < pDetect) {
        uas.contactAge = 0;
        uas.contactCell = cell;
        if (heat) heat.detect[cell] += 1;
        if (uasObs.contactAge > 3) events.push(`目標を捕捉（探知確率 ${(pDetect * 100).toFixed(0)}%/tick）`);
        threatLevel = Math.min(1, threatLevel + 0.45);
      } else {
        uas.contactAge = uas.contactAge === Infinity ? Infinity : uas.contactAge + 1;
      }
    } else {
      uas.contactAge = uas.contactAge === Infinity ? Infinity : uas.contactAge + 1;
    }
    threatLevel = Math.max(0, threatLevel - 0.12);

    // 観測機の滞空・喪失
    if (uas.airborneRecon > 0) {
      uas.reconTicksLeft -= 1;
      if (mi.uas.icingRisk > 0 && rand() < mi.uas.icingRisk * P.drone.temp.icingLossPerTick * 6) {
        uas.airborneRecon -= 1;
        uas.lostToWeather += 1;
        events.push('着氷により観測機を喪失');
      } else if (uas.reconTicksLeft <= 0) {
        uas.airborneRecon -= 1;
        uas.readyRecon += 1; // 回収成功
      }
    }

    /* ---------- 交戦判定 ---------- */
    const arriving = uas.inbound.filter((b) => b.arriveTick <= tick + 1);
    uas.inbound = uas.inbound.filter((b) => b.arriveTick > tick + 1);

    for (const wave of arriving) {
      const stale = uas.contactAge > 3;
      if (stale) {
        uas.wasted += wave.count;
        uas.expended += wave.count;
        events.push(`${wave.count} 機が目標を再捕捉できず未帰投（接触が ${uas.contactAge === Infinity ? '未成立' : uas.contactAge + 'ティック前'}）`);
        continue;
      }

      let kills = 0;
      let losses = 0;
      for (let d = 0; d < wave.count; d++) {
        uas.expended += 1;
        // 到達段階
        if (rand() < ewLoss) {
          losses++;
          continue;
        }
        const nearJammer = cellDistanceM(T, cell, uas.contactCell) < P.tank.counterUas.jammerRangeM;
        if (nearJammer && rand() < 0.12) {
          losses++;
          continue;
        }
        if (rand() < P.drone.engagement.attritionByAirDefense * (armor.dispersed ? 0.8 : 1)) {
          losses++;
          uas.lostToAD += 1;
          continue;
        }
        if (mi.uas.icingRisk > 0 && rand() < mi.uas.icingRisk * P.drone.temp.icingLossPerTick * 3) {
          losses++;
          uas.lostToWeather += 1;
          continue;
        }
        // 命中判定
        let pHit = P.drone.engagement.baseHitProb * mi.uas.hitModifier;
        if (moveFactor > 0) pHit -= P.drone.engagement.movingTargetPenalty;
        if (armor.dispersed) pHit -= P.drone.engagement.dispersedTargetPenalty;
        if (armor.smokeTicks > 0) pHit -= smokeCutOf(mi, P) * mi.armor.smokeEffectiveness;
        pHit = clamp01(pHit);
        if (rand() < pHit && rand() < P.drone.engagement.killGivenHit) kills++;
      }

      kills = Math.min(kills, armor.alive);
      armor.alive -= kills;
      if (heat) {
        heat.engage[cell] += wave.count;
        heat.kill[cell] += kills;
      }
      if (wave.count > 0) {
        events.push(
          `交戦: ${wave.count} 機投入 → 撃破 ${kills} 両 / 喪失 ${losses} 機（命中率係数 ${(mi.uas.hitModifier * 100).toFixed(0)}%${armor.smokeTicks > 0 ? '・発煙下' : ''}）`
        );
      }
      threatLevel = Math.min(1, threatLevel + 0.5);
    }

    if (trace) trace.push(mkTrace(tick, uasDecision, armorDecision, armor, uas, progress, threatLevel, events));

    /* ---------- 終了判定 ---------- */
    if (armor.alive / totalTanks <= 1 - P.tank.force.abortLossRatio) {
      outcome = OUTCOME.UAS_WIN;
      endTick = tick;
      break;
    }
    if (armor.km >= armor.route.totalKm - 1e-6 && armor.alive / totalTanks >= P.tank.force.objectiveHoldRatio) {
      outcome = OUTCOME.ARMOR_WIN;
      endTick = tick;
      break;
    }
  }

  const progress = clamp01(armor.km / armor.route.totalKm);
  return {
    outcome,
    endTick,
    elapsedH: (endTick + 1) * dtH,
    armorAlive: armor.alive,
    armorLossRatio: 1 - armor.alive / totalTanks,
    progress,
    droneExpended: uas.expended,
    droneWasted: uas.wasted,
    droneLostToWeather: uas.lostToWeather,
    droneLostToAD: uas.lostToAD,
    routeKey: armor.routeKey,
    routeKm: armor.route.totalKm,
    trace,
    weatherActual: w,
    groundActual: ground,
    miActual: mi,
  };
}

function mkTrace(tick, uasD, armorD, armor, uas, progress, threat, events) {
  return {
    tick,
    uas: {
      action: uasD.action.id,
      actionName: uasD.action.name,
      utility: Number(uasD.utility.toFixed(3)),
      probability: Number(uasD.probability.toFixed(3)),
      factors: uasD.factors.map((f) => ({ ...f, value: Number(f.value.toFixed(3)) })),
      considered: uasD.considered.map((c) => ({ ...c, utility: Number(c.utility.toFixed(2)) })),
      readyStrike: uas.readyStrike,
      airborneRecon: uas.airborneRecon,
      contactAge: uas.contactAge === Infinity ? null : uas.contactAge,
    },
    armor: {
      action: armorD.action.id,
      actionName: armorD.action.name,
      utility: Number(armorD.utility.toFixed(3)),
      probability: Number(armorD.probability.toFixed(3)),
      factors: armorD.factors.map((f) => ({ ...f, value: Number(f.value.toFixed(3)) })),
      considered: armorD.considered.map((c) => ({ ...c, utility: Number(c.utility.toFixed(2)) })),
      alive: armor.alive,
      bogged: armor.bogged > 0,
      routeKey: armor.routeKey,
    },
    progress: Number(progress.toFixed(3)),
    threatLevel: Number(threat.toFixed(3)),
    events,
  };
}

/* ------------------------------------------------------------------ */
/* モンテカルロ                                                        */
/* ------------------------------------------------------------------ */

/**
 * @param {ReturnType<typeof prepareScenario>} ctx
 * @param {number} trials
 * @param {{seed?:number, collectHeat?:boolean, onProgress?:(done:number,total:number)=>void}} opts
 */
export function runMonteCarlo(ctx, trials = 100, opts = {}) {
  const seed0 = opts.seed ?? 20260830;
  const N = ctx.terrain.n * ctx.terrain.n;
  const heat = opts.collectHeat === false ? null : {
    engage: new Float32Array(N),
    kill: new Float32Array(N),
    detect: new Float32Array(N),
  };

  const counts = { ARMOR_WIN: 0, UAS_WIN: 0, STALEMATE: 0 };
  const actionHist = { uas: {}, armor: {} };
  let sumLoss = 0;
  let sumExpended = 0;
  let sumWasted = 0;
  let sumProgress = 0;
  let sumTimeH = 0;
  const armorTimes = [];
  const routeUse = { road: 0, cross: 0 };
  /** @type {any} */
  let representative = null;
  const trialSummaries = [];

  for (let i = 0; i < trials; i++) {
    // 代表試行として最初の 1 回だけ完全なトレースを取得する。
    // 全試行のトレースを保持するとメモリと転送量が現実的でないため。
    const wantTrace = i === 0;
    const r = runTrial(ctx, seed0 + i * 7919, { trace: wantTrace, heat });

    counts[r.outcome] += 1;
    sumLoss += r.armorLossRatio;
    sumExpended += r.droneExpended;
    sumWasted += r.droneWasted;
    sumProgress += r.progress;
    sumTimeH += r.elapsedH;
    routeUse[r.routeKey] = (routeUse[r.routeKey] ?? 0) + 1;
    if (r.outcome === 'ARMOR_WIN') armorTimes.push(r.elapsedH);

    if (wantTrace) {
      representative = r;
      for (const t of r.trace) {
        actionHist.uas[t.uas.action] = (actionHist.uas[t.uas.action] ?? 0) + 1;
        actionHist.armor[t.armor.action] = (actionHist.armor[t.armor.action] ?? 0) + 1;
      }
    }
    trialSummaries.push({
      i,
      outcome: r.outcome,
      lossRatio: Number(r.armorLossRatio.toFixed(3)),
      progress: Number(r.progress.toFixed(3)),
      expended: r.droneExpended,
      elapsedH: Number(r.elapsedH.toFixed(2)),
    });

    opts.onProgress?.(i + 1, trials);
  }

  const armorWin = counts.ARMOR_WIN / trials;
  const uasWin = counts.UAS_WIN / trials;

  return {
    trials,
    seed: seed0,
    counts,
    armorWinPct: armorWin * 100,
    uasWinPct: uasWin * 100,
    stalematePct: (counts.STALEMATE / trials) * 100,
    // 「どちらが作戦目的を達成したか」の 2 分割。
    // 機甲部隊の目的は時間内の目標確保なので、時間切れは機甲側の不達成＝阻止成功にあたる。
    // 3 分類（勝敗・引分）とこの 2 分割は同じ試行を別の軸で見たものであり、併記する。
    armorObjectivePct: armorWin * 100,
    uasObjectivePct: ((counts.UAS_WIN + counts.STALEMATE) / trials) * 100,
    uasObjectiveCi: wilson(counts.UAS_WIN + counts.STALEMATE, trials).map((v) => v * 100),
    ci: {
      armor: wilson(counts.ARMOR_WIN, trials).map((v) => v * 100),
      uas: wilson(counts.UAS_WIN, trials).map((v) => v * 100),
    },
    meanArmorLossRatio: sumLoss / trials,
    meanDroneExpended: sumExpended / trials,
    meanDroneWasted: sumWasted / trials,
    meanProgress: sumProgress / trials,
    meanElapsedH: sumTimeH / trials,
    medianArmorTimeH: median(armorTimes),
    routeUse,
    actionHist,
    heat,
    representative,
    trialSummaries,
  };
}

/** Wilson の信頼区間（95%）— FR-03 の不確実性提示に使用 */
export function wilson(successes, n, z = 1.96) {
  if (n === 0) return [0, 0];
  const p = successes / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const s = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, (c - s) / d), Math.min(1, (c + s) / d)];
}

function median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
