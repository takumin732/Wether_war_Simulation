/**
 * 勝敗確率・閾値マップ・感度の可視化（要求4・要求5）
 * 依存を持たない素の SVG / DOM で描く。
 */

const NS = 'http://www.w3.org/2000/svg';
const el = (tag, attrs = {}, text = null) => {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text != null) e.textContent = text;
  return e;
};

export const SIDE_COLOR = {
  armor: '#f0a340',
  uas: '#48c6e8',
  stalemate: '#7b8794',
};

/* ================================================================== */
/* 勝敗確率ゲージ                                                      */
/* ================================================================== */

/**
 * 攻勢成功率と阻止成功率を対置したゲージ。
 * 3分類（機甲勝利／無人機勝利／決着せず）と、2分割（作戦目的の達成）を同時に示す。
 */
export function renderWinGauge(host, mc) {
  host.innerHTML = '';
  if (!mc) {
    host.innerHTML = '<p class="muted">シミュレーション未実行</p>';
    return;
  }

  const wrap = document.createElement('div');
  wrap.className = 'gauge';

  const headline = document.createElement('div');
  headline.className = 'gauge-headline';
  const lead = mc.armorWinPct >= mc.uasObjectivePct ? 'armor' : 'uas';
  headline.innerHTML = `
    <div class="gauge-side ${lead === 'armor' ? 'is-lead' : ''}">
      <span class="gauge-label">機甲部隊<br><small>攻勢成功率</small></span>
      <span class="gauge-num" style="color:${SIDE_COLOR.armor}">${mc.armorWinPct.toFixed(1)}<i>%</i></span>
      <span class="gauge-ci">95%CI ${mc.ci.armor[0].toFixed(1)}–${mc.ci.armor[1].toFixed(1)}</span>
    </div>
    <div class="gauge-vs">vs</div>
    <div class="gauge-side ${lead === 'uas' ? 'is-lead' : ''}">
      <span class="gauge-label">無人機部隊<br><small>阻止成功率</small></span>
      <span class="gauge-num" style="color:${SIDE_COLOR.uas}">${mc.uasObjectivePct.toFixed(1)}<i>%</i></span>
      <span class="gauge-ci">95%CI ${mc.uasObjectiveCi[0].toFixed(1)}–${mc.uasObjectiveCi[1].toFixed(1)}</span>
    </div>`;
  wrap.appendChild(headline);

  // 3分類の積み上げバー
  const svg = el('svg', { viewBox: '0 0 400 62', class: 'gauge-bar' });
  const segs = [
    { v: mc.armorWinPct, c: SIDE_COLOR.armor, label: '機甲勝利' },
    { v: mc.stalematePct, c: SIDE_COLOR.stalemate, label: '決着せず' },
    { v: mc.uasWinPct, c: SIDE_COLOR.uas, label: '無人機勝利' },
  ];
  let x = 0;
  for (const s of segs) {
    const w = (s.v / 100) * 400;
    if (w > 0.3) {
      svg.appendChild(el('rect', { x, y: 8, width: w, height: 22, fill: s.c, rx: 2 }));
      if (w > 44) {
        svg.appendChild(el('text', { x: x + w / 2, y: 24, 'text-anchor': 'middle', class: 'bar-label' }, `${s.v.toFixed(0)}%`));
      }
    }
    x += w;
  }
  // 50% 基準線
  svg.appendChild(el('line', { x1: 200, y1: 3, x2: 200, y2: 35, stroke: 'rgba(255,255,255,.55)', 'stroke-dasharray': '3 3' }));
  svg.appendChild(el('text', { x: 200, y: 47, 'text-anchor': 'middle', class: 'axis-label' }, '50%'));
  wrap.appendChild(svg);

  const legend = document.createElement('div');
  legend.className = 'gauge-legend';
  legend.innerHTML = segs
    .map((s) => `<span><i style="background:${s.c}"></i>${s.label} ${s.v.toFixed(1)}%</span>`)
    .join('');
  wrap.appendChild(legend);

  const stats = document.createElement('div');
  stats.className = 'gauge-stats';
  stats.innerHTML = `
    <div><b>${mc.trials}</b><span>試行</span></div>
    <div><b>${(mc.meanArmorLossRatio * 100).toFixed(0)}%</b><span>平均損耗</span></div>
    <div><b>${mc.meanDroneExpended.toFixed(1)}</b><span>平均投入機数</span></div>
    <div><b>${mc.meanDroneWasted.toFixed(1)}</b><span>うち浪費</span></div>
    <div><b>${mc.meanElapsedH.toFixed(1)}h</b><span>平均所要</span></div>
    <div><b>${(mc.meanProgress * 100).toFixed(0)}%</b><span>平均進出率</span></div>`;
  wrap.appendChild(stats);

  host.appendChild(wrap);
}

/* ================================================================== */
/* ミリタリーインデックス バー                                          */
/* ================================================================== */

export function renderIndexBars(host, mi) {
  host.innerHTML = '';
  if (!mi) return;
  const rows = [
    { key: 'uas', name: '無人機（UAS）', v: mi.uas.score, verdict: mi.uas.verdict, color: SIDE_COLOR.uas },
    { key: 'armor', name: '機甲（Armor）', v: mi.armor.score, verdict: mi.armor.verdict, color: SIDE_COLOR.armor },
    { key: 'personnel', name: '人員（Personnel）', v: mi.personnel.score, verdict: mi.personnel.verdict, color: '#a5b4c4' },
  ];
  for (const r of rows) {
    const d = document.createElement('div');
    d.className = 'idx-row';
    d.innerHTML = `
      <div class="idx-head"><span>${r.name}</span><b style="color:${r.color}">${r.v}</b></div>
      <div class="idx-track"><i style="width:${r.v}%;background:${r.color}"></i></div>
      <div class="idx-verdict verdict-${r.verdict.level}">${r.verdict.ja} — ${r.verdict.hint}</div>`;
    host.appendChild(d);
  }
}

/* ================================================================== */
/* 閾値マップ（2次元スイープ）                                          */
/* ================================================================== */

/**
 * 横軸=視程、縦軸=地表状態のマトリクスに機甲部隊の攻勢成功率を色で示す。
 * 50% を挟む隣接セルの境界を強調することで「優劣が反転する閾値」を可視化する。
 */
export function renderSweep(host, sweep, { onHover, metric = 'armorWinPct' } = {}) {
  host.innerHTML = '';
  if (!sweep) {
    host.innerHTML = '<p class="muted">閾値スイープ未実行</p>';
    return;
  }
  const { grid, visAxis, groundAxis } = sweep;
  const cols = visAxis.length;
  const rows = groundAxis.length;
  const cw = 62;
  const ch = 40;
  const padL = 108;
  const padT = 34;
  const padB = 44;
  const W = padL + cols * cw + 16;
  const H = padT + rows * ch + padB;

  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, class: 'sweep' });

  // 列見出し
  for (let c = 0; c < cols; c++) {
    svg.appendChild(el('text', { x: padL + c * cw + cw / 2, y: padT - 12, 'text-anchor': 'middle', class: 'axis-label' },
      visAxis[c] < 1 ? `${(visAxis[c] * 1000).toFixed(0)}m` : `${visAxis[c]}km`));
  }
  svg.appendChild(el('text', { x: padL + (cols * cw) / 2, y: H - 8, 'text-anchor': 'middle', class: 'axis-title' }, '気象視程 →'));
  svg.appendChild(el('text', { x: 12, y: padT + (rows * ch) / 2, 'text-anchor': 'middle', class: 'axis-title',
    transform: `rotate(-90 12 ${padT + (rows * ch) / 2})` }, '地表状態'));

  for (let r = 0; r < rows; r++) {
    svg.appendChild(el('text', { x: padL - 8, y: padT + r * ch + ch / 2 + 4, 'text-anchor': 'end', class: 'axis-label' }, groundAxis[r].label));

    for (let c = 0; c < cols; c++) {
      const cell = grid[r][c];
      const v = cell?.[metric];
      const g = el('g', { class: 'sweep-cell' });
      const x = padL + c * cw;
      const y = padT + r * ch;

      if (v == null) {
        g.appendChild(el('rect', { x, y, width: cw - 2, height: ch - 2, fill: '#20242c', rx: 3 }));
        g.appendChild(el('text', { x: x + cw / 2 - 1, y: y + ch / 2 + 4, 'text-anchor': 'middle', class: 'cell-num' }, '—'));
      } else {
        g.appendChild(el('rect', { x, y, width: cw - 2, height: ch - 2, fill: divergingColor(v), rx: 3 }));
        g.appendChild(el('text', {
          x: x + cw / 2 - 1, y: y + ch / 2 + 4, 'text-anchor': 'middle', class: 'cell-num',
          fill: Math.abs(v - 50) > 26 ? '#0d1117' : '#e9eef5',
        }, `${v.toFixed(0)}`));
      }

      // 反転境界の強調: 隣接セルとの間で 50% をまたぐ辺に線を引く
      const left = c > 0 ? grid[r][c - 1]?.[metric] : null;
      if (v != null && left != null && (left - 50) * (v - 50) < 0) {
        g.appendChild(el('line', { x1: x - 1, y1: y, x2: x - 1, y2: y + ch - 2, stroke: '#fff', 'stroke-width': 2.5, class: 'flip-edge' }));
      }
      const up = r > 0 ? grid[r - 1][c]?.[metric] : null;
      if (v != null && up != null && (up - 50) * (v - 50) < 0) {
        g.appendChild(el('line', { x1: x, y1: y - 1, x2: x + cw - 2, y2: y - 1, stroke: '#fff', 'stroke-width': 2.5, class: 'flip-edge' }));
      }

      if (cell && onHover) {
        g.style.cursor = 'pointer';
        g.addEventListener('mouseenter', () => onHover(cell, { visKm: visAxis[c], ground: groundAxis[r] }));
        g.addEventListener('mouseleave', () => onHover(null));
      }
      svg.appendChild(g);
    }
  }
  host.appendChild(svg);

  const legend = document.createElement('div');
  legend.className = 'sweep-legend';
  legend.innerHTML = `
    <span class="grad"></span>
    <span class="grad-l">0%<br><small>無人機優位</small></span>
    <span class="grad-m">50%<br><small>拮抗</small></span>
    <span class="grad-r">100%<br><small>機甲優位</small></span>
    <span class="flip-note"><i></i> 白線 = 50% を挟んで優劣が反転する境界</span>`;
  host.appendChild(legend);
}

/** 0(青=無人機優位) → 50(灰) → 100(橙=機甲優位) */
function divergingColor(v) {
  const t = Math.max(0, Math.min(100, v)) / 100;
  if (t < 0.5) {
    const f = t / 0.5;
    return mix([32, 118, 158], [72, 78, 88], f);
  }
  const f = (t - 0.5) / 0.5;
  return mix([72, 78, 88], [196, 122, 42], f);
}
const mix = (a, b, f) => `rgb(${a.map((v, i) => Math.round(v + (b[i] - v) * f)).join(',')})`;

/* ================================================================== */
/* 感度（トルネード図）                                                 */
/* ================================================================== */

export function renderSensitivity(host, sens) {
  host.innerHTML = '';
  if (!sens) {
    host.innerHTML = '<p class="muted">感度解析は未実施です（試行数を上げるか「感度解析を含める」を有効にしてください）。</p>';
    return;
  }
  const factors = sens.factors;
  const maxSwing = Math.max(6, ...factors.map((f) => f.swing));
  const rowH = 46;
  const W = 420;
  const padL = 96;
  const cx = padL + (W - padL - 16) / 2;
  const half = (W - padL - 16) / 2;

  const svg = el('svg', { viewBox: `0 0 ${W} ${factors.length * rowH + 34}`, class: 'tornado' });
  svg.appendChild(el('line', { x1: cx, y1: 16, x2: cx, y2: factors.length * rowH + 16, stroke: 'rgba(255,255,255,.35)' }));
  svg.appendChild(el('text', { x: cx, y: 12, 'text-anchor': 'middle', class: 'axis-label' }, '基準条件からの攻勢成功率の変化 (pt)'));

  factors.forEach((f, i) => {
    const y = 22 + i * rowH;
    svg.appendChild(el('text', { x: padL - 8, y: y + 16, 'text-anchor': 'end', class: 'axis-label' }, f.label));
    svg.appendChild(el('text', { x: padL - 8, y: y + 28, 'text-anchor': 'end', class: 'axis-sub' }, f.baseLabel));

    for (const v of f.variants) {
      if (v.error) continue;
      const w = (Math.abs(v.delta) / maxSwing) * half;
      const x = v.delta >= 0 ? cx : cx - w;
      const g = el('g');
      g.appendChild(el('rect', {
        x, y: y + (v.dir === 'lo' ? 2 : 16), width: Math.max(1, w), height: 12,
        fill: v.delta >= 0 ? SIDE_COLOR.armor : SIDE_COLOR.uas, opacity: v.dir === 'lo' ? 0.72 : 1, rx: 2,
      }));
      const tx = v.delta >= 0 ? x + w + 4 : x - 4;
      g.appendChild(el('text', {
        x: tx, y: y + (v.dir === 'lo' ? 12 : 26), 'text-anchor': v.delta >= 0 ? 'start' : 'end', class: 'axis-sub',
      }, `${v.valueLabel} → ${v.delta >= 0 ? '+' : ''}${v.delta.toFixed(0)}pt`));
      svg.appendChild(g);
    }
  });
  host.appendChild(svg);

  const note = document.createElement('p');
  note.className = 'chart-note';
  note.innerHTML =
    `各要素を単独で上下に振り、それぞれ ${sens.trials} 試行を再実行した実測値です。` +
    `係数の大きさではなく、<b>再計算した結果の差</b>を根拠として示しています。` +
    `橙は機甲部隊に有利な方向、青は無人機部隊に有利な方向への変化です。`;
  host.appendChild(note);
}

/* ================================================================== */
/* 試行分布（ドットプロット）                                           */
/* ================================================================== */

export function renderTrialStrip(host, mc) {
  host.innerHTML = '';
  if (!mc?.trialSummaries) return;
  const n = mc.trialSummaries.length;
  const cols = Math.ceil(Math.sqrt(n * 2.2));
  const size = 9;
  const gap = 2;
  const rows = Math.ceil(n / cols);
  const svg = el('svg', { viewBox: `0 0 ${cols * (size + gap)} ${rows * (size + gap)}`, class: 'trial-strip' });
  mc.trialSummaries.forEach((t, i) => {
    const c = t.outcome === 'ARMOR_WIN' ? SIDE_COLOR.armor : t.outcome === 'UAS_WIN' ? SIDE_COLOR.uas : SIDE_COLOR.stalemate;
    const r = el('rect', {
      x: (i % cols) * (size + gap), y: Math.floor(i / cols) * (size + gap),
      width: size, height: size, fill: c, rx: 1.5,
    });
    r.appendChild(el('title', {}, `試行#${t.i + 1}　損耗${(t.lossRatio * 100).toFixed(0)}%　進出${(t.progress * 100).toFixed(0)}%　投入${t.expended}機　${t.elapsedH.toFixed(1)}h`));
    svg.appendChild(r);
  });
  host.appendChild(svg);
}
