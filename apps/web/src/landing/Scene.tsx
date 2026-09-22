import { useEffect, useRef } from 'react';
import * as THREE from 'three';

/**
 * A slowly rotating network of glowing nodes and edges.
 *
 * Not decorative for its own sake: it is the shape of what the project is. Every
 * character in a Tandem document is a node; every character's `origin` is an edge.
 * The picture is deliberately looser than a real replica — the point is the metaphor,
 * not a data view — but the palette (violet nodes, cyan edges) is the palette used
 * everywhere else in the landing, so the scene reads as part of the page rather than
 * as a widget dropped on top of it.
 *
 * Three.js is loaded through `React.lazy` at the call site, so the editor bundle does
 * not pay ~150 KB for something only the landing ever renders.
 */
export function Scene(): React.ReactElement {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;

    const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const width = () => Math.max(1, container.clientWidth);
    const height = () => Math.max(1, container.clientHeight);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(45, width() / height(), 0.1, 100);
    camera.position.set(0, 0, 8.5);

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
    renderer.setSize(width(), height(), false);
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    renderer.domElement.style.display = 'block';
    container.appendChild(renderer.domElement);

    // Distribute nodes on a Fibonacci sphere with a small jitter, so the layout looks
    // structured but not perfectly regular.
    const NODES = 72;
    const positions: THREE.Vector3[] = [];
    const goldenAngle = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < NODES; i += 1) {
      const y = 1 - (i / (NODES - 1)) * 2;
      const r = Math.sqrt(1 - y * y);
      const theta = goldenAngle * i;
      const jitter = 0.15;
      const x = Math.cos(theta) * r + (Math.random() - 0.5) * jitter;
      const z = Math.sin(theta) * r + (Math.random() - 0.5) * jitter;
      const radius = 3;
      positions.push(new THREE.Vector3(x * radius, y * radius, z * radius));
    }

    // Points — nodes.
    const pointsGeom = new THREE.BufferGeometry();
    const pointArr = new Float32Array(NODES * 3);
    positions.forEach((p, i) => {
      pointArr[i * 3] = p.x;
      pointArr[i * 3 + 1] = p.y;
      pointArr[i * 3 + 2] = p.z;
    });
    pointsGeom.setAttribute('position', new THREE.BufferAttribute(pointArr, 3));
    const pointsMat = new THREE.PointsMaterial({
      color: 0x9aa0ff,
      size: 0.14,
      transparent: true,
      opacity: 0.95,
      blending: THREE.AdditiveBlending,
      sizeAttenuation: true,
      depthWrite: false,
    });
    const pointsObj = new THREE.Points(pointsGeom, pointsMat);

    // Edges — connect nodes closer than a threshold.
    const edgeVerts: number[] = [];
    const edgeAlphas: number[] = [];
    const THRESHOLD = 1.7;
    for (let i = 0; i < NODES; i += 1) {
      for (let j = i + 1; j < NODES; j += 1) {
        const a = positions[i]!;
        const b = positions[j]!;
        const d = a.distanceTo(b);
        if (d < THRESHOLD) {
          const alpha = 1 - d / THRESHOLD; // closer pairs are brighter
          edgeVerts.push(a.x, a.y, a.z, b.x, b.y, b.z);
          edgeAlphas.push(alpha, alpha);
        }
      }
    }
    const edgeGeom = new THREE.BufferGeometry();
    edgeGeom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(edgeVerts), 3));
    edgeGeom.setAttribute('alpha', new THREE.BufferAttribute(new Float32Array(edgeAlphas), 1));

    // A tiny custom material so each edge can carry its own alpha — LineBasicMaterial
    // gives one opacity for the whole line list, which reads as fog instead of
    // structure.
    const edgeMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uColor: { value: new THREE.Color(0x6ee7ff) },
      },
      vertexShader: `
        attribute float alpha;
        varying float vAlpha;
        void main() {
          vAlpha = alpha;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform vec3 uColor;
        varying float vAlpha;
        void main() {
          gl_FragColor = vec4(uColor, vAlpha * 0.45);
        }
      `,
    });
    const edgesObj = new THREE.LineSegments(edgeGeom, edgeMat);

    const group = new THREE.Group();
    group.add(pointsObj);
    group.add(edgesObj);
    scene.add(group);

    let running = true;
    let raf = 0;
    const start = performance.now();
    const tick = (now: number): void => {
      if (!running) return;
      const elapsed = now - start;
      const speed = prefersReducedMotion ? 0 : 0.00012;
      group.rotation.y = elapsed * speed;
      group.rotation.x = Math.sin(elapsed * 0.00006) * 0.25;
      renderer.render(scene, camera);
      raf = requestAnimationFrame(tick);
    };
    // Render once for reduced-motion users so the picture is still there.
    if (prefersReducedMotion) {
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

    // Pause when the tab is hidden — the GPU cost is small but not zero, and pausing
    // is what respectful backgrounds do.
    const onVisibility = (): void => {
      if (document.hidden) {
        running = false;
        cancelAnimationFrame(raf);
      } else if (!prefersReducedMotion) {
        running = true;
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
      pointsGeom.dispose();
      pointsMat.dispose();
      edgeGeom.dispose();
      edgeMat.dispose();
      renderer.dispose();
    };
  }, []);

  return <div ref={containerRef} className="landing-scene" aria-hidden="true" />;
}

export default Scene;
