"use client";

import { Box, Globe, LocateFixed, Search } from "lucide-react";
import { memo, useEffect, useRef, useState, type FormEvent } from "react";
import type { TelemetryUpdate } from "@/lib/protocol";
import {
  createDistanceLabelMarker,
  createFireMarker,
  createRobotMarker,
  createRouteFlowMarker,
  createSelectedLocationMarker,
  type GoogleMarkerElement,
} from "./map-overlays/markers";
import {
  advanceFirePhase,
  completeFirePhase,
  FIRE_EXTINGUISH_DURATION_MS,
  INITIAL_FIRE_PHASE,
} from "./map-overlays/fire-phase";
import {
  animateFireParticles,
  type FireParticleAnimation,
} from "./map-overlays/fire-particles";
import overlayStyles from "./map-overlays/overlays.module.css";
import { createWaterSpray, type WaterSpray } from "./map-overlays/water-spray";
import { SmoothTracker } from "./map-animations/smooth-motion";
import {
  followFraming,
  groundOffsetToScreen,
  pixelsPerMeter,
} from "./map-animations/screen-projection";

interface GoogleMapProps {
  telemetry: TelemetryUpdate | null;
  theme: "dark" | "light";
  robotAddress: string;
  controlsVisible: boolean;
  fire?: Coordinates | null;
  route?: Coordinates[] | null;
}

interface Coordinates {
  latitude: number;
  longitude: number;
}

interface PlaceResult extends Coordinates {
  label: string;
}

interface MapLocation extends Coordinates {
  label: string;
}

interface LatLngAltitude {
  lat: number;
  lng: number;
  altitude: number;
}

interface CameraOptions {
  center: LatLngAltitude;
  range: number;
  tilt: number;
  heading: number;
}

interface GoogleMap3DElement extends HTMLElement {
  center: LatLngAltitude;
  range: number;
  tilt: number;
  heading: number;
  mode: "HYBRID" | "SATELLITE" | "ROADMAP";
  colorScheme: "DARK" | "LIGHT" | "FOLLOW_SYSTEM";
  defaultUIHidden: boolean;
  gestureHandling: "AUTO" | "COOPERATIVE" | "GREEDY";
  flyCameraTo(options: { endCamera: CameraOptions; durationMillis: number }): void;
  flyCameraAround(options: {
    camera: CameraOptions;
    durationMillis: number;
    repeatCount: number;
  }): void;
  stopCameraAnimation(): void;
}

interface GooglePolyline3DElement extends HTMLElement {
  path: LatLngAltitude[];
  strokeColor: string;
  strokeWidth: number;
  geodesic: boolean;
  drawsOccludedSegments: boolean;
  altitudeMode?: string;
  outerColor?: string;
  outerWidth?: number;
}

interface MapClickEvent extends Event {
  position?: {
    lat: number;
    lng: number;
    altitude?: number;
  };
}

interface MapSteadyEvent extends Event {
  isSteady: boolean;
}

const INITIAL_LOCATION = { longitude: 91.0, latitude: 23.87 };
const INITIAL_CAMERA_DISTANCE = 950_000;
const INITIAL_CAMERA_HEADING = 305;
const INITIAL_CAMERA_TILT = 62;
/** The map never stops turning: a slow, steady drone-style orbit. */
const ROTATION_DEGREES_PER_SECOND = 3;
const FOLLOW_CAMERA_TILT = 58;
const CAMERA_EASE_PER_SECOND = 2.2;
const ROUTE_WRITE_INTERVAL_MS = 50;
const SPRAY_MIN_PIXELS = 48;
const SPRAY_MAX_PIXELS = 135;
const MAP_POSITION_UPDATE_DISTANCE_METERS = 0.02;
const FOLLOW_STATUS_MESSAGE = "Following the robot and the fire from an orbiting drone view.";
const GOOGLE_MAPS_SCRIPT_ID = "google-maps-javascript-api";
const GOOGLE_MAPS_SCRIPT_URL = "https://maps.googleapis.com/maps/api/js";

let googleMapsReadyPromise: Promise<void> | null = null;

function isValidCoordinates(latitude: number, longitude: number): boolean {
  return (
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    latitude >= -90 &&
    latitude <= 90 &&
    longitude >= -180 &&
    longitude <= 180
  );
}

function toGoogleCoordinates(point: Coordinates): LatLngAltitude {
  return { lat: point.latitude, lng: point.longitude, altitude: 0 };
}

function parseCoordinates(query: string): Coordinates | null {
  const match = query.trim().match(/^(-?\d+(?:\.\d+)?)\s*[,;]\s*(-?\d+(?:\.\d+)?)$/);
  if (!match) return null;

  const latitude = Number(match[1]);
  const longitude = Number(match[2]);
  return isValidCoordinates(latitude, longitude) ? { latitude, longitude } : null;
}

function robotLabelFromId(robotId: string | undefined): string {
  const normalized = robotId?.trim().toUpperCase() ?? "";
  return /^[A-Z0-9._ -]+$/.test(normalized) && normalized.length > 0
    ? normalized
    : "ROBOT";
}

function distanceMeters(first: Coordinates, second: Coordinates): number {
  const radians = Math.PI / 180;
  const latitudeDelta = (second.latitude - first.latitude) * radians;
  const longitudeDelta = (second.longitude - first.longitude) * radians;
  const meanLatitude = ((first.latitude + second.latitude) / 2) * radians;
  return Math.hypot(
    latitudeDelta * 6_371_000,
    longitudeDelta * 6_371_000 * Math.cos(meanLatitude),
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readPlaceResults(payload: unknown): PlaceResult[] {
  const response = asRecord(payload);
  if (!Array.isArray(response?.features)) return [];

  const results: PlaceResult[] = [];
  for (const feature of response.features) {
    const featureRecord = asRecord(feature);
    const geometry = asRecord(featureRecord?.geometry);
    const coordinates = geometry?.coordinates;
    if (
      !Array.isArray(coordinates) ||
      typeof coordinates[0] !== "number" ||
      typeof coordinates[1] !== "number"
    ) {
      continue;
    }

    const longitude = coordinates[0];
    const latitude = coordinates[1];
    if (!isValidCoordinates(latitude, longitude)) continue;

    const properties = asRecord(featureRecord?.properties);
    const labelParts = [
      properties?.name,
      properties?.street,
      properties?.housenumber,
      properties?.locality,
      properties?.city,
      properties?.state,
      properties?.country,
    ]
      .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
      .map((part) => part.trim());

    results.push({
      latitude,
      longitude,
      label: [...new Set(labelParts)].join(", ") || "Selected place",
    });
  }

  return results;
}

function loadGoogleMaps3D(apiKey: string): Promise<void> {
  const elements = ["gmp-map-3d", "gmp-marker", "gmp-polyline-3d"];
  if (elements.every((name) => customElements.get(name))) return Promise.resolve();
  if (googleMapsReadyPromise) return googleMapsReadyPromise;

  const loadingPromise = new Promise<void>((resolve, reject) => {
    let timeout = 0;
    const finishLoading = () => {
      void Promise.all(elements.map((name) => customElements.whenDefined(name)))
        .then(() => {
          window.clearTimeout(timeout);
          resolve();
        })
        .catch(reject);
    };
    const failLoading = () => {
      window.clearTimeout(timeout);
      document.getElementById(GOOGLE_MAPS_SCRIPT_ID)?.remove();
      reject(new Error("Google Maps JavaScript API could not initialize its 3D elements."));
    };
    const script =
      (document.getElementById(GOOGLE_MAPS_SCRIPT_ID) as HTMLScriptElement | null) ??
      document.createElement("script");

    timeout = window.setTimeout(() => {
      document.getElementById(GOOGLE_MAPS_SCRIPT_ID)?.remove();
      reject(new Error("Google Maps 3D elements were not registered. Check API access and billing."));
    }, 15_000);
    script.id = GOOGLE_MAPS_SCRIPT_ID;
    script.async = true;
    script.src = `${GOOGLE_MAPS_SCRIPT_URL}?key=${encodeURIComponent(apiKey)}&v=beta&libraries=maps3d&loading=async`;
    script.addEventListener("load", finishLoading, { once: true });
    script.addEventListener("error", failLoading, { once: true });
    if (!script.isConnected) document.head.append(script);
  }).catch((error: unknown) => {
    googleMapsReadyPromise = null;
    throw error;
  });

  googleMapsReadyPromise = loadingPromise;
  return loadingPromise;
}

function shouldSkipMapRender(previous: GoogleMapProps, next: GoogleMapProps): boolean {
  if (
    previous.theme !== next.theme ||
    previous.telemetry?.robotId !== next.telemetry?.robotId ||
    previous.telemetry?.heading !== next.telemetry?.heading ||
    previous.robotAddress !== next.robotAddress ||
    previous.controlsVisible !== next.controlsVisible ||
    previous.fire?.latitude !== next.fire?.latitude ||
    previous.fire?.longitude !== next.fire?.longitude ||
    previous.route !== next.route ||
    previous.telemetry?.pump !== next.telemetry?.pump ||
    previous.telemetry?.fireDetected !== next.telemetry?.fireDetected ||
    previous.telemetry?.fireLocation?.latitude !== next.telemetry?.fireLocation?.latitude ||
    previous.telemetry?.fireLocation?.longitude !== next.telemetry?.fireLocation?.longitude
  ) {
    return false;
  }

  const previousLatitude = previous.telemetry?.gps.latitude;
  const previousLongitude = previous.telemetry?.gps.longitude;
  const nextLatitude = next.telemetry?.gps.latitude;
  const nextLongitude = next.telemetry?.gps.longitude;
  if (typeof previousLatitude !== "number" || typeof previousLongitude !== "number") {
    return typeof nextLatitude !== "number" || typeof nextLongitude !== "number";
  }
  if (typeof nextLatitude !== "number" || typeof nextLongitude !== "number") return false;

  const meanLatitude = ((previousLatitude + nextLatitude) / 2) * (Math.PI / 180);
  const latitudeDistance = (nextLatitude - previousLatitude) * 111_320;
  const longitudeDistance =
    (nextLongitude - previousLongitude) * 111_320 * Math.cos(meanLatitude);
  return Math.hypot(latitudeDistance, longitudeDistance) < MAP_POSITION_UPDATE_DISTANCE_METERS;
}

function GoogleMap({ telemetry, theme, robotAddress, controlsVisible, fire, route }: GoogleMapProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<GoogleMap3DElement | null>(null);
  const robotMarkerRef = useRef<GoogleMarkerElement | null>(null);
  const robotMarkerContentRef = useRef<HTMLDivElement | null>(null);
  const fireMarkerRef = useRef<GoogleMarkerElement | null>(null);
  const selectedMarkerRef = useRef<GoogleMarkerElement | null>(null);
  const routeRef = useRef<GooglePolyline3DElement | null>(null);
  const routeFlowMarkerRef = useRef<GoogleMarkerElement | null>(null);
  const routeFlowStartedAtRef = useRef<number | null>(null);
  const firePhaseRef = useRef(INITIAL_FIRE_PHASE);
  const fireParticlesRef = useRef<FireParticleAnimation | null>(null);
  const fireExtinguishTimeoutRef = useRef<number | null>(null);
  const trackerRef = useRef(new SmoothTracker());
  const followTargetRef = useRef<Coordinates | null>(null);
  const followingRef = useRef(false);
  const userNavigatedRef = useRef(false);
  const hasFixRef = useRef(false);
  const flightUntilRef = useRef(0);
  const pointerDownRef = useRef(false);
  const userZoomOverrideRef = useRef(false);
  const sprayRef = useRef<WaterSpray | null>(null);
  const distanceLabelRef = useRef<ReturnType<typeof createDistanceLabelMarker> | null>(null);
  const fireDisplayRef = useRef<Coordinates | null>(null);
  const lastFireRef = useRef<Coordinates | null>(null);
  const routePropRef = useRef<Coordinates[] | null>(null);
  const lastSearchAtRef = useRef(0);
  const lastMapClickRef = useRef<{ at: number } | null>(null);
  const [mapReady, setMapReady] = useState(false);
  const [mapError, setMapError] = useState("");
  const [terrainStatus, setTerrainStatus] = useState("Loading");
  const [imageryStatus, setImageryStatus] = useState("Loading");
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchFocused, setSearchFocused] = useState(false);
  const [suggestions, setSuggestions] = useState<PlaceResult[]>([]);
  const [suggestionsLoading, setSuggestionsLoading] = useState(false);
  const [suggestionError, setSuggestionError] = useState("");
  const [selectedLocation, setSelectedLocation] = useState<MapLocation | null>(null);
  const [following, setFollowing] = useState(false);
  const [searchMessage, setSearchMessage] = useState("");
  const latitude = telemetry?.gps.latitude;
  const longitude = telemetry?.gps.longitude;

  /** Fly the camera and keep the drone orbit going through the flight (no heading snap-back). */
  const flyCamera = (
    end: { center: LatLngAltitude; range: number; tilt: number },
    durationMillis: number,
  ) => {
    const map = mapRef.current;
    if (!map) return;
    flightUntilRef.current = performance.now() + durationMillis + 120;
    map.flyCameraTo({
      endCamera: {
        ...end,
        heading: map.heading + (ROTATION_DEGREES_PER_SECOND * durationMillis) / 1000,
      },
      durationMillis,
    });
  };

  const robotCoordinates =
    typeof latitude === "number" && typeof longitude === "number"
      ? `LAT ${latitude.toFixed(6)} · LON ${longitude.toFixed(6)}`
      : "GPS coordinates unavailable";
  const searchQuery = query.trim();
  const searchIsCoordinates =
    !!parseCoordinates(searchQuery) ||
    /^-?\d+(?:\.\d+)?\s*[,;]\s*-?\d+(?:\.\d+)?$/.test(searchQuery);

  useEffect(() => {
    const searchTerm = query.trim();
    setSuggestions([]);
    setSuggestionError("");
    if (
      !searchFocused ||
      searchTerm.length < 3 ||
      parseCoordinates(searchTerm) ||
      /^-?\d+(?:\.\d+)?\s*[,;]\s*-?\d+(?:\.\d+)?$/.test(searchTerm)
    ) {
      setSuggestionsLoading(false);
      return;
    }

    const controller = new AbortController();
    let disposed = false;
    let timedOut = false;
    setSuggestionsLoading(true);
    const debounce = window.setTimeout(() => {
      const requestTimeout = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 6000);
      void (async () => {
        try {
          const response = await fetch(
            `https://photon.komoot.io/api/?q=${encodeURIComponent(searchTerm)}&limit=5&lang=en`,
            { headers: { Accept: "application/json" }, signal: controller.signal },
          );
          if (!response.ok) {
            throw new Error(`Place suggestions returned HTTP ${response.status}.`);
          }

          const results = readPlaceResults(await response.json());
          if (controller.signal.aborted) return;
          setSuggestions(results);
          if (results.length === 0) setSuggestionError("No places found. Try a different search.");
        } catch (error: unknown) {
          if (disposed) return;
          if (timedOut) {
            setSuggestionError("Place suggestions timed out. Press Go to search anyway.");
          } else if (!controller.signal.aborted) {
            console.error("Unable to load place search suggestions.", error);
            setSuggestionError("Suggestions unavailable. Press Go to search anyway.");
          }
        } finally {
          window.clearTimeout(requestTimeout);
          if (!disposed && (!controller.signal.aborted || timedOut)) {
            setSuggestionsLoading(false);
          }
        }
      })();
    }, 350);

    return () => {
      disposed = true;
      window.clearTimeout(debounce);
      controller.abort();
    };
  }, [query, searchFocused]);

  useEffect(() => {
    let disposed = false;
    let detachPointer = () => {};
    const apiKey = process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY?.trim();

    const initializeMap = async () => {
      if (!apiKey) {
        throw new Error("Set NEXT_PUBLIC_GOOGLE_MAPS_API_KEY to enable the Google 3D map.");
      }

      await loadGoogleMaps3D(apiKey);
      if (disposed || !containerRef.current) return;

      const map = document.createElement("gmp-map-3d") as GoogleMap3DElement;
      map.center = { lat: INITIAL_LOCATION.latitude, lng: INITIAL_LOCATION.longitude, altitude: 0 };
      map.range = INITIAL_CAMERA_DISTANCE;
      map.tilt = INITIAL_CAMERA_TILT;
      map.heading = INITIAL_CAMERA_HEADING;
      map.mode = "HYBRID";
      map.colorScheme = theme === "light" ? "LIGHT" : "DARK";
      map.defaultUIHidden = true;
      map.gestureHandling = "GREEDY";
      map.style.position = "absolute";
      map.style.inset = "0";
      map.style.width = "100%";
      map.style.height = "100%";
      mapRef.current = map;

      const handleMapError = (event: Event) => {
        console.error("Google Maps 3D reported a map error.", event);
        setMapError("Google Maps could not render this map. Check API access and billing.");
        setTerrainStatus("Unavailable");
        setImageryStatus("Unavailable");
      };
      const handleMapSteady = (event: Event) => {
        if (!(event as MapSteadyEvent).isSteady) return;
        setMapReady(true);
        setTerrainStatus("Active");
        setImageryStatus("Active");
      };
      const handleMapClick = (event: Event) => {
        const location = (event as MapClickEvent).position;
        if (location && isValidCoordinates(location.lat, location.lng)) {
          const point = { latitude: location.lat, longitude: location.lng };
          const now = performance.now();
          const previousClick = lastMapClickRef.current;
          if (previousClick && now - previousClick.at < 400) {
            userNavigatedRef.current = true;
            setFollowing(false);
            flyCamera(
              { center: toGoogleCoordinates(point), range: 2400, tilt: INITIAL_CAMERA_TILT },
              1800,
            );
            setSearchMessage("Zooming to selected map location.");
            lastMapClickRef.current = null;
          } else {
            setSearchMessage("Map location selected.");
            lastMapClickRef.current = { at: now };
          }
        }
      };
      map.addEventListener("gmp-error", handleMapError);
      map.addEventListener("gmp-steadychange", handleMapSteady);
      map.addEventListener("gmp-click", handleMapClick);
      containerRef.current.replaceChildren(map);

      const robotOverlay = createRobotMarker(
        map,
        robotLabelFromId(telemetry?.robotId),
        () => setSearchMessage("Robot position selected."),
      );
      robotMarkerContentRef.current = robotOverlay.content;
      robotMarkerRef.current = robotOverlay.marker;

      const sprayCanvas = robotOverlay.content.querySelector<HTMLCanvasElement>(
        ".robot-spray-canvas",
      );
      if (sprayCanvas) sprayRef.current = createWaterSpray(sprayCanvas);

      const pointerDown = () => { pointerDownRef.current = true; };
      const pointerUp = () => { pointerDownRef.current = false; };
      const userZoomWheel = () => {
        if (!followingRef.current) return;
        userZoomOverrideRef.current = true;
      };
      const userZoomTouch = (event: TouchEvent) => {
        if (followingRef.current && event.touches.length >= 2) {
          userZoomOverrideRef.current = true;
        }
      };
      containerRef.current.addEventListener("pointerdown", pointerDown);
      containerRef.current.addEventListener("wheel", userZoomWheel, { passive: false });
      containerRef.current.addEventListener("touchmove", userZoomTouch, { passive: true });
      window.addEventListener("pointerup", pointerUp);
      window.addEventListener("pointercancel", pointerUp);
      detachPointer = () => {
        containerRef.current?.removeEventListener("pointerdown", pointerDown);
        containerRef.current?.removeEventListener("wheel", userZoomWheel);
        containerRef.current?.removeEventListener("touchmove", userZoomTouch);
        window.removeEventListener("pointerup", pointerUp);
        window.removeEventListener("pointercancel", pointerUp);
      };

      const fireOverlay = createFireMarker(map);
      fireMarkerRef.current = fireOverlay.marker;
      const fireCanvas = fireOverlay.content.querySelector<HTMLCanvasElement>(
        ".fire-particle-canvas",
      );
      if (!fireCanvas) throw new Error("The fire animation canvas is missing.");
      fireParticlesRef.current = animateFireParticles(fireCanvas);

      const selectedOverlay = createSelectedLocationMarker(map);
      selectedMarkerRef.current = selectedOverlay.marker;

      const robotLatitude = telemetry?.gps.latitude;
      const robotLongitude = telemetry?.gps.longitude;
      if (
        typeof robotLatitude === "number" &&
        typeof robotLongitude === "number" &&
        isValidCoordinates(robotLatitude, robotLongitude)
      ) {
        const robot = { latitude: robotLatitude, longitude: robotLongitude };
        trackerRef.current.setTarget(robot, performance.now(), telemetry?.heading);
        robotMarkerRef.current.position = toGoogleCoordinates(robot);
      }

    };

    void initializeMap().catch((error: unknown) => {
      if (disposed) return;
      console.error("Unable to initialize the Google 3D map.", error);
      const message =
        error instanceof Error ? error.message : "Unable to initialize the Google 3D map.";
      setMapError(message);
      setTerrainStatus("Unavailable");
      setImageryStatus("Unavailable");
    });

    return () => {
      disposed = true;
      detachPointer();
      sprayRef.current?.destroy();
      sprayRef.current = null;
      pointerDownRef.current = false;
      flightUntilRef.current = 0;
      hasFixRef.current = false;
      distanceLabelRef.current = null;
      fireDisplayRef.current = null;
      lastFireRef.current = null;
      const map = mapRef.current;
      map?.stopCameraAnimation();
      map?.remove();
      mapRef.current = null;
      routeFlowMarkerRef.current = null;
      routeFlowStartedAtRef.current = null;
      if (fireExtinguishTimeoutRef.current !== null) {
        window.clearTimeout(fireExtinguishTimeoutRef.current);
        fireExtinguishTimeoutRef.current = null;
      }
      firePhaseRef.current = INITIAL_FIRE_PHASE;
      fireParticlesRef.current?.destroy();
      fireParticlesRef.current = null;
      robotMarkerRef.current = null;
      fireMarkerRef.current = null;
      selectedMarkerRef.current = null;
      routeRef.current = null;
      trackerRef.current.reset();
      robotMarkerContentRef.current = null;
      lastMapClickRef.current = null;
      setMapReady(false);
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (map) map.colorScheme = theme === "light" ? "LIGHT" : "DARK";
  }, [theme, mapReady]);

  useEffect(() => {
    const markerContent = robotMarkerContentRef.current;
    if (!markerContent) return;
    markerContent.setAttribute("aria-label", `Robot ${robotLabelFromId(telemetry?.robotId)}`);
    const label = markerContent.querySelector(".google-map-marker-label");
    if (label) label.textContent = `ROBOT · ${robotLabelFromId(telemetry?.robotId)}`;
  }, [mapReady, telemetry?.robotId]);

  useEffect(() => {
    trackerRef.current.reset();
    followTargetRef.current = null;
  }, [telemetry?.robotId]);

  useEffect(() => {
    routePropRef.current = route ?? null;
  }, [route]);

  // Telemetry -> the smooth tracker. The master loop below does the drawing.
  useEffect(() => {
    const tracker = trackerRef.current;
    const robotMarker = robotMarkerRef.current;
    if (!mapReady || !robotMarker) return;

    if (
      typeof latitude !== "number" ||
      typeof longitude !== "number" ||
      !isValidCoordinates(latitude, longitude)
    ) {
      hasFixRef.current = false;
      tracker.reset();
      robotMarker.style.display = "none";
      robotMarker.position = undefined;
      followTargetRef.current = null;
      return;
    }

    hasFixRef.current = true;
    robotMarker.style.display = "";
    tracker.setTarget({ latitude, longitude }, performance.now(), telemetry?.heading);
  }, [mapReady, latitude, longitude, telemetry?.heading, telemetry?.robotId]);

  // First GPS fix: glide in from the overview to the robot.
  useEffect(() => {
    if (!mapReady || userNavigatedRef.current) return;
    if (
      typeof latitude !== "number" ||
      typeof longitude !== "number" ||
      !isValidCoordinates(latitude, longitude)
    ) {
      return;
    }
    userNavigatedRef.current = true;
    flyCamera(
      { center: toGoogleCoordinates({ latitude, longitude }), range: 1400, tilt: INITIAL_CAMERA_TILT },
      2200,
    );
  }, [mapReady, latitude, longitude]);

  // Follow button: fly to a view that frames the robot and the fire, then the master loop eases along.
  useEffect(() => {
    followingRef.current = following;
    if (following) userZoomOverrideRef.current = false;
    if (!following) return;
    const robot = followTargetRef.current;
    if (!mapRef.current || !robot) return;
    const framing = followFraming(robot, fireDisplayRef.current);
    flyCamera(
      {
        center: toGoogleCoordinates(framing.center),
        range: framing.range,
        tilt: FOLLOW_CAMERA_TILT,
      },
      1800,
    );
  }, [following, mapReady]);

  // Master animation loop: ONE requestAnimationFrame drives everything that moves, so the
  // robot, camera orbit, route, distance label and water jet all stay perfectly in step.
  useEffect(() => {
    const map = mapRef.current;
    const container = containerRef.current;
    if (!mapReady || !map || !container) return;

    let frame = 0;
    let cancelled = false;
    let previous = performance.now();
    let lastRobotKey = "";
    let lastRouteWrite = 0;
    let lastLabelKey = "";
    let flowStartedAt = 0;
    let camera: { lat: number; lng: number; range: number; tilt: number } | null = null;
    const vehicle = robotMarkerContentRef.current?.querySelector<HTMLElement>(".robot-marker-icon");

    const removeRouteVisuals = () => {
      routeRef.current?.remove();
      routeRef.current = null;
      distanceLabelRef.current?.marker.remove();
      distanceLabelRef.current = null;
      routeFlowMarkerRef.current?.remove();
      routeFlowMarkerRef.current = null;
      lastLabelKey = "";
      flowStartedAt = 0;
    };

    const tick = (frameTime: number) => {
      if (cancelled) return;
      frame = window.requestAnimationFrame(tick);
      if (document.visibilityState === "hidden") {
        previous = frameTime;
        return;
      }
      const dt = Math.min(Math.max((frameTime - previous) / 1000, 0), 0.1);
      previous = frameTime;
      const flying = frameTime < flightUntilRef.current;

      // 1) Robot position + heading (screen-relative, so it stays correct while the map turns).
      let robot: Coordinates | null = null;
      let robotHeading = 0;
      if (hasFixRef.current) {
        const sample = trackerRef.current.sample(frameTime);
        robot = { latitude: sample.latitude, longitude: sample.longitude };
        robotHeading = sample.heading;
        followTargetRef.current = robot;
        const key = `${sample.latitude.toFixed(8)},${sample.longitude.toFixed(8)}`;
        if (key !== lastRobotKey && robotMarkerRef.current) {
          robotMarkerRef.current.position = toGoogleCoordinates(robot);
          lastRobotKey = key;
        }
        robotMarkerContentRef.current?.classList.toggle("is-moving", sample.animating);
      }

      // 2) Endless slow drone orbit. Only paused while a finger/mouse is dragging the map
      //    or a camera flight is in progress (the flight carries the rotation itself).
      let heading = map.heading;
      if (!flying && !pointerDownRef.current) {
        heading = (heading + ROTATION_DEGREES_PER_SECOND * dt) % 360;
        map.heading = heading;
      }
      if (vehicle && robot) {
        // Keep the side-view truck upright: when it drives "left" on screen, mirror it instead of flipping it upside down.
        const angle = (((robotHeading - heading - 90) % 360) + 540) % 360 - 180;
        const vehicleScale = Math.min(1.35, Math.max(0.7, Math.sqrt(900 / Math.max(map.range, 1))));
        const groundTilt = Math.min(70, Math.max(0, map.tilt));
        vehicle.style.transform =
          Math.abs(angle) > 90
            ? `perspective(800px) rotateX(${groundTilt}deg) rotate(${angle - 180}deg) scaleX(-1) scale(${vehicleScale})`
            : `perspective(800px) rotateX(${groundTilt}deg) rotate(${angle}deg) scale(${vehicleScale})`;
      }

      // 3) Follow camera: ease toward a frame holding both the robot and the fire.
      if (followingRef.current && robot && !flying && !pointerDownRef.current) {
        const framing = followFraming(robot, fireDisplayRef.current);
        if (!camera) {
          camera = {
            lat: map.center.lat,
            lng: map.center.lng,
            range: map.range,
            tilt: map.tilt,
          };
        }
        const k = 1 - Math.exp(-CAMERA_EASE_PER_SECOND * dt);
        camera.lat += (framing.center.latitude - camera.lat) * k;
        camera.lng += (framing.center.longitude - camera.lng) * k;
        if (userZoomOverrideRef.current) {
          camera.range = map.range;
        } else {
          camera.range += (framing.range - camera.range) * k;
        }
        camera.tilt += (FOLLOW_CAMERA_TILT - camera.tilt) * k;
        map.center = { lat: camera.lat, lng: camera.lng, altitude: 0 };
        map.range = camera.range;
        map.tilt = camera.tilt;
      } else {
        camera = null;
      }

      // 4) Route line, distance label and flow dot (Follow mode, fire still burning).
      const fire = fireDisplayRef.current;
      const phase = firePhaseRef.current.phase;
      const routePoints = routePropRef.current;
      const hasRoadRoute = !!routePoints && routePoints.length > 1;
      const showRoute =
        !!robot &&
        followingRef.current &&
        phase !== "out" &&
        (hasRoadRoute || !!fire);
      if (showRoute && robot) {
        const points = [
          robot,
          ...(routePoints && routePoints.length > 1
            ? routePoints.slice(1)
            : fire
              ? [fire]
              : []),
        ];
        const spraying = phase === "spraying";
        if (!routeRef.current) {
          const line = document.createElement("gmp-polyline-3d") as GooglePolyline3DElement;
          line.altitudeMode = "CLAMP_TO_GROUND";
          line.strokeWidth = 9;
          line.outerColor = "#0b1418";
          line.outerWidth = 0.4;
          line.geodesic = true;
          line.drawsOccludedSegments = true;
          line.path = points.map(toGoogleCoordinates);
          line.strokeColor = spraying ? "#69d7a3" : "#ff5a4f";
          map.append(line);
          routeRef.current = line;
          lastRouteWrite = frameTime;
        } else if (frameTime - lastRouteWrite >= ROUTE_WRITE_INTERVAL_MS) {
          routeRef.current.path = points.map(toGoogleCoordinates);
          routeRef.current.strokeColor = spraying ? "#69d7a3" : "#ff5a4f";
          lastRouteWrite = frameTime;
        }

        let total = 0;
        const segments = points.slice(1).map((point, index) => {
          const length = distanceMeters(points[index], point);
          total += length;
          return { start: points[index], end: point, length };
        });

        if (fire) {
          const label = (distanceLabelRef.current ??= createDistanceLabelMarker(map));
          let midpointDistance = total / 2;
          let mid = robot;
          for (const segment of segments) {
            if (midpointDistance <= segment.length) {
              const fraction = segment.length > 0 ? midpointDistance / segment.length : 0;
              mid = {
                latitude:
                  segment.start.latitude +
                  (segment.end.latitude - segment.start.latitude) * fraction,
                longitude:
                  segment.start.longitude +
                  (segment.end.longitude - segment.start.longitude) * fraction,
              };
              break;
            }
            midpointDistance -= segment.length;
          }
          const labelKey = `${Math.round(total)}|${mid.latitude.toFixed(7)},${mid.longitude.toFixed(7)}`;
          if (labelKey !== lastLabelKey) {
            lastLabelKey = labelKey;
            label.marker.position = toGoogleCoordinates(mid);
            const value = label.content.querySelector(".route-distance-value");
            if (value) value.textContent = `${Math.round(total)} m`;
          }
        } else if (distanceLabelRef.current) {
          distanceLabelRef.current.marker.remove();
          distanceLabelRef.current = null;
          lastLabelKey = "";
        }

        if (total > 0.1) {
          const dot = (routeFlowMarkerRef.current ??= createRouteFlowMarker(map));
          dot.querySelector(".route-flow-marker")?.classList.toggle("is-spraying", spraying);
          flowStartedAt ||= frameTime;
          const duration = Math.max(2_500, Math.min(12_000, (total / 8) * 1_000));
          let remaining = (((frameTime - flowStartedAt) % duration) / duration) * total;
          let active = segments[segments.length - 1];
          for (const segment of segments) {
            if (remaining <= segment.length) {
              active = segment;
              break;
            }
            remaining -= segment.length;
          }
          const fraction = active.length > 0 ? remaining / active.length : 0;
          dot.position = toGoogleCoordinates({
            latitude: active.start.latitude + (active.end.latitude - active.start.latitude) * fraction,
            longitude: active.start.longitude + (active.end.longitude - active.start.longitude) * fraction,
          });
        }
      } else if (routeRef.current || distanceLabelRef.current || routeFlowMarkerRef.current) {
        removeRouteVisuals();
      }

      // 5) Water jet: points from the truck at the fire on screen, however the map is rotated.
      if (phase === "spraying" && robot && fire) {
        const offset = groundOffsetToScreen(
          robot,
          fire,
          heading,
          map.tilt,
          pixelsPerMeter(container.clientHeight || 600, map.range),
        );
        const length = Math.hypot(offset.x, offset.y);
        const scale =
          length > 0
            ? Math.min(SPRAY_MAX_PIXELS, Math.max(SPRAY_MIN_PIXELS, length)) / length
            : 0;
        sprayRef.current?.setTarget(
          length > 0
            ? { x: offset.x * scale, y: offset.y * scale }
            : { x: 0, y: -SPRAY_MIN_PIXELS },
        );
      } else {
        sprayRef.current?.setTarget(null);
      }
    };
    frame = window.requestAnimationFrame(tick);

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frame);
      sprayRef.current?.setTarget(null);
      removeRouteVisuals();
    };
  }, [mapReady]);

  useEffect(() => {
    const marker = fireMarkerRef.current;
    const content = marker?.querySelector(".fire-marker-label");
    if (!marker || !content) return;
    if (fireExtinguishTimeoutRef.current !== null) {
      window.clearTimeout(fireExtinguishTimeoutRef.current);
      fireExtinguishTimeoutRef.current = null;
    }

    const renderPhase = (
      phase: typeof INITIAL_FIRE_PHASE.phase,
      distance: number | null,
      now: number,
      sprayingStartedAt: number | null,
    ) => {
      fireParticlesRef.current?.setPhase(phase);
      const fireContent = marker.querySelector<HTMLElement>(".fire-map-marker");
      fireContent?.classList.toggle("is-spraying", phase === "spraying");
      fireContent?.classList.toggle("is-out", phase === "out");
      if (fireContent) fireContent.dataset.phase = phase;
      const progress =
        phase === "spraying" && sprayingStartedAt !== null
          ? Math.min(100, Math.round(((now - sprayingStartedAt) / FIRE_EXTINGUISH_DURATION_MS) * 100))
          : 100;
      content.textContent =
        phase === "out"
          ? "FIRE OUT · SIGNAL STOPPED"
          : phase === "spraying"
            ? `SPRAYING · ${distance === null ? "--" : `${Math.round(distance)} m`} · ${progress}%`
            : `FIRE SIGNAL${distance === null ? "" : ` · ${Math.round(distance)} m`}`;
      marker.title = content.textContent;
    };

    if (!fire || !isValidCoordinates(fire.latitude, fire.longitude)) {
      robotMarkerContentRef.current?.classList.remove("near-fire");
      const kept = lastFireRef.current;
      const completed = completeFirePhase(firePhaseRef.current);
      firePhaseRef.current = completed;
      if (completed.phase === "out" && kept) {
        // The fire was put out: keep the spot on the map, now a green "safe" pin.
        marker.position = toGoogleCoordinates(kept);
        fireDisplayRef.current = kept;
        renderPhase("out", null, performance.now(), completed.sprayingStartedAt);
        return;
      }
      lastFireRef.current = null;
      fireDisplayRef.current = null;
      marker.position = undefined;
      renderPhase("idle", null, performance.now(), null);
      return;
    }

    lastFireRef.current = fire;
    fireDisplayRef.current = fire;
    marker.position = toGoogleCoordinates(fire);
    const robot =
      typeof latitude === "number" &&
      typeof longitude === "number" &&
      isValidCoordinates(latitude, longitude)
        ? { latitude, longitude }
        : null;
    const distance = robot ? distanceMeters(robot, fire) : null;
    const isSpraying = telemetry?.pump === true && distance !== null && distance <= 60;
    robotMarkerContentRef.current?.classList.toggle(
      "near-fire",
      distance !== null && distance <= 60,
    );
    const now = performance.now();
    const fireKey = `${fire.latitude.toFixed(5)},${fire.longitude.toFixed(5)}`;
    firePhaseRef.current = advanceFirePhase(
      firePhaseRef.current,
      fireKey,
      true,
      isSpraying,
      now,
    );
    const { phase, sprayingStartedAt } = firePhaseRef.current;
    renderPhase(phase, distance, now, sprayingStartedAt);

    if (phase === "spraying" && sprayingStartedAt !== null) {
      const remaining = Math.max(
        0,
        FIRE_EXTINGUISH_DURATION_MS - (now - sprayingStartedAt),
      );
      fireExtinguishTimeoutRef.current = window.setTimeout(() => {
        const extinguishedAt = performance.now();
        firePhaseRef.current = advanceFirePhase(
          firePhaseRef.current,
          fireKey,
          true,
          true,
          extinguishedAt,
        );
        renderPhase(
          firePhaseRef.current.phase,
          distance,
          extinguishedAt,
          firePhaseRef.current.sprayingStartedAt,
        );
        fireExtinguishTimeoutRef.current = null;
      }, remaining);
    }

    return () => {
      if (fireExtinguishTimeoutRef.current !== null) {
        window.clearTimeout(fireExtinguishTimeoutRef.current);
        fireExtinguishTimeoutRef.current = null;
      }
    };
  }, [
    mapReady,
    fire?.latitude,
    fire?.longitude,
    latitude,
    longitude,
    telemetry?.pump,
  ]);

  useEffect(() => {
    const marker = selectedMarkerRef.current;
    const content = marker?.querySelector(".google-map-marker-label");
    if (!marker || !content) return;
    if (!selectedLocation) {
      marker.position = undefined;
      return;
    }
    marker.position = toGoogleCoordinates(selectedLocation);
    content.textContent = selectedLocation.label;
  }, [mapReady, selectedLocation]);

  const flyTo = (coordinates: Coordinates, range: number, label?: string) => {
    const map = mapRef.current;
    if (!map || !mapReady) {
      setSearchMessage("The 3D map is still loading. Try again in a moment.");
      return false;
    }

    userNavigatedRef.current = true;
    setFollowing(false);
    setSelectedLocation(label ? { ...coordinates, label } : null);
    flyCamera(
      { center: toGoogleCoordinates(coordinates), range, tilt: INITIAL_CAMERA_TILT },
      2000,
    );
    return true;
  };

  const searchLocation = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const searchTerm = query.trim();
    if (!searchTerm || searching) return;
    setSearchFocused(false);
    setSuggestions([]);

    const coordinateSearch = parseCoordinates(searchTerm);
    if (coordinateSearch) {
      if (flyTo(coordinateSearch, 1800, "Searched coordinates")) {
        setSearchMessage(
          `Showing ${coordinateSearch.latitude.toFixed(5)}, ${coordinateSearch.longitude.toFixed(5)}.`,
        );
      }
      return;
    }

    if (/^-?\d+(?:\.\d+)?\s*[,;]\s*-?\d+(?:\.\d+)?$/.test(searchTerm)) {
      setSearchMessage("Coordinates are out of range. Latitude must be ±90 and longitude ±180.");
      return;
    }

    if (Date.now() - lastSearchAtRef.current < 1000) {
      setSearchMessage("Wait a moment before searching for another place.");
      return;
    }

    lastSearchAtRef.current = Date.now();
    setSearching(true);
    setSearchMessage("");
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(
        `https://photon.komoot.io/api/?q=${encodeURIComponent(searchTerm)}&limit=3&lang=en`,
        { headers: { Accept: "application/json" }, signal: controller.signal },
      );
      if (!response.ok) throw new Error(`Place search returned HTTP ${response.status}.`);

      const [result] = readPlaceResults(await response.json());
      if (!result) {
        setSearchMessage("No place found. Try another name or enter latitude, longitude.");
        return;
      }
      if (flyTo(result, 6500, result.label)) setSearchMessage(`Showing ${result.label}.`);
    } catch (error: unknown) {
      console.error("Unable to search for a map location.", error);
      setSearchMessage(
        error instanceof DOMException && error.name === "AbortError"
          ? "Place search timed out. Try again or enter coordinates."
          : "Place search failed. Check your connection or enter coordinates.",
      );
    } finally {
      window.clearTimeout(timeout);
      setSearching(false);
    }
  };

  const selectSuggestion = (result: PlaceResult) => {
    setSearchFocused(false);
    setSuggestions([]);
    setQuery(result.label);
    if (flyTo(result, 6500, result.label)) setSearchMessage(`Showing ${result.label}.`);
  };

  const goToRobot = () => {
    if (!followTargetRef.current) {
      setSearchMessage("Waiting for a valid robot GPS fix.");
      return;
    }
    if (flyTo(followTargetRef.current, 380)) {
      setSearchMessage("Showing the robot’s live position.");
    }
  };

  const toggleFollow = () => {
    if (!mapRef.current || !followTargetRef.current) {
      setSearchMessage("A robot GPS fix is needed before follow can start.");
      return;
    }

    userNavigatedRef.current = true;
    setFollowing((current) => !current);
    setSearchMessage(
      following
        ? "Follow paused."
        : fireDisplayRef.current
          ? FOLLOW_STATUS_MESSAGE
          : "No fire reported right now — following the robot.",
    );
  };

  const goTo3D = () => {
    const map = mapRef.current;
    if (!map) return;
    userNavigatedRef.current = true;
    setSearchMessage("3D drone view.");
    flyCamera(
      {
        center: map.center,
        range: Math.min(map.range, 2500),
        tilt: following ? FOLLOW_CAMERA_TILT : INITIAL_CAMERA_TILT,
      },
      1200,
    );
  };

  const goToWorld = () => {
    const map = mapRef.current;
    if (!map) return;

    userNavigatedRef.current = true;
    setFollowing(false);
    setSearchMessage("Live 3D globe — rotating.");
    flyCamera({ center: { lat: 20, lng: 0, altitude: 0 }, range: 20_000_000, tilt: 0 }, 2400);
  };

  return (
    <>
      <div
        ref={containerRef}
        className={`${overlayStyles.viewport} google-map-viewport`}
        aria-label="Interactive Google 3D map showing the robot's GPS position"
      />
      {mapError && (
        <div className="map-overlay map-error-overlay" role="alert">
          <div className="map-overlay-copy">
            <strong>3D map unavailable</strong>
            <span>{mapError}</span>
          </div>
        </div>
      )}
      <div
        id="map-navigation-controls"
        className="map-navigation"
        aria-label="3D map navigation"
        hidden={!controlsVisible}
      >
        <form
          className="map-search-form"
          onSubmit={searchLocation}
          onBlur={(event) => {
            const nextTarget = event.relatedTarget;
            if (!(nextTarget instanceof Node) || !event.currentTarget.contains(nextTarget)) {
              setSearchFocused(false);
            }
          }}
        >
          <label className="visually-hidden" htmlFor="map-location-search">
            Search a place or enter latitude, longitude
          </label>
          <input
            id="map-location-search"
            className="map-search-input"
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onFocus={() => setSearchFocused(true)}
            placeholder="Place or 23.8103, 90.4125"
            autoComplete="off"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={searchFocused && !searchIsCoordinates}
            aria-controls="map-search-suggestions"
            disabled={!mapReady || searching}
          />
          <button
            type="submit"
            className="map-search-button"
            disabled={!mapReady || searching || !query.trim()}
          >
            <Search size={15} />
            <span>{searching ? "Searching…" : "Go"}</span>
          </button>
          <div
            id="map-search-suggestions"
            className="map-search-suggestions"
            role="region"
            aria-label="Recommended places"
            hidden={!searchFocused || searchIsCoordinates}
          >
            {searchQuery.length < 3 ? (
              <p className="map-search-suggestion-message" role="status">
                Type 3 or more characters to see recommended places.
              </p>
            ) : suggestionsLoading ? (
              <p className="map-search-suggestion-message" role="status">
                Searching recommended places…
              </p>
            ) : suggestionError ? (
              <p className="map-search-suggestion-message" role="status">
                {suggestionError}
              </p>
            ) : (
              <>
                <p className="map-search-suggestions-heading">Recommended places</p>
                <div role="listbox" aria-label="Place suggestions">
                  {suggestions.map((result) => (
                    <button
                      key={`${result.label}-${result.latitude}-${result.longitude}`}
                      type="button"
                      className="map-search-suggestion"
                      role="option"
                      aria-selected={false}
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={() => selectSuggestion(result)}
                    >
                      {result.label}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        </form>
        <div className="map-navigation-actions">
          <button
            type="button"
            className="map-navigation-button is-selected"
            onClick={goTo3D}
            aria-label="3D drone view"
            title="3D drone view"
            disabled={!mapReady}
          >
            <Box size={15} />
            <span>3D</span>
          </button>
          <button type="button" className="map-navigation-button" onClick={goToRobot} disabled={!mapReady}>
            <LocateFixed size={15} />
            <span>Robot</span>
          </button>
          <button
            type="button"
            className={`map-navigation-button ${following ? "is-selected" : ""}`}
            onClick={toggleFollow}
            aria-pressed={following}
            disabled={!mapReady}
          >
            <span className="follow-indicator" />
            <span>{following ? "Following" : "Follow"}</span>
          </button>
          <button type="button" className="map-navigation-button" onClick={goToWorld} disabled={!mapReady}>
            <Globe size={15} />
            <span>Live Globe</span>
          </button>
        </div>
        <p
          className={`map-navigation-status ${
            following && searchMessage === FOLLOW_STATUS_MESSAGE ? "is-following" : ""
          }`}
          role="status"
          aria-live="polite"
        >
          {searchMessage || (mapError ? "3D map unavailable." : "Search a place or enter GPS coordinates.")}
        </p>
        <div className="map-data-status" aria-label="Map data status">
          <span>Terrain: {terrainStatus}</span>
          <span>Photorealistic 3D: {imageryStatus}</span>
        </div>
        <div
          className="map-robot-location"
          role="group"
          aria-live="polite"
          aria-label={`Robot location: ${robotAddress}; ${robotCoordinates}`}
          title={`${robotAddress} · ${robotCoordinates}`}
        >
          <span className="map-robot-address">{robotAddress}</span>
          <span className="map-robot-coordinates">{robotCoordinates}</span>
        </div>
      </div>
    </>
  );
}

export default memo(GoogleMap, shouldSkipMapRender);
