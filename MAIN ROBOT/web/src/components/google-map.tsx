"use client";

import { Box, Globe, LocateFixed, Search } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { TelemetryUpdate } from "@/lib/protocol";
import { createFireOverlay } from "../../../../fire-overlay.js";
import {
  createButtonPinAnimation,
  createFireMarker,
  createRobotMarker,
  createSelectedLocationMarker,
  type GoogleMarkerElement,
  type MarkerOverlay,
} from "./map-overlays/markers";
import {
  advanceFirePhase,
  completeFirePhase,
  FIRE_EXTINGUISH_DURATION_MS,
  INITIAL_FIRE_PHASE,
} from "./map-overlays/fire-phase";
import type { ActiveFireSignal } from "./map-overlays/fire-signals";
import overlayStyles from "./map-overlays/overlays.module.css";
import { SmoothTracker } from "./map-animations/smooth-motion";
import {
  followFraming,
  overlayZoomScale,
  projectRelativeToAnchors,
  routeFraming,
} from "./map-animations/screen-projection";

interface GoogleMapProps {
  telemetry: TelemetryUpdate | null;
  theme: "dark" | "light";
  robotAddress: string;
  controlsVisible: boolean;
  fire?: Coordinates | null;
  fireSignals?: ActiveFireSignal[];
  route?: Coordinates[] | null;
  animationRequest?: { id: number; mode: "manual" | "autopilot" } | null;
}

interface Coordinates {
  latitude: number;
  longitude: number;
}

interface FireAnimation {
  setFire(point: { lat: number; lng: number }): void;
  startAutopilot(route: { lat: number; lng: number }[]): void;
  startManual(): void;
  setTruck(point: { lat: number; lng: number }, heading?: number): void;
  spray(on: boolean): boolean;
  tick(timestamp: number): void;
  clear(): void;
  destroy(): void;
}

interface FireAnimationPosition {
  lat: number;
  lng: number;
  heading: number;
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
  altitudeMode: "CLAMP_TO_GROUND";
  outerColor: string;
  outerWidth: number;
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
const MAP_POSITION_UPDATE_DISTANCE_METERS = 0.02;
const USER_INTERACTION_PAUSE_MS = 850;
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

function formatDistance(distance: number): string {
  return distance >= 1_000 ? `${(distance / 1_000).toFixed(1)} km` : `${Math.round(distance)} m`;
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

function markerScreenPoint(
  marker: GoogleMarkerElement | null,
  host: HTMLElement,
): { x: number; y: number } | null {
  if (!marker || marker.style.display === "none") return null;
  const markerRect = marker.getBoundingClientRect();
  const hostRect = host.getBoundingClientRect();
  return {
    x: markerRect.left + markerRect.width / 2 - hostRect.left,
    y: markerRect.bottom - hostRect.top,
  };
}

function createProjectionMarker(map: HTMLElement): GoogleMarkerElement {
  const marker = document.createElement("gmp-marker") as GoogleMarkerElement;
  marker.altitudeMode = "CLAMP_TO_GROUND";
  marker.anchorLeft = "-50%";
  marker.anchorTop = "-50%";
  marker.style.opacity = "0";
  marker.style.pointerEvents = "none";
  map.append(marker);
  return marker;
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
    !sameFireSignals(previous.fireSignals, next.fireSignals) ||
    previous.animationRequest?.id !== next.animationRequest?.id ||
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

function sameFireSignals(
  previous: ActiveFireSignal[] = [],
  next: ActiveFireSignal[] = [],
): boolean {
  return (
    previous.length === next.length &&
    previous.every((signal, index) => {
      const nextSignal = next[index];
      return (
        signal.robotId === nextSignal.robotId &&
        signal.latitude === nextSignal.latitude &&
        signal.longitude === nextSignal.longitude
      );
    })
  );
}

function replayMarkerAnimation(marker: HTMLElement | null): void {
  if (!marker) return;
  marker.classList.remove("is-animating");
  void marker.offsetWidth;
  marker.classList.add("is-animating");
}

function GoogleMap({
  telemetry,
  theme,
  robotAddress,
  controlsVisible,
  fire,
  fireSignals = [],
  route,
  animationRequest,
}: GoogleMapProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<GoogleMap3DElement | null>(null);
  const robotMarkerRef = useRef<GoogleMarkerElement | null>(null);
  const robotMarkerContentRef = useRef<HTMLDivElement | null>(null);
  const headingProjectionMarkerRef = useRef<GoogleMarkerElement | null>(null);
  const truckProjectionMarkerRef = useRef<GoogleMarkerElement | null>(null);
  const fireMarkerRef = useRef<GoogleMarkerElement | null>(null);
  const fireSignalMarkersRef = useRef(new Map<string, MarkerOverlay>());
  const routePolylineRef = useRef<GooglePolyline3DElement | null>(null);
  const routePolylineLastWriteAtRef = useRef(0);
  const selectedMarkerRef = useRef<GoogleMarkerElement | null>(null);
  const robotButtonPinRef = useRef<MarkerOverlay | null>(null);
  const followButtonPinRef = useRef<MarkerOverlay | null>(null);
  const fireAnimationRef = useRef<FireAnimation | null>(null);
  const animationZoomBaseRef = useRef(1);
  const animationModeRef = useRef<"manual" | "autopilot" | null>(null);
  const animationFireRef = useRef<Coordinates | null>(null);
  const animationRobotRef = useRef<Coordinates | null>(null);
  const animationPositionRef = useRef<FireAnimationPosition | null>(null);
  const routeRef = useRef(route);
  routeRef.current = route;
  const pumpActiveRef = useRef(telemetry?.pump === true);
  pumpActiveRef.current = telemetry?.pump === true;
  const uiModeSelectedRef = useRef(animationRequest !== null && animationRequest !== undefined);
  uiModeSelectedRef.current = animationRequest !== null && animationRequest !== undefined;
  const robotHeadingRef = useRef(telemetry?.heading);
  robotHeadingRef.current = telemetry?.heading;
  const firePhaseRef = useRef(INITIAL_FIRE_PHASE);
  const fireExtinguishTimeoutRef = useRef<number | null>(null);
  const trackerRef = useRef(new SmoothTracker());
  const followTargetRef = useRef<Coordinates | null>(null);
  const followingRef = useRef(false);
  const userNavigatedRef = useRef(false);
  const hasFixRef = useRef(false);
  const flightUntilRef = useRef(0);
  const pointerDownRef = useRef(false);
  const userInteractionUntilRef = useRef(0);
  const userZoomOverrideRef = useRef(false);
  const fireDisplayRef = useRef<Coordinates | null>(null);
  const lastFireRef = useRef<Coordinates | null>(null);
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
  const [viewsActive, setViewsActive] = useState(false);
  const viewsActiveRef = useRef(false);
  const [searchMessage, setSearchMessage] = useState("");
  const [mapViewMode, setMapViewMode] = useState<"2d" | "3d">("3d");
  const mapViewModeRef = useRef<"2d" | "3d">("3d");
  mapViewModeRef.current = mapViewMode;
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
    map.stopCameraAnimation();
    map.flyCameraTo({
      endCamera: {
        ...end,
        heading: map.heading + (ROTATION_DEGREES_PER_SECOND * durationMillis) / 1000,
      },
      durationMillis,
    });
  };

  const setCameraImmediately = (end: { center: LatLngAltitude; range: number; tilt: number }) => {
    const map = mapRef.current;
    if (!map) return;
    map.stopCameraAnimation();
    flightUntilRef.current = 0;
    map.center = end.center;
    map.range = end.range;
    map.tilt = end.tilt;
  };

  const startFireAnimation = useCallback((mode: "manual" | "autopilot"): boolean => {
    const map = mapRef.current;
    const animation = fireAnimationRef.current;
    if (!map || !animation) return false;

    const fireTarget = fireDisplayRef.current;
    const robot = followTargetRef.current;
    if (!fireTarget || !robot) return false;
    animationModeRef.current = mode;
    animationFireRef.current = fireTarget;
    animationRobotRef.current = robot;
    animationPositionRef.current = null;
    let framingPoints: Coordinates[] = [robot, fireTarget];

    const fireMarker = fireMarkerRef.current;
    if (fireMarker) {
      const firePin = fireMarker.querySelector<HTMLElement>(".fire-location-pin");
      if (firePin) firePin.style.display = "";
      fireMarker.position = toGoogleCoordinates(fireTarget);
      fireMarker.style.display = "";
      fireMarker.style.opacity = "0";
    }
    const robotMarker = robotMarkerRef.current;
    if (robotMarker) {
      robotMarker.position = toGoogleCoordinates(robot);
      robotMarker.style.display = "";
      robotMarker.style.opacity = "0";
    }

    animation.setFire({ lat: fireTarget.latitude, lng: fireTarget.longitude });
    if (mode === "autopilot") {
      const roadRoute = routeRef.current;
      const roadRouteMatchesTargets =
        roadRoute !== undefined &&
        roadRoute !== null &&
        roadRoute.length >= 2 &&
        roadRoute.every((point) => isValidCoordinates(point.latitude, point.longitude)) &&
        distanceMeters(roadRoute[0], robot) <= 1_000 &&
        distanceMeters(roadRoute[roadRoute.length - 1], fireTarget) <= 150;
      const animationRoute = roadRouteMatchesTargets
        ? [
            { lat: robot.latitude, lng: robot.longitude },
            ...roadRoute.map((point) => ({ lat: point.latitude, lng: point.longitude })),
          ]
        : [
            { lat: robot.latitude, lng: robot.longitude },
            { lat: fireTarget.latitude, lng: fireTarget.longitude },
          ];
      framingPoints = animationRoute.map(({ lat, lng }) => ({
        latitude: lat,
        longitude: lng,
      }));
      animation.startAutopilot(animationRoute);
    } else {
      animation.startManual();
      animation.setTruck(
        { lat: robot.latitude, lng: robot.longitude },
        robotHeadingRef.current ?? undefined,
      );
      animation.spray(pumpActiveRef.current && uiModeSelectedRef.current);
    }

    const framing = routeFraming(framingPoints);
    map.mode = "HYBRID";
    mapViewModeRef.current = "3d";
    setMapViewMode("3d");
    followingRef.current = false;
    userNavigatedRef.current = true;
    setFollowing(false);
    const range = Math.min(6_000, framing.range * 1.2);
    animationZoomBaseRef.current = range;
    flyCamera(
      { center: toGoogleCoordinates(framing.center), range, tilt: INITIAL_CAMERA_TILT },
      2_400,
    );
    setSearchMessage(
      mode === "autopilot"
        ? "Showing fire response animation in autopilot mode."
        : "Showing fire response animation in manual mode.",
    );
    return true;
  }, []);

  const stopFireAnimation = useCallback(() => {
    const map = mapRef.current;
    if (map) map.stopCameraAnimation();
    flightUntilRef.current = 0;
    fireAnimationRef.current?.clear();
    animationModeRef.current = null;
    animationFireRef.current = null;
    animationRobotRef.current = null;
    animationPositionRef.current = null;
    const fireMarker = fireMarkerRef.current;
    if (fireMarker) {
      fireMarker.style.opacity = "";
      fireMarker.style.display = "none";
      const firePin = fireMarker.querySelector<HTMLElement>(".fire-location-pin");
      if (firePin) firePin.style.display = firePhaseRef.current.phase === "out" ? "none" : "";
    }
    const robotMarker = robotMarkerRef.current;
    if (robotMarker) {
      robotMarker.style.opacity = "";
      robotMarker.style.display = "none";
    }
  }, []);

  const toggleViews = () => {
    if (viewsActiveRef.current) {
      viewsActiveRef.current = false;
      setViewsActive(false);
      stopFireAnimation();
      setSearchMessage("Fire response overlay hidden.");
      return;
    }

    const mode =
      animationRequest?.mode ??
      (telemetry?.mode?.toLowerCase().includes("auto") ? "autopilot" : "manual");
    if (!startFireAnimation(mode)) {
      setSearchMessage("A current robot GPS fix and fire location are required to show the overlay.");
      return;
    }
    viewsActiveRef.current = true;
    setViewsActive(true);
    robotButtonPinRef.current?.marker.style.setProperty("display", "none");
    followButtonPinRef.current?.marker.style.setProperty("display", "none");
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
      const mapHost = containerRef.current;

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
      robotOverlay.marker.style.display = "none";
      robotMarkerContentRef.current = robotOverlay.content;
      robotMarkerRef.current = robotOverlay.marker;

      const pauseMapMotion = () => {
        userInteractionUntilRef.current =
          performance.now() + USER_INTERACTION_PAUSE_MS;
        if (flightUntilRef.current > performance.now()) {
          map.stopCameraAnimation();
          flightUntilRef.current = 0;
        }
      };
      const pointerDown = () => {
        pointerDownRef.current = true;
        pauseMapMotion();
      };
      const pointerUp = () => {
        pointerDownRef.current = false;
        pauseMapMotion();
      };
      const userZoomWheel = () => {
        pauseMapMotion();
        if (!followingRef.current) return;
        userZoomOverrideRef.current = true;
      };
      const userZoomTouch = (event: TouchEvent) => {
        pauseMapMotion();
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
      fireOverlay.marker.style.display = "none";
      fireMarkerRef.current = fireOverlay.marker;

      const selectedOverlay = createSelectedLocationMarker(map);
      selectedMarkerRef.current = selectedOverlay.marker;

      robotButtonPinRef.current = createButtonPinAnimation(map, "robot");
      followButtonPinRef.current = createButtonPinAnimation(map, "follow");
      const projectionCache: {
        updatedAt: number;
        firePoint: { x: number; y: number } | null;
        robotPoint: { x: number; y: number } | null;
      } = { updatedAt: 0, firePoint: null, robotPoint: null };
      truckProjectionMarkerRef.current = createProjectionMarker(map);
      headingProjectionMarkerRef.current = createProjectionMarker(map);
      const routePolyline = document.createElement(
        "gmp-polyline-3d",
      ) as GooglePolyline3DElement;
      routePolyline.altitudeMode = "CLAMP_TO_GROUND";
      routePolyline.strokeColor = "#ffd43b";
      routePolyline.strokeWidth = 16;
      routePolyline.outerColor = "#17160d";
      routePolyline.outerWidth = 1;
      routePolyline.geodesic = true;
      routePolyline.drawsOccludedSegments = true;
      routePolyline.style.display = "none";
      map.append(routePolyline);
      routePolylineRef.current = routePolyline;
      const projectPoint = (point: { lat: number; lng: number }) => {
        const fireTarget = animationFireRef.current;
        const robotTarget = animationRobotRef.current;
        const animationPosition = animationPositionRef.current;
        const now = performance.now();
        if (now - projectionCache.updatedAt >= 16 || !projectionCache.firePoint) {
          projectionCache.firePoint = markerScreenPoint(fireMarkerRef.current, mapHost);
          projectionCache.robotPoint = markerScreenPoint(robotMarkerRef.current, mapHost);
          projectionCache.updatedAt = now;
        }

        const firePoint = projectionCache.firePoint;
        const robotPoint = projectionCache.robotPoint;
        if (
          animationPosition &&
          Math.abs(point.lat - animationPosition.lat) < 1e-7 &&
          Math.abs(point.lng - animationPosition.lng) < 1e-7
        ) {
          const truckPoint = markerScreenPoint(truckProjectionMarkerRef.current, mapHost);
          if (truckPoint) return truckPoint;
        }
        if (!fireTarget || !firePoint) {
          const bounds = mapHost.getBoundingClientRect();
          return { x: bounds.width / 2, y: bounds.height / 2 };
        }
        if (
          Math.abs(point.lat - fireTarget.latitude) < 1e-7 &&
          Math.abs(point.lng - fireTarget.longitude) < 1e-7
        ) return firePoint;
        if (
          robotTarget &&
          robotPoint &&
          Math.abs(point.lat - robotTarget.latitude) < 1e-7 &&
          Math.abs(point.lng - robotTarget.longitude) < 1e-7
        ) return robotPoint;
        if (!robotTarget || !robotPoint) return firePoint;

        return projectRelativeToAnchors(
          { latitude: point.lat, longitude: point.lng },
          robotTarget,
          fireTarget,
          robotPoint,
          firePoint,
          map.heading,
          map.tilt,
        );
      };
      fireAnimationRef.current = createFireOverlay(map, {
        host: mapHost,
        project: projectPoint,
        externalFrameLoop: true,
        getZoom: () => overlayZoomScale(animationZoomBaseRef.current, map.range),
        onState: (state: { phase: string }) => {
          const firePin =
            fireMarkerRef.current?.querySelector<HTMLElement>(".fire-location-pin");
          if (firePin) firePin.style.display = state.phase === "safe" ? "none" : "";
        },
        onPosition: (point: { lat: number; lng: number }, bearing: number) => {
          const radians = Math.PI / 180;
          const lookAhead = 4;
          const ahead = {
            lat: point.lat + (Math.cos(bearing * radians) * lookAhead) / 111_320,
            lng:
              point.lng +
              (Math.sin(bearing * radians) * lookAhead) /
                (111_320 * Math.max(Math.cos(point.lat * radians), 0.01)),
          };
          animationPositionRef.current = { ...point, heading: bearing };
          if (truckProjectionMarkerRef.current) {
            truckProjectionMarkerRef.current.position = toGoogleCoordinates({
              latitude: point.lat,
              longitude: point.lng,
            });
          }
          if (headingProjectionMarkerRef.current) {
            headingProjectionMarkerRef.current.position = toGoogleCoordinates({
              latitude: ahead.lat,
              longitude: ahead.lng,
            });
          }
        },
        onRoute: (points: { lat: number; lng: number }[]) => {
          const polyline = routePolylineRef.current;
          if (!polyline) return;
          if (points.length < 2) {
            polyline.style.display = "none";
            routePolylineLastWriteAtRef.current = 0;
            return;
          }
          const now = performance.now();
          if (now - routePolylineLastWriteAtRef.current < 50) return;
          polyline.path = points.map((point) =>
            toGoogleCoordinates({
              latitude: point.lat,
              longitude: point.lng,
            }),
          );
          polyline.style.display = "";
          routePolylineLastWriteAtRef.current = now;
        },
        screenHeading: (point: { lat: number; lng: number }, bearing: number) => {
          const animationPosition = animationPositionRef.current;
          if (
            animationPosition &&
            Math.abs(point.lat - animationPosition.lat) < 1e-7 &&
            Math.abs(point.lng - animationPosition.lng) < 1e-7
          ) {
            const truckPoint = markerScreenPoint(truckProjectionMarkerRef.current, mapHost);
            const aheadPoint = markerScreenPoint(headingProjectionMarkerRef.current, mapHost);
            if (truckPoint && aheadPoint) {
              const dx = aheadPoint.x - truckPoint.x;
              const dy = (aheadPoint.y - truckPoint.y) / Math.cos(0.96);
              if (Math.hypot(dx, dy) >= 0.01) {
                return (Math.atan2(dx, -dy) * 180) / Math.PI;
              }
            }
          }
          const radians = Math.PI / 180;
          const distance = 4;
          const latitude = point.lat + (Math.cos(bearing * radians) * distance) / 111_320;
          const longitude =
            point.lng +
            (Math.sin(bearing * radians) * distance) /
              (111_320 * Math.max(Math.cos(point.lat * radians), 0.01));
          const start = projectPoint(point);
          const next = projectPoint({ lat: latitude, lng: longitude });
          const dx = next.x - start.x;
          const dy = (next.y - start.y) / Math.cos(0.96);
          return Math.hypot(dx, dy) < 0.01
            ? bearing
            : (Math.atan2(dx, -dy) * 180) / Math.PI;
        },
      });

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
      pointerDownRef.current = false;
      flightUntilRef.current = 0;
      hasFixRef.current = false;
      fireDisplayRef.current = null;
      lastFireRef.current = null;
      const map = mapRef.current;
      map?.stopCameraAnimation();
      fireAnimationRef.current?.destroy();
      fireAnimationRef.current = null;
      animationModeRef.current = null;
      for (const { marker } of fireSignalMarkersRef.current.values()) {
        marker.remove();
      }
      fireSignalMarkersRef.current.clear();
      routePolylineRef.current?.remove();
      routePolylineRef.current = null;
      map?.remove();
      mapRef.current = null;
      if (fireExtinguishTimeoutRef.current !== null) {
        window.clearTimeout(fireExtinguishTimeoutRef.current);
        fireExtinguishTimeoutRef.current = null;
      }
      firePhaseRef.current = INITIAL_FIRE_PHASE;
      robotMarkerRef.current = null;
      fireMarkerRef.current = null;
      truckProjectionMarkerRef.current = null;
      headingProjectionMarkerRef.current = null;
      animationFireRef.current = null;
      animationRobotRef.current = null;
      animationPositionRef.current = null;
      selectedMarkerRef.current = null;
      robotButtonPinRef.current = null;
      followButtonPinRef.current = null;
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
      robotButtonPinRef.current?.marker.style.setProperty("display", "none");
      followButtonPinRef.current?.marker.style.setProperty("display", "none");
      return;
    }

    hasFixRef.current = true;
    followTargetRef.current = { latitude, longitude };
    tracker.setTarget({ latitude, longitude }, performance.now(), telemetry?.heading);
    const robotButtonPin = robotButtonPinRef.current;
    if (robotButtonPin && robotButtonPin.marker.style.display !== "none") {
      robotButtonPin.marker.position = toGoogleCoordinates({ latitude, longitude });
    }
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

  // Follow button: smoothly frame the robot and fire, then snap to each new GPS fix.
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
      1_200,
    );
  }, [following, mapReady]);

  // Master animation loop: ONE requestAnimationFrame drives the robot, camera orbit and water jet.
  useEffect(() => {
    const map = mapRef.current;
    if (!mapReady || !map) return;

    let frame = 0;
    let cancelled = false;
    let previous = performance.now();
    let lastRobotKey = "";
    let lastFollowFrameKey = "";
    const vehicle = robotMarkerContentRef.current?.querySelector<HTMLElement>(".robot-marker-icon");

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
      const interacting =
        pointerDownRef.current || frameTime < userInteractionUntilRef.current;

      // 1) Robot position + heading (screen-relative, so it stays correct while the map turns).
      let robot: Coordinates | null = null;
      let robotHeading = 0;
      if (hasFixRef.current) {
        const sample = trackerRef.current.sample(frameTime);
        robot = { latitude: sample.latitude, longitude: sample.longitude };
        robotHeading = sample.heading;
        const key = `${sample.latitude.toFixed(8)},${sample.longitude.toFixed(8)}`;
        if (
          key !== lastRobotKey &&
          robotMarkerRef.current &&
          animationModeRef.current === null
        ) {
          robotMarkerRef.current.position = toGoogleCoordinates(robot);
          lastRobotKey = key;
        }
        if (animationModeRef.current === "manual") {
          animationRobotRef.current = robot;
          fireAnimationRef.current?.setTruck(
            { lat: robot.latitude, lng: robot.longitude },
            robotHeading,
          );
        }
        if (animationModeRef.current !== null) {
          fireAnimationRef.current?.spray(
            pumpActiveRef.current && uiModeSelectedRef.current,
          );
        }
      }

      // 2) Keep orbit motion from competing with active map gestures or camera flights.
      let heading = map.heading;
      if (
        !flying &&
        !interacting &&
        viewsActiveRef.current &&
        !followingRef.current
      ) {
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

      // 3) Follow camera: snap to the latest robot/fire frame without a camera animation.
      const followTarget = followTargetRef.current;
      if (followingRef.current && followTarget && !flying && !interacting) {
        const fire = fireDisplayRef.current;
        const framing = followFraming(followTarget, fire);
        const key = `${followTarget.latitude},${followTarget.longitude}|${fire?.latitude ?? ""},${fire?.longitude ?? ""}`;
        if (key !== lastFollowFrameKey) {
          map.center = toGoogleCoordinates(framing.center);
          if (!userZoomOverrideRef.current) map.range = framing.range;
          map.tilt = FOLLOW_CAMERA_TILT;
          lastFollowFrameKey = key;
        }
      } else {
        lastFollowFrameKey = "";
      }

      fireAnimationRef.current?.tick(frameTime);
    };
    frame = window.requestAnimationFrame(tick);

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frame);
    };
  }, [mapReady]);

  useEffect(() => {
    const map = mapRef.current;
    if (!mapReady || !map) return;

    const activeRobotIds = new Set<string>();
    for (const signal of fireSignals) {
      if (!isValidCoordinates(signal.latitude, signal.longitude)) continue;
      if (
        fire?.latitude === signal.latitude &&
        fire?.longitude === signal.longitude
      ) {
        continue;
      }

      activeRobotIds.add(signal.robotId);
      let overlay = fireSignalMarkersRef.current.get(signal.robotId);
      if (!overlay) {
        overlay = createFireMarker(map);
        const label = overlay.content.querySelector(".fire-marker-label");
        if (label) label.textContent = `FIRE · ${signal.robotId}`;
        overlay.content.setAttribute(
          "aria-label",
          `Fire signal reported by ${signal.robotId}`,
        );
        overlay.marker.title = `Fire signal · ${signal.robotId}`;
        fireSignalMarkersRef.current.set(signal.robotId, overlay);
      }
      overlay.marker.position = toGoogleCoordinates(signal);
    }

    for (const [robotId, overlay] of fireSignalMarkersRef.current) {
      if (activeRobotIds.has(robotId)) continue;
      overlay.marker.remove();
      fireSignalMarkersRef.current.delete(robotId);
    }
  }, [mapReady, fireSignals, fire?.latitude, fire?.longitude]);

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
            ? `SPRAYING · ${distance === null ? "--" : formatDistance(distance)} · ${progress}%`
            : `FIRE SIGNAL${distance === null ? "" : ` · ${formatDistance(distance)}`}`;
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
    const marker = followButtonPinRef.current?.marker;
    if (!mapReady || !marker || marker.style.display === "none") return;
    const target = followTargetRef.current;
    if (target) marker.position = toGoogleCoordinates(target);
  }, [mapReady, fire?.latitude, fire?.longitude, latitude, longitude]);

  useEffect(() => {
    if (!mapReady || !animationRequest || !viewsActiveRef.current) return;
    if (!startFireAnimation(animationRequest.mode)) {
      viewsActiveRef.current = false;
      setViewsActive(false);
      stopFireAnimation();
      setSearchMessage("The map animation is not ready yet. Try again.");
    }
  }, [mapReady, animationRequest, startFireAnimation, stopFireAnimation]);

  useEffect(() => {
    const marker = selectedMarkerRef.current;
    const markerContent = marker?.querySelector<HTMLDivElement>(".selected-map-marker");
    const label = markerContent?.querySelector(".google-map-marker-label");
    if (!marker || !markerContent || !label) return;
    if (!selectedLocation) {
      marker.position = undefined;
      markerContent.classList.remove("is-animating");
      return;
    }
    marker.position = toGoogleCoordinates(selectedLocation);
    label.textContent = selectedLocation.label;
    replayMarkerAnimation(markerContent);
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
    const robot = followTargetRef.current;
    const map = mapRef.current;
    if (!robot || !map) {
      setSearchMessage("Waiting for a valid robot GPS fix.");
      return;
    }
    userNavigatedRef.current = true;
    followingRef.current = false;
    setFollowing(false);
    setSelectedLocation(null);
    map.mode = "HYBRID";
    setMapViewMode("3d");
    const robotPin = robotButtonPinRef.current;
    const followPin = followButtonPinRef.current;
    if (robotPin && followPin) {
      followPin.marker.style.display = "none";
      robotPin.marker.position = toGoogleCoordinates(robot);
      robotPin.marker.style.display = "";
      replayMarkerAnimation(robotPin.content);
    }
    setCameraImmediately({
      center: toGoogleCoordinates(robot),
      range: 380,
      tilt: INITIAL_CAMERA_TILT,
    });
    setSearchMessage("Showing the robot’s live position.");
  };

  const toggleFollow = () => {
    if (!mapRef.current || !followTargetRef.current) {
      setSearchMessage("A robot GPS fix is needed before follow can start.");
      return;
    }

    userNavigatedRef.current = true;
    const startFollowing = !following;
    const robotPin = robotButtonPinRef.current;
    const followPin = followButtonPinRef.current;
    if (startFollowing && followPin) {
      if (robotPin) robotPin.marker.style.display = "none";
      const target = followTargetRef.current;
      if (target) {
        followPin.marker.position = toGoogleCoordinates(target);
        followPin.marker.style.display = "";
        replayMarkerAnimation(followPin.content);
      }
    } else if (followPin) {
      followPin.marker.style.display = "none";
    }
    setFollowing(startFollowing);
    setSearchMessage(
      following
        ? "Follow paused."
        : fireDisplayRef.current
          ? FOLLOW_STATUS_MESSAGE
          : "No fire reported right now — following the robot.",
    );
  };

  const toggleMapView = () => {
    const map = mapRef.current;
    if (!map) return;
    userNavigatedRef.current = true;

    if (mapViewMode === "3d") {
      map.mode = "ROADMAP";
      followingRef.current = false;
      setFollowing(false);
      setMapViewMode("2d");
      mapViewModeRef.current = "2d";
      setSearchMessage("2D map view.");
      flyCamera({ center: map.center, range: 2200, tilt: 0 }, 1600);
    } else {
      map.mode = "HYBRID";
      setMapViewMode("3d");
      mapViewModeRef.current = "3d";
      setSearchMessage("3D drone view.");
      flyCamera(
        {
          center: map.center,
          range: 1400,
          tilt: followingRef.current ? FOLLOW_CAMERA_TILT : INITIAL_CAMERA_TILT,
        },
        1600,
      );
    }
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
            onClick={toggleMapView}
            aria-label={mapViewMode === "3d" ? "Switch to 2D map" : "Switch to 3D map"}
            title={mapViewMode === "3d" ? "Switch to 2D map" : "Switch to 3D map"}
            aria-pressed={mapViewMode === "3d"}
            disabled={!mapReady}
          >
            <Box size={15} />
            <span>{mapViewMode === "3d" ? "3D" : "2D"}</span>
          </button>
          <button type="button" className="map-navigation-button no-motion" onClick={goToRobot} disabled={!mapReady}>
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
          <button
            type="button"
            className={`map-navigation-button ${viewsActive ? "is-selected" : ""}`}
            onClick={toggleViews}
            aria-pressed={viewsActive}
            disabled={!mapReady}
          >
            <Globe size={15} />
            <span>Views</span>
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
