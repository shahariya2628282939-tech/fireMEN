export interface GoogleMarkerElement extends HTMLElement {
  position: { lat: number; lng: number; altitude: number } | null | undefined;
  title: string;
  altitudeMode: "CLAMP_TO_GROUND";
  anchorLeft: string;
  anchorTop: string;
}

export interface MarkerOverlay {
  marker: GoogleMarkerElement;
  content: HTMLDivElement;
}

function makeMarkerContent(className: string, label: string, markup: string): HTMLDivElement {
  const content = document.createElement("div");
  content.className = className;
  content.setAttribute("aria-label", label);
  content.innerHTML = markup;
  return content;
}

function attachMarker(
  map: HTMLElement,
  title: string,
  content: HTMLDivElement,
  onClick?: () => void,
): MarkerOverlay {
  const marker = document.createElement("gmp-marker") as GoogleMarkerElement;
  marker.altitudeMode = "CLAMP_TO_GROUND";
  marker.anchorLeft = "-50%";
  marker.anchorTop = "-100%";
  marker.title = title;
  marker.append(content);
  if (onClick) content.addEventListener("click", onClick);
  map.append(marker);
  return { marker, content };
}

export function createRobotMarker(
  map: HTMLElement,
  robotLabel: string,
  onClick: () => void,
): MarkerOverlay {
  const content = makeMarkerContent(
    "google-map-marker robot-map-marker robot-marker-container",
    `Robot ${robotLabel}`,
    '<span class="robot-ground-shadow" aria-hidden="true"></span><canvas class="robot-spray-canvas" aria-hidden="true"></canvas><span class="robot-marker-pulse"></span><span class="robot-marker-icon"><svg viewBox="0 0 120 52" aria-hidden="true"><g fill="#15181c"><circle cx="24" cy="43" r="8"/><circle cx="94" cy="43" r="8"/></g><path d="M8 37V19a5 5 0 0 1 5-5h55v25H8Zm60-17h22l15 12v7H68V20Z" fill="#e02b1d"/><path d="M72 23h15l9 9H72v-9Z" fill="#bde6f8"/><path d="M14 18h50v4H14zM14 32h50v3H14z" fill="#fff" opacity=".8"/><path d="M18 18v15m10-15v15m10-15v15m10-15v15m10-15v15" stroke="#7d858f" stroke-width="1.5"/><circle cx="24" cy="43" r="4" fill="#aeb6bf"/><circle cx="94" cy="43" r="4" fill="#aeb6bf"/></svg><i class="robot-marker-siren robot-marker-siren-red"></i><i class="robot-marker-siren robot-marker-siren-blue"></i></span><span class="robot-location-pin"><svg viewBox="0 0 34 46" aria-hidden="true"><path d="M17 45S2 28 2 16a15 15 0 1 1 30 0c0 12-15 29-15 29Zm0-23a6 6 0 1 0 0-12 6 6 0 0 0 0 12Z"/></svg></span><span class="google-map-marker-label"></span>',
  );
  const label = content.querySelector(".google-map-marker-label");
  if (label) label.textContent = `ROBOT · ${robotLabel}`;
  return attachMarker(map, "Robot location", content, onClick);
}

export function createFireMarker(map: HTMLElement): MarkerOverlay {
  const content = makeMarkerContent(
    "google-map-marker fire-map-marker fire-marker-container",
    "Fire signal location",
    '<span class="fire-ground-glow" aria-hidden="true"></span><canvas class="fire-particle-canvas" aria-hidden="true"></canvas><span class="ground-ring ring-1"></span><span class="ground-ring ring-2"></span><span class="ground-ring ring-3"></span><span class="fire-marker-pulse"></span><span class="fire-marker-smoke"><i></i><i></i><i></i></span><span class="fire-marker-icon"><i class="fire-flame fire-flame-back"></i><i class="fire-flame fire-flame-side"></i><svg viewBox="0 0 32 40" aria-hidden="true"><path d="M17 1c1 8-5 9-4 15 1-2 3-3 5-4 7 5 10 10 8 17-2 7-8 10-15 8C4 35 1 29 3 22 5 15 11 11 11 5c3 2 5 5 5 8 3-3 3-7 1-12Z"/><path d="M16 23c4 4 5 7 3 10-1 2-4 3-6 1-3-2-2-6 3-11Z" class="fire-marker-core"/></svg></span><span class="fire-extinguished-icon">✓</span><span class="fire-location-pin"><svg viewBox="0 0 34 46" aria-hidden="true"><path d="M17 45S2 28 2 16a15 15 0 1 1 30 0c0 12-15 29-15 29Zm0-23a6 6 0 1 0 0-12 6 6 0 0 0 0 12Z"/></svg></span><span class="google-map-marker-label fire-marker-label"></span>',
  );
  return attachMarker(map, "Detected fire location", content);
}

export function createSelectedLocationMarker(map: HTMLElement): MarkerOverlay {
  const content = makeMarkerContent(
    "google-map-marker selected-map-marker",
    "Selected map location",
    '<span class="ground-ring ring-1"></span><span class="ground-ring ring-2"></span><span class="ground-ring ring-3"></span><span class="selected-marker-pulse"></span><span class="selected-marker-pin"><svg viewBox="0 0 34 46" aria-hidden="true"><path d="M17 45S2 28 2 16a15 15 0 1 1 30 0c0 12-15 29-15 29Zm0-23a6 6 0 1 0 0-12 6 6 0 0 0 0 12Z"/></svg></span><span class="google-map-marker-label"></span>',
  );
  return attachMarker(map, "Selected location", content);
}

export function createRouteFlowMarker(map: HTMLElement): GoogleMarkerElement {
  const content = makeMarkerContent(
    "route-flow-marker",
    "Live route direction",
    '<span class="route-flow-dot"></span>',
  );
  const marker = document.createElement("gmp-marker") as GoogleMarkerElement;
  marker.altitudeMode = "CLAMP_TO_GROUND";
  marker.anchorLeft = "-50%";
  marker.anchorTop = "-50%";
  marker.title = "Live route direction";
  marker.append(content);
  map.append(marker);
  return marker;
}

export function createDistanceLabelMarker(map: HTMLElement): MarkerOverlay {
  const content = makeMarkerContent(
    "route-distance-label",
    "Distance from the robot to the fire",
    '<span class="route-distance-value"></span><span class="route-distance-caption">TO FIRE</span>',
  );
  const marker = document.createElement("gmp-marker") as GoogleMarkerElement;
  marker.altitudeMode = "CLAMP_TO_GROUND";
  marker.anchorLeft = "-50%";
  marker.anchorTop = "-50%";
  marker.title = "Distance to fire";
  marker.append(content);
  map.append(marker);
  return { marker, content };
}
