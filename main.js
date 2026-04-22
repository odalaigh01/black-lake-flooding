require([
    "esri/Map",
    "esri/views/MapView",
    "esri/layers/FeatureLayer",
    "esri/layers/ImageryLayer",
    "esri/layers/support/RasterFunction",
    "esri/Graphic",
    "esri/layers/GraphicsLayer",
    "esri/geometry/geometryEngine",
    "esri/geometry/Point",
    "esri/request"
], function(Map, MapView, FeatureLayer, ImageryLayer, RasterFunction, Graphic, GraphicsLayer, geometryEngine, Point, esriRequest) {

    // ── Constants ──────────────────────────────────────────────────────────────
    const NORMAL_LEVEL_FT    = 610.5;
    const METERS_PER_FOOT    = 0.3048;
    const BLACK_LAKE_CENTER  = [-84.28, 45.46];
    const DEM_URL = "https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer";

    let buildingData         = [];
    let bufferedLakePolygon  = null;
    let currentRise          = 5.5;

    // ── 1. Map & View ──────────────────────────────────────────────────────────
    const map = new Map({ basemap: "dark-gray-vector" });

    const isMobile = window.matchMedia('(max-width: 768px)').matches;

    const view = new MapView({
        container: "viewDiv",
        map: map,
        center: BLACK_LAKE_CENTER,
        zoom: 13,
        padding: isMobile ? { right: 0 } : { right: 400 }
    });

    // ── 2. Layers ──────────────────────────────────────────────────────────────

    // Flood display layer — USGS 3DEP with Remap+Colormap RasterFunction
    const floodDisplayLayer = new ImageryLayer({
        url: DEM_URL,
        opacity: 0.6,
        visible: true
    });
    map.add(floodDisplayLayer);

    const structuresLayer = new FeatureLayer({
        url: "https://services2.arcgis.com/FiaPA4ga0iQKduv3/arcgis/rest/services/USA_Structures_View/FeatureServer/0",
        definitionExpression: "STATE_FIPS = '26'",
        visible: false,
        outFields: ["OBJECTID"]
    });
    map.add(structuresLayer);

    const lakeLayer = new FeatureLayer({
        url: "https://services.arcgis.com/P3ePLMYs2RVChkJx/arcgis/rest/services/USA_Detailed_Water_Bodies/FeatureServer/0",
        visible: false
    });

    const graphicsLayer = new GraphicsLayer();
    map.add(graphicsLayer);

    // ── 3. Debug Console ───────────────────────────────────────────────────────
    const debugDiv = document.createElement("div");
    debugDiv.setAttribute("style",
        "position:absolute;bottom:10px;left:10px;width:450px;height:200px;" +
        "background:rgba(0,0,0,0.85);color:lime;font-family:monospace;font-size:11px;" +
        "padding:10px;overflow-y:auto;z-index:9999;pointer-events:auto;user-select:text;border:1px solid lime;"
    );
    document.body.appendChild(debugDiv);
    const logDebug = (msg) => {
        debugDiv.innerHTML += msg + "<br>";
        debugDiv.scrollTop = debugDiv.scrollHeight;
        console.log(msg);
    };

    // ── 4. Visual Flood Mask ───────────────────────────────────────────────────
    const updateFloodMask = (feetRise) => {
        const totalLevelM = (NORMAL_LEVEL_FT + feetRise) * METERS_PER_FOOT;

        const remapRf = new RasterFunction({
            functionName: "Remap",
            functionArguments: {
                InputRanges:  [-1000, totalLevelM],
                OutputValues: [1],
                NoDataRanges: [totalLevelM, 9000],
                Raster: "$$"
            }
        });
        const colormapRf = new RasterFunction({
            functionName: "Colormap",
            functionArguments: {
                Colormap: [[1, 0, 191, 255]],
                Raster: remapRf
            }
        });
        floodDisplayLayer.rasterFunction = colormapRf;

        document.getElementById("riseValue").innerText = feetRise.toFixed(1);
        document.getElementById("totalElevationLabel").innerText =
            `Target: ${(NORMAL_LEVEL_FT + feetRise).toFixed(1)} ft`;
    };

    // ── 5. Batch elevation query via getSamples ────────────────────────────────
    //
    // USGS 3DEP getSamples accepts a multipoint geometry and returns one
    // elevation value per point — same dataset driving the visual blue mask.
    // A building is impacted if its sampled elevation < flood threshold.
    //
    const getSamplesElevations = async (points, spatialReference) => {
        // getSamples expects coordinates in geographic WGS84 (wkid 4326)
        // Our points are in WebMercator (102100). Project them via the
        // /project REST endpoint on the geometry service.
        const geoPoints = points.map(pt => ({ x: pt.x, y: pt.y }));

        const body = {
            f: "json",
            geometry: JSON.stringify({
                points: geoPoints.map(p => [p.x, p.y]),
                spatialReference: { wkid: spatialReference.wkid || 102100 }
            }),
            geometryType: "esriGeometryMultipoint",
            outSpatialReference: JSON.stringify({ wkid: 4326 }),
            returnFirstValueOnly: "true"
        };

        const response = await esriRequest(`${DEM_URL}/getSamples`, {
            query: body,
            method: "post",
            responseType: "json"
        });

        return response.data.samples; // array of { value, location }
    };

    // ── 6. Main Detection ──────────────────────────────────────────────────────
    const detectImpact = async (extent) => {
        try {
            document.getElementById("impactCount").innerText = "Sampling...";
            logDebug("Starting sampling...");

            // Query visible buildings within strike zone
            const query = structuresLayer.createQuery();
            query.geometry            = extent;
            query.returnGeometry      = true;
            query.outFields           = ["OBJECTID"];
            query.outSpatialReference = view.spatialReference;

            let results;
            try {
                results = await structuresLayer.queryFeatures(query);
            } catch (qErr) {
                logDebug("Query Error: " + qErr.message);
                throw qErr;
            }
            logDebug(`Buildings returned: ${results.features.length}`);

            // Filter to strike zone only
            const features = results.features.filter(f => {
                const geom = f.geometry;
                const pt   = geom.type === "polygon" ? geom.centroid : geom;
                return !bufferedLakePolygon || geometryEngine.intersects(pt, bufferedLakePolygon);
            });
            logDebug(`In strike zone: ${features.length}`);

            if (features.length === 0) {
                graphicsLayer.removeAll();
                buildingData = [];
                document.getElementById("impactCount").innerText = 0;
                return;
            }

            // Extract centroids
            const pts = features.map(f => {
                const g = f.geometry;
                return g.type === "polygon" ? g.centroid : g;
            });

            // Batch elevation query — all points in one request
            const CHUNK = 200; // getSamples has a point limit; chunk for safety
            let allSamples = [];
            for (let i = 0; i < pts.length; i += CHUNK) {
                const chunk = pts.slice(i, i + CHUNK);
                const samples = await getSamplesElevations(chunk, view.spatialReference);
                allSamples = allSamples.concat(samples || []);
            }
            logDebug(`Got ${allSamples.length} elevation samples.`);

            const floodLevelM = (NORMAL_LEVEL_FT + currentRise) * METERS_PER_FOOT;
            graphicsLayer.removeAll();

            buildingData = features.map((f, i) => {
                const geom = f.geometry;
                const pt   = geom.type === "polygon" ? geom.centroid : geom;

                const sample   = allSamples[i];
                const elevStr  = sample ? sample.value : null;
                const elevM    = (elevStr !== null && elevStr !== "NoData") ? parseFloat(elevStr) : null;

                // A building is impacted if its ground elevation is below flood level
                // elevM === null (over open water / no data) also counts as impacted
                const isImpacted = elevM === null || elevM < floodLevelM;

                const graphic = new Graphic({
                    geometry: pt,
                    attributes: { elevM, isImpacted },
                    symbol: {
                        type: "simple-marker",
                        size: 6,
                        color: isImpacted ? "#ff4d4d" : "#00c853",
                        outline: { color: [0, 0, 0, 0.5], width: 0.5 }
                    }
                });

                return { elevM, isImpacted, graphic };
            });

            graphicsLayer.addMany(buildingData.map(b => b.graphic));

            const count = buildingData.filter(b => b.isImpacted).length;
            document.getElementById("impactCount").innerText = count;
            document.getElementById("impactCount").style.color =
                count > 50 ? "var(--danger-color)" : "var(--text-primary)";

            if (buildingData.length > 0) {
                const first = buildingData.find(b => b.elevM !== null);
                if (first) logDebug(`Sample elev: ${first.elevM.toFixed(2)}m | Flood: ${floodLevelM.toFixed(2)}m`);
            }
            logDebug(`Done — ${count} impacted.`);

        } catch (e) {
            logDebug("FAIL: " + (e.message || JSON.stringify(e)));
            document.getElementById("impactCount").innerText = "Error";
        }
    };

    // ── 7. Slider ─────────────────────────────────────────────────────────────
    document.getElementById("levelSlider").addEventListener("input", (e) => {
        currentRise = parseFloat(e.target.value);
        updateFloodMask(currentRise);
        clearTimeout(window._sliderTimeout);
        window._sliderTimeout = setTimeout(() => {
            if (view.extent) detectImpact(view.extent.clone());
        }, 400);
    });

    // ── 8. Initialization ──────────────────────────────────────────────────────
    view.when(async () => {
        logDebug("Map View Ready");

        try {
            logDebug("Fetching Black Lake boundary...");
            if (lakeLayer.loadStatus !== "loaded") await lakeLayer.load();

            const q = lakeLayer.createQuery();
            q.where               = "OBJECTID = 295061";
            q.returnGeometry      = true;
            q.outSpatialReference = view.spatialReference;
            const lakeResult = await lakeLayer.queryFeatures(q);

            if (lakeResult.features.length > 0) {
                bufferedLakePolygon = geometryEngine.buffer(
                    lakeResult.features[0].geometry, 2000, "feet"
                );
                logDebug("2000ft lake strike zone ready.");
            } else {
                logDebug("WARNING: Lake boundary not found. Strike zone disabled.");
            }
        } catch (err) {
            logDebug("Lake boundary error: " + err.message);
        }

        updateFloodMask(currentRise);

        let fetchTimeout;
        view.watch("stationary", (isStationary) => {
            if (isStationary) {
                clearTimeout(fetchTimeout);
                fetchTimeout = setTimeout(() => {
                    if (view.extent) detectImpact(view.extent.clone());
                }, 600);
            }
        });

        // Trigger immediately on first load
        detectImpact(view.extent.clone());
    });

});
