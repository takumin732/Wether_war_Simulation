/**
 * 3D 地形ビューア（要求1・要求4）
 *
 * 標高メッシュ + キャンバステクスチャという構成をとる。
 * テクスチャ側に「土地被覆・陰影・道路/河川ベクタ・ヒートマップ」をすべて描き込むため、
 * オーバーレイ用の重ねメッシュが不要になり、Z ファイティングが原理的に発生しない。
 * オーバーレイの切替はテクスチャの再描画だけで済む。
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const TEX = 1024; // テクスチャ解像度
const PLANE_UNITS = 120; // AOI 一辺のワールド単位（12km → 120 単位 = 1単位100m）

export const OVERLAY_MODES = {
  landcover: { id: 'landcover', name: '地表被覆', hint: '森林・市街・水域・道路と陰影' },
  trafficability: { id: 'trafficability', name: '通行性', hint: '現在の地表状態での実効走行速度' },
  concealment: { id: 'concealment', name: '遮蔽度', hint: '上空からの視認しにくさ' },
  detection: { id: 'detection', name: '探知密度', hint: '全試行で目標が捕捉された地点の集積' },
  engagement: { id: 'engagement', name: '交戦密度', hint: '全試行で攻撃機が投入された地点の集積' },
  kill: { id: 'kill', name: '撃破密度', hint: '全試行で車両が撃破された地点の集積' },
};

export function createScene(canvas) {
  // preserveDrawingBuffer: 描画結果を画像として書き出せるようにする（HUD の「画像」ボタン）。
  // 常時 60fps を要求する用途ではないため、これによる負荷は問題にならない。
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0a0f16);
  scene.fog = new THREE.Fog(0x0a0f16, 180, 420);

  const camera = new THREE.PerspectiveCamera(42, 1, 0.5, 2000);
  camera.position.set(0, 95, 118);

  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.maxPolarAngle = Math.PI * 0.49;
  controls.minDistance = 20;
  controls.maxDistance = 380;
  controls.target.set(0, 0, 0);

  scene.add(new THREE.AmbientLight(0x93a7bd, 1.05));
  const sun = new THREE.DirectionalLight(0xfff2dc, 1.5);
  sun.position.set(-70, 90, 55);
  scene.add(sun);
  const rim = new THREE.DirectionalLight(0x5c7fb5, 0.5);
  rim.position.set(80, 40, -70);
  scene.add(rim);

  /* ---- 状態 ---- */
  let raw = null;
  let T = null;
  let terrainMesh = null;
  let texCanvas = null;
  let texCtx = null;
  let texture = null;
  let exaggeration = 6;
  let overlay = 'landcover';
  let heatData = null; // {engage, kill, detect}
  let trafficFn = null; // (cellIdx) => km/h
  const groupOverlay = new THREE.Group();
  scene.add(groupOverlay);

  const markers = new THREE.Group();
  scene.add(markers);

  /* ---- ヘルパ ---- */
  const gridToWorld = (gx, gy, elevM) => {
    const n = T.n;
    const x = (gx / (n - 1) - 0.5) * PLANE_UNITS;
    const z = -(gy / (n - 1) - 0.5) * PLANE_UNITS;
    const y = (elevM * exaggeration) / 100;
    return new THREE.Vector3(x, y, z);
  };

  const lonLatToGridF = (lon, lat) => ({
    gx: ((lon - raw.bbox.west) / (raw.bbox.east - raw.bbox.west)) * (T.n - 1),
    gy: ((lat - raw.bbox.south) / (raw.bbox.north - raw.bbox.south)) * (T.n - 1),
  });

  /** 双線形で標高を取る */
  function elevAt(gx, gy) {
    const n = T.n;
    const x0 = Math.max(0, Math.min(n - 1, Math.floor(gx)));
    const y0 = Math.max(0, Math.min(n - 1, Math.floor(gy)));
    const x1 = Math.min(n - 1, x0 + 1);
    const y1 = Math.min(n - 1, y0 + 1);
    const fx = gx - x0;
    const fy = gy - y0;
    const a = T.elev[y0 * n + x0];
    const b = T.elev[y0 * n + x1];
    const c = T.elev[y1 * n + x0];
    const d = T.elev[y1 * n + x1];
    return a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + c * (1 - fx) * fy + d * fx * fy;
  }

  const idxToWorld = (i, lift = 0) => {
    const n = T.n;
    const v = gridToWorld(i % n, Math.floor(i / n), T.elev[i]);
    v.y += lift;
    return v;
  };

  /* ---------------------------------------------------------------- */
  /* テクスチャ描画                                                    */
  /* ---------------------------------------------------------------- */

  function paintTexture() {
    if (!T) return;
    const n = T.n;
    const ctx = texCtx;
    const px = TEX / n; // 1 セルあたりのピクセル

    // --- 陰影（解析的ヒルシェード）---
    const img = ctx.createImageData(TEX, TEX);
    const data = img.data;
    let elevMin = Infinity;
    let elevMax = -Infinity;
    for (let i = 0; i < n * n; i++) {
      elevMin = Math.min(elevMin, T.elev[i]);
      elevMax = Math.max(elevMax, T.elev[i]);
    }
    const span = Math.max(1, elevMax - elevMin);

    // 光源方向（左上から）
    const lx = -0.6;
    const ly = 0.6;
    const lz = 0.75;

    for (let py = 0; py < TEX; py++) {
      const gyf = ((TEX - 1 - py) / (TEX - 1)) * (n - 1);
      for (let pxi = 0; pxi < TEX; pxi++) {
        const gxf = (pxi / (TEX - 1)) * (n - 1);
        const gx = Math.round(gxf);
        const gy = Math.round(gyf);
        const i = Math.min(n * n - 1, Math.max(0, gy * n + gx));

        // 勾配から法線を作る
        const e = elevAt(gxf, gyf);
        const ex = elevAt(Math.min(n - 1, gxf + 1), gyf) - elevAt(Math.max(0, gxf - 1), gyf);
        const ey = elevAt(gxf, Math.min(n - 1, gyf + 1)) - elevAt(gxf, Math.max(0, gyf - 1));
        const scale = (2 * T.cellM) / (exaggeration * 1.6);
        let nx = -ex / scale;
        let ny = -ey / scale;
        const nl = Math.hypot(nx, ny, 1);
        nx /= nl;
        ny /= nl;
        const nz = 1 / nl;
        const shade = Math.max(0.18, Math.min(1.35, nx * lx + ny * ly + nz * lz + 0.32));

        const [r, g, b] = surfaceColor(i, (e - elevMin) / span);
        const o = (py * TEX + pxi) * 4;
        data[o] = clamp255(r * shade);
        data[o + 1] = clamp255(g * shade);
        data[o + 2] = clamp255(b * shade);
        data[o + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);

    // --- ベクタ地物（道路・河川）---
    drawVectors(ctx);

    // --- ヒートマップ ---
    if (['detection', 'engagement', 'kill'].includes(overlay) && heatData) {
      drawHeat(ctx, heatData[overlay === 'kill' ? 'kill' : overlay === 'engagement' ? 'engage' : 'detect']);
    }

    // --- グリッド目盛（1km ごと）---
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,0.07)';
    ctx.lineWidth = 1;
    const kmPx = TEX / (raw.sizeKm ?? 12);
    for (let k = 1; k < (raw.sizeKm ?? 12); k++) {
      ctx.beginPath();
      ctx.moveTo(k * kmPx, 0);
      ctx.lineTo(k * kmPx, TEX);
      ctx.moveTo(0, k * kmPx);
      ctx.lineTo(TEX, k * kmPx);
      ctx.stroke();
    }
    ctx.restore();

    texture.needsUpdate = true;
  }

  /** セルごとの基本色（オーバーレイモードに依存） */
  function surfaceColor(i, elevNorm) {
    if (overlay === 'concealment') {
      const c = T.concealment[i];
      return ramp(c, [
        [0.0, [46, 58, 72]],
        [0.3, [58, 92, 96]],
        [0.6, [66, 140, 96]],
        [1.0, [120, 214, 138]],
      ]);
    }
    if (overlay === 'trafficability' && trafficFn) {
      const kmh = trafficFn(i);
      if (kmh <= 0.05) return [26, 30, 40];
      const t = Math.min(1, kmh / 30);
      return ramp(t, [
        [0.0, [128, 34, 44]],
        [0.25, [176, 96, 40]],
        [0.5, [186, 168, 62]],
        [0.75, [96, 168, 96]],
        [1.0, [74, 200, 168]],
      ]);
    }

    // 既定: 土地被覆 + 標高段彩
    if (T.water[i] >= 2) return [38, 74, 116];
    if (T.urban[i]) return [126, 122, 118];
    if (T.forest[i]) return [46, 88, 54];
    // 標高段彩（低=緑がかった土色、高=明るい黄土）
    return ramp(elevNorm, [
      [0.0, [78, 96, 72]],
      [0.35, [104, 114, 78]],
      [0.65, [140, 134, 96]],
      [1.0, [186, 176, 142]],
    ]);
  }

  function drawVectors(ctx) {
    if (!raw.vectors) return;
    const toPx = ([lon, lat]) => [
      ((lon - raw.bbox.west) / (raw.bbox.east - raw.bbox.west)) * TEX,
      TEX - ((lat - raw.bbox.south) / (raw.bbox.north - raw.bbox.south)) * TEX,
    ];
    const stroke = (list, style, width) => {
      ctx.strokeStyle = style;
      ctx.lineWidth = width;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      for (const item of list) {
        const p = item.p ?? item;
        if (!p || p.length < 2) continue;
        ctx.beginPath();
        const [x0, y0] = toPx(p[0]);
        ctx.moveTo(x0, y0);
        for (let k = 1; k < p.length; k++) {
          const [x, y] = toPx(p[k]);
          ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
    };

    ctx.save();
    ctx.globalAlpha = overlay === 'landcover' ? 0.95 : 0.5;
    stroke(raw.vectors.rivers ?? [], 'rgba(96,164,220,0.85)', 2.2);
    for (const w of raw.vectors.water ?? []) {
      const p = w.p;
      if (!p || p.length < 3) continue;
      ctx.fillStyle = 'rgba(52,96,144,0.75)';
      ctx.beginPath();
      const [x0, y0] = toPx(p[0]);
      ctx.moveTo(x0, y0);
      for (let k = 1; k < p.length; k++) {
        const [x, y] = toPx(p[k]);
        ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.fill();
    }
    stroke((raw.vectors.roads ?? []).filter((r) => r.r <= 1), 'rgba(212,198,168,0.42)', 1.1);
    stroke((raw.vectors.roads ?? []).filter((r) => r.r === 2), 'rgba(232,214,170,0.72)', 1.8);
    stroke((raw.vectors.roads ?? []).filter((r) => r.r >= 3), 'rgba(248,228,176,0.92)', 2.8);
    ctx.restore();
  }

  function drawHeat(ctx, arr) {
    if (!arr) return;
    const n = T.n;
    // 平滑化してから描く（セル単位のノイズを落とす）
    const sm = new Float32Array(n * n);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        let s = 0;
        let c = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            const yy = y + dy;
            if (xx < 0 || yy < 0 || xx >= n || yy >= n) continue;
            s += arr[yy * n + xx];
            c++;
          }
        }
        sm[y * n + x] = s / c;
      }
    }
    let max = 0;
    for (let i = 0; i < sm.length; i++) max = Math.max(max, sm[i]);
    if (max <= 0) return;

    const px = TEX / n;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const v = sm[y * n + x] / max;
        if (v < 0.035) continue;
        const [r, g, b] = ramp(v, [
          [0.0, [40, 10, 80]],
          [0.35, [150, 30, 90]],
          [0.65, [230, 100, 40]],
          [1.0, [255, 235, 140]],
        ]);
        ctx.fillStyle = `rgba(${r|0},${g|0},${b|0},${(0.20 + 0.75 * v).toFixed(3)})`;
        ctx.fillRect(x * px - px * 0.5, TEX - (y + 1) * px - px * 0.5, px * 2, px * 2);
      }
    }
    ctx.restore();
  }

  /* ---------------------------------------------------------------- */
  /* 公開 API                                                          */
  /* ---------------------------------------------------------------- */

  function setTheater(rawData, terrain) {
    raw = rawData;
    T = terrain;

    if (terrainMesh) {
      terrainMesh.geometry.dispose();
      terrainMesh.material.dispose();
      scene.remove(terrainMesh);
    }
    texCanvas = document.createElement('canvas');
    texCanvas.width = TEX;
    texCanvas.height = TEX;
    texCtx = texCanvas.getContext('2d', { willReadFrequently: true });
    texture = new THREE.CanvasTexture(texCanvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = renderer.capabilities.getMaxAnisotropy();

    const n = T.n;
    const geo = new THREE.PlaneGeometry(PLANE_UNITS, PLANE_UNITS, n - 1, n - 1);
    geo.rotateX(-Math.PI / 2);
    const pos = geo.attributes.position;
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        // PlaneGeometry の頂点は上から下（+Z→−Z）の順に並ぶため Y 軸を反転して対応させる
        const vi = j * n + i;
        const gi = (n - 1 - j) * n + i;
        pos.setY(vi, (T.elev[gi] * exaggeration) / 100);
      }
    }
    geo.computeVertexNormals();

    const mat = new THREE.MeshStandardMaterial({
      map: texture,
      roughness: 0.95,
      metalness: 0.0,
      flatShading: false,
    });
    terrainMesh = new THREE.Mesh(geo, mat);
    scene.add(terrainMesh);

    paintTexture();
    clearOverlayObjects();
    buildMarkers();
  }

  function clearOverlayObjects() {
    for (const c of [...groupOverlay.children]) {
      groupOverlay.remove(c);
      c.geometry?.dispose?.();
      c.material?.dispose?.();
    }
  }

  function buildMarkers() {
    for (const c of [...markers.children]) {
      markers.remove(c);
      c.geometry?.dispose?.();
      c.material?.dispose?.();
    }
    if (!raw?.analysisPoints) return;
    const defs = [
      { p: raw.analysisPoints.armorStart, color: 0xffb454, shape: 'cone', label: '機甲進出点' },
      { p: raw.analysisPoints.objective, color: 0xff5470, shape: 'octa', label: '地形目標' },
      { p: raw.analysisPoints.uasLaunch, color: 0x54d6ff, shape: 'icosa', label: '無人機拠点' },
    ];
    for (const d of defs) {
      const { gx, gy } = lonLatToGridF(d.p.lon, d.p.lat);
      const base = gridToWorld(gx, gy, elevAt(gx, gy));
      const geo =
        d.shape === 'cone' ? new THREE.ConeGeometry(1.5, 4, 4)
        : d.shape === 'octa' ? new THREE.OctahedronGeometry(1.9)
        : new THREE.IcosahedronGeometry(1.7);
      const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: d.color, emissive: d.color, emissiveIntensity: 0.55, roughness: 0.4 }));
      m.position.copy(base);
      m.position.y += 3.2;
      m.userData.label = d.label;
      markers.add(m);

      // 地表への引き出し線
      const lineGeo = new THREE.BufferGeometry().setFromPoints([base, new THREE.Vector3(base.x, base.y + 3.2, base.z)]);
      markers.add(new THREE.Line(lineGeo, new THREE.LineBasicMaterial({ color: d.color, transparent: true, opacity: 0.6 })));
    }
  }

  /** 経路を 3D ポリラインで描く */
  function setRoutes(routes) {
    clearOverlayObjects();
    if (!routes) return;
    const defs = [
      { key: 'road', color: 0xffc76b, opacity: 0.95, lift: 1.4 },
      { key: 'cross', color: 0x9b8cff, opacity: 0.7, lift: 1.0 },
    ];
    for (const d of defs) {
      const r = routes[d.key];
      if (!r) continue;
      const pts = r.path.map((i) => idxToWorld(i, d.lift));
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      const line = new THREE.Line(geo, new THREE.LineBasicMaterial({ color: d.color, transparent: true, opacity: d.opacity }));
      line.userData.routeKey = d.key;
      groupOverlay.add(line);
    }
  }

  /** 再生位置（0..1）に部隊マーカーを置く */
  let columnMesh = null;
  function setPlayback(routes, routeKey, progress, alive, total) {
    if (!routes) return;
    const r = routes[routeKey] ?? routes.road;
    if (!r) return;
    if (!columnMesh) {
      columnMesh = new THREE.Mesh(
        new THREE.CylinderGeometry(1.1, 1.6, 2.4, 6),
        new THREE.MeshStandardMaterial({ color: 0xffd28a, emissive: 0xff8a3c, emissiveIntensity: 0.8, roughness: 0.35 })
      );
      scene.add(columnMesh);
    }
    const k = Math.max(0, Math.min(r.path.length - 1, Math.round(progress * (r.path.length - 1))));
    columnMesh.position.copy(idxToWorld(r.path[k], 2.0));
    const ratio = total ? alive / total : 1;
    columnMesh.scale.setScalar(0.55 + 0.75 * ratio);
    columnMesh.material.color.setHSL(0.09 * ratio, 0.85, 0.35 + 0.25 * ratio);
    columnMesh.visible = true;
  }
  function hidePlayback() {
    if (columnMesh) columnMesh.visible = false;
  }

  function setOverlay(mode) {
    overlay = mode;
    paintTexture();
  }
  function setHeat(heat) {
    heatData = heat;
    if (['detection', 'engagement', 'kill'].includes(overlay)) paintTexture();
  }
  function setTrafficFn(fn) {
    trafficFn = fn;
    if (overlay === 'trafficability') paintTexture();
  }
  function setExaggeration(v) {
    exaggeration = v;
    if (T) setTheater(raw, T);
  }

  function resize() {
    const w = canvas.clientWidth || 800;
    const h = canvas.clientHeight || 600;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }

  let raf = 0;
  function loop() {
    raf = requestAnimationFrame(loop);
    controls.update();
    const t = performance.now() * 0.001;
    for (const m of markers.children) if (m.isMesh) m.rotation.y = t * 0.6;
    renderer.render(scene, camera);
  }
  loop();

  const ro = new ResizeObserver(resize);
  ro.observe(canvas);
  resize();

  return {
    setTheater, setRoutes, setOverlay, setHeat, setTrafficFn, setExaggeration,
    setPlayback, hidePlayback, resize,
    /**
     * 現在の視点を画像データ URL として返す。
     * 明示的に 1 フレーム描画してから読み出すので、タブが非表示で
     * requestAnimationFrame が止まっている状況でも正しい絵が得られる。
     */
    captureDataUrl(maxWidth = 1600, type = 'image/png', quality = 0.92) {
      renderer.render(scene, camera);
      const w = canvas.width;
      const h = canvas.height;
      if (w <= maxWidth) return canvas.toDataURL(type, quality);
      const scale = maxWidth / w;
      const off = document.createElement('canvas');
      off.width = Math.round(w * scale);
      off.height = Math.round(h * scale);
      off.getContext('2d').drawImage(canvas, 0, 0, off.width, off.height);
      return off.toDataURL(type, quality);
    },
    get overlay() { return overlay; },
    get exaggeration() { return exaggeration; },
    resetView() {
      camera.position.set(0, 95, 118);
      controls.target.set(0, 0, 0);
      controls.update();
    },
    topView() {
      camera.position.set(0, 160, 0.1);
      controls.target.set(0, 0, 0);
      controls.update();
    },
    dispose() {
      cancelAnimationFrame(raf);
      ro.disconnect();
      controls.dispose();
      renderer.dispose();
    },
  };
}

/* ------------------------------------------------------------------ */

function ramp(t, stops) {
  const v = Math.max(0, Math.min(1, t));
  for (let i = 0; i < stops.length - 1; i++) {
    const [a, ca] = stops[i];
    const [b, cb] = stops[i + 1];
    if (v >= a && v <= b) {
      const f = b === a ? 0 : (v - a) / (b - a);
      return [ca[0] + (cb[0] - ca[0]) * f, ca[1] + (cb[1] - ca[1]) * f, ca[2] + (cb[2] - ca[2]) * f];
    }
  }
  return stops.at(-1)[1];
}

const clamp255 = (v) => Math.max(0, Math.min(255, Math.round(v)));
