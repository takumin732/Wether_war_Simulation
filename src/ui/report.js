/**
 * 統合レポート生成・エクスポート（FR-21 / FR-23 / F-21 / F-23）
 *
 * 自己完結の HTML を組み立てて保存する。外部リソースを一切参照しないので、
 * ファイル単体で配布・印刷（PDF 化）できる。
 * 承認を経ていない場合は、その旨をレポート冒頭と各ページに明示する。
 */

import { GROUND_LABEL_JA } from '../core/weather.js';
import { TRACEABILITY, STATUS_JA } from './traceability.js';

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function download(filename, content, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/**
 * @param {object} a
 * @param {any} a.state   Orchestrator.state
 * @param {any} a.review
 * @param {any} a.trace
 * @param {any} a.params
 * @param {any} a.audit
 * @param {any} [a.sweep]
 */
export function buildReportHtml({ state, review, trace, params, audit, sweep = null }) {
  const S = state;
  const w = S.weather;
  const g = S.ground;
  const mi = S.mi;
  const mc = S.mc;
  const fc = S.forecast;
  const approved = review.status === 'approved';

  const stamp = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

  const banner = approved
    ? `<div class="stamp ok">承認済み — ${esc(review.by)} / ${esc(review.at)}${review.note ? `<br>所見: ${esc(review.note)}` : ''}</div>`
    : `<div class="stamp warn">未承認の分析仮説 — 本レポートは人間のレビュー・承認を経ていません。確定情報として扱わないでください。</div>`;

  const factorRows = (fc?.evidence.weatherFactors ?? [])
    .slice(0, 12)
    .map(
      (f) => `<tr>
        <td>${esc(f.factor)}</td><td>${esc(f.value)}</td>
        <td class="${f.impact < 0 ? 'neg' : 'pos'}">${f.impact >= 0 ? '+' : ''}${(f.impact * 100).toFixed(0)}</td>
        <td>${esc(f.effect)}</td><td class="why">${esc(f.why)}</td></tr>`
    )
    .join('');

  const scenarioBlocks = (fc?.scenarios ?? [])
    .map(
      (s) => `<div class="scn ${s.side}">
        <div class="scn-h"><b>${esc(s.title)}</b><span class="scn-p">${s.probability.toFixed(1)}%</span></div>
        ${s.ci ? `<div class="scn-ci">95%信頼区間 ${s.ci[0].toFixed(1)}–${s.ci[1].toFixed(1)}% ／ 確信度: ${esc(s.confidence)}</div>` : ''}
        <p>${esc(s.narrative)}</p>
        <ul>${s.drivers.map((d) => `<li>${esc(d)}</li>`).join('')}</ul>
      </div>`
    )
    .join('');

  const sensRows = (fc?.evidence.sensitivity?.factors ?? [])
    .map((f) => {
      const vs = f.variants.filter((v) => !v.error);
      return `<tr><td>${esc(f.label)}</td><td>${esc(f.baseLabel)}</td>
        ${vs.map((v) => `<td>${esc(v.valueLabel)} → ${v.delta >= 0 ? '+' : ''}${v.delta.toFixed(0)}pt</td>`).join('')}
        <td><b>${f.swing.toFixed(1)}</b></td></tr>`;
    })
    .join('');

  const validityRows = (S.validity?.checks ?? [])
    .map((c) => `<tr><td class="v-${c.status}">${statusMark(c.status)}</td><td>${esc(c.name)}</td><td>${esc(c.detail)}</td></tr>`)
    .join('');

  const stageRows = Object.entries(trace)
    .map(([id, t]) => `<tr><td>${esc(id)}</td><td class="v-${t.status === 'ok' ? 'pass' : t.status === 'fallback' ? 'warn' : t.status === 'error' ? 'fail' : 'info'}">${esc(t.status)}</td><td>${t.ms} ms</td>
      <td>${t.digest ? Object.entries(t.digest).map(([k, v]) => `${esc(k)}: ${esc(v)}`).join(' ／ ') : ''}${t.fallback ? `<br><i>${esc(t.fallback)}</i>` : ''}</td></tr>`)
    .join('');

  const sourceRows = (S.osint?.sources ?? [])
    .map((s) => `<tr><td>${esc(s.label)}</td><td>${esc(s.detail)}</td><td>${esc(s.reliability)}</td><td>${esc(s.license)}</td><td class="why">${esc(s.reliabilityWhy)}</td></tr>`)
    .join('');

  const traceRows = TRACEABILITY.map(
    (t) => `<tr><td>${t.id}</td><td>${t.fr}</td><td>${esc(t.name)}</td>
      <td class="v-${t.status === 'full' ? 'pass' : t.status === 'partial' ? 'warn' : 'info'}">${STATUS_JA[t.status]}</td>
      <td class="why">${esc(t.note)}</td></tr>`
  ).join('');

  const sweepBlock = sweep
    ? `<h2>7. 優劣の反転閾値マップ</h2>
       <p>視程（横軸）と地表状態（縦軸）を振り、各セルで ${sweep.trials} 試行を実行した機甲部隊の攻勢成功率（%）。50% を挟むセル境界が優劣の反転点にあたる。</p>
       <table class="sweep"><thead><tr><th>地表 ＼ 視程</th>${sweep.visAxis.map((v) => `<th>${v < 1 ? `${v * 1000}m` : `${v}km`}</th>`).join('')}</tr></thead>
       <tbody>${sweep.grid
         .map(
           (row, r) => `<tr><th>${esc(sweep.groundAxis[r].label)}</th>${row
             .map((c) => {
               const v = c.armorWinPct;
               if (v == null) return '<td>—</td>';
               const bg = v < 50 ? `rgba(32,118,158,${(1 - v / 50) * 0.55 + 0.12})` : `rgba(196,122,42,${((v - 50) / 50) * 0.55 + 0.12})`;
               return `<td style="background:${bg}">${v.toFixed(0)}</td>`;
             })
             .join('')}</tr>`
         )
         .join('')}</tbody></table>`
    : '';

  return `<!doctype html><html lang="ja"><head><meta charset="utf-8">
<title>気象連動戦術予測レポート — ${esc(S.raw?.name ?? '')} ${esc(w?.timeIso ?? '')}</title>
<style>
  body{font-family:"Hiragino Kaku Gothic ProN","Yu Gothic UI","Noto Sans JP",system-ui,sans-serif;line-height:1.7;color:#1a1f28;max-width:1000px;margin:0 auto;padding:32px 24px 80px;font-size:13px}
  h1{font-size:20px;margin:0 0 4px;border-bottom:2px solid #1a1f28;padding-bottom:8px}
  h2{font-size:15px;margin:28px 0 10px;padding-bottom:4px;border-bottom:1px solid #ccd3dd}
  h3{font-size:13px;margin:16px 0 6px}
  .sub{color:#5b6676;font-size:12px;margin-bottom:14px}
  .stamp{padding:10px 14px;border-radius:6px;font-weight:600;margin:14px 0 20px;font-size:12.5px}
  .stamp.ok{background:#e5f6ec;border:1px solid #64b883;color:#155c33}
  .stamp.warn{background:#fdf3e0;border:1px solid #dda93f;color:#7a5304}
  table{width:100%;border-collapse:collapse;font-size:11.5px;margin:8px 0 14px}
  th,td{border:1px solid #d3dae4;padding:4px 7px;text-align:left;vertical-align:top}
  th{background:#eef2f7;font-weight:600}
  td.why{color:#5b6676;font-size:10.5px}
  .kv{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:6px 18px;margin:8px 0 14px}
  .kv div{display:flex;justify-content:space-between;border-bottom:1px dotted #ccd3dd;padding:2px 0}
  .kv span{color:#5b6676}
  .kv b{font-variant-numeric:tabular-nums}
  .big{display:flex;gap:22px;align-items:stretch;margin:12px 0 18px;flex-wrap:wrap}
  .big div{flex:1;min-width:150px;border:1px solid #d3dae4;border-radius:8px;padding:12px 14px}
  .big b{display:block;font-size:30px;line-height:1.15;font-variant-numeric:tabular-nums}
  .big span{font-size:11.5px;color:#5b6676}
  .armor b{color:#b8721e}.uas b{color:#1c6f8c}.neutral b{color:#5b6676}
  .scn{border:1px solid #d3dae4;border-left:4px solid #9aa5b4;border-radius:6px;padding:10px 13px;margin-bottom:8px}
  .scn.armor{border-left-color:#d98d2a}.scn.uas{border-left-color:#2b93b5}
  .scn-h{display:flex;justify-content:space-between;align-items:baseline;gap:10px}
  .scn-p{font-size:19px;font-weight:700;font-variant-numeric:tabular-nums}
  .scn-ci{font-size:10.5px;color:#5b6676}
  .scn p{margin:5px 0}
  .scn ul{margin:4px 0 0;padding-left:18px;font-size:11.5px}
  .neg{color:#b3383f;font-weight:600}.pos{color:#1f7a45;font-weight:600}
  .v-pass{color:#1f7a45;font-weight:600}.v-warn{color:#8a6414;font-weight:600}.v-fail{color:#b3383f;font-weight:600}.v-info{color:#5b6676}
  table.sweep td{text-align:center;font-variant-numeric:tabular-nums;font-weight:600}
  .foot{margin-top:34px;padding-top:14px;border-top:1px solid #ccd3dd;font-size:10.5px;color:#5b6676;line-height:1.65}
  @media print{body{padding:0;font-size:11px}h2{page-break-after:avoid}table,.scn{page-break-inside:avoid}}
</style></head><body>

<h1>気象連動戦術予測レポート</h1>
<div class="sub">対象エリア: ${esc(S.raw?.name ?? '')}（${esc(S.raw?.nameEn ?? '')}） ／ 対象日時: ${esc(w?.timeIso ?? '')} ／ 生成: ${stamp} ／ セッション: ${esc(audit?.sessionId ?? '')}</div>
${banner}

<h2>1. 結論（要約）</h2>
<div class="big">
  <div class="armor"><b>${mc.armorWinPct.toFixed(1)}%</b><span>機甲部隊の攻勢成功率<br>95%CI ${mc.ci.armor[0].toFixed(1)}–${mc.ci.armor[1].toFixed(1)}</span></div>
  <div class="uas"><b>${mc.uasObjectivePct.toFixed(1)}%</b><span>無人機部隊の阻止成功率<br>95%CI ${mc.uasObjectiveCi[0].toFixed(1)}–${mc.uasObjectiveCi[1].toFixed(1)}</span></div>
  <div class="neutral"><b>${mc.trials}</b><span>モンテカルロ試行数<br>乱数シード ${mc.seed}（再現可能）</span></div>
</div>
<p>
  内訳は 機甲部隊の目標確保 ${mc.armorWinPct.toFixed(1)}%、無人機部隊による撃退 ${mc.uasWinPct.toFixed(1)}%、想定時間内に決着せず ${mc.stalematePct.toFixed(1)}%。
  平均損耗率 ${(mc.meanArmorLossRatio * 100).toFixed(0)}%、1試行あたり平均 ${mc.meanDroneExpended.toFixed(1)} 機を投入（うち ${mc.meanDroneWasted.toFixed(1)} 機が目標を再捕捉できず浪費）。
</p>

<h2>2. 前提となった気象・地表条件</h2>
<div class="kv">
  <div><span>気温</span><b>${w.temperatureC.toFixed(1)} ℃</b></div>
  <div><span>視程</span><b>${(w.visibilityM / 1000).toFixed(2)} km（${w.visibilitySource === 'observed' ? '実測/解析' : '導出'}）</b></div>
  <div><span>風速 / 突風</span><b>${w.windMs.toFixed(1)} / ${w.gustMs.toFixed(1)} m/s</b></div>
  <div><span>降水強度</span><b>${w.precipMmH.toFixed(2)} mm/h</b></div>
  <div><span>相対湿度</span><b>${w.humidityPct.toFixed(0)} %</b></div>
  <div><span>雲量（下層）</span><b>${w.cloudCoverPct.toFixed(0)} %（${w.cloudLowPct.toFixed(0)} %）</b></div>
  <div><span>積雪深</span><b>${(w.snowDepthM * 100).toFixed(0)} cm</b></div>
  <div><span>土壌体積含水率</span><b>${w.soilMoisture.toFixed(3)} m³/m³</b></div>
  <div><span>地表状態</span><b>${esc(GROUND_LABEL_JA[g.label])}</b></div>
  <div><span>泥濘度 / 積雪指数 / 凍結度</span><b>${(g.mudIndex * 100).toFixed(0)}% / ${(g.snowIndex * 100).toFixed(0)}% / ${(g.freezeIndex * 100).toFixed(0)}%</b></div>
</div>
<h3>地表状態の導出根拠</h3>
<ul>${g.reasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>

<h2>3. ミリタリーインデックス</h2>
<div class="kv">
  <div><span>無人機（UAS）</span><b>${mi.uas.score} — ${esc(mi.uas.verdict.ja)}</b></div>
  <div><span>機甲（Armor）</span><b>${mi.armor.score} — ${esc(mi.armor.verdict.ja)}</b></div>
  <div><span>人員（Personnel）</span><b>${mi.personnel.score} — ${esc(mi.personnel.verdict.ja)}</b></div>
  <div><span>有効捜索半径</span><b>${Math.round(mi.uas.sensorRangeM)} m（律速: ${esc(mi.uas.sensorSource)}）</b></div>
  <div><span>出撃可能率</span><b>${(mi.uas.sortieAvailability * 100).toFixed(0)} %</b></div>
  <div><span>越野 / 道路 速度</span><b>${mi.armor.speedCrossKmh.toFixed(1)} / ${mi.armor.speedRoadKmh.toFixed(1)} km/h</b></div>
</div>

<h3>作戦方針（エージェントの判断）</h3>
<table><tr><th>部隊</th><th>方針</th><th>決定元</th><th>理由</th></tr>
<tr><td>無人機部隊</td><td>${esc(fc.evidence.doctrine.uas.posture.name)}</td><td>${esc(fc.evidence.doctrine.uas.source)}</td><td>${esc(fc.evidence.doctrine.uas.reason)}</td></tr>
<tr><td>機甲部隊</td><td>${esc(fc.evidence.doctrine.armor.posture.name)}</td><td>${esc(fc.evidence.doctrine.armor.source)}</td><td>${esc(fc.evidence.doctrine.armor.reason)}</td></tr></table>

<h2>4. 予測シナリオ</h2>
${scenarioBlocks}

<h2>5. 根拠</h2>
<h3>5.1 気象要因の寄与</h3>
<table><thead><tr><th>要素</th><th>観測値</th><th>影響</th><th>効果</th><th>理由</th></tr></thead><tbody>${factorRows}</tbody></table>
${sensRows ? `<h3>5.2 感度解析（各要素を単独で振って再実行した実測）</h3>
<table><thead><tr><th>要素</th><th>基準値</th><th>下振れ</th><th>上振れ</th><th>振れ幅(pt)</th></tr></thead><tbody>${sensRows}</tbody></table>` : ''}

<h2>6. 妥当性チェックと実行トレース</h2>
<table><thead><tr><th></th><th>項目</th><th>結果</th></tr></thead><tbody>${validityRows}</tbody></table>
<h3>パイプライン実行</h3>
<table><thead><tr><th>段階</th><th>状態</th><th>所要</th><th>出力ダイジェスト</th></tr></thead><tbody>${stageRows}</tbody></table>

${sweepBlock}

<h2>${sweep ? '8' : '7'}. データソースと信頼度</h2>
<table><thead><tr><th>種別</th><th>内容</th><th>信頼度</th><th>ライセンス</th><th>格付けの根拠</th></tr></thead><tbody>${sourceRows}</tbody></table>

<h2>${sweep ? '9' : '8'}. 要件トレーサビリティ</h2>
<table><thead><tr><th>機能ID</th><th>要件ID</th><th>機能名</th><th>状況</th><th>備考</th></tr></thead><tbody>${traceRows}</tbody></table>

<div class="foot">
<b>本レポートの位置づけ</b><br>
本レポートは分析・研究目的のシミュレーション結果である。公開されている気象データ・地形データ、および一般的な工学的性質から構成した解析用モデル係数のみを用いており、実在の部隊配置・作戦計画・装備諸元は一切含まない。
地図上の解析点は地形条件を比較するために置かれた座標であり、実在の部隊位置を示すものではない。
出力は確定情報ではなく仮説であり、いかなる実際の意思決定の根拠としても用いられることを意図していない（要件定義書 2.5 節・7.6 節）。
評価係数は絶対値の予測ではなく、条件間の相対比較にのみ用いること。<br><br>
生成: ${stamp} ／ セッション ${esc(audit?.sessionId ?? '')} ／ 承認状態: ${approved ? '承認済み' : '未承認'}
</div>
</body></html>`;
}

function statusMark(s) {
  return s === 'pass' ? '✓' : s === 'warn' ? '△' : s === 'fail' ? '✕' : 'ⓘ';
}

/** 結果データ（JSON）— 再現に必要な情報を含める */
export function buildResultJson({ state, review, trace, params, audit, sweep }) {
  const S = state;
  return JSON.stringify(
    {
      schema: 'meteo-tactical-mas/result@1',
      generatedAt: new Date().toISOString(),
      session: audit?.sessionId,
      review,
      theater: { id: S.raw?.id, name: S.raw?.name, bbox: S.raw?.bbox, bakedAt: S.raw?.bakedAt, elevSource: S.raw?.elevSource },
      weather: S.weather,
      weatherMeta: S.weatherMeta,
      ground: S.ground,
      militaryIndex: S.mi,
      doctrine: {
        uas: { id: S.doctrine?.uas.posture.id, name: S.doctrine?.uas.posture.name, reason: S.doctrine?.uas.reason, source: S.doctrine?.uas.source },
        armor: { id: S.doctrine?.armor.posture.id, name: S.doctrine?.armor.posture.name, reason: S.doctrine?.armor.reason, source: S.doctrine?.armor.source },
      },
      routes: S.ctx ? { roadKm: S.ctx.routes.road.totalKm, crossKm: S.ctx.routes.cross.totalKm } : null,
      montecarlo: S.mc
        ? {
            trials: S.mc.trials, seed: S.mc.seed, counts: S.mc.counts,
            armorWinPct: S.mc.armorWinPct, uasWinPct: S.mc.uasWinPct, stalematePct: S.mc.stalematePct,
            uasObjectivePct: S.mc.uasObjectivePct, ci: S.mc.ci,
            meanArmorLossRatio: S.mc.meanArmorLossRatio, meanDroneExpended: S.mc.meanDroneExpended,
            meanDroneWasted: S.mc.meanDroneWasted, meanElapsedH: S.mc.meanElapsedH, meanProgress: S.mc.meanProgress,
            trialSummaries: S.mc.trialSummaries,
          }
        : null,
      representativeTrace: S.mc?.representative?.trace ?? null,
      scenarios: S.forecast?.scenarios ?? null,
      sensitivity: S.sensitivity
        ? { trials: S.sensitivity.trials, factors: S.sensitivity.factors.map((f) => ({ key: f.key, label: f.label, baseLabel: f.baseLabel, swing: f.swing, variants: f.variants })) }
        : null,
      validity: S.validity,
      osint: S.osint,
      params,
      pipelineTrace: trace,
      sweep,
    },
    null,
    2
  );
}
