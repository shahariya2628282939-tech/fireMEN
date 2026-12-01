/**
 * Realistic water jet drawn on a canvas that is centred on the truck's nozzle.
 * Droplets leave the nozzle on a ballistic arc, land on the fire and burst into mist.
 * `setTarget` is called every frame with the fire's screen offset, so the jet keeps
 * pointing at the fire while the map rotates.
 */

export interface WaterSprayTarget {
  /** Fire position relative to the nozzle, in canvas pixels. */
  x: number;
  y: number;
}

export interface WaterSpray {
  setTarget(target: WaterSprayTarget | null): void;
  destroy(): void;
}

interface Drop {
  age: number;
  flight: number;
  sx: number;
  sy: number;
  ex: number;
  ey: number;
  arc: number;
  size: number;
  prevX: number;
  prevY: number;
}

interface Mist {
  x: number;
  y: number;
  vx: number;
  vy: number;
  age: number;
  life: number;
  size: number;
}

export const SPRAY_CANVAS_SIZE = 380;
/** Nozzle height above the marker origin (centre of the truck icon), in px. */
const NOZZLE_Y = 26;

export function createWaterSpray(canvas: HTMLCanvasElement): WaterSpray {
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Unable to create the water spray canvas.");

  const size = SPRAY_CANVAS_SIZE;
  const centre = size / 2;
  const drops: Drop[] = [];
  const mist: Mist[] = [];
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let target: WaterSprayTarget | null = null;
  let frame = 0;
  let previousTime = 0;
  let emitRemainder = 0;
  let disposed = false;

  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = size * ratio;
  canvas.height = size * ratio;

  const emit = (count: number) => {
    if (!target) return;
    const length = Math.hypot(target.x, target.y);
    const arc = Math.min(46, 8 + length * 0.2);
    for (let index = 0; index < count; index += 1) {
      // Jets are not laser straight: spread grows a little with distance.
      const spread = (Math.random() - 0.5) * Math.min(14, 3 + length * 0.07);
      const along = 0.94 + Math.random() * 0.12;
      const normalX = length > 0 ? -target.y / length : 0;
      const normalY = length > 0 ? target.x / length : 0;
      drops.push({
        age: 0,
        flight: 0.42 + Math.random() * 0.16,
        sx: centre,
        sy: centre - NOZZLE_Y,
        ex: centre + target.x * along + normalX * spread,
        ey: centre - NOZZLE_Y + target.y * along + normalY * spread,
        arc: arc * (0.85 + Math.random() * 0.3),
        size: 1.3 + Math.random() * 2.2,
        prevX: centre,
        prevY: centre - NOZZLE_Y,
      });
    }
  };

  const burst = (x: number, y: number) => {
    if (Math.random() > 0.3) return;
    for (let index = 0; index < 2; index += 1) {
      mist.push({
        x: x + (Math.random() - 0.5) * 10,
        y: y + (Math.random() - 0.5) * 6,
        vx: (Math.random() - 0.5) * 26,
        vy: -(8 + Math.random() * 22),
        age: 0,
        life: 0.7 + Math.random() * 0.7,
        size: 3 + Math.random() * 5,
      });
    }
  };

  const render = (now: number) => {
    frame = 0;
    if (disposed) return;
    const dt = previousTime ? Math.min((now - previousTime) / 1000, 0.05) : 1 / 60;
    previousTime = now;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, size, size);

    if (target) {
      emitRemainder += 190 * dt;
      const count = Math.floor(emitRemainder);
      emitRemainder -= count;
      emit(count);
    }

    context.globalCompositeOperation = "lighter";
    context.lineCap = "round";
    for (let index = drops.length - 1; index >= 0; index -= 1) {
      const drop = drops[index];
      drop.age += dt;
      const t = drop.age / drop.flight;
      if (t >= 1) {
        burst(drop.ex, drop.ey);
        drops.splice(index, 1);
        continue;
      }
      const x = drop.sx + (drop.ex - drop.sx) * t;
      const y = drop.sy + (drop.ey - drop.sy) * t - drop.arc * 4 * t * (1 - t);
      const alpha = Math.min(1, t * 8) * (t > 0.85 ? (1 - t) / 0.15 : 1);
      context.strokeStyle = `rgba(190,228,255,${0.78 * alpha})`;
      context.lineWidth = drop.size;
      context.shadowBlur = 6;
      context.shadowColor = "rgba(110,190,255,.9)";
      context.beginPath();
      context.moveTo(drop.prevX, drop.prevY);
      context.lineTo(x, y);
      context.stroke();
      drop.prevX = x;
      drop.prevY = y;
    }
    context.shadowBlur = 0;

    if (target && drops.length > 0) {
      // Soft body of the jet so it reads as a continuous stream, not loose dots.
      const gradient = context.createLinearGradient(
        centre, centre - NOZZLE_Y, centre + target.x, centre - NOZZLE_Y + target.y,
      );
      gradient.addColorStop(0, "rgba(170,220,255,.20)");
      gradient.addColorStop(1, "rgba(220,242,255,.05)");
      context.strokeStyle = gradient;
      context.lineWidth = 7;
      context.beginPath();
      context.moveTo(centre, centre - NOZZLE_Y);
      context.quadraticCurveTo(
        centre + target.x / 2,
        centre - NOZZLE_Y + target.y / 2 - Math.min(40, 7 + Math.hypot(target.x, target.y) * 0.18),
        centre + target.x,
        centre - NOZZLE_Y + target.y,
      );
      context.stroke();
    }

    context.globalCompositeOperation = "source-over";
    for (let index = mist.length - 1; index >= 0; index -= 1) {
      const puff = mist[index];
      puff.age += dt;
      if (puff.age >= puff.life) {
        mist.splice(index, 1);
        continue;
      }
      puff.x += puff.vx * dt;
      puff.y += puff.vy * dt;
      const progress = puff.age / puff.life;
      context.globalAlpha = (1 - progress) * 0.3;
      context.fillStyle = "rgba(226,243,255,1)";
      context.beginPath();
      context.arc(puff.x, puff.y, puff.size * (1 + progress * 2.4), 0, Math.PI * 2);
      context.fill();
    }
    context.globalAlpha = 1;

    if (!reducedMotion && (target || drops.length > 0 || mist.length > 0)) {
      frame = window.requestAnimationFrame(render);
    } else {
      previousTime = 0;
      context.clearRect(0, 0, size, size);
    }
  };

  const schedule = () => {
    if (!disposed && frame === 0) frame = window.requestAnimationFrame(render);
  };

  return {
    setTarget(next) {
      if (disposed) return;
      target = next;
      if (next) schedule();
    },
    destroy() {
      disposed = true;
      if (frame !== 0) window.cancelAnimationFrame(frame);
      frame = 0;
      drops.length = 0;
      mist.length = 0;
      context.clearRect(0, 0, size, size);
    },
  };
}
