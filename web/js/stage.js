// A small 3D dock. The lid lifts on load to show the board; each chip glows by
// state. It is decoration over the real controls: app.js floats the chip buttons
// on top, so everything works with the canvas removed or WebGL missing.
import * as THREE from './vendor/three.module.js';

const COLOR = { ok: 0x4cd07d, newer: 0x4cd07d, old: 0xffc24b, written: 0xffc24b, error: 0xff5a4a, busy: 0xffffff, unknown: 0x7d8a84, offsite: 0x6f7aa8, later: 0x7d8a84, idle: 0x2a332f };

// Chip layout on the board: [id, x, depth-z, width, depth-size]
const CHIPS = [
  ['ccg4', -7.35, -1.8, 4.5, 2.9], ['hx3t1', -2.25, -1.8, 4.5, 2.9], ['hx3t2', 2.85, -1.8, 4.5, 2.9],
  ['bridge', -7.35, 1.75, 4.5, 2.9], ['audio', -2.25, 1.75, 4.5, 2.9], ['dphub', 2.85, 1.75, 4.5, 2.9],
];

export class Stage {
  chips = {};
  constructor(canvas, reducedMotion) {
    this.reduced = reducedMotion;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    this.renderer.shadowMap.enabled = true; this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(30, 1, 0.1, 100);
    this.build();
    this.lidOpen = reducedMotion ? 1 : 0;
    this.t0 = performance.now();
    addEventListener('resize', () => this.resize());
  }

  light(x, y, z, i, cast) { const l = new THREE.DirectionalLight(0xffffff, i); l.position.set(x, y, z); l.castShadow = cast; if (cast) { l.shadow.mapSize.set(1024, 1024); const c = l.shadow.camera; c.left = c.bottom = -14; c.right = c.top = 14; c.far = 40; } this.scene.add(l); }

  build() {
    this.scene.add(new THREE.HemisphereLight(0xeaf2f4, 0x2a3330, 2.1));
    this.light(-7, 17, 11, 2.1, true); this.light(9, 9, 5, 0.7, false); this.light(2, 8, -9, 0.5, false);
    const body = new THREE.Mesh(this.rounded(17.6, 2.8, 9.2, 0.7),
      new THREE.MeshStandardMaterial({ color: 0x2b333a, roughness: 0.5, metalness: 0.35 }));
    body.position.y = -2.8; body.castShadow = body.receiveShadow = true; this.scene.add(body);
    // front ports, purely decorative
    const ports = new THREE.Group(); ports.position.set(0, -1.4, 4.63); // front face
    const row = [[0x7fa8c8, 2.1], [0x7fa8c8, 1.1], [0x7fa8c8, 1.1], [0xd8d8d8, 0.8], [0xe0b060, 0.9], [0x7fc8a0, 1.4]];
    let px = -6.4;
    for (const [c, w] of row) { const p = new THREE.Mesh(new THREE.BoxGeometry(w, 0.7, 0.2), new THREE.MeshStandardMaterial({ color: c, roughness: 0.4, metalness: 0.5, emissive: c, emissiveIntensity: 0.12 })); p.position.set(px + w / 2, 0.1, 0); ports.add(p); px += w + 0.5; }
    this.scene.add(ports);
    // board
    const board = new THREE.Mesh(new THREE.BoxGeometry(15.8, 0.25, 7.4), new THREE.MeshStandardMaterial({ color: 0x17a273, roughness: 0.55, metalness: 0.15, emissive: 0x0a4a34, emissiveIntensity: 0.35 }));
    board.position.y = 0.1; board.receiveShadow = true; this.scene.add(board);
    for (const [id, x, z, w, d] of CHIPS) {
      const g = new THREE.Group(); g.position.set(x + w / 2, 0.24, z);
      const base = new THREE.Mesh(new THREE.BoxGeometry(w, 0.7, d), new THREE.MeshStandardMaterial({ color: 0x0f1316, roughness: 0.45, metalness: 0.3 }));
      base.castShadow = true; g.add(base);
      const mat = new THREE.MeshStandardMaterial({ color: 0x1a1f22, roughness: 0.35, emissive: COLOR.idle, emissiveIntensity: 0.9 });
      const lid = new THREE.Mesh(new THREE.BoxGeometry(w - 0.5, 0.12, d - 0.5), mat); lid.position.y = 0.42; g.add(lid);
      const led = new THREE.Mesh(new THREE.SphereGeometry(0.16, 16, 16), new THREE.MeshStandardMaterial({ color: COLOR.idle, emissive: COLOR.idle, emissiveIntensity: 2 }));
      led.position.set(w / 2 - 0.4, 0.46, d / 2 - 0.4); g.add(led);
      this.scene.add(g); this.chips[id] = { g, mat, led, anchor: new THREE.Vector3() };
    }
    // lid
    this.lid = new THREE.Group();
    const shell = new THREE.Mesh(this.rounded(17.6, 0.5, 9.2, 0.7), new THREE.MeshStandardMaterial({ color: 0x262d32, roughness: 0.5, metalness: 0.7 }));
    shell.position.set(0, 0, 4.6); shell.castShadow = true; this.lid.add(shell);
    this.lid.position.set(0, 0.1, -4.6); this.scene.add(this.lid);
  }

  rounded(w, h, d, r) { const s = new THREE.Shape(); const x = w / 2, z = d / 2; s.absarc(-x + r, -z + r, r, Math.PI, 1.5 * Math.PI); s.absarc(x - r, -z + r, r, 1.5 * Math.PI, 2 * Math.PI); s.absarc(x - r, z - r, r, 0, 0.5 * Math.PI); s.absarc(-x + r, z - r, r, 0.5 * Math.PI, Math.PI); const g = new THREE.ExtrudeGeometry(s, { depth: h, bevelEnabled: true, bevelThickness: 0.12, bevelSize: 0.12, bevelSegments: 2 }); g.rotateX(-Math.PI / 2); g.translate(0, 0, 0); return g; }

  setState(id, state) {
    const c = this.chips[id]; if (!c) return;
    const col = new THREE.Color(COLOR[state] ?? COLOR.idle);
    c.mat.emissive.copy(col); c.led.material.color.copy(col); c.led.material.emissive.copy(col);
    c.busy = state === 'busy'; this.calm = 0;
  }

  // CSS-pixel positions of each chip, for the HTML labels.
  labelPositions(rect) {
    const out = {}; const v = new THREE.Vector3();
    for (const id in this.chips) {
      const c = this.chips[id]; c.g.getWorldPosition(v); v.y += 0.45; v.project(this.camera);
      out[id] = { x: (v.x * 0.5 + 0.5) * rect.width, y: (-v.y * 0.5 + 0.5) * rect.height };
    }
    return out;
  }

  resize() {
    const c = this.renderer.domElement, w = c.clientWidth, h = c.clientHeight;
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2)); this.renderer.setSize(w, h, false);
    // Far enough away that the whole dock fits the width.
    const d = 2.2 + 9.2 / (Math.tan(Math.PI / 12) * (w / h));
    this.camera.position.set(0, 0.82 * d, 0.57 * d); this.camera.lookAt(0, 0, -0.9);
    this.camera.aspect = w / h; this.camera.updateProjectionMatrix(); this.camera.updateMatrixWorld(); this.calm = 0;
  }

  start(onFrame) { this.resize(); const loop = () => { if (this.moving()) { this.frame(); onFrame?.(); } this.raf = requestAnimationFrame(loop); }; loop(); }

  // Draws only while something changes, so that a long update does not heat the phone.
  moving() {
    if ((!this.reduced && this.lidOpen < 1) || Object.values(this.chips).some((c) => c.busy)) this.calm = 0;
    return this.calm++ < 60;
  }
  frame() {
    const t = (performance.now() - this.t0) / 1000;
    if (!this.reduced && this.lidOpen < 1) this.lidOpen = Math.min(1, this.lidOpen + 0.012);
    const e = this.ease(this.lidOpen);
    this.lid.rotation.x = -e * 1.9; this.lid.position.y = 0.1 + e * 0.5;
    for (const id in this.chips) { const c = this.chips[id]; if (c.busy) { const p = 1.4 + Math.sin(t * 6) * 1.1; c.mat.emissiveIntensity = p; c.led.material.emissiveIntensity = 1 + p; } else { c.mat.emissiveIntensity += (0.9 - c.mat.emissiveIntensity) * 0.2; c.led.material.emissiveIntensity += (2 - c.led.material.emissiveIntensity) * 0.2; } }
    this.renderer.render(this.scene, this.camera);
  }
  ease(x) { return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2; }
}
