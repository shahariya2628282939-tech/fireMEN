import type { FirePhase } from "./fire-phase";

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  age: number;
  lifetime: number;
  size: number;
  type: "smoke" | "ember" | "steam";
}

export interface FireParticleAnimation {
  setPhase(phase: FirePhase): void;
  destroy(): void;
}

export function animateFireParticles(canvas: HTMLCanvasElement): FireParticleAnimation {
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Unable to create the fire animation canvas.");

  const width = 180;
  const height = 172;
  const baseX = width / 2;
  const baseY = height - 12;
  const particles: Particle[] = [];
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let phase: FirePhase = "idle";
  let frame = 0;
  let previousTime = 0;
  let smokeRemainder = 0;
  let emberRemainder = 0;
  let steamRemainder = 0;
  let extinguishedAt = 0;
  let disposed = false;

  const resize = () => {
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== width * ratio || canvas.height !== height * ratio) {
      canvas.width = width * ratio;
      canvas.height = height * ratio;
    }
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
  };

  const drawFlame = (now: number, heat: number) => {
    if (heat <= 0) return;
    const flicker = Math.sin(now / 83) * 5 + Math.sin(now / 37) * 2;
    const flameGradient = context.createLinearGradient(0, baseY - 92 * heat, 0, baseY);
    flameGradient.addColorStop(0, "rgba(255,244,153,0.12)");
    flameGradient.addColorStop(.28, "rgba(255,182,45,0.78)");
    flameGradient.addColorStop(.7, "rgba(255,78,19,0.9)");
    flameGradient.addColorStop(1, "rgba(177,29,12,0.72)");
    context.fillStyle = flameGradient;
    context.shadowBlur = 18;
    context.shadowColor = "rgba(255,107,25,0.75)";

    for (let index = 0; index < 4; index += 1) {
      const x = baseX + (index - 1.5) * 11;
      const heightScale = (.56 + (index % 2) * .18) * heat;
      const top = baseY - (58 + flicker + index * 3) * heightScale;
      context.beginPath();
      context.moveTo(x - 15 * heightScale, baseY);
      context.bezierCurveTo(
        x - 22 * heightScale,
        baseY - 26 * heightScale,
        x + (Math.sin(now / 95 + index) * 17) * heightScale,
        top + 18 * heightScale,
        x + Math.sin(now / 120 + index) * 6 * heightScale,
        top,
      );
      context.bezierCurveTo(
        x + 17 * heightScale,
        top + 20 * heightScale,
        x + 20 * heightScale,
        baseY - 20 * heightScale,
        x + 15 * heightScale,
        baseY,
      );
      context.closePath();
      context.fill();
    }
    context.shadowBlur = 0;
  };

  const spawn = (type: Particle["type"], rate: number, dt: number) => {
    const remainderKey =
      type === "smoke" ? "smoke" : type === "ember" ? "ember" : "steam";
    const remainder =
      remainderKey === "smoke"
        ? smokeRemainder
        : remainderKey === "ember"
          ? emberRemainder
          : steamRemainder;
    const total = remainder + rate * dt;
    const count = Math.floor(total);
    if (remainderKey === "smoke") smokeRemainder = total - count;
    else if (remainderKey === "ember") emberRemainder = total - count;
    else steamRemainder = total - count;

    for (let index = 0; index < count; index += 1) {
      const isEmber = type === "ember";
      particles.push({
        x: baseX + (Math.random() - .5) * (isEmber ? 24 : 18),
        y: baseY - (isEmber ? 18 : 34),
        vx: (Math.random() - .5) * (isEmber ? 36 : 15),
        vy: -(isEmber ? 40 + Math.random() * 65 : 20 + Math.random() * 27),
        age: 0,
        lifetime: isEmber ? .65 + Math.random() * .8 : 1.5 + Math.random() * 1.8,
        size: isEmber ? 1 + Math.random() * 2 : 5 + Math.random() * 7,
        type,
      });
    }
  };

  const drawParticle = (particle: Particle, dt: number) => {
    particle.age += dt;
    particle.x += particle.vx * dt;
    particle.y += particle.vy * dt;
    particle.vx += particle.type === "smoke" ? 4 * dt : 0;
    if (particle.age >= particle.lifetime) return false;

    const progress = particle.age / particle.lifetime;
    const opacity = (1 - progress) * (particle.type === "ember" ? .92 : .48);
    context.globalAlpha = opacity;
    if (particle.type === "ember") {
      context.fillStyle = "#ffd06a";
      context.shadowBlur = 8;
      context.shadowColor = "#ff6d25";
      context.beginPath();
      context.arc(particle.x, particle.y, particle.size * (1 - progress * .45), 0, Math.PI * 2);
      context.fill();
      context.shadowBlur = 0;
    } else {
      context.fillStyle =
        particle.type === "steam" ? "rgba(217,240,255,0.68)" : "rgba(62,67,71,0.62)";
      context.beginPath();
      context.arc(
        particle.x,
        particle.y,
        particle.size * (1 + progress * 2.2),
        0,
        Math.PI * 2,
      );
      context.fill();
    }
    context.globalAlpha = 1;
    return true;
  };

  const render = (now: number) => {
    frame = 0;
    if (disposed || phase === "idle") return;
    resize();
    const dt = previousTime ? Math.min((now - previousTime) / 1000, .05) : 1 / 60;
    previousTime = now;
    context.clearRect(0, 0, width, height);

    const isOut = phase === "out";
    const extinguishProgress = isOut ? Math.min(1, (now - extinguishedAt) / 5_500) : 0;
    const heat = isOut ? 0 : phase === "spraying" ? .68 : 1;
    const glow = context.createRadialGradient(baseX, baseY - 22, 2, baseX, baseY - 22, 74);
    glow.addColorStop(0, `rgba(255,109,32,${.33 * heat})`);
    glow.addColorStop(1, "rgba(255,67,19,0)");
    context.fillStyle = glow;
    context.fillRect(baseX - 76, baseY - 98, 152, 120);

    if (!isOut) {
      drawFlame(now, heat);
      spawn("smoke", phase === "spraying" ? 6 : 14, dt);
      spawn("ember", phase === "spraying" ? 4 : 20, dt);
      if (phase === "spraying") spawn("steam", 24, dt);
    } else {
      spawn("steam", Math.max(0, 18 * (1 - extinguishProgress)), dt);
    }

    for (let index = particles.length - 1; index >= 0; index -= 1) {
      if (!drawParticle(particles[index], dt)) particles.splice(index, 1);
    }

    if (!isOut) {
      const ringProgress = (now % 1_800) / 1_800;
      context.beginPath();
      context.ellipse(baseX, baseY - 2, 10 + ringProgress * 38, 4 + ringProgress * 18, 0, 0, Math.PI * 2);
      context.strokeStyle = `rgba(255,116,52,${(1 - ringProgress) * .55})`;
      context.lineWidth = 1.5;
      context.stroke();
    }

    if (reducedMotion) return;
    if (!isOut || now - extinguishedAt < 5_500 || particles.length > 0) {
      frame = window.requestAnimationFrame(render);
    } else {
      phase = "idle";
      particles.length = 0;
      context.clearRect(0, 0, width, height);
    }
  };

  const schedule = () => {
    if (disposed || frame !== 0 || phase === "idle") return;
    frame = window.requestAnimationFrame(render);
  };

  resize();
  return {
    setPhase(nextPhase) {
      if (disposed || nextPhase === phase) return;
      phase = nextPhase;
      previousTime = 0;
      if (nextPhase === "out") extinguishedAt = performance.now();
      if (nextPhase === "idle") {
        if (frame !== 0) window.cancelAnimationFrame(frame);
        frame = 0;
        particles.length = 0;
        context.clearRect(0, 0, width, height);
      } else {
        schedule();
      }
    },
    destroy() {
      disposed = true;
      if (frame !== 0) window.cancelAnimationFrame(frame);
      frame = 0;
      particles.length = 0;
      context.clearRect(0, 0, width, height);
    },
  };
}
