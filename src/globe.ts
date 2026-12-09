import {
  Cartesian3,
  ClockStep,
  Credit,
  EllipsoidTerrainProvider,
  ImageryLayer,
  JulianDate,
  ScreenSpaceEventType,
  UrlTemplateImageryProvider,
  Viewer,
} from "cesium";
import "cesium/Build/Cesium/Widgets/widgets.css";

/**
 * Creates the Cesium viewer: Esri World Imagery for the day side (sharp down to a
 * launch pad), NASA Black Marble city lights for the night side, no Cesium ion.
 */
export function createViewer(container: HTMLElement): Viewer {
  const day = new UrlTemplateImageryProvider({
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    maximumLevel: 19,
    credit: new Credit("Imagery © Esri, Maxar, Earthstar Geographics, and the GIS User Community"),
  });
  const night = new UrlTemplateImageryProvider({
    url: "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_Black_Marble/default/2016-01-01/GoogleMapsCompatible_Level8/{z}/{y}/{x}.png",
    maximumLevel: 8,
    credit: new Credit("Night lights: NASA Black Marble (GIBS)"),
  });

  const viewer = new Viewer(container, {
    baseLayer: new ImageryLayer(day),
    terrainProvider: new EllipsoidTerrainProvider(),
    animation: false,
    timeline: false,
    baseLayerPicker: false,
    geocoder: false,
    homeButton: false,
    sceneModePicker: false,
    navigationHelpButton: false,
    fullscreenButton: false,
    infoBox: false,
    selectionIndicator: false,
    msaaSamples: 4,
  });

  const nightLayer = viewer.imageryLayers.addImageryProvider(night);
  nightLayer.dayAlpha = 0;
  nightLayer.nightAlpha = 1;
  nightLayer.brightness = 1.6;

  const scene = viewer.scene;
  const globe = scene.globe;
  globe.enableLighting = true;
  globe.dynamicAtmosphereLighting = true;
  globe.dynamicAtmosphereLightingFromSun = true;
  globe.showGroundAtmosphere = true;
  globe.maximumScreenSpaceError = 1.5;
  globe.baseColor = scene.backgroundColor;
  scene.postProcessStages.fxaa.enabled = true;

  const controller = scene.screenSpaceCameraController;
  controller.minimumZoomDistance = 25; // metres: close enough to stand next to a rocket
  controller.maximumZoomDistance = 1.6e8; // far enough to see the geostationary belt

  // Double-click would otherwise zoom to and track entities.
  viewer.cesiumWidget.screenSpaceEventHandler.removeInputAction(ScreenSpaceEventType.LEFT_DOUBLE_CLICK);

  const clock = viewer.clock;
  clock.currentTime = JulianDate.now();
  clock.clockStep = ClockStep.SYSTEM_CLOCK_MULTIPLIER;
  clock.multiplier = 1;
  clock.shouldAnimate = true;

  // Up close, the low-res night lights would smear over the pad and the real night
  // would hide it, so near the ground show daytime imagery without sun shading.
  scene.preRender.addEventListener(() => {
    const height = viewer.camera.positionCartographic.height;
    const close = height < 150_000;
    if (nightLayer.show === close) nightLayer.show = !close;
    if (globe.enableLighting === close) globe.enableLighting = !close;
  });

  viewer.camera.setView({ destination: Cartesian3.fromDegrees(-50, 22, 2.6e7) });
  return viewer;
}
