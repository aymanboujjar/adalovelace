"use client";

import { useRef, useEffect, useState, useMemo, Suspense, Component } from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { useGLTF, useFBX, useAnimations, useProgress, Environment, ContactShadows, OrbitControls, Sparkles } from "@react-three/drei";
import { EffectComposer, Bloom, Vignette } from "@react-three/postprocessing";
import * as THREE from "three";
import type { Group } from "three";
import type { AudioBands } from "./useRemoteAudioLevel";
import type { LipSyncState } from "./useLipSync";
import { damp, articulationLevel } from "@/lib/speechMotion";

const AVATAR_PATH = "/avatars/avtarr.glb";
const ENVIRONMENT_PATH = "/environments/silent_hill-library.glb";
const SITTING_ANIM_PATH = "/animations/sitting.fbx";
const ENGINE_PATH = "/environments/analytical_engine.glb";

/** Chair behind the desk (deeper −Z than the desktop). Tune if you change env/avatar. */
const AVATAR_WORLD = {
  position: [-1.9, -1.8, -3.2] as [number, number, number],
  rotation: [0, 0.42, 0] as [number, number, number],
  scale: 2.15,
};
const AVATAR_SHADOW_FLOOR_Y = -1.19;

useGLTF.preload(ENVIRONMENT_PATH);
useGLTF.preload(AVATAR_PATH);
useGLTF.preload(ENGINE_PATH);

function useAvatarAvailable(): boolean | null {
  const [available, setAvailable] = useState<boolean | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetch(AVATAR_PATH, { method: "HEAD" })
      .then((r) => !cancelled && setAvailable(r.ok))
      .catch(() => !cancelled && setAvailable(false));
    return () => {
      cancelled = true;
    };
  }, []);
  return available;
}

interface AvatarProps {
  volume: number;
  bandsRef?: React.RefObject<AudioBands>;
  lipSyncRef?: React.RefObject<LipSyncState>;
  consumeVisemes?: (bandsRef: React.RefObject<AudioBands> | undefined, delta: number) => void;
  isConnected?: boolean;
  children?: React.ReactNode;
}

class GLBErrorBoundary extends Component<AvatarProps, { hasError: boolean }> {
  state = { hasError: false };
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  render() {
    if (this.state.hasError) return <FallbackAvatar />;
    return this.props.children;
  }
}

// ─── Frequency-driven lip sync + expression (brows, smile, etc.) ───────────
const MORPH_LIST = [
  "jawOpen", "mouthOpen", "mouthClose",
  "mouthLowerDownLeft", "mouthLowerDownRight",
  "mouthUpperUpLeft", "mouthUpperUpRight",
  "mouthStretchLeft", "mouthStretchRight",
  "mouthSmileLeft", "mouthSmileRight",
  "mouthDimpleLeft", "mouthDimpleRight",
  "mouthFrownLeft", "mouthFrownRight",
  "mouthPucker", "mouthFunnel",
  "mouthPressLeft", "mouthPressRight",
  "mouthShrugLower", "mouthShrugUpper",
  "mouthRollLower", "mouthRollUpper",
  "cheekSquintLeft", "cheekSquintRight", "cheekPuff",
  "noseSneerLeft", "noseSneerRight",
  "browDownLeft", "browDownRight", "browInnerUp", "browOuterUpLeft", "browOuterUpRight",
  "eyeBlinkLeft", "eyeBlinkRight", "eyesClosed",
  "tongueOut", "jawForward",
  "viseme_aa", "viseme_E", "viseme_I", "viseme_O", "viseme_U",
  "viseme_PP", "viseme_FF", "viseme_TH", "viseme_SS",
  "viseme_DD", "viseme_RR", "viseme_nn",
  "viseme_sil", "viseme_CH", "viseme_kk",
];

/** All bone names from skinned meshes under root (for FBX → GLB retargeting). */
function collectSkinnedBoneNames(root: THREE.Object3D): Set<string> {
  const names = new Set<string>();
  root.traverse((obj) => {
    const m = obj as THREE.SkinnedMesh;
    if (m.isSkinnedMesh && m.skeleton?.bones) {
      for (const b of m.skeleton.bones) names.add(b.name);
    }
  });
  return names;
}

const normBoneKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

function resolveBoneTrackName(
  nodeName: string,
  boneNames: Set<string>,
  canonicalByLower: Map<string, string>,
  fuzzyByNorm: Map<string, string>
): string | null {
  if (boneNames.has(nodeName)) return nodeName;
  const byLower = canonicalByLower.get(nodeName.toLowerCase());
  if (byLower) return byLower;

  const noMix = nodeName
    .replace(/^mixamorig:/i, "")
    .replace(/^mixamorig_/i, "")
    .replace(/^mixamorig/i, "");
  if (boneNames.has(noMix)) return noMix;
  const noMixL = canonicalByLower.get(noMix.toLowerCase());
  if (noMixL) return noMixL;

  const last = nodeName.split(/[:|]/).pop() ?? nodeName;
  if (boneNames.has(last)) return last;
  const lastL = canonicalByLower.get(last.toLowerCase());
  if (lastL) return lastL;

  const fuzzy = fuzzyByNorm.get(normBoneKey(nodeName));
  if (fuzzy) return fuzzy;

  return null;
}

function isRootRetargetBone(lbone: string): boolean {
  return (
    lbone === "hips" ||
    lbone === "mixamorighips" ||
    lbone === "pelvis" ||
    lbone === "root" ||
    lbone === "armature" ||
    lbone === "cc_base_bone001" ||
    lbone === "cc_base_bone"
  );
}

/**
 * Clone FBX clip and rename tracks to match this GLB's bone names so the mixer can apply it.
 * Strips root position (no slide) and root rotation (bad retarget often folds the torso through props).
 */
function retargetSittingClipFromFbx(
  sourceClip: THREE.AnimationClip,
  avatarRoot: THREE.Object3D
): THREE.AnimationClip {
  const clip = sourceClip.clone();
  clip.name = "Sitting";
  const boneNames = collectSkinnedBoneNames(avatarRoot);
  const canonicalByLower = new Map<string, string>();
  const fuzzyByNorm = new Map<string, string>();
  for (const n of Array.from(boneNames)) {
    canonicalByLower.set(n.toLowerCase(), n);
    const nk = normBoneKey(n);
    if (!fuzzyByNorm.has(nk)) fuzzyByNorm.set(nk, n);
  }

  const out: THREE.KeyframeTrack[] = [];
  for (const track of clip.tracks) {
    const dot = track.name.indexOf(".");
    if (dot === -1) continue;
    const nodePart = track.name.slice(0, dot);
    const propPart = track.name.slice(dot);
    const resolved = resolveBoneTrackName(
      nodePart,
      boneNames,
      canonicalByLower,
      fuzzyByNorm
    );
    if (!resolved) continue;
    track.name = resolved + propPart;
    out.push(track);
  }

  clip.tracks = out.filter((track) => {
    const [bone, ...rest] = track.name.split(".");
    const prop = rest.join(".");
    const lbone = bone.toLowerCase();
    if (!isRootRetargetBone(lbone)) return true;
    if (prop === "position") return false;
    if (prop === "quaternion") return false;
    if (prop === "rotation" || prop.startsWith("rotation[")) return false;
    return true;
  });

  clip.resetDuration();
  return clip;
}

// ─── Avatar Model ───────────────────────────────────────────────────────

function AvatarModel({ bandsRef, lipSyncRef, consumeVisemes, isConnected = false }: AvatarProps) {
  const groupRef = useRef<Group>(null);
  const gltf = useGLTF(AVATAR_PATH);
  const sceneRef = useRef(gltf.scene);
  const scene = sceneRef.current;

  useEffect(() => {
    scene.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      object.castShadow = true;
      object.receiveShadow = true;
      if (Array.isArray(object.material)) return;
      const material = object.material;
      if (!(material instanceof THREE.MeshStandardMaterial) || material instanceof THREE.MeshPhysicalMaterial) return;
      const name = material.name.toLowerCase();
      for (const tex of [material.map, material.normalMap, material.roughnessMap]) {
        if (tex) tex.anisotropy = 8;
      }

      // Physical material adds sheen/specular control for skin and fabric.
      const physical = new THREE.MeshPhysicalMaterial();
      THREE.MeshStandardMaterial.prototype.copy.call(physical, material);
      physical.envMapIntensity = 0.55;

      if (name === "head" || name === "body") {
        physical.roughness = 0.52;
        physical.metalness = 0;
        physical.specularIntensity = 0.45;
        physical.sheen = 0.35;
        physical.sheenRoughness = 0.6;
        physical.sheenColor = new THREE.Color("#ff9e80"); // warm subsurface-like rim
      } else if (name === "eyes") {
        physical.roughness = 0.05;
        physical.clearcoat = 1;
        physical.clearcoatRoughness = 0.03;
      } else if (name.includes("hair")) {
        physical.roughness = 0.6;
        physical.sheen = 0.5;
        physical.sheenRoughness = 0.35;
        physical.sheenColor = new THREE.Color("#c8a27a");
        physical.alphaTest = 0.4;
      } else if (name.includes("look")) {
        // Outfit: recolor to orange while keeping the texture's fabric shading.
        physical.roughness = 0.85;
        physical.metalness = 0;
        physical.sheen = 0.8;
        physical.sheenRoughness = 0.5;
        physical.sheenColor = new THREE.Color("#ffb070");
        physical.onBeforeCompile = (shader) => {
          shader.fragmentShader = shader.fragmentShader.replace(
            "#include <map_fragment>",
            `#include <map_fragment>
            float clothLum = dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722));
            diffuseColor.rgb = vec3(0.93, 0.27, 0.03) * clamp(clothLum * 2.2 + 0.35, 0.0, 1.25);`
          );
        };
        physical.customProgramCacheKey = () => "orange-outfit";
      }

      object.material = physical;
      material.dispose();
    });
  }, [scene]);

  const sittingFbx = useFBX(SITTING_ANIM_PATH);

  // Stable clip list: new [] every render was resetting drei's mixer → T-pose
  const sittingClip = useMemo(() => {
    if (!sittingFbx.animations.length) return null;
    try {
      const retargeted = retargetSittingClipFromFbx(sittingFbx.animations[0], scene);
      const matched = retargeted.tracks.length;
      console.info(
        "[Avatar] Sitting clip retargeted:",
        retargeted.name,
        "tracks:",
        matched,
        "bones on avatar:",
        collectSkinnedBoneNames(scene).size
      );
      if (matched === 0) {
        console.warn(
          "[Avatar] No animation tracks matched GLB bones — check FBX rig vs avatar GLB naming."
        );
      }
      return retargeted;
    } catch (e) {
      console.error("[Avatar] Failed to retarget sitting clip", e);
      return null;
    }
  }, [sittingFbx, scene]);

  const allClips = useMemo(() => {
    const fromGltf = [...(gltf.animations ?? [])];
    if (sittingClip) fromGltf.push(sittingClip);
    return fromGltf;
  }, [gltf.animations, sittingClip]);

  const { actions, mixer } = useAnimations(allClips, scene);

  // Head gesture: only when connected; once per 60s — look right → look down → back left → center
  const headBoneRef = useRef<THREE.Object3D | null>(null);
  const wobbleQuatRef = useRef(new THREE.Quaternion());
  const wobbleEulerRef = useRef(new THREE.Euler(0, 0, 0, "YXZ"));
  const totalTimeRef = useRef(0);
  const speakingWeightRef = useRef(0);

  useEffect(() => {
    headBoneRef.current = null;
    scene.traverse((obj: THREE.Object3D) => {
      const o = obj as THREE.Bone;
      const isBone = o.isBone === true || (obj as any).type === "Bone";
      if (!isBone) return;
      if (/^(head|mixamorig:?head)$/i.test(obj.name)) {
        headBoneRef.current = obj;
      }
    });
  }, [scene]);

  const smoothVol = useRef(0);
  const smoothF1 = useRef(0);
  const smoothF2 = useRef(0);
  const smoothSib = useRef(0);
  const smoothFric = useRef(0);
  const currentWeights = useRef<Record<string, number>>({});
  const morphBindings = useMemo(() => {
    const bindings: { influences: number[]; name: string; index: number }[] = [];
    scene.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (!mesh.morphTargetInfluences || !mesh.morphTargetDictionary) return;
      for (const name of MORPH_LIST) {
        const index = mesh.morphTargetDictionary[name];
        if (index !== undefined) bindings.push({ influences: mesh.morphTargetInfluences, name, index });
      }
    });
    return bindings;
  }, [scene]);

  // Blink: every ~2–5s, quick close/open (eyesClosed or eyeBlink L+R)
  const lifeTimeRef = useRef(0);
  const nextBlinkTimeRef = useRef(2.5);
  const blinkPhaseRef = useRef<0 | 1 | 2>(0);
  const blinkPhaseTimeRef = useRef(0);
  const BLINK_CLOSE_DUR = 0.06;
  const BLINK_OPEN_DUR = 0.08;

  // Occasional subtle smile: every ~8–15s, brief smile then fade
  const nextSmileTimeRef = useRef(9);
  const smilePhaseRef = useRef<0 | 1 | 2 | 3>(0);
  const smilePhaseTimeRef = useRef(0);
  const SMILE_FADE_IN = 0.25;
  const SMILE_HOLD = 0.8;
  const SMILE_FADE_OUT = 0.25;
  const SMILE_AMOUNT = 0.1;

  useEffect(() => {
    if (!actions || !mixer) return;

    mixer.stopAllAction();

    if (actions["Sitting"]) {
      const action = actions["Sitting"];
      action.reset();
      action.setLoop(THREE.LoopRepeat, Infinity);
      action.clampWhenFinished = true;
      action.setEffectiveWeight(1);
      action.setEffectiveTimeScale(1);
      action.play();
      console.info("[Avatar] Sitting animation playing");
    }
  }, [actions, mixer]);

  // Remove last frame's additive pose before the sitting mixer updates the rig.
  // This prevents head rotation accumulating when a clip has no head track.
  useFrame(() => {
    headBoneRef.current?.quaternion.multiply(wobbleQuatRef.current.invert());
    wobbleQuatRef.current.identity();
  }, -1);

  useEffect(() => () => {
    headBoneRef.current?.quaternion.multiply(wobbleQuatRef.current.invert());
    wobbleQuatRef.current.identity();
  }, []);

  useFrame((_, delta) => {
    const dt = Math.min(delta, 0.05);
    const bands = bandsRef?.current ?? { volume: 0, f1: 0, f2: 0, sibilant: 0, fricative: 0, prevVolume: 0 };
    const cw = currentWeights.current;

    // ── Step 1: Advance the text-based lip sync system ──
    if (consumeVisemes) {
      consumeVisemes(bandsRef, delta);
    }
    const ls = lipSyncRef?.current;
    const textActive = ls?.active ?? false;

    const rawVol = bands.volume;
    smoothVol.current = damp(smoothVol.current, rawVol, rawVol > smoothVol.current ? 24 : 16, dt);
    smoothF1.current = damp(smoothF1.current, bands.f1, 22, dt);
    smoothF2.current = damp(smoothF2.current, bands.f2, 20, dt);
    smoothSib.current = damp(smoothSib.current, bands.sibilant, 22, dt);
    smoothFric.current = damp(smoothFric.current, bands.fricative, 20, dt);

    if (smoothVol.current < 0.002) smoothVol.current = 0;

    const target: Record<string, number> = {};

    // ── Step 2: If text-based lip sync is active, use its morph weights ──
    if (textActive && ls) {
      const mw = ls.morphWeights;
      for (const name of MORPH_LIST) {
        target[name] = mw[name] ?? 0;
      }
    } else {
      // ── Fallback: gentle frequency-based lip sync ──
      // When we have no viseme data, drive a simple jaw + basic vowel shapes
      // so the mouth still moves, but keep it subtle.
      const vol = smoothVol.current;
      const f1 = smoothF1.current;
      const f2 = smoothF2.current;
      const speakGate = articulationLevel(vol);

      if (speakGate > 0) {
        const intensity = Math.min(1, vol * 4) * speakGate;

        const jaw = Math.min(1, f1 * 2.0) * intensity;
        target.jawOpen = jaw * 0.26;
        target.mouthOpen = jaw * 0.18;
        target.mouthLowerDownLeft = jaw * 0.10;
        target.mouthLowerDownRight = jaw * 0.10;

        const spread = Math.min(1, f2 * 2.3) * intensity;
        target.mouthStretchLeft = spread * 0.28;
        target.mouthStretchRight = spread * 0.28;

        const round = Math.max(0, 1 - f2 * 2.8) * Math.min(1, f1 * 2.0) * intensity;
        target.mouthPucker = round * 0.32;
        target.mouthFunnel = round * 0.26;

        const vAA = Math.max(0, f1 - 0.12) * Math.max(0, 1 - f2 * 3.0) * intensity;
        const vI  = Math.max(0, f2 - 0.12) * Math.max(0, 1 - f1 * 3.0) * intensity;
        const vE  = Math.min(Math.max(0, f2 - 0.06), Math.max(0, f1 - 0.06)) * intensity;
        const vO  = Math.max(0, f1 - 0.06) * Math.max(0, 1 - f2 * 3.2) * round;
        const vU  = round * Math.max(0, 1 - jaw * 2.0);

        target.viseme_aa = vAA * 0.5;
        target.viseme_I  = vI  * 0.45;
        target.viseme_E  = vE  * 0.38;
        target.viseme_O  = vO  * 0.5;
        target.viseme_U  = vU  * 0.42;
      }
    }

    // ── Add text-driven expression (brows, smile, sad, surprise, thoughtful) on top of mouth ──
    const expr = ls?.expressionWeights ?? {};
    for (const [name, w] of Object.entries(expr)) {
      target[name] = (target[name] ?? 0) + w;
    }

    // ── Blink: every few seconds, quick close then open ──
    lifeTimeRef.current += dt;
    const lifeTime = lifeTimeRef.current;
    let blinkAmount = 0;
    if (blinkPhaseRef.current === 0) {
      if (lifeTime >= nextBlinkTimeRef.current) {
        blinkPhaseRef.current = 1;
        blinkPhaseTimeRef.current = 0;
      }
    } else if (blinkPhaseRef.current === 1) {
      blinkPhaseTimeRef.current += dt;
      const p = Math.min(1, blinkPhaseTimeRef.current / BLINK_CLOSE_DUR);
      blinkAmount = p;
      if (p >= 1) {
        blinkPhaseRef.current = 2;
        blinkPhaseTimeRef.current = 0;
      }
    } else {
      blinkPhaseTimeRef.current += dt;
      const p = Math.min(1, blinkPhaseTimeRef.current / BLINK_OPEN_DUR);
      blinkAmount = 1 - p;
      if (p >= 1) {
        blinkPhaseRef.current = 0;
        nextBlinkTimeRef.current = lifeTime + 2.2 + Math.random() * 2.8;
      }
    }
    if (blinkAmount > 0) {
      target.eyesClosed = (target.eyesClosed ?? 0) + blinkAmount;
      target.eyeBlinkLeft = (target.eyeBlinkLeft ?? 0) + blinkAmount;
      target.eyeBlinkRight = (target.eyeBlinkRight ?? 0) + blinkAmount;
    }

    // ── Occasional subtle smile: fade in, hold, fade out ──
    let smileAmount = 0;
    if (smilePhaseRef.current === 0) {
      if (lifeTime >= nextSmileTimeRef.current) {
        smilePhaseRef.current = 1;
        smilePhaseTimeRef.current = 0;
      }
    } else if (smilePhaseRef.current === 1) {
      smilePhaseTimeRef.current += dt;
      const p = Math.min(1, smilePhaseTimeRef.current / SMILE_FADE_IN);
      smileAmount = p * SMILE_AMOUNT;
      if (p >= 1) {
        smilePhaseRef.current = 2;
        smilePhaseTimeRef.current = 0;
      }
    } else if (smilePhaseRef.current === 2) {
      smilePhaseTimeRef.current += dt;
      smileAmount = SMILE_AMOUNT;
      if (smilePhaseTimeRef.current >= SMILE_HOLD) {
        smilePhaseRef.current = 3;
        smilePhaseTimeRef.current = 0;
      }
    } else {
      smilePhaseTimeRef.current += dt;
      const p = Math.min(1, smilePhaseTimeRef.current / SMILE_FADE_OUT);
      smileAmount = (1 - p) * SMILE_AMOUNT;
      if (p >= 1) {
        smilePhaseRef.current = 0;
        nextSmileTimeRef.current = lifeTime + 8 + Math.random() * 7;
      }
    }
    if (smileAmount > 0) {
      target.mouthSmileLeft = (target.mouthSmileLeft ?? 0) + smileAmount;
      target.mouthSmileRight = (target.mouthSmileRight ?? 0) + smileAmount;
    }

    // ── Step 3: Smooth towards target weights ──
    for (const name of MORPH_LIST) {
      const tv = THREE.MathUtils.clamp(target[name] || 0, 0, 1);
      const cur = cw[name] || 0;
      const isJaw = name.includes("jaw") || name === "mouthOpen" || name.includes("LowerDown");
      const atkSpd = isJaw ? 24 : 18;
      const relSpd = isJaw ? 12 : 9;
      const speed = tv > cur ? atkSpd : relSpd;
      cw[name] = damp(cur, tv, speed, dt);
      if (cw[name] < 0.0003) cw[name] = 0;
    }

    // ── Step 4: Apply to mesh morph targets ──
    for (const binding of morphBindings) {
      binding.influences[binding.index] = cw[binding.name] || 0;
    }

    // Small additive speech gestures, restored before the next mixer update.
    totalTimeRef.current += dt;
    const time = totalTimeRef.current;
    const speech = isConnected ? articulationLevel(smoothVol.current) : 0;
    speakingWeightRef.current = damp(speakingWeightRef.current, speech, 5, dt);
    const weight = speakingWeightRef.current;
    wobbleEulerRef.current.set(
      weight * (Math.sin(time * 2.3) * 0.014 + Math.sin(time * 4.1) * 0.005),
      weight * Math.sin(time * 1.1) * 0.018,
      weight * Math.sin(time * 1.7) * 0.008,
      "YXZ",
    );
    wobbleQuatRef.current.setFromEuler(wobbleEulerRef.current);
    headBoneRef.current?.quaternion.multiply(wobbleQuatRef.current);
  });

  return (
    <group
      ref={groupRef}
      position={AVATAR_WORLD.position}
      rotation={AVATAR_WORLD.rotation}
      scale={AVATAR_WORLD.scale}
    >
      <primitive object={scene} />
    </group>
  );
}

function FallbackAvatar() {
  return (
    <mesh position={[0, -0.5, 0]}>
      <sphereGeometry args={[0.5, 32, 32]} />
      <meshStandardMaterial color="#6366f1" />
    </mesh>
  );
}

// ─── GLB Environment (silent_hill-library) ────────────────────────────

function EnvironmentModel() {
  const { scene } = useGLTF(ENVIRONMENT_PATH);
  const groupRef = useRef<Group>(null);
  const ready = useRef(false);
  const [transform, setTransform] = useState<{
    scale: number;
    offset: [number, number, number];
  } | null>(null);

  useEffect(() => {
    if (!scene || ready.current) return;
    ready.current = true;

    // Enable shadows and fix materials
    scene.traverse((obj: THREE.Object3D) => {
      if ((obj as THREE.Mesh).isMesh) {
        const m = obj as THREE.Mesh;
        m.castShadow = true;
        m.receiveShadow = true;
        const mats = Array.isArray(m.material) ? m.material : [m.material];
        mats.forEach((mat) => {
          if (mat && "depthWrite" in mat) {
            (mat as THREE.Material).depthWrite = true;
          }
        });
      }
    });

    // Compute bounding box and auto-fit so the room fills the view
    scene.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(scene);
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(center);

    // Scale the environment so the longest axis = 12 units (room-sized)
    const maxDim = Math.max(size.x, size.y, size.z, 0.001);
    const targetSize = 12;
    const s = targetSize / maxDim;

    // Offset so the center of the model goes to origin, then shift down
    // so the floor aligns with y=-1.2 (avatar feet level)
    const floorY = box.min.y * s;
    setTransform({
      scale: s,
      offset: [-center.x * s, -floorY - 1.2, -center.z * s],
    });

    console.info("[Env] raw size:", size, "scale:", s, "floorY:", floorY);

    // Debug: log every mesh's world-space bounding box
    scene.updateMatrixWorld(true);
    let meshIdx = 0;
    scene.traverse((obj: THREE.Object3D) => {
      if ((obj as THREE.Mesh).isMesh) {
        const m = obj as THREE.Mesh;
        const mbox = new THREE.Box3().setFromObject(m);
        const msize = new THREE.Vector3();
        const mcenter = new THREE.Vector3();
        mbox.getSize(msize);
        mbox.getCenter(mcenter);
        // Transform to final world space
        const wCenter = [
          mcenter.x * s + (-center.x * s),
          mcenter.y * s + (-floorY - 1.2),
          mcenter.z * s + (-center.z * s),
        ];
        const wSize = [msize.x * s, msize.y * s, msize.z * s];
        console.info(
          `[Mesh ${meshIdx}] "${m.name}" center=[${wCenter.map((v) => v.toFixed(2))}] size=[${wSize.map((v) => v.toFixed(2))}]`
        );
        meshIdx++;
      }
    });
  }, [scene]);

  if (!scene || !transform) return null;

  return (
    <group
      ref={groupRef}
      scale={transform.scale}
      position={transform.offset}
    >
      <primitive object={scene} />
    </group>
  );
}

// ─── Babbage's Analytical Engine (desk prop) ──────────────────────────

function AnalyticalEngine() {
  const { scene } = useGLTF(ENGINE_PATH);
  const groupRef = useRef<Group>(null);
  const ready = useRef(false);
  const [engineScale, setEngineScale] = useState<number | null>(null);
  const [engineCenter, setEngineCenter] = useState<THREE.Vector3 | null>(null);
  const [engineHeight, setEngineHeight] = useState(0);

  useEffect(() => {
    if (!scene || ready.current) return;
    ready.current = true;

    scene.traverse((obj: THREE.Object3D) => {
      if ((obj as THREE.Mesh).isMesh) {
        const m = obj as THREE.Mesh;
        m.castShadow = true;
        m.receiveShadow = true;
      }
    });

    // Auto-scale and center the model
    scene.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(scene);
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(center);
    const maxDim = Math.max(size.x, size.y, size.z, 0.001);
    // Scale so the engine is about 1 unit tall (visible on desk)
    const s = 2 / maxDim;
    console.info("[Engine] raw size:", size, "center:", center, "scale:", s);
    setEngineScale(s);
    setEngineCenter(center);
    setEngineHeight(size.y * s);
  }, [scene]);

  if (!scene || engineScale === null || !engineCenter) return null;

  // Place on the desk surface — offset so the model's center sits at the target position
  return (
    <group
      ref={groupRef}
      position={[1.4, -1.03 + engineHeight / 2, -2.35]}
      scale={engineScale}
    >
      <primitive object={scene} position={[-engineCenter.x, -engineCenter.y, -engineCenter.z]} />
    </group>
  );
}

// ─── Brass Machine (floor prop, right side) ───────────────────────────

type CameraView = "desk" | "closeup" | "portrait" | "study";

// Measured world position of the seated avatar's face (Head bone ≈ [-1.93, 1.80, -3.27]).
const HEAD_TARGET: [number, number, number] = [-1.9, 1.5, -3.1];

function getCameraShot(view: CameraView, narrow: boolean) {
  if (view === "desk") {
    // Facing her across the desk: head near the top third, desktop in the lower half.
    // Room walls sit just behind z≈3, so height + wider lens give distance instead of backing up.
    return {
      position: new THREE.Vector3(narrow ? -0.7 : -0.45, 2.55, narrow ? 2.9 : 2.7),
      target: new THREE.Vector3(-1.65, 0.45, -2.9),
      fov: narrow ? 62 : 52,
    };
  }
  if (view === "closeup") {
    const yaw = AVATAR_WORLD.rotation[1];
    const dist = narrow ? 3.6 : 2.8;
    return {
      position: new THREE.Vector3(HEAD_TARGET[0] + Math.sin(yaw) * dist + 0.25, HEAD_TARGET[1] + 0.35, HEAD_TARGET[2] + Math.cos(yaw) * dist),
      target: new THREE.Vector3(...HEAD_TARGET),
    };
  }
  if (view === "portrait") {
    return {
      position: new THREE.Vector3(narrow ? -0.8 : -0.25, 1.6, narrow ? 4.6 : 2.5),
      target: new THREE.Vector3(-1.5, 0.8, -2.9),
    };
  }
  return {
    position: new THREE.Vector3(0.3, 2.4, narrow ? 8.5 : 5.4),
    target: new THREE.Vector3(-0.6, 0.35, -2.2),
  };
}

function StudyCamera({ view, isConnected }: { view: CameraView; isConnected: boolean }) {
  const { camera, size } = useThree();
  const narrow = size.width < 760;
  const controlsRef = useRef<React.ElementRef<typeof OrbitControls>>(null);
  const shot = useMemo(() => getCameraShot(view, narrow), [view, narrow]);
  const transitioning = useRef(true);
  const baseFov = useRef((camera as THREE.PerspectiveCamera).fov);

  useEffect(() => { transitioning.current = true; }, [shot]);

  useFrame((_, delta) => {
    const controls = controlsRef.current;
    if (!controls) return;
    // Smooth eased glide to the selected shot; user regains control once it lands.
    if (transitioning.current) {
      const k = 1 - Math.exp(-delta * 2.6);
      camera.position.lerp(shot.position, k);
      controls.target.lerp(shot.target, k);
      if (camera.position.distanceTo(shot.position) < 0.01) transitioning.current = false;
      controls.update();
    }
    // Slow cinematic push-in while in a conversation.
    const persp = camera as THREE.PerspectiveCamera;
    const goalFov = ((shot as { fov?: number }).fov ?? baseFov.current) - (isConnected ? 5 : 0);
    if (Math.abs(persp.fov - goalFov) > 0.01) {
      persp.fov += (goalFov - persp.fov) * (1 - Math.exp(-delta * 0.8));
      persp.updateProjectionMatrix();
    }
  });

  return <OrbitControls ref={controlsRef} makeDefault target={shot.target} enableDamping dampingFactor={0.09}
    onStart={() => { transitioning.current = false; }}
    enablePan={false} minDistance={view === "closeup" ? 1.2 : 3.5} maxDistance={11}
    minPolarAngle={Math.PI * 0.28} maxPolarAngle={Math.PI * 0.54}
    minAzimuthAngle={-0.55} maxAzimuthAngle={0.65}
    rotateSpeed={0.35} zoomSpeed={0.55} />;
}

function StudyDetails() {
  return <>
    <group position={[-3.65, -1.18, -2.3]}>
      <mesh castShadow position={[0, 0.05, 0]}>
        <cylinderGeometry args={[0.29, 0.34, 0.1, 40]} />
        <meshStandardMaterial color="#49341d" metalness={0.75} roughness={0.32} />
      </mesh>
      <mesh castShadow position={[0, 1.1, 0]}>
        <cylinderGeometry args={[0.026, 0.04, 2.1, 16]} />
        <meshStandardMaterial color="#947044" metalness={0.8} roughness={0.3} />
      </mesh>
      <mesh castShadow position={[0, 2.22, 0]}>
        <cylinderGeometry args={[0.23, 0.49, 0.52, 48, 1, true]} />
        <meshStandardMaterial color="#e5c69a" side={THREE.DoubleSide} roughness={0.86}
          emissive="#b07836" emissiveIntensity={0.2} />
      </mesh>
      <mesh position={[0, 2.05, 0]}>
        <sphereGeometry args={[0.08, 16, 12]} />
        <meshStandardMaterial color="#fff1cf" emissive="#ffd49a" emissiveIntensity={2} />
      </mesh>
      <pointLight position={[0, 2.05, 0]} color="#ffc886" intensity={3.5} distance={7} decay={2} />
    </group>
    <mesh receiveShadow position={[1.4, -1.115, -2.35]}>
      <cylinderGeometry args={[1.12, 1.16, 0.17, 64]} />
      <meshStandardMaterial color="#292421" roughness={0.72} metalness={0.12} />
    </mesh>
    <mesh rotation={[-Math.PI / 2, 0, 0]} position={[1.4, -1.025, -2.35]}>
      <ringGeometry args={[1.06, 1.085, 64]} />
      <meshStandardMaterial color="#b58b52" metalness={0.75} roughness={0.35} />
    </mesh>
  </>;
}

export function AvatarScene({
  volume,
  bandsRef,
  lipSyncRef,
  consumeVisemes,
  useFallback = false,
  isConnected = false,
}: {
  volume: number;
  bandsRef?: React.RefObject<AudioBands>;
  lipSyncRef?: React.RefObject<LipSyncState>;
  consumeVisemes?: (bandsRef: React.RefObject<AudioBands> | undefined, delta: number) => void;
  useFallback?: boolean;
  isConnected?: boolean;
}) {
  const avatarAvailable = useAvatarAvailable();
  const showGlb = !useFallback && avatarAvailable === true;
  const [view, setView] = useState<CameraView>("desk");
  const { active: loading, progress } = useProgress();

  return (
    <div className="canvas-wrap" style={{ position: "absolute", inset: 0 }}>
      <Canvas
        shadows
        camera={{ position: [-0.25, 1.6, 2.5], fov: 42, near: 0.1, far: 60 }}
        dpr={[1, 2]}
        gl={{
          antialias: true,
          alpha: false,
          powerPreference: "high-performance",
          failIfMajorPerformanceCaveat: false,
          toneMapping: THREE.ACESFilmicToneMapping,
          toneMappingExposure: 1.05,
        }}
        onCreated={({ gl }) => {
          gl.setClearColor(0x171c1b, 1);
          gl.shadowMap.enabled = true;
          gl.shadowMap.type = THREE.PCFSoftShadowMap;
          const canvas = gl.domElement;
          canvas.addEventListener("webglcontextlost", (e: Event) => {
            e.preventDefault();
            console.warn("WebGL context lost.");
          });
          canvas.addEventListener("webglcontextrestored", () => {
            console.info("WebGL context restored.");
          });
        }}
      >
        {/* ─── Lighting ─── */}
        <fog attach="fog" args={["#202522", 12, 25]} />
        <hemisphereLight intensity={0.55} color="#e3e8ed" groundColor="#4c3629" />
        <ambientLight intensity={0.22} color="#E8DCC8" />

        {/* Key light from upper-left */}
        <directionalLight
          position={[-3.5, 3.7, 2.5]}
          intensity={2.1}
          color="#fff0dc"
          castShadow
          shadow-mapSize-width={2048}
          shadow-mapSize-height={2048}
          shadow-camera-far={15}
          shadow-camera-left={-6}
          shadow-camera-right={6}
          shadow-camera-top={6}
          shadow-camera-bottom={-6}
          shadow-bias={-0.0003}
        />

        {/* Fill light */}
        <directionalLight position={[3, 2.5, 0]} intensity={0.65} color="#bdd1df" />
        <directionalLight position={[-2.5, 3, -5]} intensity={1.6} color="#eac28c" />

        {/* Warm overhead */}
        <pointLight position={[0, 3, -1]} intensity={0.5} color="#E8D8C0" decay={2} distance={12} />

        {/* Warm bounce from below */}
        <pointLight position={[0, -0.5, 0]} intensity={0.15} color="#A08060" decay={2} distance={5} />

        {/* Camera controls — inside the library looking at avatar */}
        <StudyCamera view={view} isConnected={isConnected} />

        {/* IBL reflections — local HDR (CDN preset often fails: Failed to fetch lebombo_1k.hdr) */}
        <Environment files="/hdri/lebombo_1k.hdr" />

        {/* GLB Library Environment */}
        <Suspense fallback={null}>
          <EnvironmentModel />
        </Suspense>

        <StudyDetails />
        <Suspense fallback={null}>
          <AnalyticalEngine />
        </Suspense>

        {/* Avatar */}
        <Suspense fallback={<FallbackAvatar />}>
          {showGlb ? (
            <GLBErrorBoundary volume={volume} bandsRef={bandsRef}>
              <AvatarModel volume={volume} bandsRef={bandsRef} lipSyncRef={lipSyncRef} consumeVisemes={consumeVisemes} isConnected={isConnected} />
            </GLBErrorBoundary>
          ) : (
            <FallbackAvatar />
          )}
        </Suspense>

        {/* Dust motes */}
        <Sparkles
          count={28}
          scale={[6, 4, 6]}
          size={1}
          speed={0.1}
          opacity={0.1}
          color="#E8D8C0"
          position={[0, 1, 0]}
        />

        {/* Contact shadow under avatar */}
        <ContactShadows
          position={[
            AVATAR_WORLD.position[0],
            AVATAR_SHADOW_FLOOR_Y,
            AVATAR_WORLD.position[2] - 0.22,
          ]}
          opacity={0.42}
          resolution={256}
          scale={10}
          blur={2.5}
          far={4}
        />

        {/* Post-processing */}
        <EffectComposer>
          <Bloom
            luminanceThreshold={1.1}
            luminanceSmoothing={0.9}
            intensity={0.12}
            mipmapBlur
          />
          <Vignette offset={0.25} darkness={0.48} />
        </EffectComposer>
      </Canvas>
      {loading ? <div className="scene-loading" role="status">
        <span className="scene-loading-label">Opening the study</span>
        <span className="scene-loading-track"><span style={{ width: `${progress}%` }} /></span>
        <span className="scene-loading-progress">{Math.round(progress)}%</span>
      </div> : null}
      <div className="scene-views" role="group" aria-label="Camera view">
        <button type="button" aria-pressed={view === "desk"} onClick={() => setView("desk")}>Desk</button>
        <button type="button" aria-pressed={view === "closeup"} onClick={() => setView("closeup")}>Close-up</button>
        <button type="button" aria-pressed={view === "portrait"} onClick={() => setView("portrait")}>Portrait</button>
        <button type="button" aria-pressed={view === "study"} onClick={() => setView("study")}>The study</button>
      </div>
    </div>
  );
}
