/**
 * ローカル VLM 作戦方針エージェント（Ollama バックエンド）
 *
 * SD-AgentFoundry-3D（同梱の 3D ローカル VLM デモ）と同じ設計規約に従う。
 *
 *  1. **スキーマを強制しない**
 *     JSON スキーマも tool use も要求しない。モデルには自由文で答えさせ、
 *     こちら側が寛容に読み取る。
 *
 *  2. **読み取れなかったときに「それらしい方針」を補完しない**
 *     返答から方針が読み取れなければ `unparsed` として記録し、
 *     ルールベースの判断にそのまま戻す。読めなかった事実は画面と監査ログに残す。
 *     自由文で実行可能な指示を出せるかどうかはモデルの能力そのものであり、
 *     そこを取り繕うと、この統合で唯一測れるものが失われる。
 *
 *  3. **画像を見ていないモデルを黙って通さない**
 *     Ollama はテキスト専用モデルに画像を送っても無視して応答してしまう。
 *     これは「モデルが地形を読めていない」のではなく「そもそも見ていない」状態で、
 *     見分けがつかないまま時間を浪費する。/api/show の capabilities に
 *     "vision" が無いモデルは、使う前に拒否する。
 *
 *  4. **推論時間はシミュレーション時間に混ぜない**
 *     VLM の応答に何秒かかっても、シミュレーション内の時間には一切影響しない。
 *     方針決定はモンテカルロ試行の外側で 1 回だけ行われ、推論の所要実時間は
 *     記録するだけである。
 */

import { UAS_POSTURES, ARMOR_POSTURES } from './doctrine.js';

/** Vite の開発サーバが 11434 へ中継する（CORS 回避） */
const PROXY_BASE = '/ollama';

export const VLM_DEFAULTS = {
  baseUrl: PROXY_BASE,
  model: 'qwen3.6:27b', // SD-AgentFoundry-3D の config.yaml と同じ既定値
  temperature: 0.2,
  maxTokens: 512,
  think: false,
  timeoutMs: 180_000,
};

/* ================================================================== */
/* 接続確認                                                            */
/* ================================================================== */

/** 起動しているか、どんなモデルがあるかを調べる。落ちていても例外は投げない。 */
export async function listVlmModels(baseUrl = PROXY_BASE, timeoutMs = 2500) {
  try {
    const res = await fetchWithTimeout(`${baseUrl}/api/tags`, {}, timeoutMs);
    if (!res.ok) return { available: false, reason: `HTTP ${res.status}`, models: [] };
    const j = await res.json();
    return { available: true, models: (j.models ?? []).map((m) => ({ name: m.name, sizeGB: m.size / 1e9 })) };
  } catch (e) {
    return {
      available: false,
      reason: e.name === 'AbortError' ? '応答なし（タイムアウト）' : e.message,
      models: [],
    };
  }
}

/**
 * モデルが本当に画像を見られるかを確認する（規約 3）。
 * @returns {{ok:boolean, capabilities?:string[], reason?:string}}
 */
export async function verifyVision(model, baseUrl = PROXY_BASE, timeoutMs = 8000) {
  try {
    const res = await fetchWithTimeout(
      `${baseUrl}/api/show`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model }) },
      timeoutMs
    );
    if (!res.ok) return { ok: false, reason: `/api/show が HTTP ${res.status} を返しました` };
    const j = await res.json();
    const caps = j.capabilities ?? [];
    if (!caps.includes('vision')) {
      return {
        ok: false,
        capabilities: caps,
        reason:
          `モデル「${model}」は vision に対応していません（capabilities: ${caps.length ? caps.join(', ') : 'なし'}）。` +
          'Ollama はテキスト専用モデルに画像を送っても無視して応答するため、' +
          '地形画像を見ないまま答えていることに気づけません。視覚対応モデルを指定してください。',
      };
    }
    return { ok: true, capabilities: caps };
  } catch (e) {
    return { ok: false, reason: e.name === 'AbortError' ? '応答なし（タイムアウト）' : e.message };
  }
}

function fetchWithTimeout(url, init, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { ...init, signal: ctrl.signal }).finally(() => clearTimeout(t));
}

/* ================================================================== */
/* プロンプト                                                          */
/* ================================================================== */

/**
 * 自由文のプロンプトを組み立てる。
 * 「理由を先に、結論を最後に」という順序は SD-AgentFoundry-3D と同じ意図による。
 * 読み取り側が最後の一致を採用するため、モデルが考えながら書く癖と読み取り規則が一致する。
 *
 * @param {object} c
 * @param {boolean} [c.hasFpv=false]  FPV画像が添付されているか
 * @param {object}  [c.fpvMeta]       { altM, azimuthDeg, progressPct } FPV撮影パラメータ
 */
export function buildVlmPrompt(c) {
  const w = c.weather;
  const g = c.ground;
  const mi = c.militaryIndex;
  const t = c.terrain;
  const list = (ps) => ps.map((p) => `  ・${p.name}（${p.desc}）`).join('\n');

  // FPV画像が添付されている場合の追加説明
  const fpvNote = c.hasFpv
    ? (() => {
        const m = c.fpvMeta ?? {};
        const alt = m.altM ?? 80;
        const az = m.azimuthDeg != null ? `方位${m.azimuthDeg.toFixed(0)}°` : '';
        const prog = m.progressPct != null ? `（機甲部隊の想定経路の約${m.progressPct.toFixed(0)}%地点の上空）` : '';
        return `
【画像2: ドローン一人称視点（FPV）】
2枚目の画像は、無人機（ドローン）が高度約${alt}mで飛行中の一人称カメラ映像です${prog}。${az}
これはドローン搭乗員の目線で地形を見た映像であり、遮蔽物・起伏・進入路の広さなどを直接判断できます。
俯瞰画像では見えにくい「低い遮蔽物の密度」「稜線の鋭さ」「谷の深さ」にも注目してください。`;
      })()
    : '';

  return `あなたは気象と地形から作戦方針を判断する分析担当です。
これは公開されている気象データと地形データだけを使った研究用シミュレーションです。
実在の部隊や標的の情報は含まれておらず、あなたが選ぶのは下に並べた抽象的な方針の名前だけです。

【画像1: 俯瞰3D地形ビュー】
1枚目の画像は対象エリアの3D地形ビューです。表示中のオーバーレイ: ${c.overlay}。
橙の円錐＝機甲部隊の進出開始点、桃色の八面体＝地形目標、水色の多面体＝無人機部隊の運用拠点、黄色の線＝算出済みの機動経路。${fpvNote}

【対象エリア】${c.theater.name} ${c.theater.sizeKm}×${c.theater.sizeKm} km
${c.theater.terrainType}。標高 ${t.elevMinM}〜${t.elevMaxM} m、比高 ${t.reliefM} m、平均傾斜 ${t.meanSlopeDeg.toFixed(1)}度。
森林 ${t.forestPct.toFixed(0)}%、市街 ${t.urbanPct.toFixed(0)}%、遮蔽の乏しい開豁地 ${t.openPct.toFixed(0)}%。

【気象】${w.timeIso}
気温 ${w.temperatureC.toFixed(1)}℃、相対湿度 ${w.humidityPct.toFixed(0)}%、視程 ${(w.visibilityM / 1000).toFixed(2)} km。
平均風速 ${w.windMs.toFixed(1)} m/s、突風 ${w.gustMs.toFixed(1)} m/s、降水 ${w.precipMmH.toFixed(2)} mm/h、積雪深 ${(w.snowDepthM * 100).toFixed(0)} cm。
地表状態: ${g.labelJa}（泥濘度 ${(g.mudIndex * 100).toFixed(0)}%、積雪指数 ${(g.snowIndex * 100).toFixed(0)}%、凍結度 ${(g.freezeIndex * 100).toFixed(0)}%）。

【無人機部隊の状況】
出撃可能率 ${(mi.uas.sortieAvailability * 100).toFixed(0)}%${mi.uas.sortieBlockedByWind ? '（突風により発進不可）' : ''}、有効捜索半径 ${Math.round(mi.uas.sensorRangeM)} m（${mi.uas.sensorSource}）。
電池容量比 ${(mi.uas.batteryFactor * 100).toFixed(0)}%、着氷リスク ${(mi.uas.icingRisk * 100).toFixed(0)}%、命中率係数 ${(mi.uas.hitModifier * 100).toFixed(0)}%。
攻撃機 ${c.force.strikeCount} 機（使い捨て・回収なし）、観測機 ${c.force.reconCount} 機。

【機甲部隊の状況】
道路速度 ${mi.armor.speedRoadKmh.toFixed(1)} km/h、越野速度 ${mi.armor.speedCrossKmh.toFixed(1)} km/h、越野1kmあたりのスタック率 ${(mi.armor.bogPerKm * 100).toFixed(1)}%。
砂塵による被発見増 ${(mi.armor.dust * 100).toFixed(0)}%、発煙幕の有効度 ${(mi.armor.smokeEffectiveness * 100).toFixed(0)}%。
車両 ${c.force.vehicleCount} 両、損耗 ${(c.force.abortLossRatio * 100).toFixed(0)}% で任務中止。
機動距離は道路経由 ${c.routes.roadKm.toFixed(1)} km、越野経由 ${c.routes.crossKm.toFixed(1)} km、想定交戦時間 ${(c.sim.maxTicks * c.sim.tickMinutes) / 60} 時間。

【選べる方針】
無人機部隊:
${list(c.postures.uas)}
機甲部隊:
${list(c.postures.armor)}

まず${c.hasFpv ? '俯瞰画像とドローンFPV画像の両方' : '画像'}から読み取れる地形の特徴と、上の数値のうち何が効いていると考えるかを簡潔に述べてください。${c.hasFpv ? '\nFPV画像からしか見えない遮蔽・起伏の情報があれば、それも加味してください。' : ''}
そのうえで "最後に"、両部隊の方針を上の名前のとおりに一つずつ書いてください。
最後の2行の書き方の例:
無人機部隊: 隘路待ち伏せ
機甲部隊: 気象利用突進`;
}

/* ================================================================== */
/* 自由文の読み取り                                                    */
/* ================================================================== */

/** 表記ゆれを吸収するための正規化（全角→半角、記号・空白の除去） */
function normalize(s) {
  return s
    .normalize('NFKC')
    .replace(/[・･、。，．,.\s"'「」『』（）()【】\[\]:：]/g, '')
    .toLowerCase();
}

/**
 * 自由文の返答から両部隊の方針を読み取る。
 *
 * - 方針の日本語名と英字 ID の両方を探す
 * - 同じ部隊について複数見つかったら **最後の一致** を採る
 *   （考えながら書くモデルは結論を最後に置くため）
 * - 見つからなければ null。ここで「それらしい方針」を作らないことが要点。
 *
 * @param {string} text モデルの生の返答
 */
export function interpretDoctrineReply(text) {
  const norm = normalize(text ?? '');

  const findLast = (postures) => {
    let best = null;
    for (const p of Object.values(postures)) {
      for (const needle of [normalize(p.name), p.id.toLowerCase()]) {
        if (!needle) continue;
        const at = norm.lastIndexOf(needle);
        if (at >= 0 && (best === null || at > best.at)) best = { at, posture: p, matched: needle };
      }
    }
    return best;
  };

  const uasHit = findLast(UAS_POSTURES);
  const armorHit = findLast(ARMOR_POSTURES);

  return {
    uas: uasHit?.posture ?? null,
    armor: armorHit?.posture ?? null,
    status:
      uasHit && armorHit ? 'ok' : uasHit || armorHit ? 'partial' : 'unparsed',
    matched: { uas: uasHit?.matched ?? null, armor: armorHit?.matched ?? null },
  };
}

/** 返答のうち、結論行を除いた説明部分を理由として取り出す */
function extractReason(text, maxChars = 460) {
  const lines = (text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^(無人機部隊|機甲部隊|uas|armor)\s*[:：]/i.test(l));
  const joined = lines.join(' ');
  return joined.length > maxChars ? `${joined.slice(0, maxChars)}…` : joined;
}

/* ================================================================== */
/* 推論                                                                */
/* ================================================================== */

/**
 * ローカル VLM に方針を決めさせる。
 *
 * 返り値の `doctrine` は必ず使える形で返る（読み取れなかった部分は
 * fallbackDoctrine の値がそのまま残る）。何が読み取れて何が読み取れなかったかは
 * `interpretation` と `raw` に残るので、取り繕われていないことを画面で確認できる。
 *
 * @param {object} a
 * @param {object}  a.context          buildVlmPrompt に渡すコンテキスト
 * @param {string}  [a.imageDataUrl]   俯瞰3D地形ビュー（画像1）の dataURL
 * @param {string}  [a.fpvDataUrl]     ドローン一人称視点（画像2）の dataURL。省略可。
 * @param {object}  [a.fpvMeta]        { altM, azimuthDeg, progressPct } FPV撮影パラメータ
 * @param {object}  a.fallbackDoctrine VLM が unreachable / unparsed のときに使う方針
 * @param {object}  [a.settings]       VLM接続設定
 */
export async function requestVlmDoctrine({ context, imageDataUrl, fpvDataUrl, fpvMeta, fallbackDoctrine, settings = VLM_DEFAULTS }) {
  // FPV 画像の有無をコンテキストに反映してからプロンプトを生成
  const hasFpv = !!fpvDataUrl;
  const prompt = buildVlmPrompt({ ...context, hasFpv, fpvMeta });

  // Ollama の /api/chat は messages[0].images[] に base64 を複数渡せる。
  // 画像1（俯瞰）→ 画像2（FPV）の順で追加する。
  const images = [];
  const extractBase64 = (dataUrl) => {
    if (!dataUrl) return null;
    const m = /^data:image\/[a-z]+;base64,(.+)$/s.exec(dataUrl);
    return m ? m[1] : null;
  };
  const b64Overview = extractBase64(imageDataUrl);
  if (b64Overview) images.push(b64Overview);
  const b64Fpv = extractBase64(fpvDataUrl);
  if (b64Fpv) images.push(b64Fpv);

  const payload = {
    model: settings.model,
    messages: [{ role: 'user', content: prompt, images }],
    stream: false,
    think: settings.think,
    options: {
      temperature: settings.temperature,
      num_predict: settings.maxTokens,
    },
  };

  const t0 = performance.now();
  let json;
  try {
    const res = await fetchWithTimeout(
      `${settings.baseUrl}/api/chat`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) },
      settings.timeoutMs
    );
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 300);
      throw new Error(`HTTP ${res.status} ${detail}`);
    }
    json = await res.json();
  } catch (e) {
    return {
      ok: false,
      status: 'unreachable',
      message:
        e.name === 'AbortError'
          ? `応答がタイムアウトしました（${settings.timeoutMs / 1000} 秒）`
          : `ローカル VLM に到達できません（${e.message}）。"ollama serve" が動いているか確認してください。`,
      doctrine: fallbackDoctrine,
      inferenceMs: Math.round(performance.now() - t0),
    };
  }

  const raw = (json?.message?.content ?? '').trim();
  const inferenceMs = Math.round(performance.now() - t0);
  const interpretation = interpretDoctrineReply(raw);

  // 読み取れた部分だけを差し替える。読み取れなかった側はルールベースのまま残す。
  const reason = extractReason(raw);
  const doctrine = {
    uas: interpretation.uas
      ? { posture: interpretation.uas, reason: reason || '（理由の記述なし）', source: 'vlm' }
      : fallbackDoctrine.uas,
    armor: interpretation.armor
      ? { posture: interpretation.armor, reason: reason || '（理由の記述なし）', source: 'vlm' }
      : fallbackDoctrine.armor,
  };

  return {
    ok: interpretation.status !== 'unparsed',
    status: interpretation.status,
    doctrine,
    raw,
    interpretation,
    imageAttached: images.length > 0,
    imageCount: images.length,
    fpvAttached: hasFpv,
    fpvDataUrl: fpvDataUrl ?? null,
    fpvMeta: fpvMeta ?? null,
    model: json?.model ?? settings.model,
    inferenceMs,
    // 推論に要した実時間はここに記録するだけで、シミュレーション時間には加算されない
    evalCounts: {
      promptTokens: json?.prompt_eval_count ?? null,
      responseTokens: json?.eval_count ?? null,
    },
    message:
      interpretation.status === 'ok'
        ? '両部隊の方針を読み取りました'
        : interpretation.status === 'partial'
          ? '片方の方針しか読み取れませんでした。読み取れなかった側はルールベースの判断を使用します。'
          : '返答から方針を読み取れませんでした（unparsed）。方針を推測で補完せず、ルールベースの判断を使用します。',
  };
}
