"use client";

import { Globe, LocateFixed, RotateCw, Search } from "lucide-react";
import { memo, useEffect, useRef, useState, type FormEvent } from "react";
import type { TelemetryUpdate } from "@/lib/protocol";
import {
  SmoothTracker,
} from "./map-animations/smooth-motion";
import FireOverlay from "./fire-overlay";

interface CesiumMapProps {
  telemetry: TelemetryUpdate | null;
  theme: "dark" | "light";
  robotAddress: string;
  controlsVisible: boolean;
  fire?: Coordinates | null;
  route?: Coordinates[] | null;
  fireDemo?: boolean;
}

interface Coordinates {
  latitude: number;
  longitude: number;
}

interface PlaceResult extends Coordinates {
  label: string;
}

const GLOBE_ROTATION_DEGREES_PER_SECOND = 3.5;
const NAVIGATION_TERRAIN_ERROR = 4;
const IDLE_TERRAIN_ERROR = 8;
const FOLLOW_TERRAIN_ERROR = 4;
// Tiny threshold: the smooth tracker needs every real movement, it only ignores GPS noise.
const MAP_POSITION_UPDATE_DISTANCE_METERS = 0.02;
const ANIMATION_FRAME_INTERVAL_MS = 16;
const FOLLOW_ROTATION_RADIANS_PER_SECOND = 0.06;
const FOLLOW_CAMERA_RANGE = 900;
const FOLLOW_MIN_CAMERA_RANGE = 300;
const FOLLOW_MAX_CAMERA_RANGE = 12_000;
const FOLLOW_CAMERA_PITCH = -68;
const FOLLOW_STATUS_MESSAGE = "Following the robot from an orbiting drone view.";
const BUILDINGS_MAX_CAMERA_HEIGHT = 35_000;
const INITIAL_LOCATION = { longitude: 91.0, latitude: 23.87 };
const INITIAL_CAMERA_HEIGHT = 6_000_000;
const INITIAL_CAMERA_DISTANCE = 950_000;
const INITIAL_CAMERA_HEADING = 305;
const INITIAL_CAMERA_PITCH = -62;
const TERRAIN_SERVICE_URL =
  "https://elevation3d.arcgis.com/arcgis/rest/services/WorldElevation3D/Terrain3D/ImageServer";
const WORLD_IMAGERY_MISSING_TILE_URL =
  "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/20/457448/791730";
const LABEL_TILE_URL =
  "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}";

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

function formatDistance(meters: number): string {
  return meters < 1000
    ? `${Math.round(meters)} m`
    : `${(meters / 1000).toFixed(2)} km`;
}

function parseCoordinates(query: string): Coordinates | null {
  const match = query.trim().match(/^(-?\d+(?:\.\d+)?)\s*[,;]\s*(-?\d+(?:\.\d+)?)$/);
  if (!match) return null;

  const latitude = Number(match[1]);
  const longitude = Number(match[2]);
  return isValidCoordinates(latitude, longitude) ? { latitude, longitude } : null;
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

function shouldSkipMapRender(previous: CesiumMapProps, next: CesiumMapProps): boolean {
  if (
    previous.theme !== next.theme ||
    previous.telemetry?.robotId !== next.telemetry?.robotId ||
    previous.robotAddress !== next.robotAddress ||
    previous.controlsVisible !== next.controlsVisible ||
    previous.fire?.latitude !== next.fire?.latitude ||
    previous.fire?.longitude !== next.fire?.longitude ||
    previous.route !== next.route ||
    previous.fireDemo !== next.fireDemo ||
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
  if (
    typeof previousLatitude !== "number" ||
    typeof previousLongitude !== "number"
  ) {
    return typeof nextLatitude !== "number" || typeof nextLongitude !== "number";
  }
  if (typeof nextLatitude !== "number" || typeof nextLongitude !== "number") {
    return false;
  }

  const meanLatitude = ((previousLatitude + nextLatitude) / 2) * (Math.PI / 180);
  const latitudeDistance = (nextLatitude - previousLatitude) * 111_320;
  const longitudeDistance =
    (nextLongitude - previousLongitude) * 111_320 * Math.cos(meanLatitude);
  return Math.hypot(latitudeDistance, longitudeDistance) < MAP_POSITION_UPDATE_DISTANCE_METERS;
}

function CesiumMap({ telemetry, theme, robotAddress, controlsVisible, fire, route, fireDemo }: CesiumMapProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<import("cesium").Viewer | null>(null);
  const cesiumRef = useRef<typeof import("cesium") | null>(null);
  const markerRef = useRef<import("cesium").Entity | null>(null);
  const trackerRef = useRef(new SmoothTracker());
  const animationFrameRef = useRef<number | null>(null);
  const lastAnimationFrameAtRef = useRef(0);
  const startAnimationRef = useRef<() => void>(() => {});
  const followTargetRef = useRef<Coordinates | null>(null);
  const followingRef = useRef(false);
  const selectedLocationRef = useRef<import("cesium").Entity | null>(null);
  const initialPositionHandledRef = useRef(false);
  const userNavigatedRef = useRef(false);
  const worldViewRef = useRef(true);
  const orbitStrengthRef = useRef(0);
  const orbitResumeAtRef = useRef(0);
  const lastSearchAtRef = useRef(0);
  const [globeReady, setGlobeReady] = useState(false);
  const [globeError, setGlobeError] = useState(false);
  const [terrainStatus, setTerrainStatus] = useState("Loading");
  const [buildingStatus, setBuildingStatus] = useState(
    process.env.NEXT_PUBLIC_CESIUM_ION_ACCESS_TOKEN?.trim() ? "Loading" : "Token required",
  );
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchFocused, setSearchFocused] = useState(false);
  const [suggestions, setSuggestions] = useState<PlaceResult[]>([]);
  const [suggestionsLoading, setSuggestionsLoading] = useState(false);
  const [suggestionError, setSuggestionError] = useState("");
  const [following, setFollowing] = useState(false);
  const [autoRotate, setAutoRotate] = useState(false);
  const [viewMode, setViewMode] = useState<"2D" | "3D">("3D");
  const [modeTransitioning, setModeTransitioning] = useState(false);
  const [searchMessage, setSearchMessage] = useState("");
  const latitude = telemetry?.gps.latitude;
  const longitude = telemetry?.gps.longitude;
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
    let removeResolutionListener: (() => void) | null = null;

    async function createGlobe() {
      if (!containerRef.current) return;

      const globalWithCesium = globalThis as typeof globalThis & {
        CESIUM_BASE_URL?: string;
      };
      globalWithCesium.CESIUM_BASE_URL = "/cesium/";

      const Cesium = await import("cesium");
      if (disposed || !containerRef.current) return;

      const ionToken = process.env.NEXT_PUBLIC_CESIUM_ION_ACCESS_TOKEN?.trim();
      if (ionToken) Cesium.Ion.defaultAccessToken = ionToken;
      cesiumRef.current = Cesium;
      const isLowEnd = (navigator.hardwareConcurrency || 8) <= 4;
      const isMobile = window.matchMedia("(max-width: 820px)").matches;
      const getResolutionCap = () => isMobile ? 1.25 : (isLowEnd ? 1.25 : 2);
      const viewer = new Cesium.Viewer(containerRef.current, {
        baseLayer: false,
        baseLayerPicker: false,
        terrainProvider: new Cesium.EllipsoidTerrainProvider(),
        sceneMode: Cesium.SceneMode.SCENE3D,
        requestRenderMode: true,
        maximumRenderTimeChange: Number.POSITIVE_INFINITY,
        targetFrameRate: isLowEnd ? 30 : 60,
        animation: false,
        timeline: false,
        geocoder: false,
        homeButton: false,
        sceneModePicker: false,
        navigationHelpButton: false,
        fullscreenButton: false,
        infoBox: false,
        selectionIndicator: false,
        creditContainer: document.createElement("div"),
      });
      const updateResolutionScale = () => {
        if (viewer.isDestroyed()) return;
        const resolutionScale = Math.min(
          Math.max(window.devicePixelRatio || 1, 1),
          getResolutionCap(),
        );
        if (viewer.resolutionScale === resolutionScale) return;
        viewer.resolutionScale = resolutionScale;
        viewer.scene.requestRender();
      };
      updateResolutionScale();
      const resizeViewer = () => {
        updateResolutionScale();
        if (viewer.isDestroyed()) return;
        viewer.resize();
        viewer.scene.requestRender();
      };
      window.addEventListener("resize", resizeViewer, { passive: true });
      removeResolutionListener = () =>
        window.removeEventListener("resize", resizeViewer);
      let resizeTimer: number | null = null;
      const resizeObserver = new ResizeObserver(() => {
        if (resizeTimer !== null) window.clearTimeout(resizeTimer);
        resizeTimer = window.setTimeout(() => {
          resizeTimer = null;
          if (viewer.isDestroyed()) return;
          viewer.resize();
          viewer.scene.requestRender();
        }, 80);
      });
      resizeObserver.observe(containerRef.current);
      removeResolutionListener = () => {
        resizeObserver.disconnect();
        if (resizeTimer !== null) window.clearTimeout(resizeTimer);
        window.removeEventListener("resize", resizeViewer);
      };
      viewer.scene.globe.depthTestAgainstTerrain = true;
      viewer.scene.globe.tileCacheSize = isLowEnd ? 256 : 512;
      viewer.scene.globe.preloadAncestors = true;
      viewer.scene.globe.preloadSiblings = true;
      viewer.scene.globe.backFaceCulling = true;
      viewer.scene.globe.showGroundAtmosphere = true;
      viewer.scene.globe.maximumScreenSpaceError = 4;
      viewer.scene.postProcessStages.fxaa.enabled = true;
      viewer.shadows = false;
      viewer.scene.screenSpaceCameraController.minimumZoomDistance = 250;
      viewer.scene.screenSpaceCameraController.zoomFactor = 4;
      viewer.scene.screenSpaceCameraController.inertiaSpin = 0.82;
      viewer.scene.screenSpaceCameraController.inertiaTranslate = 0.82;
      viewer.scene.screenSpaceCameraController.inertiaZoom = 0.82;
      viewer.scene.globe.maximumScreenSpaceError = IDLE_TERRAIN_ERROR;
      viewer.camera.moveStart.addEventListener(() => {
        if (viewer.isDestroyed()) return;
        viewer.scene.globe.maximumScreenSpaceError = followingRef.current
          ? FOLLOW_TERRAIN_ERROR
          : NAVIGATION_TERRAIN_ERROR;
      });
      viewer.camera.moveEnd.addEventListener(() => {
        if (viewer.isDestroyed()) return;
        viewer.scene.globe.maximumScreenSpaceError = followingRef.current
          ? FOLLOW_TERRAIN_ERROR
          : IDLE_TERRAIN_ERROR;
        viewer.scene.requestRender();
      });
      if (!ionToken) {
        const imageryProvider = new Cesium.UrlTemplateImageryProvider({
            url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
            tilingScheme: new Cesium.WebMercatorTilingScheme(),
            credit: "Imagery © Esri, Maxar, Earthstar Geographics, and the GIS User Community",
            maximumLevel: 19,
            tileDiscardPolicy: new Cesium.DiscardMissingTileImagePolicy({
              missingImageUrl: WORLD_IMAGERY_MISSING_TILE_URL,
              pixelsToCheck: [
                new Cesium.Cartesian2(119, 108),
                new Cesium.Cartesian2(69, 110),
                new Cesium.Cartesian2(135, 110),
                new Cesium.Cartesian2(183, 112),
              ],
            }),
          });
        viewer.imageryLayers.add(
          new Cesium.ImageryLayer(imageryProvider, { maximumAnisotropy: 16 }),
        );
      } else {
        void Cesium.createGooglePhotorealistic3DTileset()
          .then((googleTiles) => {
            if (disposed || viewer.isDestroyed()) {
              googleTiles.destroy();
              return;
            }
            googleTiles.maximumScreenSpaceError = isLowEnd ? 4 : 3;
            googleTiles.cacheBytes = isLowEnd ? 512_000_000 : 1_024_000_000;
            googleTiles.loadSiblings = true;
            googleTiles.dynamicScreenSpaceError = false;
            viewer.scene.primitives.add(googleTiles);
            viewer.scene.requestRender();
          })
          .catch((error: unknown) => {
            if (disposed) return;
            console.error("Unable to load Google Photorealistic 3D Tiles.", error);
            const imageryProvider = new Cesium.UrlTemplateImageryProvider({
                url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
                tilingScheme: new Cesium.WebMercatorTilingScheme(),
                credit: "Imagery © Esri, Maxar, Earthstar Geographics",
                maximumLevel: 19,
              });
            viewer.imageryLayers.add(
              new Cesium.ImageryLayer(imageryProvider, { maximumAnisotropy: 16 }),
            );
          });
      }
      const labelProvider = new Cesium.UrlTemplateImageryProvider({
          url: LABEL_TILE_URL,
          tilingScheme: new Cesium.WebMercatorTilingScheme(),
          credit: "Labels © Esri, HERE, Garmin, OpenStreetMap contributors, and the GIS user community",
          maximumLevel: 17,
        });
      const labelLayer = new Cesium.ImageryLayer(labelProvider, {
        maximumAnisotropy: 16,
      });
      viewer.imageryLayers.add(labelLayer);
      labelLayer.alpha = 0.95;
      viewer.scene.globe.baseColor = Cesium.Color.fromCssColorString("#172124");
      viewer.scene.backgroundColor = Cesium.Color.fromCssColorString("#101719");
      viewer.scene.globe.enableLighting = false;
      viewer.scene.fog.enabled = !isMobile;
      viewer.scene.fog.density = isLowEnd ? 0.0001 : 0.00018;
      viewer.scene.fog.screenSpaceErrorFactor = 2;
      viewer.scene.fog.minimumBrightness = 0.03;
      const initialOrientation = {
        heading: Cesium.Math.toRadians(INITIAL_CAMERA_HEADING),
        pitch: Cesium.Math.toRadians(INITIAL_CAMERA_PITCH),
        roll: 0,
      };
      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(
          INITIAL_LOCATION.longitude,
          INITIAL_LOCATION.latitude,
          INITIAL_CAMERA_HEIGHT,
        ),
        orientation: initialOrientation,
      });
      viewer.screenSpaceEventHandler.removeInputAction(
        Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK,
      );
      viewer.screenSpaceEventHandler.setInputAction(
        (movement: { position: import("cesium").Cartesian2 }) => {
          const picked = viewer.camera.pickEllipsoid(
            movement.position,
            viewer.scene.globe.ellipsoid,
          );
          if (!picked) return;
          const location = Cesium.Cartographic.fromCartesian(picked);
          viewer.camera.flyTo({
            destination: Cesium.Cartesian3.fromRadians(
              location.longitude,
              location.latitude,
              3_000,
            ),
            orientation: {
              heading: viewer.camera.heading,
              pitch: Cesium.Math.toRadians(-62),
              roll: 0,
            },
            duration: 1.8,
            easingFunction: Cesium.EasingFunction.CUBIC_IN_OUT,
          });
        },
        Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK,
      );
      viewer.scene.requestRender();
      viewerRef.current = viewer;
      setGlobeReady(true);
      viewer.camera.flyTo({
        destination: Cesium.Cartesian3.fromDegrees(
          INITIAL_LOCATION.longitude,
          INITIAL_LOCATION.latitude,
          INITIAL_CAMERA_DISTANCE,
        ),
        orientation: initialOrientation,
        duration: 4.2,
        easingFunction: Cesium.EasingFunction.CUBIC_IN_OUT,
      });
      initialPositionHandledRef.current = true;

      void Cesium.ArcGISTiledElevationTerrainProvider.fromUrl(TERRAIN_SERVICE_URL)
        .then((terrainProvider) => {
          if (disposed || viewer.isDestroyed()) return;
          viewer.terrainProvider = terrainProvider;
          setTerrainStatus("Active");
          viewer.scene.requestRender();
        })
        .catch((error: unknown) => {
          if (disposed) return;
          console.error("Unable to load global terrain; using the ellipsoid globe.", error);
          setTerrainStatus("Unavailable");
        });

      if (ionToken) {
        void Cesium.createOsmBuildingsAsync()
          .then((buildings) => {
            if (disposed || viewer.isDestroyed()) {
              buildings.destroy();
              return;
            }
            buildings.maximumScreenSpaceError = 18;
            buildings.dynamicScreenSpaceError = false;
            const updateBuildingVisibility = () => {
              buildings.show =
                viewer.camera.positionCartographic.height < BUILDINGS_MAX_CAMERA_HEIGHT;
              viewer.scene.requestRender();
            };
            updateBuildingVisibility();
            viewer.camera.moveEnd.addEventListener(updateBuildingVisibility);
            viewer.scene.primitives.add(buildings);
            setBuildingStatus("Active");
            viewer.scene.requestRender();
          })
          .catch((error: unknown) => {
            if (disposed) return;
            console.error("Unable to load Cesium OSM buildings.", error);
            setBuildingStatus("Unavailable");
          });
      }
    }

    void createGlobe().catch((error: unknown) => {
      if (disposed) return;
      console.error("Unable to initialize the Cesium globe.", error);
      setGlobeError(true);
      setTerrainStatus("Unavailable");
    });
    return () => {
      disposed = true;
      removeResolutionListener?.();
      if (animationFrameRef.current !== null) {
        window.cancelAnimationFrame(animationFrameRef.current);
        animationFrameRef.current = null;
      }
      viewerRef.current?.destroy();
      viewerRef.current = null;
      cesiumRef.current = null;
      markerRef.current = null;
      selectedLocationRef.current = null;
      initialPositionHandledRef.current = false;
      userNavigatedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const viewer = viewerRef.current;
    const Cesium = cesiumRef.current;
    if (!viewer || !Cesium || !globeReady || viewer.isDestroyed()) return;

    const updateViewMode = () => {
      setViewMode(viewer.scene.mode === Cesium.SceneMode.SCENE2D ? "2D" : "3D");
      setModeTransitioning(false);
    };
    viewer.scene.morphComplete.addEventListener(updateViewMode);
    return () => {
      if (!viewer.isDestroyed()) {
        viewer.scene.morphComplete.removeEventListener(updateViewMode);
      }
    };
  }, [globeReady]);

  useEffect(() => {
    const viewer = viewerRef.current;
    const Cesium = cesiumRef.current;
    if (!viewer || !Cesium || !globeReady || viewer.isDestroyed()) return;

    const handler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
    handler.setInputAction(
      (movement: { position: import("cesium").Cartesian2 }) => {
        const picked = viewer.scene.pick(movement.position);
        const entity = picked && "id" in picked ? picked.id : null;
        if (
          entity &&
          entity === markerRef.current
        ) {
          setSearchMessage("Robot position selected.");
        }
      },
      Cesium.ScreenSpaceEventType.LEFT_CLICK,
    );
    handler.setInputAction(
      (movement: { position: import("cesium").Cartesian2 }) => {
        const cartesian = viewer.camera.pickEllipsoid(
          movement.position,
          viewer.scene.globe.ellipsoid,
        );
        if (!cartesian) return;
        const cartographic = Cesium.Cartographic.fromCartesian(cartesian);
        orbitResumeAtRef.current = performance.now() + 1600;
        viewer.camera.flyTo({
          destination: Cesium.Cartesian3.fromRadians(
            cartographic.longitude,
            cartographic.latitude,
            2400,
          ),
          orientation: {
            heading: Cesium.Math.toRadians(315),
            pitch: Cesium.Math.toRadians(-62),
            roll: 0,
          },
          duration: 3.2,
          easingFunction: Cesium.EasingFunction.CUBIC_IN_OUT,
        });
      },
      Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK,
    );
    return () => {
      if (!handler.isDestroyed()) handler.destroy();
    };
  }, [globeReady]);

  useEffect(() => {
    const viewer = viewerRef.current;
    const Cesium = cesiumRef.current;
    if (!viewer || !Cesium || !globeReady || viewer.isDestroyed()) return;

    viewer.scene.backgroundColor = Cesium.Color.fromCssColorString(
      theme === "light" ? "#e4eaeb" : "#0b1118",
    );
    viewer.scene.globe.baseColor = Cesium.Color.fromCssColorString(
      theme === "light" ? "#f3f0e8" : "#121d29",
    );
    if (markerRef.current?.point) {
      markerRef.current.point.outlineColor = new Cesium.ConstantProperty(
        Cesium.Color.fromCssColorString(
          theme === "light" ? "#fffdf8" : "#0b1118",
        ),
      );
    }

    viewer.scene.requestRender();
  }, [globeReady, theme]);

  useEffect(() => {
    const viewer = viewerRef.current;
    const Cesium = cesiumRef.current;
    const target = followTargetRef.current;
    if (!viewer || !Cesium || !globeReady || !following || !target || viewer.isDestroyed()) {
      return;
    }

    followingRef.current = true;
    viewer.scene.globe.maximumScreenSpaceError = FOLLOW_TERRAIN_ERROR;
    viewer.trackedEntity = undefined;
    viewer.scene.requestRenderMode = true;
    let disposed = false;
    let active = false;
    let lastFrameTime = performance.now();
    let latitude = target.latitude;
    let longitude = target.longitude;
    let heading = viewer.camera.heading;
    let cameraRange = FOLLOW_CAMERA_RANGE;
    let followFrameId: number | null = null;
    let scheduleFollowFrame: () => void = () => {};
    let removeMorphListener: (() => void) | null = null;

    const startFollowFlight = () => {
      if (disposed || viewer.isDestroyed()) return;
      const currentTarget = followTargetRef.current ?? target;
      latitude = currentTarget.latitude;
      longitude = currentTarget.longitude;
      heading = viewer.camera.heading;
      const targetPosition = Cesium.Cartesian3.fromDegrees(
        longitude,
        latitude,
        2,
      );
      viewer.camera.cancelFlight();
      viewer.camera.flyToBoundingSphere(
        new Cesium.BoundingSphere(targetPosition, 12),
        {
          duration: 2.2,
          offset: new Cesium.HeadingPitchRange(
            heading,
            Cesium.Math.toRadians(FOLLOW_CAMERA_PITCH),
            FOLLOW_CAMERA_RANGE,
          ),
          easingFunction: Cesium.EasingFunction.CUBIC_IN_OUT,
          complete: () => {
            if (disposed || viewer.isDestroyed()) return;
            active = true;
            lastFrameTime = performance.now();
            scheduleFollowFrame();
          },
        },
      );
    };

    if (viewer.scene.mode === Cesium.SceneMode.SCENE3D) {
      startFollowFlight();
    } else {
      setModeTransitioning(true);
      removeMorphListener = viewer.scene.morphComplete.addEventListener(() => {
        removeMorphListener?.();
        removeMorphListener = null;
        if (viewer.scene.mode === Cesium.SceneMode.SCENE3D) startFollowFlight();
      });
      viewer.scene.morphTo3D(1);
      viewer.scene.requestRender();
    }

    const updateFollow = (frameTime: number) => {
      followFrameId = null;
      if (disposed || !active || viewer.isDestroyed()) return;
      const elapsedSeconds = Math.min((frameTime - lastFrameTime) / 1000, 0.1);
      lastFrameTime = frameTime;
      if (elapsedSeconds <= 0) {
        scheduleFollowFrame();
        return;
      }
      const currentTarget = followTargetRef.current;
      if (currentTarget) {
        const smoothing = 1 - Math.exp(-4 * elapsedSeconds);
        latitude = Cesium.Math.lerp(latitude, currentTarget.latitude, smoothing);
        const longitudeDelta =
          ((currentTarget.longitude - longitude + 540) % 360) - 180;
        longitude += longitudeDelta * smoothing;
        if (viewer.scene.globe.tilesLoaded) {
          heading = (heading + FOLLOW_ROTATION_RADIANS_PER_SECOND * elapsedSeconds) %
            (Math.PI * 2);
        }
        const cameraTarget = Cesium.Cartesian3.fromDegrees(longitude, latitude, 1.5);
        const currentCameraRange = Cesium.Cartesian3.distance(
          viewer.camera.positionWC,
          cameraTarget,
        );
        if (Number.isFinite(currentCameraRange)) {
          cameraRange = Cesium.Math.clamp(
            currentCameraRange,
            FOLLOW_MIN_CAMERA_RANGE,
            FOLLOW_MAX_CAMERA_RANGE,
          );
        }
        viewer.camera.lookAt(
          cameraTarget,
          new Cesium.HeadingPitchRange(
            heading,
            Cesium.Math.toRadians(FOLLOW_CAMERA_PITCH),
            cameraRange,
          ),
        );
      }
      viewer.scene.requestRender();
      scheduleFollowFrame();
    };
    scheduleFollowFrame = () => {
      if (disposed || !active || followFrameId !== null) return;
      followFrameId = window.requestAnimationFrame(updateFollow);
    };

    return () => {
      disposed = true;
      active = false;
      removeMorphListener?.();
      if (followFrameId !== null) window.cancelAnimationFrame(followFrameId);
      followingRef.current = false;
      if (viewer.isDestroyed()) return;
      viewer.camera.cancelFlight();
      viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
      viewer.scene.globe.maximumScreenSpaceError = IDLE_TERRAIN_ERROR;
      viewer.scene.requestRenderMode = true;
      viewer.scene.requestRender();
    };
  }, [following, globeReady]);

  useEffect(() => {
    const viewer = viewerRef.current;
    const Cesium = cesiumRef.current;
    if (!viewer || !Cesium || !globeReady || viewer.isDestroyed()) return;

    if (following) {
      viewer.scene.requestRenderMode = true;
      return;
    }

    const shouldRotate =
      autoRotate &&
      worldViewRef.current &&
      viewer.scene.mode === Cesium.SceneMode.SCENE3D;
    viewer.scene.requestRenderMode = true;
    if (!shouldRotate) {
      orbitStrengthRef.current = 0;
      viewer.scene.requestRender();
      return;
    }

    let previousFrameTime = performance.now();
    let animationFrameId: number | null = null;
    let disposed = false;
    let userInteracting = false;
    let interactionTimeout: number | null = null;
    orbitStrengthRef.current = 0;
    orbitResumeAtRef.current = previousFrameTime + 600;

    const beginInteraction = () => {
      userInteracting = true;
      if (interactionTimeout !== null) {
        window.clearTimeout(interactionTimeout);
        interactionTimeout = null;
      }
    };

    const endInteraction = () => {
      userInteracting = false;
      orbitResumeAtRef.current = performance.now() + 500;
    };

    const markTransientInteraction = () => {
      beginInteraction();
      interactionTimeout = window.setTimeout(endInteraction, 350);
    };

    const scheduleRotation = () => {
      if (
        disposed ||
        animationFrameId !== null ||
        document.visibilityState === "hidden"
      ) return;
      animationFrameId = window.requestAnimationFrame(rotateGlobe);
    };

    const rotateGlobe = (frameTime: number) => {
      animationFrameId = null;
      if (disposed || viewer.isDestroyed() || document.visibilityState === "hidden") return;
      const currentFrameTime = frameTime;
      const elapsedSeconds = Math.min((currentFrameTime - previousFrameTime) / 1000, 0.1);
      previousFrameTime = currentFrameTime;
      if (elapsedSeconds <= 0) {
        scheduleRotation();
        return;
      }

      const resumeTarget =
        !userInteracting && currentFrameTime >= orbitResumeAtRef.current ? 1 : 0;
      const easing = (value: number) => value * value * (3 - 2 * value);
      const strengthDelta = elapsedSeconds * 1.8;
      const nextStrength =
        resumeTarget > orbitStrengthRef.current
          ? Math.min(resumeTarget, orbitStrengthRef.current + strengthDelta)
          : Math.max(resumeTarget, orbitStrengthRef.current - strengthDelta);
      orbitStrengthRef.current = easing(nextStrength);

      const cartographic = viewer.camera.positionCartographic;
      const heading =
        viewer.camera.heading +
        Cesium.Math.toRadians(GLOBE_ROTATION_DEGREES_PER_SECOND) *
          elapsedSeconds *
          orbitStrengthRef.current;
      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromRadians(
          cartographic.longitude,
          cartographic.latitude,
          cartographic.height,
        ),
        orientation: {
          heading,
          pitch: viewer.camera.pitch,
          roll: viewer.camera.roll,
        },
      });
      viewer.scene.requestRender();
      scheduleRotation();
    };
    const visibilityChanged = () => {
      if (document.visibilityState === "hidden") {
        if (animationFrameId !== null) {
          window.cancelAnimationFrame(animationFrameId);
          animationFrameId = null;
        }
        return;
      }
      previousFrameTime = performance.now();
      orbitResumeAtRef.current = previousFrameTime + 500;
      scheduleRotation();
    };
    viewer.canvas.addEventListener("pointerdown", beginInteraction, { passive: true });
    viewer.canvas.addEventListener("wheel", markTransientInteraction, { passive: true });
    viewer.canvas.addEventListener("touchstart", beginInteraction, { passive: true });
    viewer.canvas.addEventListener("keydown", beginInteraction);
    window.addEventListener("pointerup", endInteraction, { passive: true });
    window.addEventListener("pointercancel", endInteraction, { passive: true });
    window.addEventListener("touchend", endInteraction, { passive: true });
    window.addEventListener("keyup", endInteraction);
    document.addEventListener("visibilitychange", visibilityChanged);
    scheduleRotation();

    return () => {
      disposed = true;
      if (interactionTimeout !== null) window.clearTimeout(interactionTimeout);
      if (animationFrameId !== null) window.cancelAnimationFrame(animationFrameId);
      orbitStrengthRef.current = 0;
      viewer.canvas.removeEventListener("pointerdown", beginInteraction);
      viewer.canvas.removeEventListener("wheel", markTransientInteraction);
      viewer.canvas.removeEventListener("touchstart", beginInteraction);
      viewer.canvas.removeEventListener("keydown", beginInteraction);
      window.removeEventListener("pointerup", endInteraction);
      window.removeEventListener("pointercancel", endInteraction);
      window.removeEventListener("touchend", endInteraction);
      window.removeEventListener("keyup", endInteraction);
      document.removeEventListener("visibilitychange", visibilityChanged);
      if (!viewer.isDestroyed()) {
        viewer.scene.requestRenderMode = true;
        viewer.scene.requestRender();
      }
    };
  }, [autoRotate, following, globeReady]);

  // Drives smooth marker motion. The globe uses
  // requestRenderMode, so we ask for frames only while something is animating.
  useEffect(() => {
    const viewer = viewerRef.current;
    const Cesium = cesiumRef.current;
    if (!viewer || !Cesium || !globeReady || viewer.isDestroyed()) return;

    let disposed = false;
    const tick = (frameTime: number) => {
      animationFrameRef.current = null;
      if (disposed || viewer.isDestroyed() || document.visibilityState === "hidden") return;
      const tracker = trackerRef.current;
      const sample = tracker.sample(performance.now());
      if (frameTime - lastAnimationFrameAtRef.current >= ANIMATION_FRAME_INTERVAL_MS) {
        lastAnimationFrameAtRef.current = frameTime;
        if (tracker.hasPosition()) {
          followTargetRef.current = {
            latitude: sample.latitude,
            longitude: sample.longitude,
          };
        }
        viewer.scene.requestRender();
      }
      if (sample.animating) schedule();
    };
    const schedule = () => {
      if (disposed || animationFrameRef.current !== null) return;
      animationFrameRef.current = window.requestAnimationFrame(tick);
    };
    startAnimationRef.current = schedule;
    const visibilityChanged = () => {
      if (document.visibilityState === "hidden") {
        if (animationFrameRef.current !== null) {
          window.cancelAnimationFrame(animationFrameRef.current);
          animationFrameRef.current = null;
        }
        return;
      }
      schedule();
    };
    document.addEventListener("visibilitychange", visibilityChanged);

    return () => {
      disposed = true;
      startAnimationRef.current = () => {};
      document.removeEventListener("visibilitychange", visibilityChanged);
      if (animationFrameRef.current !== null) {
        window.cancelAnimationFrame(animationFrameRef.current);
        animationFrameRef.current = null;
      }
    };
  }, [globeReady]);

  // A different robot (simulator <-> real) must not glide across the map.
  useEffect(() => {
    trackerRef.current.reset();
  }, [telemetry?.robotId]);

  useEffect(() => {
    const viewer = viewerRef.current;
    const Cesium = cesiumRef.current;
    const latitude = telemetry?.gps.latitude;
    const longitude = telemetry?.gps.longitude;
    followTargetRef.current =
      typeof latitude === "number" && typeof longitude === "number"
        ? { latitude, longitude }
        : null;
    if (
      !viewer ||
      !Cesium ||
      !globeReady ||
      latitude === null ||
      latitude === undefined ||
      longitude === null ||
      longitude === undefined
    ) {
      if (markerRef.current) markerRef.current.show = false;
      return;
    }

    const tracker = trackerRef.current;
    const nowMs = performance.now();
    tracker.setTarget({ latitude, longitude }, nowMs, telemetry?.heading);
    const drawnNow = tracker.sample(nowMs);
    followTargetRef.current = {
      latitude: drawnNow.latitude,
      longitude: drawnNow.longitude,
    };

    if (!markerRef.current) {
      markerRef.current = viewer.entities.add({
        name: `Robot ${telemetry?.robotId ?? ""} · click to track active fire`,
        position: new Cesium.CallbackPositionProperty((_time, result) => {
          const drawn = trackerRef.current.sample(performance.now());
          return Cesium.Cartesian3.fromDegrees(
            drawn.longitude,
            drawn.latitude,
            1.5,
            undefined,
            result,
          );
        }, false),
        show: false,
      });
    } else {
      markerRef.current.show = false;
      markerRef.current.name = `Robot ${telemetry?.robotId ?? ""} · tracking target`;
    }
    startAnimationRef.current();
    viewer.scene.requestRender();

    if (!initialPositionHandledRef.current) {
      initialPositionHandledRef.current = true;
      worldViewRef.current = false;
      setAutoRotate(false);
      if (!userNavigatedRef.current) {
        viewer.camera.flyTo({
          destination: Cesium.Cartesian3.fromDegrees(longitude, latitude, 1400),
          duration: 2,
          easingFunction: Cesium.EasingFunction.CUBIC_IN_OUT,
        });
      }
    }

  }, [
    globeReady,
    telemetry?.gps.latitude,
    telemetry?.gps.longitude,
    telemetry?.heading,
    telemetry?.robotId,
  ]);

  const flyTo = (coordinates: Coordinates, height: number, label?: string) => {
    const viewer = viewerRef.current;
    const Cesium = cesiumRef.current;
    if (!viewer || viewer.isDestroyed() || !Cesium) {
      setSearchMessage("The 3D globe is still loading. Try again in a moment.");
      return false;
    }

    userNavigatedRef.current = true;
    worldViewRef.current = false;
    setAutoRotate(false);
    viewer.trackedEntity = undefined;
    setFollowing(false);
    if (label) {
      const locationPosition = Cesium.Cartesian3.fromDegrees(
        coordinates.longitude,
        coordinates.latitude,
        35,
      );
      const locationLabel = {
        text: label,
        font: "600 15px system-ui, sans-serif",
        style: Cesium.LabelStyle.FILL_AND_OUTLINE,
        fillColor: Cesium.Color.WHITE,
        outlineColor: Cesium.Color.fromCssColorString("#101719"),
        outlineWidth: 3,
        showBackground: true,
        backgroundColor: Cesium.Color.fromCssColorString("#101719").withAlpha(0.84),
        pixelOffset: new Cesium.Cartesian2(0, -8),
        verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
        heightReference: Cesium.HeightReference.RELATIVE_TO_GROUND,
        distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 5_000_000),
        scaleByDistance: new Cesium.NearFarScalar(500, 1, 5_000_000, 0.35),
        disableDepthTestDistance: 100_000,
      };
      if (selectedLocationRef.current) {
        selectedLocationRef.current.position = new Cesium.ConstantPositionProperty(locationPosition);
        selectedLocationRef.current.label = new Cesium.LabelGraphics(locationLabel);
      } else {
        selectedLocationRef.current = viewer.entities.add({
          name: label,
          position: new Cesium.ConstantPositionProperty(locationPosition),
          point: {
            pixelSize: 8,
            color: Cesium.Color.fromCssColorString("#ffc56b"),
            outlineColor: Cesium.Color.fromCssColorString("#101719"),
            outlineWidth: 2,
            heightReference: Cesium.HeightReference.RELATIVE_TO_GROUND,
          },
          label: locationLabel,
        });
      }
    }
    viewer.camera.flyTo({
      destination: Cesium.Cartesian3.fromDegrees(
        coordinates.longitude,
        coordinates.latitude,
        height,
      ),
      duration: 2,
      easingFunction: Cesium.EasingFunction.CUBIC_IN_OUT,
    });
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
      if (flyTo(coordinateSearch, 1800)) {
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

    const timeSinceLastSearch = Date.now() - lastSearchAtRef.current;
    if (timeSinceLastSearch < 1000) {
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
      if (flyTo(result, 6500, result.label)) {
        setSearchMessage(`Showing ${result.label}.`);
      }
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
    if (flyTo(result, 6500, result.label)) {
      setSearchMessage(`Showing ${result.label}.`);
    }
  };

  const goToRobot = () => {
    const latitude = telemetry?.gps.latitude;
    const longitude = telemetry?.gps.longitude;
    if (
      latitude === null ||
      latitude === undefined ||
      longitude === null ||
      longitude === undefined
    ) {
      setSearchMessage("Waiting for a valid robot GPS fix.");
      return;
    }
    if (flyTo({ latitude, longitude }, 1400)) {
      setSearchMessage("Showing the robot’s current position.");
    }
  };

  const toggleFollow = () => {
    const viewer = viewerRef.current;
    const Cesium = cesiumRef.current;
    if (!viewer || !Cesium || !followTargetRef.current || viewer.isDestroyed()) {
      setSearchMessage("A robot GPS fix is needed before follow can start.");
      return;
    }

    userNavigatedRef.current = true;
    worldViewRef.current = false;
    setAutoRotate(false);
    if (following) {
      setFollowing(false);
      setSearchMessage("Robot follow paused.");
    } else {
      setModeTransitioning(viewer.scene.mode !== Cesium.SceneMode.SCENE3D);
      setFollowing(true);
      setSearchMessage(FOLLOW_STATUS_MESSAGE);
    }
  };

  const goToWorld = (resumeRotation = false) => {
    const viewer = viewerRef.current;
    const Cesium = cesiumRef.current;
    if (!viewer || viewer.isDestroyed() || !Cesium) return;

    userNavigatedRef.current = true;
    worldViewRef.current = true;
    viewer.trackedEntity = undefined;
    setFollowing(false);
    setAutoRotate(false);
    setSearchMessage("Showing the full globe.");
    viewer.camera.flyTo({
      destination: Cesium.Cartesian3.fromDegrees(0, 20, 20_000_000),
      duration: 2.4,
      easingFunction: Cesium.EasingFunction.CUBIC_IN_OUT,
      complete: () => {
        if (!viewer.isDestroyed() && resumeRotation) {
          setAutoRotate(true);
        }
      },
    });
  };

  const toggleGlobeRotation = () => {
    if (autoRotate) {
      setAutoRotate(false);
      setSearchMessage("Globe rotation paused.");
      return;
    }
    goToWorld(true);
  };

  const toggleViewMode = () => {
    const viewer = viewerRef.current;
    const Cesium = cesiumRef.current;
    if (!viewer || viewer.isDestroyed() || !Cesium) return;

    setAutoRotate(false);
    if (following) {
      setFollowing(false);
      viewer.camera.cancelFlight();
      viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
    }
    setModeTransitioning(true);
    if (viewer.scene.mode === Cesium.SceneMode.SCENE2D) {
      worldViewRef.current = true;
      setViewMode("3D");
      viewer.scene.morphTo3D(1.2);
      viewer.scene.requestRender();
      setSearchMessage("Switching to the 3D globe.");
      return;
    }

    worldViewRef.current = false;
    setViewMode("2D");
    viewer.scene.morphTo2D(1.2);
    viewer.scene.requestRender();
    setSearchMessage("Switching to the 2D map.");
  };

  return (
    <>
      <div
        ref={containerRef}
        className="cesium-viewport"
        role="img"
        aria-label="Interactive 3D map showing the robot's GPS position"
      />
      <FireOverlay
        viewerRef={viewerRef}
        cesiumRef={cesiumRef}
        ready={globeReady}
        robotLabel={robotLabelFromId(telemetry?.robotId)}
        robot={
          typeof latitude === "number" && typeof longitude === "number"
            ? { latitude, longitude }
            : null
        }
        fire={fire ?? null}
        route={route ?? null}
        pumpOn={telemetry?.pump ?? false}
        demo={fireDemo}
      />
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
            disabled={!globeReady || searching}
          />
          <button type="submit" className="map-search-button" disabled={!globeReady || searching || !query.trim()}>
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
            className={`map-navigation-button ${viewMode === "3D" ? "is-selected" : ""}`}
            onClick={toggleViewMode}
            aria-label={`Switch to ${viewMode === "3D" ? "2D map" : "3D globe"}`}
            title={`Switch to ${viewMode === "3D" ? "2D map" : "3D globe"}`}
            disabled={!globeReady || modeTransitioning}
          >
            <Globe size={15} />
            <span>{viewMode === "3D" ? "3D" : "2D"}</span>
          </button>
          <button type="button" className="map-navigation-button" onClick={goToRobot} disabled={!globeReady}>
            <LocateFixed size={15} />
            <span>Robot</span>
          </button>
          <button
            type="button"
            className={`map-navigation-button ${following ? "is-selected" : ""}`}
            onClick={toggleFollow}
            aria-pressed={following}
            disabled={!globeReady || modeTransitioning}
          >
            <span className="follow-indicator" />
            <span>{following ? "Following" : "Follow"}</span>
          </button>
          <button type="button" className="map-navigation-button" onClick={() => goToWorld()} disabled={!globeReady}>
            <Globe size={15} />
            <span>World</span>
          </button>
          <button
            type="button"
            className={`map-navigation-button ${autoRotate ? "is-selected" : ""}`}
            onClick={toggleGlobeRotation}
            aria-pressed={autoRotate}
            aria-label={autoRotate ? "Pause globe rotation" : "Rotate the full globe"}
            disabled={!globeReady || viewMode !== "3D"}
          >
            <RotateCw size={15} />
            <span>{autoRotate ? "Pause" : "Spin"}</span>
          </button>
        </div>
        <p
          className={`map-navigation-status ${
            following && searchMessage === FOLLOW_STATUS_MESSAGE ? "is-following" : ""
          }`}
          role="status"
          aria-live="polite"
        >
          {searchMessage || (globeError ? "3D map unavailable." : "Search a place or enter GPS coordinates.")}
        </p>
        <div className="map-data-status" aria-label="Map data status">
          <span>Terrain: {terrainStatus}</span>
          <span>3D buildings: {buildingStatus}</span>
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
      {globeError && (
        <div className="map-overlay map-error-overlay" role="alert">
          <div className="map-overlay-copy">
            <strong>3D map unavailable</strong>
            <span>Check network access, then reload the dashboard.</span>
          </div>
        </div>
      )}
    </>
  );
}

export default memo(CesiumMap, shouldSkipMapRender);
