/**
 * マルチエージェント・オーケストレーション（FR-17〜FR-20 / F-17〜F-20）
 * およびログ・監査・ガバナンス（FR-24〜FR-27 / F-24〜F-27）
 *
 *  F-17 実行制御     … 段階の順序制御とデータ受け渡し
 *  F-18 部分再実行   … 気象だけ更新、パラメータだけ変更、といった部分更新
 *  F-19 エラー処理   … 段階ごとのフォールバック（例: 気象APIが落ちたら手動条件で継続）
 *  F-20 中間出力保存 … 全段階の入出力ダイジェストを保持し追跡可能にする
 *  F-24 入出力ログ   … 判断根拠を含めて記録
 *  F-25 承認ワークフロー … 承認前は「未承認の分析仮説」として扱い、レポート出力を制限
 *  F-26 権限管理     … 役割ごとの操作可否
 *  F-27 監査ログ出力 … JSON / CSV でエクスポート
 */

import { buildTerrain, terrainStats, lonLatToIndex, snapToLand } from './terrain.js';
import { deriveGroundState, fetchWeatherSeries, synthesizeSeries } from './weather.js';
import { computeMilitaryIndex } from './militaryIndex.js';
import { buildOsintSummary } from './osint.js';
import { decideDoctrine } from './agents/doctrine.js';
import { prepareScenario, runMonteCarlo } from './engine.js';
import { buildScenarios, validateForecast, sensitivityAnalysis } from './tacticalForecast.js';

/* ------------------------------------------------------------------ */
/* 監査ログ（F-24 / F-27）                                             */
/* ------------------------------------------------------------------ */

export class AuditLog {
  constructor() {
    /** @type {Array<object>} */
    this.entries = [];
    this.sessionId = `S-${Date.now().toString(36).toUpperCase()}`;
    this.seq = 0;
  }

  /**
   * @param {'stage'|'input'|'output'|'param'|'review'|'error'|'export'|'llm'} kind
   * @param {string} actor 誰／どのエージェントの行為か
   * @param {string} summary 人が読める1行要約
   * @param {object} [payload] 構造化された詳細（判断根拠を含む）
   */
  append(kind, actor, summary, payload = null) {
    const e = {
      seq: ++this.seq,
      at: new Date().toISOString(),
      session: this.sessionId,
      kind,
      actor,
      summary,
      payload,
    };
    this.entries.push(e);
    return e;
  }

  toJSON() {
    return JSON.stringify(
      { session: this.sessionId, exportedAt: new Date().toISOString(), count: this.entries.length, entries: this.entries },
      null,
      2
    );
  }

  toCSV() {
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""').replace(/\r?\n/g, ' ')}"`;
    const rows = [['seq', 'at', 'session', 'kind', 'actor', 'summary', 'payload'].join(',')];
    for (const e of this.entries) {
      rows.push([e.seq, e.at, e.session, e.kind, e.actor, e.summary, e.payload ? JSON.stringify(e.payload) : ''].map(esc).join(','));
    }
    return rows.join('\r\n');
  }

  clear() {
    this.entries = [];
    this.seq = 0;
  }
}

/* ------------------------------------------------------------------ */
/* 権限（F-26）                                                        */
/* ------------------------------------------------------------------ */

/**
 * 役割ごとの操作可否。
 * 注記: 本デモの権限管理はUI上の制御であり、認証基盤を伴う実装ではない。
 *       要件 FR-26 が想定する運用では、これはIDプロバイダと連携した認可に置き換わる。
 */
export const ROLES = {
  viewer: {
    id: 'viewer',
    name: '閲覧者',
    can: { run: false, editParams: false, approve: false, export: true },
    note: '結果の閲覧とレポート出力のみ。',
  },
  analyst: {
    id: 'analyst',
    name: '分析官',
    can: { run: true, editParams: true, approve: false, export: true },
    note: 'シミュレーションの実行と評価パラメータの調整が可能。承認はできない。',
  },
  approver: {
    id: 'approver',
    name: '承認者',
    can: { run: true, editParams: false, approve: true, export: true },
    note: '結果をレビューし承認・差戻しができる。評価パラメータは変更できない（分析と承認の分離）。',
  },
};

/* ------------------------------------------------------------------ */
/* パイプライン定義                                                    */
/* ------------------------------------------------------------------ */

export const STAGES = [
  { id: 'terrain', name: '地形ロード', agent: '地形基盤', fns: ['—'], desc: 'ベイク済み DEM・OSM 地物から派生レイヤ（傾斜・遮蔽・通行性）を構築する' },
  { id: 'weather', name: '気象予報エージェント', agent: '気象', fns: ['F-01', 'F-02', 'F-03', 'F-04'], desc: '公開気象APIから時系列を取得し、地表状態（泥濘・積雪・凍結）を導出する' },
  { id: 'index', name: 'ミリタリーインデックスエージェント', agent: '影響評価', fns: ['F-05', 'F-06', 'F-07', 'F-08'], desc: '気象条件から装備・人員への影響をカテゴリ別に指標化する' },
  { id: 'osint', name: 'OSINTエージェント', agent: 'OSINT', fns: ['F-09', 'F-10', 'F-11', 'F-12'], desc: '公開地理情報を地理タグ・時系列・信頼度つきで構造化する' },
  { id: 'doctrine', name: '作戦方針決定', agent: '戦術予測(上位)', fns: ['F-13'], desc: '3系統を統合し、両部隊の作戦方針を決定する（LLM接続点）' },
  { id: 'simulate', name: 'シミュレーション実行', agent: 'MASエンジン', fns: ['F-14'], desc: 'モンテカルロ試行を実行し勝敗分布を得る' },
  { id: 'forecast', name: 'シナリオ生成・妥当性チェック', agent: '戦術予測(下位)', fns: ['F-14', 'F-15', 'F-16'], desc: '確率と根拠つきのシナリオを生成し、矛盾・外れ値を検査する' },
];

/* ------------------------------------------------------------------ */
/* オーケストレータ                                                    */
/* ------------------------------------------------------------------ */

export class Orchestrator {
  /** @param {{audit: AuditLog}} a */
  constructor({ audit }) {
    this.audit = audit;
    /** 各段階の実行状態（F-20 トレース） */
    this.trace = Object.fromEntries(STAGES.map((s) => [s.id, { status: 'idle', ms: 0, at: null, digest: null, error: null, fallback: null }]));
    /** 中間出力（F-20） */
    this.state = {
      raw: null, terrain: null, tStats: null, points: null,
      weatherSeries: null, weatherMeta: null, weather: null, ground: null,
      mi: null, osint: null, doctrine: null, ctx: null, mc: null,
      forecast: null, validity: null, sensitivity: null,
    };
    /** 承認状態（F-25） */
    this.review = { status: 'draft', by: null, at: null, note: '' };
  }

  /** 承認は入力が変わるたびに無効化される（承認済みの結果が黙って書き換わらないように） */
  invalidateReview(reason) {
    if (this.review.status !== 'draft') {
      this.audit.append('review', 'system', `承認状態を「未承認」に戻しました: ${reason}`, { previous: { ...this.review } });
      this.review = { status: 'draft', by: null, at: null, note: '' };
    }
  }

  #begin(id) {
    this.trace[id] = { status: 'running', ms: 0, at: new Date().toISOString(), digest: null, error: null, fallback: null };
    return performance.now();
  }

  #done(id, t0, digest, fallback = null) {
    const t = this.trace[id];
    t.status = fallback ? 'fallback' : 'ok';
    t.ms = Math.round(performance.now() - t0);
    t.digest = digest;
    t.fallback = fallback;
    this.audit.append('stage', STAGES.find((s) => s.id === id)?.agent ?? id, `${id} 完了 (${t.ms}ms)${fallback ? ` — フォールバック: ${fallback}` : ''}`, digest);
  }

  #fail(id, t0, err) {
    const t = this.trace[id];
    t.status = 'error';
    t.ms = Math.round(performance.now() - t0);
    t.error = err.message;
    this.audit.append('error', id, `${id} 失敗: ${err.message}`, { stack: String(err.stack ?? '').slice(0, 800) });
  }

  /**
   * パイプラインを実行する。`from` を指定すると、その段階以降だけを再実行する（F-18）。
   *
   * @param {object} input
   * @param {any} input.raw            ベイク済みシアターデータ
   * @param {object} input.params
   * @param {object} input.weatherInput { mode:'live'|'manual', isoDateTime?, state? }
   * @param {object} input.scenario     { ewLevel, trials }
   * @param {object} [input.doctrineOverride] { uas?:postureId, armor?:postureId }
   * @param {(stage:string)=>void} [input.onStage]
   * @param {string} [from]
   */
  async run(input, from = 'terrain') {
    const order = STAGES.map((s) => s.id);
    const startAt = order.indexOf(from);
    const should = (id) => order.indexOf(id) >= startAt;
    const S = this.state;

    this.invalidateReview(`${from} 段階から再実行`);
    this.audit.append('input', 'user', `実行開始（${from} 段階から）`, {
      theater: input.raw?.id,
      weatherMode: input.weatherInput?.mode,
      dateTime: input.weatherInput?.isoDateTime ?? null,
      trials: input.scenario?.trials,
      ewLevel: input.scenario?.ewLevel,
      doctrineOverride: input.doctrineOverride ?? null,
    });

    /* ---------- 地形 ---------- */
    if (should('terrain') || !S.terrain) {
      await input.onStage?.('terrain');
      const t0 = this.#begin('terrain');
      try {
        S.raw = input.raw;
        S.terrain = buildTerrain(input.raw);
        S.tStats = terrainStats(S.terrain);
        const ap = input.raw.analysisPoints;
        const idx = (p) => snapToLand(S.terrain, lonLatToIndex(S.terrain, input.raw.bbox, p.lon, p.lat));
        S.points = { startIdx: idx(ap.armorStart), goalIdx: idx(ap.objective), launchIdx: idx(ap.uasLaunch) };
        this.#done('terrain', t0, {
          grid: `${S.terrain.n}×${S.terrain.n}`,
          cellM: Math.round(S.terrain.cellM),
          elev: `${S.tStats.elevMinM}–${S.tStats.elevMaxM} m`,
          forestPct: Number(S.tStats.forestPct.toFixed(1)),
          openPct: Number(S.tStats.openPct.toFixed(1)),
        });
      } catch (e) {
        this.#fail('terrain', t0, e);
        throw e;
      }
    }

    /* ---------- 気象 ---------- */
    if (should('weather')) {
      await input.onStage?.('weather');
      const t0 = this.#begin('weather');
      let fallback = null;
      try {
        const wi = input.weatherInput;
        if (wi.mode === 'live') {
          try {
            const { series, targetIndex, meta } = await fetchWeatherSeries(input.raw, wi.isoDateTime);
            S.weatherSeries = series;
            S.weatherMeta = meta;
            S.weather = series[targetIndex];
            S.ground = deriveGroundState(series, targetIndex, input.raw.profile, input.params);
          } catch (netErr) {
            // FR-19: データソース停止時のフォールバック。手動条件で処理を継続する。
            fallback = `気象API取得失敗（${netErr.message}）— 手動条件へ切替`;
            const st = wi.state ?? input.fallbackState;
            S.weatherSeries = synthesizeSeries(st);
            S.weatherMeta = { endpoint: '手動入力（APIフォールバック）', license: '—', note: netErr.message };
            S.weather = st;
            S.ground = deriveGroundState(S.weatherSeries, S.weatherSeries.length - 1, input.raw.profile, input.params);
          }
        } else {
          S.weatherSeries = synthesizeSeries(wi.state);
          S.weatherMeta = {
            endpoint: '手動設定（ユーザー入力）',
            license: '—',
            note: '指定条件が48時間継続していたものとして地表状態を導出',
          };
          S.weather = wi.state;
          S.ground = deriveGroundState(S.weatherSeries, S.weatherSeries.length - 1, input.raw.profile, input.params);
        }
        this.#done('weather', t0, {
          時刻: S.weather.timeIso,
          気温: `${S.weather.temperatureC.toFixed(1)} ℃`,
          視程: `${(S.weather.visibilityM / 1000).toFixed(2)} km (${S.weather.visibilitySource === 'observed' ? '実測/解析' : '導出'})`,
          風: `${S.weather.windMs.toFixed(1)} / 突風 ${S.weather.gustMs.toFixed(1)} m/s`,
          降水: `${S.weather.precipMmH.toFixed(2)} mm/h`,
          地表: S.ground.labelJa,
        }, fallback);
      } catch (e) {
        this.#fail('weather', t0, e);
        throw e;
      }
    }

    /* ---------- ミリタリーインデックス ---------- */
    if (should('index')) {
      await input.onStage?.('index');
      const t0 = this.#begin('index');
      try {
        S.mi = computeMilitaryIndex(S.weather, S.ground, S.tStats, input.params);
        this.#done('index', t0, {
          UAS: `${S.mi.uas.score} (${S.mi.uas.verdict.ja})`,
          機甲: `${S.mi.armor.score} (${S.mi.armor.verdict.ja})`,
          人員: `${S.mi.personnel.score} (${S.mi.personnel.verdict.ja})`,
          捜索半径: `${Math.round(S.mi.uas.sensorRangeM)} m`,
          越野速度: `${S.mi.armor.speedCrossKmh.toFixed(1)} km/h`,
        });
      } catch (e) {
        this.#fail('index', t0, e);
        throw e;
      }
    }

    /* ---------- OSINT ---------- */
    if (should('osint')) {
      await input.onStage?.('osint');
      const t0 = this.#begin('osint');
      try {
        S.osint = buildOsintSummary(S.raw, S.terrain, S.points, S.ctx?.routes ?? null);
        this.#done('osint', t0, {
          所見数: S.osint.findings.length,
          情報源: S.osint.sources.length,
          遮蔽の乏しい開豁地: `${S.osint.stats.openPct.toFixed(1)}%`,
        });
      } catch (e) {
        this.#fail('osint', t0, e);
        throw e;
      }
    }

    /* ---------- 方針決定 + シナリオ準備 ---------- */
    if (should('doctrine')) {
      await input.onStage?.('doctrine');
      const t0 = this.#begin('doctrine');
      let fallback = null;
      try {
        let doctrine = decideDoctrine(S.mi, S.ground, S.tStats, S.weather);

        // LLM が方針を決めた場合はそれで置き換える（呼び出しは UI 側で行い結果を渡す）
        if (input.llmDoctrine) {
          doctrine = input.llmDoctrine;
        }
        // ユーザーによる手動上書き
        if (input.doctrineOverride?.uas || input.doctrineOverride?.armor) {
          const { UAS_POSTURES, ARMOR_POSTURES } = await import('./agents/doctrine.js');
          if (input.doctrineOverride.uas && UAS_POSTURES[input.doctrineOverride.uas]) {
            doctrine = { ...doctrine, uas: { posture: UAS_POSTURES[input.doctrineOverride.uas], reason: 'ユーザーによる手動指定。自動決定された方針を上書きしています。', source: 'manual' } };
          }
          if (input.doctrineOverride.armor && ARMOR_POSTURES[input.doctrineOverride.armor]) {
            doctrine = { ...doctrine, armor: { posture: ARMOR_POSTURES[input.doctrineOverride.armor], reason: 'ユーザーによる手動指定。自動決定された方針を上書きしています。', source: 'manual' } };
          }
        }
        S.doctrine = doctrine;

        S.ctx = prepareScenario({
          terrain: S.terrain, weather: S.weather, ground: S.ground, tStats: S.tStats,
          params: input.params, points: S.points, profile: S.raw.profile,
          scenario: input.scenario, doctrine,
        });
        // 経路が確定したので OSINT の機動所見を更新する
        S.osint = buildOsintSummary(S.raw, S.terrain, S.points, S.ctx.routes);

        this.#done('doctrine', t0, {
          無人機方針: `${doctrine.uas.posture.name} (${doctrine.uas.source})`,
          機甲方針: `${doctrine.armor.posture.name} (${doctrine.armor.source})`,
          道路経路: `${S.ctx.routes.road.totalKm.toFixed(1)} km`,
          越野経路: `${S.ctx.routes.cross.totalKm.toFixed(1)} km`,
        }, fallback);
      } catch (e) {
        this.#fail('doctrine', t0, e);
        throw e;
      }
    }

    /* ---------- シミュレーション ---------- */
    if (should('simulate')) {
      await input.onStage?.('simulate');
      const t0 = this.#begin('simulate');
      try {
        S.mc = input.runner
          ? await input.runner(S.ctx, input.scenario.trials)
          : runMonteCarlo(S.ctx, input.scenario.trials, { collectHeat: true });
        this.#done('simulate', t0, {
          試行数: S.mc.trials,
          機甲攻勢成功: `${S.mc.armorWinPct.toFixed(1)}% [${S.mc.ci.armor[0].toFixed(1)}–${S.mc.ci.armor[1].toFixed(1)}]`,
          無人機撃退: `${S.mc.uasWinPct.toFixed(1)}%`,
          決着せず: `${S.mc.stalematePct.toFixed(1)}%`,
          乱数シード: S.mc.seed,
        });
      } catch (e) {
        this.#fail('simulate', t0, e);
        throw e;
      }
    }

    /* ---------- シナリオ生成・検証 ---------- */
    if (should('forecast')) {
      await input.onStage?.('forecast');
      const t0 = this.#begin('forecast');
      try {
        S.sensitivity = input.skipSensitivity
          ? null
          : sensitivityAnalysis({
              baseCtx: S.ctx, baseWeather: S.weather, raw: S.raw, params: input.params,
              trials: Math.max(24, Math.round(input.scenario.trials * 0.4)),
            });
        S.forecast = buildScenarios({ mc: S.mc, ctx: S.ctx, osint: S.osint, sensitivity: S.sensitivity });
        S.validity = validateForecast({ mc: S.mc, ctx: S.ctx, params: input.params });
        this.#done('forecast', t0, {
          シナリオ数: S.forecast.scenarios.length,
          最有力: `${S.forecast.scenarios[0].title}（${S.forecast.scenarios[0].probability.toFixed(1)}%）`,
          確信度: S.forecast.statConfidence,
          妥当性: S.validity.overall,
          最大感度要因: S.sensitivity?.factors[0]
            ? `${S.sensitivity.factors[0].label}（振れ幅 ${S.sensitivity.factors[0].swing.toFixed(1)} pt）`
            : '未実施',
        });
      } catch (e) {
        this.#fail('forecast', t0, e);
        throw e;
      }
    }

    this.audit.append('output', 'system', '実行完了 — 結果は未承認の分析仮説として保持されます', {
      review: this.review.status,
    });

    return this.state;
  }

  /* ---------- 承認ワークフロー（F-25） ---------- */

  approve(by, note) {
    this.review = { status: 'approved', by, at: new Date().toISOString(), note };
    this.audit.append('review', by, '結果を承認しました', { note });
    return this.review;
  }

  reject(by, note) {
    this.review = { status: 'rejected', by, at: new Date().toISOString(), note };
    this.audit.append('review', by, '結果を差し戻しました', { note });
    return this.review;
  }
}
