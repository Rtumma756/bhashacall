"use client";

import { useMemo, useRef, type MutableRefObject } from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import * as THREE from "three";

/**
 * JusTalk V5 dual holograms (Dec 10, 2026) — the genuinely
 * rendered 3D figure. Procedural only (primitives + custom GLSL
 * shaders): a translucent humanoid bust / energy form on a
 * projector base ring, energy particles, a rotating scan ring.
 * No external model files, no paid assets. A pure render
 * consumer: it reads props (colour, speaking, motion prefs) and
 * never touches the engine, the network, or turn state.
 *
 * Performance: DPR capped (1.5 mobile / 2 desktop), modest
 * particle counts (~150 mobile / ~300 desktop), adaptive quality
 * (DPR then particle draw-range drop on sustained low fps),
 * render loop paused when the tab is hidden or the call screen
 * is inactive (frameloop="never" — the mount still paints one
 * static frame), and a fully static frame under
 * prefers-reduced-motion (no float, no parallax, no scan).
 */

export interface HoloPointer {
  x: number;
  y: number;
}

export interface HoloCanvasProps {
  color: string;
  speaking: boolean;
  reducedMotion: boolean;
  /** False when the tab is hidden or the call screen is inactive. */
  active: boolean;
  mobile: boolean;
  pointerRef: MutableRefObject<HoloPointer>;
}

const FIGURE_VERT = /* glsl */ `
  varying vec3 vNormal;
  varying vec3 vView;
  varying vec2 vUv;
  varying vec3 vPos;
  void main() {
    vNormal = normalize(normalMatrix * normal);
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vView = normalize(-mv.xyz);
    vUv = uv;
    vPos = position;
    gl_Position = projectionMatrix * mv;
  }
`;

const FIGURE_FRAG = /* glsl */ `
  uniform float uTime;
  uniform vec3 uColor;
  uniform float uIntensity;
  varying vec3 vNormal;
  varying vec3 vView;
  varying vec2 vUv;
  varying vec3 vPos;
  void main() {
    float fresnel = pow(1.0 - abs(dot(normalize(vNormal), normalize(vView))), 2.5);
    float scan = 0.72 + 0.28 * sin(vUv.y * 220.0 - uTime * 6.0);
    float fade = smoothstep(-0.6, 0.7, vPos.y);
    float flicker = 0.94 + 0.06 * sin(uTime * 13.0) * sin(uTime * 7.3);
    float alpha = (0.10 + fresnel * 0.85) * scan * fade * uIntensity * flicker;
    gl_FragColor = vec4(uColor, alpha);
  }
`;

const POINTS_VERT = /* glsl */ `
  uniform float uTime;
  uniform float uRise;
  uniform float uSize;
  varying float vAlpha;
  void main() {
    vec3 p = position;
    p.y = mod(p.y + uTime * uRise + 2.1, 2.1) - 0.55;
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_PointSize = uSize * (140.0 / -mv.z);
    vAlpha = 0.35 + 0.65 * abs(sin(uTime * 2.0 + position.x * 21.0 + position.y * 13.0));
    gl_Position = projectionMatrix * mv;
  }
`;

const POINTS_FRAG = /* glsl */ `
  uniform vec3 uColor;
  uniform float uIntensity;
  varying float vAlpha;
  void main() {
    float d = length(gl_PointCoord - vec2(0.5));
    if (d > 0.5) discard;
    float falloff = smoothstep(0.5, 0.05, d);
    gl_FragColor = vec4(uColor, falloff * vAlpha * 0.85 * uIntensity);
  }
`;

function HoloScene({ color, speaking, reducedMotion, mobile, pointerRef }: HoloCanvasProps) {
  const groupRef = useRef<THREE.Group>(null);
  const scanRingRef = useRef<THREE.Mesh>(null);
  const coreRef = useRef<THREE.Mesh>(null);
  const pointsRef = useRef<THREE.Points>(null);
  const { gl, camera } = useThree();
  const fpsEma = useRef(60);
  const frameCount = useRef(0);
  const dprReduced = useRef(false);
  const particlesHalved = useRef(false);
  const intensity = useRef(0.45);
  const rise = useRef(0.12);

  const particleCount = mobile ? 150 : 300;

  const figureMat = useMemo(
    () =>
      new THREE.ShaderMaterial({
        vertexShader: FIGURE_VERT,
        fragmentShader: FIGURE_FRAG,
        uniforms: {
          uTime: { value: 0 },
          uColor: { value: new THREE.Color(color) },
          uIntensity: { value: 0.45 },
        },
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
      }),
    [color],
  );

  const pointsGeo = useMemo(() => {
    const geo = new THREE.BufferGeometry();
    const pos = new Float32Array(particleCount * 3);
    for (let i = 0; i < particleCount; i++) {
      const r = 0.25 + Math.random() * 0.65;
      const a = Math.random() * Math.PI * 2;
      pos[i * 3] = Math.cos(a) * r;
      pos[i * 3 + 1] = -0.5 + Math.random() * 2.1;
      pos[i * 3 + 2] = Math.sin(a) * r;
    }
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    return geo;
  }, [particleCount]);

  const pointsMat = useMemo(
    () =>
      new THREE.ShaderMaterial({
        vertexShader: POINTS_VERT,
        fragmentShader: POINTS_FRAG,
        uniforms: {
          uTime: { value: 0 },
          uRise: { value: 0.12 },
          uSize: { value: mobile ? 1.6 : 2.0 },
          uColor: { value: new THREE.Color(color) },
          uIntensity: { value: 0.45 },
        },
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    [color, mobile],
  );

  const baseColor = useMemo(() => new THREE.Color(color), [color]);

  useFrame((state, delta) => {
    const t = state.clock.elapsedTime;
    // Adaptive quality: sustained low fps drops DPR first, then
    // halves the particle draw range. Never the other way — the
    // hologram must never cost the call its frame budget.
    fpsEma.current = fpsEma.current * 0.95 + (1 / Math.max(delta, 1e-3)) * 0.05;
    frameCount.current += 1;
    if (frameCount.current % 120 === 0 && fpsEma.current < 28) {
      if (!dprReduced.current) {
        gl.setPixelRatio(1);
        dprReduced.current = true;
      } else if (!particlesHalved.current && pointsRef.current) {
        pointsRef.current.geometry.setDrawRange(0, Math.floor(particleCount / 2));
        particlesHalved.current = true;
      }
    }
    // Speaking brightens the figure and lifts the particles;
    // idle dims to ~45%. Lerped, never a snap.
    const target = speaking ? 1 : 0.45;
    intensity.current += (target - intensity.current) * 0.06;
    const riseTarget = speaking ? 0.55 : 0.12;
    rise.current += (riseTarget - rise.current) * 0.04;
    figureMat.uniforms.uTime.value = t;
    figureMat.uniforms.uIntensity.value = intensity.current;
    pointsMat.uniforms.uTime.value = t;
    pointsMat.uniforms.uRise.value = rise.current;
    pointsMat.uniforms.uIntensity.value = intensity.current;
    if (reducedMotion) return;
    const g = groupRef.current;
    if (g) {
      // Idle breathing float (2.5–3 s ease); speaking lifts the
      // figure slightly.
      g.position.y = Math.sin(t * (Math.PI * 2) / 2.8) * 0.05 + (speaking ? 0.06 : 0);
      g.rotation.y = t * 0.12;
    }
    if (scanRingRef.current) {
      scanRingRef.current.rotation.z = t * 0.8;
      const s = speaking ? 1 + 0.08 * Math.sin(t * 3) : 1;
      scanRingRef.current.scale.set(s, s, s);
      scanRingRef.current.position.y = -0.4 + (Math.sin(t * 0.7) * 0.5 + 0.5) * 1.7;
    }
    if (coreRef.current) {
      const s = 1 + 0.15 * Math.sin(t * (speaking ? 5 : 2));
      coreRef.current.scale.set(s, s, s);
    }
    // Cursor-responsive parallax, lerped, capped at ±6°
    // (tan 6° × 3.6 distance ≈ 0.38 camera offset).
    const px = pointerRef.current.x;
    const py = pointerRef.current.y;
    camera.position.x += (px * 0.38 - camera.position.x) * 0.06;
    camera.position.y += (1.05 + py * 0.18 - camera.position.y) * 0.06;
    camera.lookAt(0, 0.45, 0);
  });

  return (
    <group ref={groupRef}>
      {/* Projector base: glowing disc + ring */}
      <mesh position={[0, -0.55, 0]} rotation={[-Math.PI / 2, 0, 0]}>
        <circleGeometry args={[0.8, 48]} />
        <meshBasicMaterial color={baseColor} transparent opacity={0.22} blending={THREE.AdditiveBlending} depthWrite={false} />
      </mesh>
      <mesh position={[0, -0.53, 0]} rotation={[Math.PI / 2, 0, 0]}>
        <torusGeometry args={[0.8, 0.018, 12, 64]} />
        <meshBasicMaterial color={baseColor} transparent opacity={0.7} blending={THREE.AdditiveBlending} depthWrite={false} />
      </mesh>
      {/* Procedural bust: head + shoulders + torso, one shader */}
      <mesh material={figureMat} position={[0, 1.02, 0]} scale={[1, 1.12, 0.95]}>
        <sphereGeometry args={[0.3, 32, 32]} />
      </mesh>
      <mesh material={figureMat} position={[0, 0.55, 0]} scale={[1.5, 0.45, 0.9]}>
        <sphereGeometry args={[0.3, 32, 32]} />
      </mesh>
      <mesh material={figureMat} position={[0, 0.28, 0]}>
        <cylinderGeometry args={[0.3, 0.58, 0.85, 32]} />
      </mesh>
      {/* Energy core at the chest */}
      <mesh ref={coreRef} position={[0, 0.55, 0]}>
        <icosahedronGeometry args={[0.12, 1]} />
        <meshBasicMaterial color={baseColor} transparent opacity={0.85} blending={THREE.AdditiveBlending} depthWrite={false} />
      </mesh>
      {/* Rotating scan ring sweeping up the figure */}
      <mesh ref={scanRingRef} position={[0, 0.4, 0]} rotation={[Math.PI / 2, 0, 0]}>
        <torusGeometry args={[0.62, 0.012, 8, 64]} />
        <meshBasicMaterial color={baseColor} transparent opacity={0.8} blending={THREE.AdditiveBlending} depthWrite={false} />
      </mesh>
      {/* Energy particles */}
      <points ref={pointsRef} geometry={pointsGeo} material={pointsMat} />
    </group>
  );
}

export function HoloCanvas(props: HoloCanvasProps) {
  const { color, speaking, reducedMotion, active, mobile, pointerRef } = props;
  return (
    <Canvas
      dpr={mobile ? [1, 1.5] : [1, 2]}
      camera={{ position: [0, 1.05, 3.6], fov: 42 }}
      gl={{ antialias: true, alpha: true, powerPreference: "high-performance" }}
      frameloop={active && !reducedMotion ? "always" : "never"}
      onCreated={({ gl }) => gl.setClearColor(0x000000, 0)}
      aria-hidden="true"
    >
      <HoloScene color={color} speaking={speaking} reducedMotion={reducedMotion} active={active} mobile={mobile} pointerRef={pointerRef} />
    </Canvas>
  );
}
