import assert from "node:assert/strict";
import test from "node:test";
import { createFireOverlay } from "../../../../../fire-overlay.js";

test("autopilot arrival waits for pump telemetry before spraying", () => {
  const context = new Proxy(
    {
      measureText: (text: string) => ({ width: text.length * 6 }),
      createRadialGradient: () => ({ addColorStop() {} }),
      createImageData: (width: number, height: number) => ({
        data: new Uint8ClampedArray(width * height * 4),
      }),
    },
    {
      get(target, property, receiver) {
        return Reflect.get(target, property, receiver) ?? (() => undefined);
      },
    },
  );
  const canvas = {
    width: 0,
    height: 0,
    style: { cssText: "" },
    getContext: () => context,
    remove() {},
  };
  const host = {
    appendChild() {},
    getBoundingClientRect: () => ({ width: 800, height: 600 }),
  };
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const originalPath2D = Object.getOwnPropertyDescriptor(globalThis, "Path2D");
  const originalCancelAnimationFrame = Object.getOwnPropertyDescriptor(
    globalThis,
    "cancelAnimationFrame",
  );
  let overlay: ReturnType<typeof createFireOverlay> | undefined;

  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { createElement: () => canvas },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { devicePixelRatio: 1 },
  });
  Object.defineProperty(globalThis, "Path2D", {
    configurable: true,
    value: class MockPath2D {
      constructor(_path: string) {}
    },
  });
  Object.defineProperty(globalThis, "cancelAnimationFrame", {
    configurable: true,
    value: () => {},
  });

  try {
    const phases: string[] = [];
    overlay = createFireOverlay({}, {
      host,
      project: ({ lat, lng }: { lat: number; lng: number }) => ({
        x: lng * 100_000,
        y: lat * 100_000,
      }),
      externalFrameLoop: true,
      speed: 12,
      stopMeters: 0,
      onState: (state: { phase: string }) => phases.push(state.phase),
    });
    overlay.setFire({ lat: 0, lng: 0.0001 });
    overlay.startAutopilot([
      { lat: 0, lng: 0 },
      { lat: 0, lng: 0.0001 },
    ]);

    for (let frame = 0; frame <= 100; frame += 1) overlay.tick(frame * 50);
    assert.equal(phases.includes("spraying"), false);
    assert.equal(overlay.spray(true), true);
    overlay.tick(5_100);
    assert.equal(phases.includes("spraying"), true);
  } finally {
    overlay?.destroy();
    for (const [key, descriptor] of [
      ["document", originalDocument],
      ["window", originalWindow],
      ["Path2D", originalPath2D],
      ["cancelAnimationFrame", originalCancelAnimationFrame],
    ] as const) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
