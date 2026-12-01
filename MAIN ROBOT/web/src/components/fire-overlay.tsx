"use client";

import { memo, useEffect, useRef, useState } from "react";
import type { Viewer } from "cesium";
import "./fire-overlay.css";

export interface GeoPoint {
  latitude: number;
  longitude: number;
}
export type FirePhase = "idle" | "tracking" | "spraying" | "out";

export interface FireOverlayProps {
  viewerRef: { current: Viewer | null };
  cesiumRef: { current: typeof import("cesium") | null };
  /** true once the Cesium viewer exists (globeReady) */
  ready: boolean;
  /** optional English-only robot identifier shown below the truck */
  robotLabel?: string;
  /** robot GPS from telemetry */
  robot: GeoPoint | null;
  /** fire signal location; null hides the overlay */
  fire: GeoPoint | null;
  /** telemetry.pump */
  pumpOn: boolean;
  /** optional road route robot -> fire (ordered lat/lon points). Default: straight line */
  route?: GeoPoint[] | null;
  /** water starts when pump is on and robot is within this distance (default 60 m) */
  sprayRangeM?: number;
  /** self-running test mode: virtual truck drives a road to a fire 90 m away and puts it out */
  demo?: boolean;
  onPhaseChange?: (phase: FirePhase) => void;
}

const EXTINGUISH_SECONDS = 7;
const OUT_VISIBLE_MS = 5000;
const DEMO_SPEED_MPS = 12;
const DEMO_RESTART_MS = 8000;
const DEMO_START: GeoPoint = { latitude: 22.35739545, longitude: 91.81903705 };
const STATUS: Record<FirePhase, string> = {
  idle: "",
  tracking: "Fire signal detected. Vehicle approaching.",
  spraying: "Vehicle in range. Spraying water.",
  out: "Fire extinguished. Signal stopped.",
};
const PI2 = Math.PI * 2;

interface Part {
  x: number;
  y: number;
  vx: number;
  vy: number;
  a: number;
  l: number;
  s: number;
  im?: HTMLCanvasElement;
}
interface Drop {
  t: number;
  l: number;
  sp: number;
  sz: number;
}
interface Ring {
  x: number;
  y: number;
  a: number;
}
interface RoadPath {
  pts: GeoPoint[];
  s: number[];
  len: number;
}
interface DemoState {
  origin: GeoPoint;
  fire: GeoPoint;
  path: RoadPath;
  ps: number;
  robot: GeoPoint;
  mode: "drive" | "spray";
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const rand = (lo: number, hi: number) => lo + Math.random() * (hi - lo);

function metersBetween(a: GeoPoint, b: GeoPoint): number {
  const north = (b.latitude - a.latitude) * 111_320;
  const east =
    (b.longitude - a.longitude) * 111_320 * Math.cos(((a.latitude + b.latitude) / 2) * (Math.PI / 180));
  return Math.hypot(north, east);
}
function offsetMeters(p: GeoPoint, north: number, east: number): GeoPoint {
  return {
    latitude: p.latitude + north / 111_320,
    longitude: p.longitude + east / (111_320 * Math.cos(p.latitude * (Math.PI / 180))),
  };
}
const crm = (a: number, b: number, c: number, d: number, t: number) =>
  0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t * t + (-a + 3 * b - 3 * c + d) * t * t * t);

function buildPath(pts: GeoPoint[]): RoadPath {
  const s = [0];
  for (let i = 1; i < pts.length; i++) s.push(s[i - 1] + metersBetween(pts[i - 1], pts[i]));
  return { pts, s, len: s[s.length - 1] };
}
function pathAt(path: RoadPath, dist: number): GeoPoint {
  const d = clamp(dist, 0, path.len);
  for (let k = 1; k < path.pts.length; k++) {
    if (path.s[k] >= d) {
      const f = (d - path.s[k - 1]) / (path.s[k] - path.s[k - 1] || 1);
      const a = path.pts[k - 1];
      const b = path.pts[k];
      return {
        latitude: a.latitude + (b.latitude - a.latitude) * f,
        longitude: a.longitude + (b.longitude - a.longitude) * f,
      };
    }
  }
  return path.pts[path.pts.length - 1];
}
function startDemo(origin: GeoPoint): DemoState {
  const cp: [number, number][] = [[0, 0], [0, 0], [3, 28], [20, 42], [42, 50], [56, 60], [60, 67], [60, 67]];
  const pts: GeoPoint[] = [];
  for (let i = 1; i < cp.length - 2; i++) {
    for (let t = 0; t < 1; t += 0.1) {
      pts.push(
        offsetMeters(
          origin,
          crm(cp[i - 1][0], cp[i][0], cp[i + 1][0], cp[i + 2][0], t),
          crm(cp[i - 1][1], cp[i][1], cp[i + 1][1], cp[i + 2][1], t),
        ),
      );
    }
  }
  pts.push(offsetMeters(origin, 60, 67));
  return { origin, fire: pts[pts.length - 1], path: buildPath(pts), ps: 0, robot: origin, mode: "drive" };
}
function bounce(t0: number): number {
  let t = Math.min(1, t0);
  const n = 7.5625;
  const d = 2.75;
  if (t < 1 / d) return n * t * t;
  if (t < 2 / d) {
    t -= 1.5 / d;
    return n * t * t + 0.75;
  }
  if (t < 2.5 / d) {
    t -= 2.25 / d;
    return n * t * t + 0.9375;
  }
  t -= 2.625 / d;
  return n * t * t + 0.984375;
}
function sprite(rgb: string): HTMLCanvasElement {
  const o = document.createElement("canvas");
  o.width = o.height = 64;
  const g = o.getContext("2d")!;
  const r = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  r.addColorStop(0, `rgba(${rgb},1)`);
  r.addColorStop(0.4, `rgba(${rgb},.55)`);
  r.addColorStop(1, `rgba(${rgb},0)`);
  g.fillStyle = r;
  g.fillRect(0, 0, 64, 64);
  return o;
}

interface ScreenPoint {
  x: number;
  y: number;
}

function drawRobotRadar(
  ctx: CanvasRenderingContext2D,
  robot: ScreenPoint,
  fire: ScreenPoint | null,
  zoom: number,
  tilt: number,
  now: number,
  reducedMotion: boolean,
  pulseGround: boolean,
): void {
  const radius = clamp(92 * zoom, 42, 170);
  const targetDx = fire ? fire.x - robot.x : 0;
  const targetDy = fire ? fire.y - robot.y : 0;
  const radarTargetY = targetDy / tilt;
  const targetDistance = Math.hypot(targetDx, radarTargetY);
  const targetAngle = Math.atan2(radarTargetY, targetDx);
  const sweepAngle = reducedMotion ? 0 : (now / 1800) % PI2;

  ctx.save();
  ctx.translate(robot.x, robot.y);
  ctx.scale(1, tilt);
  ctx.lineWidth = Math.max(0.7, zoom);
  for (let ring = 1; ring <= 3; ring++) {
    ctx.beginPath();
    ctx.arc(0, 0, (radius * ring) / 3, 0, PI2);
    ctx.strokeStyle = `rgba(150,220,190,${ring === 3 ? 0.24 : 0.12})`;
    ctx.stroke();
  }
  ctx.strokeStyle = "rgba(150,220,190,.12)";
  ctx.beginPath();
  ctx.moveTo(-radius, 0);
  ctx.lineTo(radius, 0);
  ctx.moveTo(0, -radius);
  ctx.lineTo(0, radius);
  ctx.stroke();
  const sweep = ctx.createRadialGradient(0, 0, 0, 0, 0, radius);
  sweep.addColorStop(0, "rgba(125,255,190,.12)");
  sweep.addColorStop(1, "rgba(125,255,190,0)");
  ctx.fillStyle = sweep;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.arc(0, 0, radius, sweepAngle - 0.65, sweepAngle);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = "rgba(220,255,232,.62)";
  ctx.lineWidth = Math.max(1, 1.4 * zoom);
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(Math.cos(sweepAngle) * radius, Math.sin(sweepAngle) * radius);
  ctx.stroke();
  if (fire && targetDistance < radius) {
    const sweepAge = ((sweepAngle - targetAngle) % PI2 + PI2) % PI2;
    const glow = Math.exp(-sweepAge * 1.7);
    ctx.globalCompositeOperation = "lighter";
    ctx.fillStyle = `rgba(255,154,73,${0.35 + 0.65 * glow})`;
    ctx.shadowColor = "#ff9a49";
    ctx.shadowBlur = 8 * zoom;
    ctx.beginPath();
    ctx.arc(targetDx, radarTargetY, 3.2 * zoom, 0, PI2);
    ctx.fill();
    ctx.shadowBlur = 0;
    if (sweepAge < 0.7) {
      ctx.globalAlpha = 1 - sweepAge / 0.7;
      ctx.strokeStyle = "#ffbd7d";
      ctx.lineWidth = Math.max(0.8, zoom);
      ctx.beginPath();
      ctx.arc(targetDx, radarTargetY, (5 + sweepAge * 18) * zoom, 0, PI2);
      ctx.stroke();
    }
  }
  ctx.restore();

  if (pulseGround) {
    for (let ring = 0; ring < 3; ring++) {
      const pulse = reducedMotion ? 0.55 : (now / 2400 + ring / 3) % 1;
      ctx.strokeStyle = `rgba(255,74,61,${(1 - pulse) * 0.55})`;
      ctx.lineWidth = Math.max(0.8, 1.4 * zoom);
      ctx.beginPath();
      ctx.ellipse(robot.x, robot.y + 3 * zoom, (10 + pulse * 55) * zoom, (10 + pulse * 55) * zoom * tilt, 0, 0, PI2);
      ctx.stroke();
    }
  }
}

function FireOverlay(props: FireOverlayProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const bloomRef = useRef<HTMLCanvasElement>(null);
  const pinRef = useRef<HTMLDivElement>(null);
  const pinImageRef = useRef<HTMLImageElement>(null);
  const tagRef = useRef<HTMLDivElement>(null);
  const unitTagRef = useRef<HTMLDivElement>(null);
  const unitRef = useRef<HTMLDivElement>(null);
  const live = useRef(props);
  const [statusText, setStatusText] = useState("");

  useEffect(() => {
    live.current = props;
  });

  useEffect(() => {
    console.debug("[FireOverlay] telemetry pump:", props.pumpOn);
  }, [props.pumpOn]);

  useEffect(() => {
    ["/icons/fire-pin.png", "/icons/fire-pin-out.png"].forEach((src) => {
      const image = new Image();
      image.src = src;
    });
  }, []);

  useEffect(() => {
    if (!props.ready) return;
    const canvas = canvasRef.current;
    const bloom = bloomRef.current;
    const pin = pinRef.current;
    const pinImage = pinImageRef.current;
    const tag = tagRef.current;
    const unitTag = unitTagRef.current;
    const unit = unitRef.current;
    const ctx = canvas?.getContext("2d");
    const bx = bloom?.getContext("2d");
    if (!canvas || !bloom || !pin || !pinImage || !tag || !unitTag || !unit || !ctx || !bx) return;

    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const spr = ["255,255,235", "255,228,130", "255,175,55", "240,115,25", "205,65,12", "120,32,10"].map(sprite);
    const smk = sprite("40,40,44");
    const stm = sprite("238,242,247");
    const dst = sprite("150,128,98");
    const heights = new Map<string, { at: number; h: number }>();
    const acc: Record<string, number> = {};
    const FL: Part[] = [];
    const SM: Part[] = [];
    const EM: Part[] = [];
    const ST: Part[] = [];
    const DU: Part[] = [];
    const SP: Part[] = [];
    const DR: Drop[] = [];
    const RG: Ring[] = [];
    let raf = 0;
    let last = performance.now();
    let phase: FirePhase = "idle";
    let intensity = 1;
    let fireKey = "";
    let outAt = 0;
    let sprayAt = 0;
    let pud = 0;
    let pinT0 = 0;
    let dash = 0;
    let lastText = "";
    let zs = 1;
    let jetFade = 0;
    let demo: DemoState | null = null;
    let prevRobot: GeoPoint | null = null;
    let hdgN = 0;
    let hdgE = 0;
    let hasHdg = false;
    let lastMoveAt = 0;
    let cssW = 0;
    let cssH = 0;

    const clearParticles = () => {
      [FL, SM, EM, ST, DU, SP, DR, RG].forEach((a) => {
        a.length = 0;
      });
    };
    const setPhase = (next: FirePhase) => {
      if (next === phase) return;
      phase = next;
      live.current.onPhaseChange?.(next);
      setStatusText(STATUS[next]);
    };
    const hideAll = () => {
      pin.style.display = "none";
      tag.style.display = "none";
      unitTag.style.display = "none";
      unit.style.display = "none";
    };
    const emit = (k: string, rate: number, dt: number) => {
      acc[k] = (acc[k] ?? 0) + rate * dt;
      const c = Math.floor(acc[k]);
      acc[k] -= c;
      return c;
    };
    const img = (im: HTMLCanvasElement, x: number, y: number, s: number, a: number) => {
      ctx.globalAlpha = a;
      ctx.drawImage(im, x - s, y - s, 2 * s, 2 * s);
    };

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      const dt = Math.min((now - last) / 1000, 0.05);
      last = now;
      const p = live.current;
      const viewer = p.viewerRef.current;
      const Cesium = p.cesiumRef.current;
      if (!viewer || !Cesium || viewer.isDestroyed()) return;
      const range = p.sprayRangeM ?? 60;
      const stopAt = range - 3;

      // ---------- inputs (live telemetry or demo simulation)
      let robotGeo = p.robot;
      let fireGeo = p.fire;
      let pump = p.pumpOn;
      if (p.demo) {
        if (!demo) {
          demo = startDemo(p.robot ?? DEMO_START);
          fireKey = "";
          const mid = offsetMeters(demo.origin, 30, 33);
          viewer.camera.flyToBoundingSphere(
            new Cesium.BoundingSphere(Cesium.Cartesian3.fromDegrees(mid.longitude, mid.latitude, 0), 80),
            { offset: new Cesium.HeadingPitchRange(0, Cesium.Math.toRadians(-50), 340), duration: 1.8 },
          );
        }
        if (demo.mode === "drive") {
          if (metersBetween(demo.robot, demo.fire) <= stopAt) {
            demo.mode = "spray";
          } else {
            demo.ps = Math.min(demo.path.len, demo.ps + DEMO_SPEED_MPS * dt);
            demo.robot = pathAt(demo.path, demo.ps);
          }
        }
        if (phase === "out" && now - outAt > DEMO_RESTART_MS) {
          demo = startDemo(demo.origin);
          fireKey = "";
        }
        robotGeo = demo.robot;
        fireGeo = demo.fire;
        pump = demo.mode === "spray";
      } else {
        demo = null;
      }

      // ---------- fire state machine
      const key = fireGeo ? `${fireGeo.latitude.toFixed(6)},${fireGeo.longitude.toFixed(6)}` : "";
      if (key !== fireKey) {
        fireKey = key;
        intensity = 1;
        outAt = 0;
        pud = 0;
        pinT0 = now;
        phase = "idle";
        clearParticles();
      }
      if (!fireGeo) {
        setPhase("idle");
      } else if (phase !== "out") {
        const dist = robotGeo ? metersBetween(robotGeo, fireGeo) : Number.POSITIVE_INFINITY;
        if (pump && dist <= range) {
          if (phase !== "spraying") sprayAt = now;
          setPhase("spraying");
          intensity -= dt / EXTINGUISH_SECONDS;
          if (intensity <= 0) {
            intensity = 0;
            outAt = now;
            setPhase("out");
          }
        } else {
          setPhase("tracking");
        }
      }

      // ---------- canvas sizing
      const dpr = window.devicePixelRatio || 1;
      if (canvas.clientWidth !== cssW || canvas.clientHeight !== cssH) {
        cssW = canvas.clientWidth;
        cssH = canvas.clientHeight;
        canvas.width = Math.round(cssW * dpr);
        canvas.height = Math.round(cssH * dpr);
        bloom.width = Math.ceil(cssW / 4);
        bloom.height = Math.ceil(cssH / 4);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssW, cssH);
      bx.clearRect(0, 0, bloom.width, bloom.height);

      let pres = 1;
      if (phase === "out") {
        const since = now - outAt;
        pres = since < OUT_VISIBLE_MS ? 1 : Math.max(0, 1 - (since - OUT_VISIBLE_MS) / 1200);
      }
      // ---------- projection
      const occluder = new Cesium.EllipsoidalOccluder(Cesium.Ellipsoid.WGS84, viewer.camera.positionWC);
      const toScreen = (g: GeoPoint) => {
        const k = `${g.latitude.toFixed(5)},${g.longitude.toFixed(5)}`;
        let cached = heights.get(k);
        if (!cached || now - cached.at > 500) {
          const h =
            viewer.scene.globe.getHeight(Cesium.Cartographic.fromDegrees(g.longitude, g.latitude)) ??
            cached?.h ??
            0;
          if (heights.size > 80) heights.clear();
          cached = { at: now, h };
          heights.set(k, cached);
        }
        const pos = Cesium.Cartesian3.fromDegrees(g.longitude, g.latitude, cached.h);
        if (!occluder.isPointVisible(pos)) return null;
        const s = Cesium.SceneTransforms.worldToWindowCoordinates(viewer.scene, pos);
        return s ? { x: s.x, y: s.y } : null;
      };
      const fs = fireGeo ? toScreen(fireGeo) : null;
      const rs = robotGeo ? toScreen(robotGeo) : null;
      const tilt = clamp(Math.sin(-viewer.camera.pitch), 0.25, 1);
      if (!fireGeo || phase === "idle" || pres <= 0) {
        hideAll();
        if (robotGeo && rs) {
          const east10 = toScreen(offsetMeters(robotGeo, 0, 10));
          const north10 = toScreen(offsetMeters(robotGeo, 10, 0));
          const eastScale = east10 ? Math.hypot(east10.x - rs.x, east10.y - rs.y) : 0;
          const northScale = north10
            ? Math.hypot(north10.x - rs.x, north10.y - rs.y) / tilt
            : 0;
          const radarZoom = clamp(Math.max(eastScale, northScale) / 10 / 6 || 1, 0.35, 3.5);
          drawRobotRadar(ctx, rs, null, radarZoom, tilt, now, calm, true);
        }
        return;
      }
      if (!fs) {
        hideAll();
        return;
      }
      // pixels per meter -> Z (1 = 6 px/m), tilt from camera pitch
      const e10 = toScreen(offsetMeters(fireGeo, 0, 10));
      const n10 = toScreen(offsetMeters(fireGeo, 10, 0));
      if (e10 || n10) {
        const a = e10 ? Math.hypot(e10.x - fs.x, e10.y - fs.y) : 0;
        const b = n10 ? Math.hypot(n10.x - fs.x, n10.y - fs.y) / tilt : 0;
        zs += (clamp(Math.max(a, b) / 10 / 6, 0.35, 3.5) - zs) * (1 - Math.exp(-8 * dt));
      }
      const Z = zs;
      const jetOn = !!rs && pump && phase !== "out";
      if (jetOn) jetFade = Math.min(1, jetFade + dt / 0.12);
      else jetFade = Math.max(0, jetFade - dt / 0.4);
      const jetLanding = rs
        ? (() => {
            const dx = fs.x - rs.x;
            const dy = fs.y - rs.y;
            const distance = Math.hypot(dx, dy) || 1;
            const reach = Math.min(1, (range * Z * 6) / distance);
            return { x: rs.x + dx * reach, y: rs.y + dy * reach - 16 * Z };
          })()
        : { x: fs.x, y: fs.y - 16 * Z };
      const fl = 0.85 + 0.15 * Math.sin(now / 70) + 0.08 * Math.sin(now / 31);
      const rate = calm ? 0.5 : 1;
      const burn = phase !== "out" ? intensity : 0;
      const dm = robotGeo ? Math.round(metersBetween(robotGeo, fireGeo)) : null;
      let ang = 0;
      let moving = false;
      if (rs && robotGeo) {
        let hs: { x: number; y: number } | null = null;
        if (demo) {
          hs = toScreen(pathAt(demo.path, Math.min(demo.path.len, demo.ps + 1.5)));
          moving = demo.mode === "drive";
        } else {
          // live mode: heading from real movement, facing the fire while spraying or before any movement
          const cosLat = Math.cos(robotGeo.latitude * (Math.PI / 180));
          if (prevRobot) {
            const mn = (robotGeo.latitude - prevRobot.latitude) * 111_320;
            const me = (robotGeo.longitude - prevRobot.longitude) * 111_320 * cosLat;
            const md = Math.hypot(mn, me);
            if (md > 0.4) {
              hdgN = mn / md;
              hdgE = me / md;
              hasHdg = true;
              lastMoveAt = now;
              prevRobot = robotGeo;
            }
          } else {
            prevRobot = robotGeo;
          }
          moving = now - lastMoveAt < 1500;
          if (jetOn || !hasHdg) {
            const fn = (fireGeo.latitude - robotGeo.latitude) * 111_320;
            const fe = (fireGeo.longitude - robotGeo.longitude) * 111_320 * cosLat;
            const fd = Math.hypot(fn, fe) || 1;
            hdgN = fn / fd;
            hdgE = fe / fd;
          }
          hs = toScreen(offsetMeters(robotGeo, hdgN * 1.5, hdgE * 1.5));
        }
        if (hs) ang = Math.atan2(hs.y - rs.y, hs.x - rs.x);
      }
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const ell = (x: number, y: number, rx: number) => {
        ctx.beginPath();
        ctx.ellipse(x, y, rx, rx * tilt, 0, 0, PI2);
      };

      if (rs) {
        drawRobotRadar(ctx, rs, phase === "out" ? null : fs, Z, tilt, now, calm, dm === null || dm > range);
      }

      // ---------- light pools
      ctx.globalCompositeOperation = "lighter";
      if (intensity > 0.02) {
        const R = 190 * Z;
        const g = ctx.createRadialGradient(fs.x, fs.y, 0, fs.x, fs.y, R);
        g.addColorStop(0, `rgba(255,150,50,${0.55 * intensity * fl})`);
        g.addColorStop(0.5, `rgba(255,100,25,${0.2 * intensity * fl})`);
        g.addColorStop(1, "rgba(255,80,20,0)");
        ctx.fillStyle = g;
        ctx.fillRect(fs.x - R, fs.y - R, 2 * R, 2 * R);
      }
      if (rs) {
        const lr = 80 * Z;
        const lg = ctx.createRadialGradient(rs.x, rs.y, 0, rs.x, rs.y, lr);
        lg.addColorStop(0, Math.floor(now / 180) % 2 ? "rgba(255,50,40,.4)" : "rgba(60,120,255,.4)");
        lg.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = lg;
        ctx.fillRect(rs.x - lr, rs.y - lr, 2 * lr, 2 * lr);
        ctx.save();
        ctx.translate(rs.x, rs.y);
        ctx.rotate(ang);
        const hg = ctx.createLinearGradient(30 * Z, 0, 170 * Z, 0);
        hg.addColorStop(0, "rgba(255,245,200,.35)");
        hg.addColorStop(1, "rgba(255,245,200,0)");
        ctx.fillStyle = hg;
        ctx.beginPath();
        ctx.moveTo(30 * Z, -6 * Z);
        ctx.lineTo(170 * Z, -42 * Z);
        ctx.lineTo(170 * Z, 42 * Z);
        ctx.lineTo(30 * Z, 6 * Z);
        ctx.fill();
        ctx.restore();
      }
      ctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = 1;

      // ---------- wet puddle
      if (jetOn) pud = Math.min(1, pud + dt / 6);
      if (pud > 0) {
        const pr = 70 * Z * pud * pres;
        ctx.save();
        ctx.translate(jetLanding.x, jetLanding.y);
        ctx.scale(1, tilt);
        ctx.translate(-jetLanding.x, -jetLanding.y);
        const pg = ctx.createRadialGradient(jetLanding.x, jetLanding.y, 0, jetLanding.x, jetLanding.y, pr);
        pg.addColorStop(0, "rgba(18,34,58,.65)");
        pg.addColorStop(0.7, "rgba(18,34,58,.45)");
        pg.addColorStop(1, "rgba(18,34,58,0)");
        ctx.fillStyle = pg;
        ctx.beginPath();
        ctx.arc(jetLanding.x, jetLanding.y, pr, 0, PI2);
        ctx.fill();
        ctx.globalCompositeOperation = "lighter";
        const rf = ctx.createRadialGradient(jetLanding.x, jetLanding.y, 0, jetLanding.x, jetLanding.y, pr * 0.8);
        rf.addColorStop(0, `rgba(255,140,50,${0.3 * intensity * fl * pud})`);
        rf.addColorStop(1, "rgba(255,140,50,0)");
        ctx.fillStyle = rf;
        ctx.beginPath();
        ctx.arc(jetLanding.x, jetLanding.y, pr * 0.8, 0, PI2);
        ctx.fill();
        ctx.restore();
        ctx.globalCompositeOperation = "source-over";
      }
      for (let i = RG.length - 1; i >= 0; i--) {
        const g2 = RG[i];
        g2.a += dt / 0.9;
        if (g2.a >= 1) {
          RG.splice(i, 1);
          continue;
        }
        ctx.strokeStyle = `rgba(190,225,255,${0.5 * (1 - g2.a)})`;
        ctx.lineWidth = 1;
        ell(g2.x, g2.y, (3 + g2.a * 16) * Z);
        ctx.stroke();
      }
      if (jetOn && pud > 0.1 && Math.random() < dt * 14) {
        RG.push({ x: jetLanding.x + rand(-1, 1) * 55 * Z * pud, y: jetLanding.y + rand(-1, 1) * 20 * Z * pud * tilt * 2.6, a: 0 });
      }

      // ---------- ripples
      const rgb = phase === "out" ? "34,168,92" : "236,43,32";
      ctx.lineWidth = 2.1 * Z;
      if (phase === "out") {
        const k = clamp((now - outAt) / 1500, 0, 1);
        if (k < 1) {
          ctx.strokeStyle = `rgba(${rgb},${(1 - k) * 0.8 * pres})`;
          ell(fs.x, fs.y, 10 + k * 80 * Z);
          ctx.stroke();
        }
      } else {
        for (let i = 0; i < 3; i++) {
          const q = (now / 1700 + i / 3) % 1;
          ctx.strokeStyle = `rgba(${rgb},${(1 - q) * 0.7 * pres})`;
          ell(fs.x, fs.y, (8 + q * 50) * Z);
          ctx.stroke();
        }
      }

      // ---------- route line (road polyline, or straight)
      if (phase !== "out" && rs) {
        const line: { x: number; y: number }[] = [rs];
        if (demo) {
          for (let k = 0; k < demo.path.pts.length; k++) {
            if (demo.path.s[k] > demo.ps) {
              const q = toScreen(demo.path.pts[k]);
              if (q) line.push(q);
            }
          }
        } else if (p.route && p.route.length > 1 && robotGeo) {
          let best = 0;
          let bd = Number.POSITIVE_INFINITY;
          p.route.forEach((g: GeoPoint, k: number) => {
            const dd = metersBetween(robotGeo as GeoPoint, g);
            if (dd < bd) {
              bd = dd;
              best = k;
            }
          });
          for (let k = best + 1; k < p.route.length; k++) {
            const q = toScreen(p.route[k]);
            if (q) line.push(q);
          }
        } else {
          line.push(fs);
        }
        dash -= 60 * dt;
        ctx.save();
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.beginPath();
        line.forEach((q, k) => (k ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y)));
        ctx.lineWidth = 12 * Z;
        ctx.strokeStyle = "rgba(8,20,40,.55)";
        ctx.stroke();
        ctx.shadowBlur = 14;
        ctx.shadowColor = phase === "spraying" ? "#4aa8ff" : "#ff9a2a";
        ctx.lineWidth = 6.5 * Z;
        ctx.strokeStyle = phase === "spraying" ? "rgba(90,170,255,.95)" : "rgba(255,150,40,.95)";
        ctx.stroke();
        ctx.shadowBlur = 0;
        ctx.setLineDash([2, 16 * Z]);
        ctx.lineDashOffset = dash;
        ctx.lineWidth = 3 * Z;
        ctx.strokeStyle = "rgba(255,255,255,.9)";
        ctx.stroke();
        ctx.restore();
      }
      if (rs) {
        ctx.fillStyle = "rgba(0,0,0,.4)";
        ctx.beginPath();
        ctx.ellipse(rs.x + 4, rs.y + 8 * Z, 58 * Z, 17 * Z, ang, 0, PI2);
        ctx.fill();
      }

      // ---------- emitters
      const wind = jetOn && rs ? (fs.x > rs.x ? 22 : -22) : 10;
      for (let n = emit("f", 250 * burn * rate, dt); n > 0; n--) {
        const sc = 0.45 + 0.55 * intensity;
        FL.push({
          x: fs.x + rand(-12, 12) * Z * sc, y: fs.y + rand(-3, 3),
          vx: rand(-14, 14) + wind, vy: -rand(45, 95) * Z * sc, a: 0, l: rand(0.55, 0.95), s: rand(14, 26) * Z * sc,
        });
      }
      const smokeRate = phase === "out" ? Math.max(0, 1 - (now - outAt) / 4500) * 16 : 22 * burn;
      for (let n = emit("s", smokeRate * rate, dt); n > 0; n--) {
        SM.push({
          x: fs.x + rand(-8, 8) * Z, y: fs.y - 18 * Z, vx: rand(8, 26), vy: -rand(18, 38) * Z,
          a: 0, l: rand(2.2, 3.6), s: rand(12, 22) * Z, im: phase === "out" ? stm : smk,
        });
      }
      for (let n = emit("e", 11 * burn * rate, dt); n > 0; n--) {
        EM.push({ x: fs.x + rand(-10, 10) * Z, y: fs.y - 10 * Z, vx: rand(-30, 30), vy: -rand(60, 150) * Z, a: 0, l: rand(0.9, 1.6), s: 0 });
      }
      if (rs && moving) {
        for (let n = emit("d", 45, dt); n > 0; n--) {
          DU.push({ x: rs.x - ca * 36 * Z + rand(-6, 6) * Z, y: rs.y - sa * 36 * Z + 8 * Z, vx: rand(-12, 12), vy: -rand(6, 20), a: 0, l: rand(0.9, 1.5), s: rand(8, 14) * Z });
        }
      }
      let nz = { x: 0, y: 0 };
      let tg = { x: 0, y: 0 };
      let jet = 0;
      let arc = 0;
      let cx = 0;
      let cy = 0;
      const spraying = jetOn && !!rs;
      if (spraying && rs) {
        const tdx = fs.x - rs.x;
        const tdy = fs.y - rs.y;
        const tl = Math.hypot(tdx, tdy) || 1;
        nz = { x: rs.x + (tdx / tl) * 12 * Z, y: rs.y + (tdy / tl) * 12 * Z - 20 * Z };
        const physicalReachPx = range * Z * 6;
        const reach = Math.min(1, physicalReachPx / tl);
        tg = {
          x: rs.x + tdx * reach,
          y: rs.y + tdy * reach - (reach < 1 ? 16 * Z : 16 * Z),
        };
        const len = Math.hypot(tg.x - nz.x, tg.y - nz.y);
        arc = (clamp(len * 0.22, 12, 60) * Z) / 1.2;
        cx = (nz.x + tg.x) / 2;
        cy = (nz.y + tg.y) / 2 - arc;
        jet = jetFade;
      }
      const bz = (t: number) => {
        const u = 1 - t;
        return { x: u * u * nz.x + 2 * u * t * cx + t * t * tg.x, y: u * u * nz.y + 2 * u * t * cy + t * t * tg.y };
      };
      if (jetOn) {
        const sx = spraying ? tg.x : fs.x;
        const sy = spraying ? tg.y : fs.y - 16 * Z;
        for (let n = emit("w", calm ? 120 : 300, dt); n > 0 && spraying; n--) DR.push({ t: 0, l: rand(0.4, 0.55), sp: rand(-1, 1), sz: (rand(1.2, 3) * Z) / 1.2 });
        for (let n = emit("p", 55, dt); n > 0; n--) ST.push({ x: sx + rand(-14, 14) * Z, y: sy + rand(-4, 8) * Z, vx: rand(-12, 12), vy: -rand(30, 70) * Z, a: 0, l: rand(1.2, 2), s: rand(14, 24) * Z });
        for (let n = emit("x", 45, dt); n > 0; n--) {
          const aa = rand(-2.6, -0.55);
          const sp = rand(60, 170) * Z;
          SP.push({ x: sx + rand(-8, 8) * Z, y: sy + 6 * Z, vx: Math.cos(aa) * sp, vy: Math.sin(aa) * sp, a: 0, l: rand(0.35, 0.7), s: 0 });
        }
      }

      // ---------- dust, smoke (lit by fire)
      for (let i = DU.length - 1; i >= 0; i--) {
        const u = DU[i];
        u.a += dt / u.l;
        if (u.a >= 1) { DU.splice(i, 1); continue; }
        u.x += u.vx * dt;
        u.y += u.vy * dt;
        img(dst, u.x, u.y, u.s * (1 + u.a * 2.5), 0.28 * (1 - u.a));
      }
      for (let i = SM.length - 1; i >= 0; i--) {
        const q = SM[i];
        q.a += dt / q.l;
        if (q.a >= 1) { SM.splice(i, 1); continue; }
        q.x += q.vx * dt;
        q.y += q.vy * dt;
        const im = q.im ?? smk;
        img(im, q.x, q.y, q.s * (1 + q.a * 3.2), 0.32 * (1 - q.a) * Math.min(1, q.a * 5));
        if (im === smk && q.a < 0.35) {
          ctx.globalCompositeOperation = "lighter";
          img(spr[4], q.x, q.y, q.s * (1 + q.a * 3.2), 0.12 * (1 - q.a / 0.35) * intensity);
          ctx.globalCompositeOperation = "source-over";
        }
      }

      // ---------- flames, glare, embers
      ctx.globalCompositeOperation = "lighter";
      if (burn > 0.02) {
        img(spr[3], fs.x, fs.y - 34 * Z * burn, 60 * Z * burn, 0.3 * fl * burn);
        img(spr[1], fs.x, fs.y - 6 * Z, 22 * Z * burn, 0.55 * fl * burn);
        const ag = ctx.createLinearGradient(fs.x - 150 * Z, 0, fs.x + 150 * Z, 0);
        ag.addColorStop(0, "rgba(255,170,80,0)");
        ag.addColorStop(0.5, `rgba(255,200,120,${0.5 * burn * fl})`);
        ag.addColorStop(1, "rgba(255,170,80,0)");
        ctx.globalAlpha = 1;
        ctx.fillStyle = ag;
        ctx.fillRect(fs.x - 150 * Z, fs.y - 22 * Z, 300 * Z, 3 * Z);
      }
      for (let i = FL.length - 1; i >= 0; i--) {
        const q = FL[i];
        q.a += dt / q.l;
        if (q.a >= 1) { FL.splice(i, 1); continue; }
        q.x += (q.vx + Math.sin(now / 90 + i) * 10) * dt;
        q.y += q.vy * dt;
        img(spr[Math.min(5, Math.floor(q.a * 6))], q.x, q.y, q.s * (1 - q.a * 0.45), 0.85 * Math.pow(1 - q.a, 1.2) * fl);
      }
      for (let i = EM.length - 1; i >= 0; i--) {
        const q = EM[i];
        q.a += dt / q.l;
        if (q.a >= 1) { EM.splice(i, 1); continue; }
        q.x += (q.vx + Math.sin(now / 120 + i) * 18) * dt;
        q.y += q.vy * dt;
        ctx.globalAlpha = (1 - q.a) * (0.6 + 0.4 * Math.sin(now / 40 + i));
        ctx.strokeStyle = "#ffb347";
        ctx.lineWidth = 1.3 * Z;
        ctx.beginPath();
        ctx.moveTo(q.x - q.vx * 0.04, q.y - q.vy * 0.04);
        ctx.lineTo(q.x, q.y);
        ctx.stroke();
      }
      ctx.globalCompositeOperation = "source-over";

      // ---------- water jet
      if (spraying) {
        ctx.save();
        ctx.lineCap = "round";
        ctx.strokeStyle = "rgba(205,235,255,.55)";
        ctx.lineWidth = (3.2 * Z) / 1.2;
        ctx.shadowBlur = 8;
        ctx.shadowColor = "#7cc4ff";
        ctx.beginPath();
        const m0 = bz(0);
        ctx.moveTo(m0.x, m0.y);
        for (let t = 0.05; t <= jet + 0.001; t += 0.05) {
          const m = bz(t);
          ctx.lineTo(m.x, m.y);
        }
        ctx.stroke();
        ctx.restore();
        const dxl = tg.x - nz.x;
        const dyl = tg.y - nz.y;
        const dl = Math.hypot(dxl, dyl) || 1;
        const px = -dyl / dl;
        const py = dxl / dl;
        for (let i = DR.length - 1; i >= 0; i--) {
          const o = DR[i];
          o.t += dt / o.l;
          if (o.t >= 1) { DR.splice(i, 1); continue; }
          const tt = o.t * jet;
          const b = bz(tt);
          const sp = o.sp * tt * 9 * Z;
          ctx.globalAlpha = (o.t < 0.8 ? 0.85 : (1 - o.t) * 4) * 0.85;
          ctx.fillStyle = "#d8efff";
          ctx.beginPath();
          ctx.arc(b.x + px * sp, b.y + py * sp, o.sz, 0, PI2);
          ctx.fill();
        }
      }
      for (let i = ST.length - 1; i >= 0; i--) {
        const q = ST[i];
        q.a += dt / q.l;
        if (q.a >= 1) { ST.splice(i, 1); continue; }
        q.x += q.vx * dt;
        q.y += q.vy * dt;
        img(stm, q.x, q.y, q.s * (1 + q.a * 2.6), 0.4 * (1 - q.a) * Math.min(1, q.a * 6));
      }
      for (let i = SP.length - 1; i >= 0; i--) {
        const q = SP[i];
        q.a += dt / q.l;
        if (q.a >= 1) { SP.splice(i, 1); continue; }
        q.vy += 420 * dt;
        q.x += q.vx * dt;
        q.y += q.vy * dt;
        ctx.globalAlpha = (1 - q.a) * 0.9;
        ctx.fillStyle = "#cfeaff";
        ctx.beginPath();
        ctx.arc(q.x, q.y, 1.6 * Z, 0, PI2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;

      // ---------- location pin: drop-in, float, breathing, halo, sonar, leader line
      const td = (now - pinT0) / 1000;
      const dropY = -(1 - bounce(td)) * 280;
      const bob = Math.sin(now / 380) * clamp(td - 1.1, 0, 1) * 7;
      const pc =
        1 + 0.06 * Math.sin(now / 260) * clamp(td - 1, 0, 1) + (phase === "out" ? 0.4 * Math.max(0, 1 - (now - outAt) / 330) : 0);
      const psc = clamp(Z * 1.25, 1.1, 2.2);
      const tipY = fs.y + dropY + bob;
      const ss = clamp(1 + (dropY + bob) / 320, 0.3, 1.2);
      ctx.fillStyle = `rgba(0,0,0,${0.38 * pres * ss})`;
      ell(fs.x, fs.y + 3, 24 * Z * ss);
      ctx.fill();
      const pcy = tipY - 27 * psc * pc;
      const hr = (95 * Z * psc) / 1.9;
      ctx.globalCompositeOperation = "lighter";
      const hg3 = ctx.createRadialGradient(fs.x, pcy, 0, fs.x, pcy, hr);
      hg3.addColorStop(0, `rgba(${rgb},${0.4 * (0.7 + 0.3 * Math.sin(now / 260)) * pres})`);
      hg3.addColorStop(1, `rgba(${rgb},0)`);
      ctx.fillStyle = hg3;
      ctx.fillRect(fs.x - hr, pcy - hr, 2 * hr, 2 * hr);
      if (phase !== "out" && td > 1) {
        const pk = (now / 1100) % 1;
        ctx.strokeStyle = `rgba(${rgb},${(1 - pk) * 0.7 * pres})`;
        ctx.lineWidth = 2 * Z;
        ell(fs.x, fs.y + 3, (16 + pk * 46) * Z);
        ctx.stroke();
      }
      ctx.globalCompositeOperation = "source-over";
      const lg2 = ctx.createLinearGradient(0, tipY, 0, fs.y);
      lg2.addColorStop(0, `rgba(${rgb},${0.9 * pres})`);
      lg2.addColorStop(1, `rgba(${rgb},0)`);
      ctx.strokeStyle = lg2;
      ctx.lineWidth = 2 * Z;
      ctx.beginPath();
      ctx.moveTo(fs.x, tipY);
      ctx.lineTo(fs.x, fs.y - 6 * Z);
      ctx.stroke();

      // ---------- bloom copy
      bx.drawImage(canvas, 0, 0, bloom.width, bloom.height);

      // ---------- DOM: pin, label, fire truck
      pin.style.display = "block";
      pin.dataset.phase = phase;
      pinImage.src = phase === "out" ? "/icons/fire-pin-out.png" : "/icons/fire-pin.png";
      pin.style.transformOrigin = "32px 96px";
      pin.style.transform = `translate(${fs.x - 32}px,${tipY - 96}px) scale(${psc * pc})`;
      pin.style.opacity = String(pres * clamp(td * 4, 0, 1));
      const text =
        phase === "out"
          ? "FIRE OUT • SIGNAL STOPPED"
          : phase === "spraying"
            ? `SPRAYING • ${dm ?? "--"} m • ${Math.round((1 - intensity) * 100)}%`
            : pump
              ? "PUMP ON • MOVE CLOSER"
              : `FIRE SIGNAL • ${dm ?? "--"} m`;
      if (text !== lastText) {
        tag.textContent = text;
        lastText = text;
      }
      tag.style.display = "block";
      tag.style.opacity = String(pres);
      tag.dataset.phase = phase;
      const tagRect = tag.getBoundingClientRect();
      const chipWidth = tagRect.width || 150;
      const chipHeight = tagRect.height || 24;
      const pinHeadTop = tipY - 36 * psc * pc;
      let chipX = fs.x;
      let chipTop = rs && rs.y < fs.y ? fs.y + 14 : pinHeadTop - 8 - chipHeight;
      const aboveFire = !(rs && rs.y < fs.y);
      if (rs) {
        const truckScale = clamp(Z / 1.1, 0.5, 2.2);
        const truckHalfW = 60 * truckScale;
        const truckHalfH = 26 * truckScale;
        const truckLeft = rs.x - truckHalfW;
        const truckRight = rs.x + truckHalfW;
        const truckTop = rs.y - truckHalfH;
        const truckBottom = rs.y + truckHalfH;
        const chipLeft = chipX - chipWidth / 2;
        const chipRight = chipX + chipWidth / 2;
        const intersectsTruck =
          chipRight >= truckLeft &&
          chipLeft <= truckRight &&
          chipTop + chipHeight >= truckTop &&
          chipTop <= truckBottom;
        if (intersectsTruck) {
          const leftOption = truckLeft - chipWidth / 2 - 8;
          const rightOption = truckRight + chipWidth / 2 + 8;
          chipX = leftOption >= 8 ? leftOption + chipWidth / 2 : rightOption + chipWidth / 2;
        }
      }
      chipX = clamp(chipX, chipWidth / 2 + 8, cssW - chipWidth / 2 - 8);
      if (aboveFire) {
        tag.style.transform = `translate(${chipX}px,${chipTop + chipHeight}px) translateX(-50%) translateY(-100%)`;
      } else {
        tag.style.transform = `translate(${chipX}px,${chipTop}px) translateX(-50%)`;
      }
      if (rs) {
        const deg = (ang * 180) / Math.PI;
        const flip = Math.abs(deg) > 90 ? " scaleY(-1)" : "";
        const truckScale = clamp(Z / 1.1, 0.5, 2.2);
        unit.style.display = "block";
        unit.style.transform = `translate(${rs.x - 60}px,${rs.y - 26}px) rotate(${deg}deg)${flip} scale(${truckScale})`;

        const robotLabel = (p.robotLabel ?? "").trim().toUpperCase();
        const safeLabel = /^[A-Z0-9._ -]+$/.test(robotLabel) && robotLabel.length > 0
          ? robotLabel
          : "ROBOT";
        unitTag.classList.remove("no-second-line");
        const unitTagText = `FIRELINE • ${safeLabel}|PUMP ${p.pumpOn ? "ON" : "OFF"}`;
        if (unitTag.dataset.text !== unitTagText) {
          unitTag.replaceChildren();
          const name = document.createElement("span");
          name.className = "fire-unit-tag-name";
          name.textContent = `FIRELINE • ${safeLabel}`;
          const pump = document.createElement("span");
          pump.className = "fire-unit-tag-pump";
          pump.textContent = `PUMP ${p.pumpOn ? "ON" : "OFF"}`;
          unitTag.append(name, pump);
          unitTag.dataset.text = unitTagText;
        }
        unitTag.style.display = "block";
        unitTag.style.opacity = String(pres);

        const belowTop = rs.y + 34 * truckScale;
        let unitTop = belowTop;
        let unitAbove = false;
        unitTag.style.transform = `translate(${rs.x}px,${belowTop}px) translateX(-50%)`;
        let unitRect = unitTag.getBoundingClientRect();
        const intersectsRect = (
          rect: DOMRect,
          left: number,
          top: number,
          right: number,
          bottom: number,
        ) =>
          rect.right >= left &&
          rect.left <= right &&
          rect.bottom >= top &&
          rect.top <= bottom;
        const fireTagRect = tag.getBoundingClientRect();
        const pinRect = pin.getBoundingClientRect();
        const truckRect = {
          left: rs.x - 60 * truckScale,
          right: rs.x + 60 * truckScale,
          top: rs.y - 26 * truckScale,
          bottom: rs.y + 26 * truckScale,
        };
        const intersectsProtected =
          intersectsRect(unitRect, fireTagRect.left, fireTagRect.top, fireTagRect.right, fireTagRect.bottom) ||
          intersectsRect(unitRect, pinRect.left, pinRect.top, pinRect.right, pinRect.bottom) ||
          intersectsRect(unitRect, truckRect.left, truckRect.top, truckRect.right, truckRect.bottom);

        if (intersectsProtected) {
          unitTop = rs.y - 34 * truckScale;
          unitAbove = true;
          unitTag.style.transform = `translate(${rs.x}px,${unitTop}px) translateX(-50%) translateY(-100%)`;
          unitRect = unitTag.getBoundingClientRect();
          const stillIntersects =
            intersectsRect(unitRect, fireTagRect.left, fireTagRect.top, fireTagRect.right, fireTagRect.bottom) ||
            intersectsRect(unitRect, pinRect.left, pinRect.top, pinRect.right, pinRect.bottom) ||
            intersectsRect(unitRect, truckRect.left, truckRect.top, truckRect.right, truckRect.bottom);
          if (stillIntersects) unitTag.classList.add("no-second-line");
        }

        unitRect = unitTag.getBoundingClientRect();
        const unitX = clamp(
          rs.x,
          unitRect.width / 2 + 8,
          cssW - unitRect.width / 2 - 8,
        );
        unitTag.style.transform = unitAbove
          ? `translate(${unitX}px,${unitTop}px) translateX(-50%) translateY(-100%)`
          : `translate(${unitX}px,${unitTop}px) translateX(-50%)`;
      } else {
        unit.style.display = "none";
        unitTag.style.display = "none";
      }
    };

    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      clearParticles();
    };
  }, [props.ready]);

  return (
    <>
      <div className="fire-overlay" aria-hidden="true">
        <canvas ref={canvasRef} />
        <canvas ref={bloomRef} className="fire-bloom" />
        <div ref={unitRef} className="fire-unit">
          <svg viewBox="0 0 120 52" width="120" height="52">
            <defs>
              <linearGradient id="fo-bd" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stopColor="#ff5a46" />
                <stop offset=".5" stopColor="#e02b1d" />
                <stop offset="1" stopColor="#9c120a" />
              </linearGradient>
              <linearGradient id="fo-gl" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0" stopColor="#cdeeff" />
                <stop offset="1" stopColor="#5f93b8" />
              </linearGradient>
            </defs>
            <g fill="#15181c">
              <rect x="14" y="2" width="16" height="7" rx="2" />
              <rect x="14" y="43" width="16" height="7" rx="2" />
              <rect x="52" y="2" width="16" height="7" rx="2" />
              <rect x="52" y="43" width="16" height="7" rx="2" />
              <rect x="88" y="3" width="14" height="7" rx="2" />
              <rect x="88" y="42" width="14" height="7" rx="2" />
            </g>
            <rect x="4" y="8" width="76" height="36" rx="5" fill="url(#fo-bd)" />
            <rect x="4" y="8" width="76" height="9" rx="5" fill="#fff" opacity=".14" />
            <rect x="80" y="6" width="36" height="40" rx="9" fill="#d42316" />
            <rect x="8" y="11" width="68" height="3" fill="#aab2bb" />
            <rect x="8" y="38" width="68" height="3" fill="#aab2bb" />
            <path d="M14 11v30M22 11v30M30 11v30M38 11v30M46 11v30M54 11v30M62 11v30M70 11v30" stroke="#7d858f" strokeWidth="1.4" />
            <rect x="6" y="24" width="72" height="4" fill="#fff" opacity=".85" />
            <rect x="6" y="29" width="72" height="2.5" fill="#ffc83d" />
            <circle cx="20" cy="20" r="6" fill="#2a2d31" />
            <circle cx="20" cy="20" r="3.6" fill="#e9a91a" />
            <circle cx="58" cy="26" r="7" fill="#3a3f46" />
            <rect x="58" y="24.5" width="16" height="3.4" rx="1.7" fill="#aab3bd" />
            <path d="M98 11h10q4 3 4 8v14q0 5-4 8H98z" fill="url(#fo-gl)" />
            <rect x="88" y="9" width="6" height="13" rx="2" className="fire-b1" />
            <rect x="88" y="30" width="6" height="13" rx="2" className="fire-b2" />
            <rect x="114" y="12" width="3" height="8" rx="1.5" fill="#fff6c8" />
            <rect x="114" y="32" width="3" height="8" rx="1.5" fill="#fff6c8" />
            <rect x="101" y="2" width="7" height="3" rx="1" fill="#222" />
            <rect x="101" y="47" width="7" height="3" rx="1" fill="#222" />
          </svg>
        </div>
        <div ref={unitTagRef} className="fire-unit-tag" />
        <div ref={pinRef} className="fire-pin">
          <img ref={pinImageRef} src="/icons/fire-pin.png" draggable={false} alt="" />
        </div>
        <div ref={tagRef} className="fire-tag" />
      </div>
      <span className="visually-hidden" role="status" aria-live="polite">
        {statusText}
      </span>
    </>
  );
}

export default memo(FireOverlay);
