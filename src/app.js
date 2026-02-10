const MAP_CENTER = [8.54589, 76.90585];
const DEFAULT_ZOOM = 18;
const CET_DATA_URL = "./data/cet.geojson";

const COLORS = {
  building: "#0b8a5d",
  landmark: "#f18f01",
  hostel: "#1768ac",
  path: "#05603c",
  default: "#666666"
};

const locationStatus = document.getElementById("locationStatus");
const cursorCoords = document.getElementById("cursorCoords");
const myLocationBtn = document.getElementById("myLocationBtn");

let currentLocation = null;
let locationMarker;
let accuracyCircle;
let boundaryLayer;
let campusBounds;
let maskLayer;
let boundaryRings = [];
let boundaryPolygons = [];
let locationWarningShown = false;
let watchId = null;

const layerStore = new Map();

const map = L.map("map", {
  center: MAP_CENTER,
  zoom: DEFAULT_ZOOM,
  zoomControl: false,
  preferCanvas: true,
  minZoom: 17,
  maxZoom: 20,
  maxBoundsViscosity: 1.0,
  rotate: true,
  touchRotate: true,
  rotateControl: {
    closeOnZeroBearing: false,
    position: 'bottomright'
  }
});

L.control.zoom({ position: "bottomright" }).addTo(map);
L.control.scale({ position: "bottomleft" }).addTo(map);

const lightTiles = L.tileLayer("https://{s}.basemaps.cartocdn.com/light_nolabels/{z}/{x}/{y}.png", {
  maxZoom: 20,
  attribution: "&copy; OpenStreetMap contributors, &copy; CARTO",
  tileSize: 256
});

const darkTiles = L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_nolabels/{z}/{x}/{y}.png", {
  maxZoom: 20,
  attribution: "&copy; OpenStreetMap contributors, &copy; CARTO",
  tileSize: 256
});

let currentTiles = lightTiles;
currentTiles.addTo(map);

initialize();

async function initialize() {
  registerServiceWorker();
  initWelcomeModal();
  wireDarkMode();
  wireCursorTracker();
  wireLocationButton();
  watchLocation();
  
  // Clean up geolocation watcher when page unloads
  window.addEventListener('beforeunload', stopWatchingLocation);
  
  try {
    await loadGeoJsonLayers();
  } catch (error) {
    console.error("Failed to load campus data", error);
  }
}

function wireCursorTracker() {
  if (!cursorCoords) return;
  map.on("mousemove", (event) => {
    const lat = event.latlng.lat.toFixed(6);
    const lng = event.latlng.lng.toFixed(6);
    cursorCoords.textContent = `${lat}, ${lng}`;
    cursorCoords.style.opacity = "1";
  });
  map.on("mouseout", () => {
    cursorCoords.style.opacity = "0";
  });
}

function wireLocationButton() {
  if (!myLocationBtn) return;
  
  myLocationBtn.addEventListener('click', () => {
    if (!currentLocation) {
      locationStatus.textContent = "Waiting for GPS lock. Enable location or step outdoors.";
      return;
    }
    
    // Fly to current location
    map.flyTo([currentLocation.lat, currentLocation.lng], 18, {
      animate: true,
      duration: 1
    });
  });
}

function wireDarkMode() {
  const darkModeToggle = document.getElementById("darkModeToggle");
  if (!darkModeToggle) return;

  // Check for saved preference or default to light mode
  const savedTheme = localStorage.getItem("theme") || "light";
  if (savedTheme === "dark") {
    enableDarkMode();
  }

  darkModeToggle.addEventListener("click", () => {
    const currentTheme = document.documentElement.getAttribute("data-theme");
    if (currentTheme === "dark") {
      disableDarkMode();
    } else {
      enableDarkMode();
    }
  });
}

function enableDarkMode() {
  document.documentElement.setAttribute("data-theme", "dark");
  localStorage.setItem("theme", "dark");
  if (currentTiles === lightTiles) {
    map.removeLayer(lightTiles);
    darkTiles.addTo(map);
    currentTiles = darkTiles;
  }
}

function disableDarkMode() {
  document.documentElement.setAttribute("data-theme", "light");
  localStorage.setItem("theme", "light");
  if (currentTiles === darkTiles) {
    map.removeLayer(darkTiles);
    lightTiles.addTo(map);
    currentTiles = lightTiles;
  }
}

function showBoundaryPopup(lat, lng, message) {
  L.popup().setLatLng([lat, lng]).setContent(message).openOn(map);
}

function isInsideCampus(lat, lng) {
  if (!boundaryPolygons.length) return true;
  return boundaryPolygons.some((ring) => pointInRing(lat, lng, ring));
}

function pointInRing(lat, lng, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const yi = ring[i][0];
    const xi = ring[i][1];
    const yj = ring[j][0];
    const xj = ring[j][1];
    const denom = yj - yi;
    const slope = denom === 0 ? 0 : ((xj - xi) * (lat - yi)) / denom;
    const intersect = yi > lat !== yj > lat && lng < slope + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

async function loadGeoJsonLayers() {
  const response = await fetch(CET_DATA_URL);
  if (!response.ok) throw new Error(`Failed to load ${CET_DATA_URL}`);
  const geojson = await response.json();

  console.log('Total features in GeoJSON:', geojson.features.length);

  // Separate features by geometry type. thanks my boi claude for generating this fcukass boring shit
  const pathFeatures = [];
  const pointFeatures = [];
  const polygonFeatures = [];

  geojson.features.forEach((feature) => {
    const geomType = feature.geometry?.type;
    if (geomType === "LineString" || geomType === "MultiLineString") {
      pathFeatures.push(feature);
    } else if (geomType === "Point") {
      pointFeatures.push(feature);
    } else if (geomType === "Polygon" || geomType === "MultiPolygon") {
      polygonFeatures.push(feature);
    }
  });

  // Load paths (LineStrings)
  if (pathFeatures.length > 0) {
    const pathLayer = L.geoJSON(pathFeatures, {
      style: {
        color: COLORS.path,
        weight: 4,
        opacity: 0.95
      }
    });
    pathLayer.addTo(map);
    layerStore.set("paths", pathLayer);
  }

  // Load polygons (buildings)
  if (polygonFeatures.length > 0) {
    const polygonLayer = L.geoJSON(polygonFeatures, {
      style: (feature) => {
        const props = feature.properties || {};
        const type = getFeatureType(props);
        return {
          color: COLORS[type] || COLORS.building,
          weight: 2,
          opacity: 0.9,
          fillColor: COLORS[type] || COLORS.building,
          fillOpacity: 0.3
        };
      },
      onEachFeature: (feature, layerRef) => {
        const props = feature.properties || {};
        const name = getFeatureName(props);
        const type = getFeatureType(props);
        
        // Always show tooltips and popups for ALL buildings, even unnamed ones
        const displayName = name || "Unnamed Building";
        layerRef.bindTooltip(displayName, {
          permanent: true,
          direction: 'center',
          className: 'building-label'
        });
        layerRef.bindPopup(`<strong>${displayName}</strong><br><em>${type}</em>`);
        layerRef.on('click', () => {
          layerRef.openPopup();
        });
      }
    });
    polygonLayer.addTo(map);
    layerStore.set("buildings", polygonLayer);
  }

  // Load points (landmarks, hostels, etc.). Show ALL points without skipping
  if (pointFeatures.length > 0) {
    const pointLayer = L.geoJSON(pointFeatures, {
      pointToLayer: (feature, latlng) => {
        const props = feature.properties || {};
        const type = getFeatureType(props);
        return L.circleMarker(latlng, {
          radius: 9,
          color: COLORS[type] || COLORS.landmark,
          fillColor: "#ffffff",
          fillOpacity: 0.95,
          weight: 2
        });
      },
      onEachFeature: (feature, layerRef) => {
        const props = feature.properties || {};
        const name = getFeatureName(props);
        
        // Show popups for ALL points
        const displayName = name || "Unnamed Location";
        layerRef.bindPopup(`<strong>${displayName}</strong>`);
      }
    });
    pointLayer.addTo(map);
    layerStore.set("landmarks", pointLayer);
  }
  
  console.log(`Loaded ${pathFeatures.length} paths, ${polygonFeatures.length} buildings, ${pointFeatures.length} points - ALL features displayed!`);
}

function getFeatureName(props) {
  const keys = Object.keys(props);
  if (keys.length === 0) return null;
  
  // Return the first property key as the name. Work aaya kollaayrnn
  const name = keys[0];
  if (name && name.trim()) {
    return name.trim();
  }
  
  return null;
}

function getFeatureType(props) {
  const name = getFeatureName(props);
  if (!name) return 'default';
  const nameLower = name.toLowerCase();
  
  if (nameLower.includes('hostel') || nameLower.includes('lh') || nameLower.includes('mh')) {
    return 'hostel';
  }
  if (nameLower.includes('lab') || nameLower.includes('dept') || nameLower.includes('block')) {
    return 'building';
  }
  return 'landmark';
}

function watchLocation() {
  if (!navigator.geolocation) {
    locationStatus.textContent = "GPS not supported on this device.";
    return;
  }

  const options = {
    enableHighAccuracy: true,
    timeout: 10000,
    maximumAge: 0
  };

  function success(position) {
    const coords = position.coords;
    currentLocation = { 
      lat: coords.latitude, 
      lng: coords.longitude 
    };
    
    locationStatus.textContent = `GPS lock ±${Math.round(coords.accuracy)} m`;
    updateLocationMarker(currentLocation, coords.accuracy);
  }

  function error(err) {
    console.warn(`Geolocation error (${err.code}): ${err.message}`);
    
    switch(err.code) {
      case err.PERMISSION_DENIED:
        locationStatus.textContent = "Location blocked. Enable GPS or choose start manually.";
        break;
      case err.POSITION_UNAVAILABLE:
        locationStatus.textContent = "Location unavailable. Check your GPS settings.";
        break;
      case err.TIMEOUT:
        locationStatus.textContent = "Location request timed out. Retrying...";
        break;
      default:
        locationStatus.textContent = "Trying to lock GPS...";
    }
  }

  watchId = navigator.geolocation.watchPosition(success, error, options);
}

function stopWatchingLocation() {
  if (watchId !== null) {
    navigator.geolocation.clearWatch(watchId);
    watchId = null;
    console.log('Stopped watching location');
  }
}

function updateLocationMarker(latlng, accuracy) {
  if (!locationMarker) {
    locationMarker = L.marker(latlng, {
      icon: L.icon({
        iconUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png",
        shadowUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png"
      })
    }).addTo(map);
  } else {
    locationMarker.setLatLng(latlng);
  }
  if (!accuracyCircle) {
    accuracyCircle = L.circle(latlng, {
      radius: accuracy,
      color: "#0b8a5d",
      fillColor: "#0b8a5d",
      fillOpacity: 0.15,
      weight: 1
    }).addTo(map);
  } else {
    accuracyCircle.setLatLng(latlng);
    accuracyCircle.setRadius(accuracy);
  }

  if (isInsideCampus(latlng.lat, latlng.lng)) {
    locationWarningShown = false;
  } else if (!locationWarningShown) {
    showBoundaryPopup(latlng.lat, latlng.lng, "You are currently outside the CET boundary.");
    locationWarningShown = true;
  }
}

function registerServiceWorker() {
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch((err) => console.error("SW registration failed", err));
    });
  }
}

function initWelcomeModal() {
  const modal = document.getElementById("welcomeModal");
  const closeBtn = modal.querySelector(".modal-close");
  const continueBtn = modal.querySelector(".modal-continue-btn");
  
  // Show modal every time on page load
  setTimeout(() => {
    modal.classList.add("active");
    document.body.style.overflow = "hidden";
  }, 500);
  
  function closeModal() {
    modal.classList.remove("active");
    document.body.style.overflow = "";
  }
  
  closeBtn.addEventListener("click", closeModal);
  continueBtn.addEventListener("click", closeModal);
  
  // Close on overlay click
  modal.addEventListener("click", (e) => {
    if (e.target === modal) {
      closeModal();
    }
  });
  
  // Close on Escape key
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && modal.classList.contains("active")) {
      closeModal();
    }
  });
}
