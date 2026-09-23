import { useEffect, useRef } from 'react';
import * as THREE from 'three';

/**
 * Two writers, one document.
 *
 * This is a literal render of what the project does. A tilted 3D page hangs in the
 * scene; two coloured cursors run across it, and each character they type takes the
 * colour of whoever typed it. That is what a CRDT-backed collaborative editor is —
 * every character keeps its author's identity, and merging is what the identities are
 * for.
 *
 * The text on the page is a real string, extended a character at a time on every
 * frame. Two virtual writers — A (violet) and B (cyan) — take turns, each at their
 * own cursor position, with the occasional deletion so it does not look like a
 * printer. When the page fills, the canvas is cleared and the cycle starts again.
 *
 * Three.js is loaded through `React.lazy` at the call site, so the editor bundle does
 * not pay ~150 KB for a page that only appears when the user is signed out.
 */
export function Scene(): React.ReactElement {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;

    const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const width = (): number => Math.max(1, container.clientWidth);
    const height = (): number => Math.max(1, container.clientHeight);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(50, width() / height(), 0.1, 100);
    camera.position.set(0, 0.7, 9);
    camera.lookAt(0, 0, 0);

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
    renderer.setSize(width(), height(), false);
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    renderer.domElement.style.display = 'block';
    container.appendChild(renderer.domElement);

    // ---------- the "document": a canvas rendered onto a plane ----------

    const CANVAS_W = 720;
    const CANVAS_H = 960;
    const canvas = document.createElement('canvas');
    canvas.width = CANVAS_W;
    canvas.height = CANVAS_H;
    const ctx = canvas.getContext('2d');
    if (ctx === null) return;

    // Fonts and layout. Sized so a portrait 720×960 page fits ~20 columns and 12 rows
    // — the same shape a printed document has, and the same shape a phone-width
    // editor pane has.
    const FONT_SIZE = 34;
    const LINE_HEIGHT = 48;
    const MARGIN_X = 72;
    const MARGIN_Y = 100;
    const CHAR_WIDTH = 20;
    const COLS = Math.floor((CANVAS_W - MARGIN_X * 2) / CHAR_WIDTH);
    const ROWS = Math.floor((CANVAS_H - MARGIN_Y * 2) / LINE_HEIGHT);

    ctx.font = `500 ${String(FONT_SIZE)}px 'JetBrains Mono', ui-monospace, monospace`;
    ctx.textBaseline = 'top';

    // Two writers producing a single document. The strings they contribute:
    const scriptA = 'Two writers, one document. // A writes this line character by character. ';
    const scriptB = "// B types at the same time. Every char keeps its author's identity. ";
    const COLOR_PAGE_BG = '#0d0e15';
    const COLOR_TEXT_MUTED = '#6d7186';
    const COLOR_A = '#b0b6ff'; // violet
    const COLOR_B = '#7feaff'; // cyan
    const COLOR_CURSOR_A = '#d0d4ff';
    const COLOR_CURSOR_B = '#b8f4ff';

    interface Writer {
      readonly script: string;
      readonly color: string;
      readonly cursorColor: string;
      cursor: number; // insertion index into the shared buffer
      scriptIndex: number; // where in `script` we are
    }

    // The shared buffer both writers contribute to. Each cell records (char, colour).
    interface Cell {
      readonly ch: string;
      readonly color: string;
    }
    let buffer: Cell[] = [];

    // A and B start on different lines, so they visibly type into different regions
    // before the document fills. A at the top, B a few lines down.
    const writers: Writer[] = [
      { script: scriptA, color: COLOR_A, cursorColor: COLOR_CURSOR_A, cursor: 0, scriptIndex: 0 },
      {
        script: scriptB,
        color: COLOR_B,
        cursorColor: COLOR_CURSOR_B,
        cursor: COLS * 4,
        scriptIndex: 0,
      },
    ];

    function padCells(target: number): void {
      while (buffer.length < target) buffer.push({ ch: ' ', color: COLOR_TEXT_MUTED });
    }

    function drawFrame(cursorBlinkOn: boolean): void {
      ctx!.fillStyle = COLOR_PAGE_BG;
      ctx!.fillRect(0, 0, CANVAS_W, CANVAS_H);

      // Subtle line-number gutter
      ctx!.fillStyle = '#1a1b25';
      ctx!.fillRect(0, 0, MARGIN_X - 16, CANVAS_H);
      ctx!.fillStyle = '#40424f';
      ctx!.font = `400 ${String(FONT_SIZE - 8)}px 'JetBrains Mono', monospace`;
      for (let row = 0; row < ROWS; row += 1) {
        ctx!.fillText(String(row + 1).padStart(2, ' '), 16, MARGIN_Y + row * LINE_HEIGHT + 4);
      }
      ctx!.font = `500 ${String(FONT_SIZE)}px 'JetBrains Mono', monospace`;

      // Draw the buffer
      for (let i = 0; i < buffer.length; i += 1) {
        const row = Math.floor(i / COLS);
        const col = i % COLS;
        if (row >= ROWS) break;
        const cell = buffer[i]!;
        if (cell.ch !== ' ') {
          ctx!.fillStyle = cell.color;
          ctx!.fillText(cell.ch, MARGIN_X + col * CHAR_WIDTH, MARGIN_Y + row * LINE_HEIGHT);
        }
      }

      // Draw both cursors
      if (cursorBlinkOn) {
        for (const w of writers) {
          const row = Math.floor(w.cursor / COLS);
          const col = w.cursor % COLS;
          if (row >= ROWS) continue;
          ctx!.fillStyle = w.cursorColor;
          ctx!.fillRect(
            MARGIN_X + col * CHAR_WIDTH,
            MARGIN_Y + row * LINE_HEIGHT + 2,
            2,
            FONT_SIZE + 4,
          );
        }
      }

      // Author chips at the top-right of the page, so the metaphor is legible
      const chipY = 24;
      const chipH = 26;
      const drawChip = (label: string, color: string, x: number): void => {
        ctx!.fillStyle = '#1c1d28';
        ctx!.strokeStyle = color;
        ctx!.lineWidth = 1.4;
        ctx!.beginPath();
        (
          ctx as CanvasRenderingContext2D & {
            roundRect?: (x: number, y: number, w: number, h: number, r: number) => void;
          }
        ).roundRect?.(x, chipY, 118, chipH, 13);
        ctx!.fill();
        ctx!.stroke();
        ctx!.fillStyle = color;
        ctx!.beginPath();
        ctx!.arc(x + 14, chipY + chipH / 2, 4, 0, Math.PI * 2);
        ctx!.fill();
        ctx!.font = `500 14px 'Inter', sans-serif`;
        ctx!.fillStyle = '#d8dae8';
        ctx!.fillText(label, x + 26, chipY + 6);
      };
      drawChip('Writer A', COLOR_A, CANVAS_W - 264);
      drawChip('Writer B', COLOR_B, CANVAS_W - 132);
    }

    // ---------- the 3D plane the canvas is drawn onto ----------

    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 4;
    texture.needsUpdate = true;

    // Aspect-preserving plane sized to fit a portrait viewport comfortably.
    const planeH = 3.8;
    const planeW = planeH * (CANVAS_W / CANVAS_H);
    const planeGeom = new THREE.PlaneGeometry(planeW, planeH, 1, 1);
    const planeMat = new THREE.MeshBasicMaterial({ map: texture, transparent: false });
    const plane = new THREE.Mesh(planeGeom, planeMat);
    plane.rotation.x = -0.12;
    plane.rotation.y = 0.08;
    scene.add(plane);

    // A soft glow beneath the page, so it feels like it is sitting in space rather
    // than hovering flat.
    const glowGeom = new THREE.PlaneGeometry(planeW * 1.6, planeH * 1.6);
    const glowMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      uniforms: {
        uColor: { value: new THREE.Color('#7c85ff') },
      },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform vec3 uColor;
        varying vec2 vUv;
        void main() {
          float d = distance(vUv, vec2(0.5));
          float a = smoothstep(0.55, 0.15, d) * 0.35;
          gl_FragColor = vec4(uColor, a);
        }
      `,
    });
    const glow = new THREE.Mesh(glowGeom, glowMat);
    glow.position.z = -0.2;
    glow.rotation.x = plane.rotation.x;
    glow.rotation.y = plane.rotation.y;
    scene.add(glow);

    // ---------- animation ----------

    // A "typing" step: whichever writer's turn it is places their next scripted
    // character at their cursor, advances the cursor, and — every so often — deletes
    // the character behind them, so the demo has real edits in it and not just
    // append.
    let turn = 0;
    function typeStep(): void {
      const w = writers[turn % 2]!;
      turn += 1;

      // Occasional delete behind the cursor, if there is a same-colour char there.
      const doDelete = Math.random() < 0.06 && w.cursor > 0;
      if (doDelete) {
        const back = w.cursor - 1;
        if (back < buffer.length && buffer[back]?.color === w.color) {
          buffer.splice(back, 1);
          w.cursor -= 1;
          // Keep the other writer's cursor consistent if they were ahead of us.
          const other = writers[(turn + 1) % 2]!;
          if (other.cursor > back) other.cursor -= 1;
          return;
        }
      }

      const ch = w.script[w.scriptIndex % w.script.length]!;
      w.scriptIndex += 1;
      padCells(w.cursor);
      const cell: Cell = { ch, color: w.color };
      if (w.cursor >= buffer.length) {
        buffer.push(cell);
      } else {
        buffer.splice(w.cursor, 0, cell);
        // The other writer's cursor slides one to the right if we inserted before it.
        const other = writers[(turn + 1) % 2]!;
        if (other.cursor >= w.cursor) other.cursor += 1;
      }
      w.cursor += 1;
    }

    // When the buffer approaches the page's capacity, wipe it out with a short pause
    // and start again, so the demo loops indefinitely.
    function maybeReset(): void {
      if (buffer.length >= ROWS * COLS - COLS) {
        buffer = [];
        writers[0]!.cursor = 0;
        writers[0]!.scriptIndex = 0;
        writers[1]!.cursor = COLS * 4;
        writers[1]!.scriptIndex = 0;
      }
    }

    // Pre-fill a plausible in-progress document so the viewer sees content on the
    // first paint instead of a blank page filling in from empty.
    for (let i = 0; i < 90; i += 1) {
      typeStep();
      maybeReset();
    }

    let running = true;
    let raf = 0;
    let last = performance.now();
    let sinceType = 0;
    let blinkPhase = 0;
    const TYPE_INTERVAL_MS = prefersReducedMotion ? 0 : 70;

    function tick(now: number): void {
      if (!running) return;
      const dt = now - last;
      last = now;
      sinceType += dt;
      blinkPhase += dt;

      if (!prefersReducedMotion) {
        while (sinceType >= TYPE_INTERVAL_MS) {
          typeStep();
          maybeReset();
          sinceType -= TYPE_INTERVAL_MS;
        }
      }

      const cursorBlinkOn = Math.floor(blinkPhase / 500) % 2 === 0;
      drawFrame(cursorBlinkOn);
      texture.needsUpdate = true;

      // Very gentle camera drift, so the page reads as 3D without spinning.
      const t = now * 0.00015;
      plane.rotation.y = 0.08 + Math.sin(t) * 0.035;
      plane.rotation.x = -0.12 + Math.cos(t * 0.7) * 0.02;
      glow.rotation.y = plane.rotation.y;
      glow.rotation.x = plane.rotation.x;

      renderer.render(scene, camera);
      raf = requestAnimationFrame(tick);
    }

    if (prefersReducedMotion) {
      // Populate a static snapshot: run typeStep enough times to look filled.
      for (let i = 0; i < 220; i += 1) {
        typeStep();
        maybeReset();
      }
      drawFrame(true);
      texture.needsUpdate = true;
      renderer.render(scene, camera);
    } else {
      raf = requestAnimationFrame(tick);
    }

    const onResize = (): void => {
      renderer.setSize(width(), height(), false);
      camera.aspect = width() / height();
      camera.updateProjectionMatrix();
    };
    const resizeObserver = new ResizeObserver(onResize);
    resizeObserver.observe(container);

    const onVisibility = (): void => {
      if (document.hidden) {
        running = false;
        cancelAnimationFrame(raf);
      } else if (!prefersReducedMotion) {
        running = true;
        last = performance.now();
        raf = requestAnimationFrame(tick);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      running = false;
      cancelAnimationFrame(raf);
      document.removeEventListener('visibilitychange', onVisibility);
      resizeObserver.disconnect();
      container.removeChild(renderer.domElement);
      texture.dispose();
      planeGeom.dispose();
      planeMat.dispose();
      glowGeom.dispose();
      glowMat.dispose();
      renderer.dispose();
    };
  }, []);

  return <div ref={containerRef} className="landing-scene" aria-hidden="true" />;
}

export default Scene;
