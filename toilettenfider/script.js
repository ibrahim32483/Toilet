const HAMBURG_BOUNDS = [[53.39, 9.73], [53.97, 10.33]];
const OVERPASS_ENDPOINTS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter"
];
const DAY_NUMBERS = { Mo: 1, Tu: 2, We: 3, Th: 4, Fr: 5, Sa: 6, Su: 7 };
const DAY_NAMES = Object.keys(DAY_NUMBERS);

const map = L.map("map", { scrollWheelZoom: false }).fitBounds(HAMBURG_BOUNDS, { padding: [14, 14] });
const tileLayer = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    minZoom: 8,
    updateWhenIdle: true,
    updateWhenZooming: false,
    keepBuffer: 1,
    attribution: "&copy; OpenStreetMap-Mitwirkende"
}).addTo(map);
L.control.scale({ imperial: false, maxWidth: 100 }).addTo(map);

const markerLayer = L.markerClusterGroup({
    maxClusterRadius: 44,
    spiderfyOnMaxZoom: true,
    showCoverageOnHover: false,
    zoomToBoundsOnClick: true,
    iconCreateFunction: cluster => L.divIcon({
        className: "map-cluster-wrap",
        html: `<span class="map-cluster">${cluster.getChildCount()}</span>`,
        iconSize: [42, 42]
    })
}).addTo(map);
const toilets = [];
let officialSourceInfo = null;
let currentLocation = null;
let currentLocationMarker = null;
let selectedReportToilet = null;

function readStoredJson(key, fallback) {
    try {
        return JSON.parse(localStorage.getItem(key) || "null") ?? fallback;
    } catch (error) {
        console.warn(`Gespeicherte Einstellung ${key} konnte nicht gelesen werden.`, error);
        return fallback;
    }
}

function writeStoredJson(key, value) {
    try {
        localStorage.setItem(key, JSON.stringify(value));
    } catch (error) {
        console.error(`Einstellung ${key} konnte nicht gespeichert werden.`, error);
        elements.status.textContent = "Die Einstellung konnte nicht gespeichert werden.";
    }
}

const storedFavorites = readStoredJson("hamburg-finde-favorites", []);
const favorites = new Set(
    Array.isArray(storedFavorites) ? storedFavorites.filter(value => typeof value === "string") : []
);
let mapTileErrorShown = false;

const elements = {
    search: document.getElementById("search"),
    price: document.getElementById("priceFilter"),
    hours: document.getElementById("hoursFilter"),
    access: document.getElementById("accessFilter"),
    hours24: document.getElementById("hours24Filter"),
    changing: document.getElementById("changingFilter"),
    favorites: document.getElementById("favoritesFilter"),
    list: document.getElementById("toiletList"),
    listCount: document.getElementById("listCount"),
    totalCount: document.getElementById("totalCount"),
    freeCount: document.getElementById("freeCount"),
    accessibleCount: document.getElementById("accessibleCount"),
    status: document.getElementById("statusMessage"),
    locationButton: document.getElementById("locationButton"),
    themeToggle: document.getElementById("themeToggle"),
    explorer: document.getElementById("explorer"),
    reportDialog: document.getElementById("reportDialog"),
    reportPlace: document.getElementById("reportPlace"),
    reportField: document.getElementById("reportField"),
    reportText: document.getElementById("reportText"),
    reportStatus: document.getElementById("reportStatus"),
    reportOsmLink: document.getElementById("reportOsmLink")
};

tileLayer.on("tileerror", () => {
    if (mapTileErrorShown) return;
    mapTileErrorShown = true;
    elements.status.textContent = "Die OpenStreetMap-Karte ist gerade nicht erreichbar. Die Trefferliste bleibt verfügbar.";
});

function getElementPosition(element) {
    if (element.type === "node") return [element.lat, element.lon];
    if (element.center) return [element.center.lat, element.center.lon];
    const points = element.geometry || [];
    if (!points.length) return null;
    const lat = points.reduce((sum, point) => sum + point.lat, 0) / points.length;
    const lon = points.reduce((sum, point) => sum + point.lon, 0) / points.length;
    return [lat, lon];
}

function getAddress(tags) {
    if (tags["addr:full"]) return tags["addr:full"];
    const street = tags["addr:street"];
    const houseNumber = tags["addr:housenumber"];
    const streetAddress = [street, houseNumber].filter(Boolean).join(" ");
    const locality = tags["addr:suburb"] || tags["addr:city"] || "Hamburg";
    return streetAddress ? `${streetAddress}, ${locality}` : locality;
}

function getPrice(tags) {
    if (tags.fee === "no" || tags.charge === "no") {
        return { kind: "free", label: "Kostenlos" };
    }
    if (tags.charge && tags.charge !== "yes") {
        return { kind: "paid", label: tags.charge };
    }
    if (tags.fee === "yes" || tags.charge === "yes") {
        return { kind: "paid", label: "Kostenpflichtig" };
    }
    return { kind: "unknown", label: "Preis unbekannt" };
}

function getCategory(tags) {
    const text = `${tags.name || ""} ${tags.operator || ""} ${tags.description || ""}`.toLowerCase();
    if (/restaurant|gastronomie|café|cafe|imbiss/.test(text) || tags.cuisine) return "Gastronomie";
    if (/einkaufszentrum|shopping|mall|passage|arcaden/.test(text) || tags.shop === "mall" || tags.building === "mall") return "Einkaufszentrum";
    if (/park|planten|grünanlage/.test(text)) return "Park";
    if (tags.location === "underground") return "U-Bahn";
    if (tags.location === "overground") return "S-Bahn / Bahnhof";
    return "Öffentliche Toilette";
}

function normalizeToilet(element) {
    const tags = element.tags || {};
    const position = getElementPosition(element);
    if (!position || tags.access === "private" || tags.access === "no" || tags.access === "customers") return null;
    const price = getPrice(tags);
    const changingTableTag = tags.changing_table || tags["diaper:changing_table"];
    return {
        id: `${element.type}/${element.id}`,
        name: tags.name || tags.operator || getCategory(tags),
        address: getAddress(tags),
        lat: position[0],
        lon: position[1],
        price,
        hours: tags.opening_hours || "",
        wheelchair: tags.wheelchair || tags["toilets:wheelchair"] || "unknown",
        changingTable: changingTableTag === "yes" ? true : changingTableTag === "no" ? false : null,
        category: getCategory(tags)
    };
}

function normalizeOfficialToilet(record) {
    if (!Number.isFinite(record.lat) || !Number.isFinite(record.lon) || !record.name) {
        throw new Error(`Ungültiger offizieller Toilettendatensatz: ${record.id || "ohne ID"}`);
    }
    const locality = [record.district, "Hamburg"].filter(Boolean).join(", ");
    const address = [record.address, locality].filter(Boolean).join(", ");
    return {
        id: record.id,
        name: record.name,
        address,
        lat: record.lat,
        lon: record.lon,
        price: record.free
            ? { kind: "free", label: "Kostenlos" }
            : { kind: "paid", label: "Kostenpflichtig (Preis unbekannt)" },
        hours: "",
        wheelchair: record.wheelchair ? "yes" : "no",
        category: record.facilityType || "Öffentliche Toilette",
        official: true,
        genderNeutral: record.genderNeutral,
        changingTable: record.changingTable
    };
}

function distanceInMeters(first, second) {
    const radians = degrees => degrees * Math.PI / 180;
    const latitudeDifference = radians(second.lat - first.lat);
    const longitudeDifference = radians(second.lon - first.lon);
    const arc = Math.sin(latitudeDifference / 2) ** 2
        + Math.cos(radians(first.lat)) * Math.cos(radians(second.lat))
        * Math.sin(longitudeDifference / 2) ** 2;
    return 6371000 * 2 * Math.atan2(Math.sqrt(arc), Math.sqrt(1 - arc));
}

function mergeOpenStreetMapRecords(records) {
    let mergedCount = 0;
    for (const record of records) {
        const officialMatch = toilets.find(toilet => toilet.official && distanceInMeters(toilet, record) < 30);
        if (!officialMatch) {
            toilets.push(record);
            continue;
        }

        if (record.name !== record.category) officialMatch.name = record.name;
        if (record.address && record.address !== "Hamburg") officialMatch.address = record.address;
        if (record.hours) officialMatch.hours = record.hours;
        mergedCount++;
    }
    return mergedCount;
}

function hamburgTime() {
    const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Europe/Berlin",
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23"
    }).formatToParts(new Date());
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    const day = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[values.weekday];
    return { day, minutes: Number(values.hour) * 60 + Number(values.minute) };
}

function parseDaySelector(selector) {
    if (!selector) return DAY_NAMES.map((_, index) => index + 1);
    const selected = new Set();
    for (const part of selector.split(",")) {
        const range = part.trim().match(/^(Mo|Tu|We|Th|Fr|Sa|Su)(?:-(Mo|Tu|We|Th|Fr|Sa|Su))?$/);
        if (!range) return null;
        const start = DAY_NUMBERS[range[1]];
        const end = DAY_NUMBERS[range[2] || range[1]];
        let day = start;
        while (true) {
            selected.add(day);
            if (day === end) break;
            day = day % 7 + 1;
        }
    }
    return [...selected];
}

function isOpenNow(openingHours) {
    if (!openingHours) return null;
    const rule = openingHours
        .replace(/\bÖffnungszeiten:?\s*/gi, "")
        .replace(/\b(Mo|Di|Mi|Do|Fr|Sa|So)\.?(?=\s|[-,:;]|$)/gi, day => ({
            mo: "Mo", di: "Tu", mi: "We", do: "Th", fr: "Fr", sa: "Sa", so: "Su"
        })[day.replace(".", "").toLowerCase()])
        .replace(/\s+und\s+/gi, ",")
        .replace(/\bUhr\b/gi, "")
        .replace(/(Mo|Tu|We|Th|Fr|Sa|Su)\s*-\s*(Mo|Tu|We|Th|Fr|Sa|Su)\s*:\s*/g, "$1-$2 ")
        .replace(/(Mo|Tu|We|Th|Fr|Sa|Su)\s*:\s*/g, "$1 ")
        .replace(/\s*-\s*/g, "-")
        .replace(/(\d{1,2}:\d{2})\s*,\s*(?=(?:Mo|Tu|We|Th|Fr|Sa|Su)\b)/g, "$1;")
        .replace(/\s+/g, " ")
        .trim();
    if (!rule) return null;
    if (/^(24\/7|24\s*(?:std|stunden)(?:\s+geöffnet)?)$/i.test(rule)) return true;
    if (/\b(saison|seasonal|PH|SH|off)\b/i.test(rule)) return null;
    if (/\b(closed|geschlossen)\b/i.test(rule)) return false;

    const now = hamburgTime();
    let understood = false;
    for (const segment of rule.split(";")) {
        const match = segment.trim().match(/^(?:(Mo|Tu|We|Th|Fr|Sa|Su)(?:-(Mo|Tu|We|Th|Fr|Sa|Su))?(?:,(?:Mo|Tu|We|Th|Fr|Sa|Su)(?:-(?:Mo|Tu|We|Th|Fr|Sa|Su))?)*)?\s*(\d{1,2}:\d{2}(?:-\d{1,2}:\d{2})(?:,\s*\d{1,2}:\d{2}-\d{1,2}:\d{2})*)$/);
        if (!match) continue;

        const dayText = segment.trim().slice(0, segment.trim().lastIndexOf(match[3])).trim();
        const days = parseDaySelector(dayText || null);
        if (!days) continue;
        understood = true;
        for (const timeRange of match[3].split(",")) {
            const [startText, endText] = timeRange.trim().split("-");
            const [startHour, startMinute] = startText.split(":").map(Number);
            const [endHour, endMinute] = endText.split(":").map(Number);
            const start = startHour * 60 + startMinute;
            const end = endHour * 60 + endMinute;
            if (start < end && days.includes(now.day) && now.minutes >= start && now.minutes < end) return true;
            if (start > end && days.includes(now.day) && now.minutes >= start) return true;
            const previousDay = now.day === 1 ? 7 : now.day - 1;
            if (start > end && days.includes(previousDay) && now.minutes < end) return true;
        }
    }
    return understood ? false : null;
}

function is24Hours(openingHours) {
    return /(?:24\s*\/\s*7|24\s*(?:std|stunden)(?:\s+geöffnet)?|00:00\s*-\s*24:00)/i.test(openingHours || "");
}

function getAccessibilityLabel(value) {
    if (value === "yes") return "Barrierefrei";
    if (value === "limited") return "Eingeschränkt barrierefrei";
    if (value === "no") return "Nicht barrierefrei";
    return "Keine Angabe zur Barrierefreiheit";
}

function createPopup(toilet) {
    const content = document.createElement("div");
    const title = document.createElement("p");
    title.className = "popup-title";
    title.textContent = toilet.name;
    const address = document.createElement("p");
    address.className = "popup-line";
    address.textContent = toilet.address;
    const price = document.createElement("p");
    price.className = "popup-line";
    price.textContent = `Kosten: ${toilet.price.label}`;
    const hours = document.createElement("p");
    hours.className = "popup-line";
    hours.textContent = `Öffnungszeiten: ${toilet.hours || "Keine Angabe"}`;
    const access = document.createElement("p");
    access.className = "popup-line";
    access.textContent = getAccessibilityLabel(toilet.wheelchair);
    content.append(title, address, price, hours, access);
    if (toilet.official) {
        const extras = document.createElement("p");
        extras.className = "popup-line";
        extras.textContent = `Wickeltisch: ${toilet.changingTable ? "Ja" : "Nein"} · Genderneutral: ${toilet.genderNeutral ? "Ja" : "Nein"}`;
        content.appendChild(extras);
    }
    const navigation = document.createElement("div");
    navigation.className = "popup-actions";
    navigation.append(
        createExternalLink(getGoogleMapsUrl(toilet), "Google Maps ↗"),
        createExternalLink(getAppleMapsUrl(toilet), "Apple Karten ↗")
    );
    content.appendChild(navigation);
    return content;
}

function getGoogleMapsUrl(toilet) {
    const destination = `${toilet.lat},${toilet.lon}`;
    return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(destination)}`;
}

function getAppleMapsUrl(toilet) {
    const destination = `${toilet.lat},${toilet.lon}`;
    return `https://maps.apple.com/?daddr=${encodeURIComponent(destination)}&q=${encodeURIComponent(toilet.name)}`;
}

function createExternalLink(href, label) {
    const link = document.createElement("a");
    link.className = "show-on-map";
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = label;
    return link;
}

function createFavoriteButton(toilet) {
    const button = document.createElement("button");
    const active = favorites.has(toilet.id);
    button.type = "button";
    button.className = `favorite-button${active ? " is-favorite" : ""}`;
    button.textContent = active ? "♥" : "♡";
    button.setAttribute("aria-label", active ? "Aus Favoriten entfernen" : "Zu Favoriten hinzufügen");
    button.setAttribute("aria-pressed", String(active));
    button.addEventListener("click", () => {
        if (favorites.has(toilet.id)) favorites.delete(toilet.id);
        else favorites.add(toilet.id);
        writeStoredJson("hamburg-finde-favorites", [...favorites]);
        render();
    });
    return button;
}

function createReportButton(toilet) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "show-on-map report-button";
    button.textContent = "Melden";
    button.addEventListener("click", () => openReport(toilet));
    return button;
}

function openReport(toilet) {
    selectedReportToilet = toilet;
    elements.reportPlace.textContent = `${toilet.name} · ${toilet.address}`;
    elements.reportText.value = "";
    elements.reportStatus.textContent = "";
    elements.reportOsmLink.href = `https://www.openstreetmap.org/note/new#map=18/${toilet.lat}/${toilet.lon}`;
    elements.reportDialog.showModal();
}

function getReportMessage() {
    const details = elements.reportText.value.trim();
    return [
        `Toilettenfinder Hamburg – Korrektur: ${elements.reportField.value}`,
        `Ort: ${selectedReportToilet.name}, ${selectedReportToilet.address}`,
        `Koordinaten: ${selectedReportToilet.lat}, ${selectedReportToilet.lon}`,
        `Hinweis: ${details}`
    ].join("\n");
}

async function copyReport() {
    if (!selectedReportToilet) return;
    if (!elements.reportText.value.trim()) {
        elements.reportText.focus();
        elements.reportStatus.textContent = "Bitte beschreibe zuerst, was nicht stimmt.";
        return;
    }

    try {
        await navigator.clipboard.writeText(getReportMessage());
        elements.reportStatus.textContent = "Hinweis kopiert. Öffne anschließend die OSM-Notiz und füge ihn dort ein.";
    } catch (error) {
        console.warn("Hinweis konnte nicht mit der Clipboard-API kopiert werden.", error);
        const temporaryInput = document.createElement("textarea");
        temporaryInput.value = getReportMessage();
        temporaryInput.setAttribute("readonly", "");
        temporaryInput.style.position = "fixed";
        temporaryInput.style.opacity = "0";
        let copied = false;
        try {
            document.body.appendChild(temporaryInput);
            temporaryInput.select();
            copied = document.execCommand("copy");
        } catch (fallbackError) {
            console.error("Der Hinweis konnte auch mit der Fallback-Methode nicht kopiert werden.", fallbackError);
        } finally {
            temporaryInput.remove();
        }
        elements.reportStatus.textContent = copied
            ? "Hinweis kopiert. Öffne anschließend die OSM-Notiz und füge ihn dort ein."
            : "Kopieren nicht möglich. Bitte kopiere den Hinweis manuell und füge ihn in die OSM-Notiz ein.";
    }
}

function addDetail(parent, text, className = "") {
    const span = document.createElement("span");
    span.className = `detail ${className}`.trim();
    span.textContent = text;
    parent.appendChild(span);
}

function updateStatistics() {
    elements.totalCount.textContent = toilets.length.toLocaleString("de");
    elements.freeCount.textContent = toilets.filter(toilet => toilet.price.kind === "free").length.toLocaleString("de");
    elements.accessibleCount.textContent = toilets.filter(toilet => toilet.wheelchair === "yes").length.toLocaleString("de");
}

function formatDistance(toilet) {
    if (!currentLocation) return "";
    const distance = distanceFromLocation(toilet);
    return distance < 1000
        ? `${Math.round(distance)} m`
        : `${(distance / 1000).toFixed(1).replace(".", ",")} km`;
}

function render() {
    markerLayer.clearLayers();
    elements.list.replaceChildren();

    const query = elements.search.value.trim().toLocaleLowerCase("de");
    const filtered = toilets.filter(toilet => {
        const searchable = `${toilet.name} ${toilet.address} ${toilet.category} ${toilet.district || ""}`.toLocaleLowerCase("de");
        if (query && !searchable.includes(query)) return false;
        if (elements.price.value !== "all" && toilet.price.kind !== elements.price.value) return false;
        if (elements.hours.value === "known" && !toilet.hours) return false;
        if (elements.hours.value === "open" && isOpenNow(toilet.hours) !== true) return false;
        if (elements.access.value === "yes" && toilet.wheelchair !== "yes") return false;
        if (elements.access.value === "no" && toilet.wheelchair !== "no") return false;
        if (elements.hours24.checked && !is24Hours(toilet.hours)) return false;
        if (elements.changing.checked && toilet.changingTable !== true) return false;
        if (elements.favorites.checked && !favorites.has(toilet.id)) return false;
        return true;
    });

    if (currentLocation) {
        filtered.sort((a, b) => distanceFromLocation(a) - distanceFromLocation(b));
    }
    updateStatistics();

    for (const toilet of filtered) {
        const priceTone = toilet.price.kind === "free"
            ? "free"
            : toilet.price.kind === "paid" ? "paid" : "unknown";
        const marker = L.marker([toilet.lat, toilet.lon], {
            icon: L.divIcon({
                className: "toilet-marker-wrap",
                html: `<span class="toilet-marker toilet-marker-${priceTone}"><span>WC</span></span>`,
                iconSize: [36, 36],
                iconAnchor: [18, 18],
                popupAnchor: [0, -18]
            }),
            title: toilet.name,
            alt: toilet.name
        }).bindPopup(createPopup(toilet));
        marker.addTo(markerLayer);

        const card = document.createElement("article");
        card.className = "toilet-card";
        const top = document.createElement("div");
        top.className = "card-top";
        const main = document.createElement("div");
        const name = document.createElement("h3");
        name.className = "card-name";
        name.textContent = toilet.name;
        const address = document.createElement("p");
        address.className = "card-address";
        address.textContent = toilet.address;
        main.append(name, address);
        const category = document.createElement("span");
        category.className = "type-tag";
        category.textContent = toilet.category;
        const headerActions = document.createElement("div");
        headerActions.className = "card-header-actions";
        headerActions.append(category, createFavoriteButton(toilet));
        top.append(main, headerActions);

        const details = document.createElement("div");
        details.className = "card-details";
        const priceClass = toilet.price.kind === "free" ? "price-free" : toilet.price.kind === "paid" ? "price-paid" : "";
        addDetail(details, toilet.price.label, priceClass);
        addDetail(details, toilet.hours || "Öffnungszeiten unbekannt");
        addDetail(details, getAccessibilityLabel(toilet.wheelchair));
        if (toilet.official) {
            addDetail(details, `Wickeltisch: ${toilet.changingTable ? "Ja" : "Nein"}`);
            addDetail(details, `Genderneutral: ${toilet.genderNeutral ? "Ja" : "Nein"}`);
        } else if (toilet.changingTable !== null) {
            addDetail(details, `Wickeltisch: ${toilet.changingTable ? "Ja" : "Nein"}`);
        }

        const actions = document.createElement("div");
        actions.className = "card-actions";
        const status = document.createElement("span");
        status.className = "availability";
        const dot = document.createElement("span");
        dot.className = "availability-dot";
        const open = isOpenNow(toilet.hours);
        dot.classList.add(open === true ? "open" : open === false ? "closed" : "unknown");
        const statusText = document.createElement("span");
        statusText.textContent = open === true ? "Laut Zeiten geöffnet" : open === false ? "Laut Zeiten geschlossen" : "Status unbekannt";
        status.append(dot, statusText);
        const distanceLabel = formatDistance(toilet);
        if (distanceLabel) {
            const distance = document.createElement("span");
            distance.className = "distance-label";
            distance.textContent = distanceLabel;
            status.appendChild(distance);
        }
        const showButton = document.createElement("button");
        showButton.type = "button";
        showButton.className = "show-on-map";
        showButton.textContent = "Karte";
        showButton.addEventListener("click", () => {
            map.setView([toilet.lat, toilet.lon], 17);
            marker.openPopup();
        });
        const links = document.createElement("div");
        links.className = "card-links";
        links.append(
            showButton,
            createExternalLink(getGoogleMapsUrl(toilet), "Google Maps ↗"),
            createExternalLink(getAppleMapsUrl(toilet), "Apple Karten ↗"),
            createReportButton(toilet)
        );
        actions.append(status, links);
        card.append(top, details, actions);
        elements.list.appendChild(card);
    }

    elements.listCount.textContent = filtered.length.toLocaleString("de");
    if (!filtered.length) {
        const empty = document.createElement("p");
        empty.className = "empty-state";
        empty.textContent = toilets.length
            ? "Keine Toiletten für diese Auswahl gefunden. Passe deine Suche oder Filter an."
            : "Für Hamburg konnten keine Toiletten geladen werden.";
        elements.list.appendChild(empty);
    }
}

function distanceFromLocation(toilet) {
    return currentLocation
        ? map.distance(currentLocation, [toilet.lat, toilet.lon])
        : Number.POSITIVE_INFINITY;
}

async function loadFromEndpoint(endpoint) {
    const query = `[out:json][timeout:15];(node["amenity"="toilets"](53.39,9.73,53.97,10.33);way["amenity"="toilets"](53.39,9.73,53.97,10.33);relation["amenity"="toilets"](53.39,9.73,53.97,10.33););out center tags;`;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 18000);
    try {
        const response = await fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
            body: new URLSearchParams({ data: query }),
            signal: controller.signal
        });
        if (!response.ok) throw new Error(`OpenStreetMap-Abfrage fehlgeschlagen (${response.status})`);
        return await response.json();
    } finally {
        window.clearTimeout(timeout);
    }
}

async function loadOfficialToilets() {
    const response = await fetch("./hamburg-toiletten.json");
    if (!response.ok) throw new Error(`Hamburger Toilettendaten konnten nicht geladen werden (${response.status})`);
    const source = await response.json();
    if (!Array.isArray(source.records)) throw new Error("Die offizielle Toilettendatei hat ein ungültiges Format.");
    officialSourceInfo = source;
    toilets.push(...source.records.map(normalizeOfficialToilet));
}

async function loadToilets() {
    elements.status.textContent = "Toiletten für Hamburg werden geladen …";
    let officialError = null;
    try {
        await loadOfficialToilets();
        elements.status.textContent = `${toilets.length.toLocaleString("de")} offizielle WC-Anlagen · OpenStreetMap wird ergänzt …`;
        render();
    } catch (error) {
        officialError = error;
        console.error("Offizielle Hamburger Toilettendaten konnten nicht geladen werden.", error);
    }

    let lastError;
    let osmLoaded = false;
    let osmRecordCount = 0;
    for (const endpoint of OVERPASS_ENDPOINTS) {
        try {
            const data = await loadFromEndpoint(endpoint);
            const records = data.elements.map(normalizeToilet).filter(Boolean);
            const unique = new Map(records.map(toilet => [toilet.id, toilet]));
            osmRecordCount = unique.size;
            mergeOpenStreetMapRecords(unique.values());
            toilets.sort((a, b) => a.name.localeCompare(b.name, "de"));
            osmLoaded = true;
            break;
        } catch (error) {
            lastError = error;
        }
    }
    if (!osmLoaded) console.error("Toiletten konnten nicht aus OpenStreetMap geladen werden.", lastError);

    if (toilets.length) {
        const officialCount = officialSourceInfo?.records.length || 0;
        const officialStatus = officialCount
            ? `${officialCount} offizielle WC-Anlagen mit Trinkbrunnen (Stand ${officialSourceInfo.sourceModified})`
            : "offizielle Hamburger Daten nicht verfügbar";
        const osmStatus = osmLoaded
            ? `${osmRecordCount} OpenStreetMap-Einträge live abgefragt (${new Intl.DateTimeFormat("de-DE", { dateStyle: "short", timeStyle: "short" }).format(new Date())})`
            : "OpenStreetMap ist gerade nicht erreichbar";
        elements.status.textContent = `${toilets.length.toLocaleString("de")} Orte · ${officialStatus} · ${osmStatus}`;
        render();
        return;
    }

    elements.status.textContent = "Die Toilettendaten konnten gerade nicht geladen werden. Bitte versuche es später erneut.";
    elements.list.replaceChildren();
    const errorMessage = document.createElement("p");
    errorMessage.className = "empty-state";
    errorMessage.textContent = "Sowohl die offiziellen Hamburger Daten als auch die OpenStreetMap-Abfrage sind gerade nicht erreichbar. Prüfe deine Internetverbindung und lade die Seite erneut.";
    elements.list.appendChild(errorMessage);
    elements.totalCount.textContent = "—";
    elements.freeCount.textContent = "—";
    elements.accessibleCount.textContent = "—";
    elements.listCount.textContent = "0";
}

function findMyLocation() {
    if (!navigator.geolocation) {
        elements.status.textContent = "Dein Browser unterstützt keine Standortbestimmung.";
        return;
    }
    elements.locationButton.disabled = true;
    elements.locationButton.textContent = "Standort wird gesucht …";
    navigator.geolocation.getCurrentPosition(position => {
        currentLocation = [position.coords.latitude, position.coords.longitude];
        if (currentLocationMarker) map.removeLayer(currentLocationMarker);
        currentLocationMarker = L.circleMarker(currentLocation, {
            radius: 8,
            color: "#fff",
            weight: 3,
            fillColor: "#4188d1",
            fillOpacity: 1
        }).addTo(map).bindPopup("Dein Standort");
        map.setView(currentLocation, 15);
        elements.locationButton.disabled = false;
        elements.locationButton.innerHTML = '<span aria-hidden="true">◎</span> In meiner Nähe';
        elements.status.textContent = "Die Toiletten sind nach Entfernung zu deinem Standort sortiert.";
        render();
    }, error => {
        elements.locationButton.disabled = false;
        elements.locationButton.innerHTML = '<span aria-hidden="true">◎</span> In meiner Nähe';
        const message = error.code === error.PERMISSION_DENIED
            ? "Standortzugriff nicht erlaubt. Du kannst weiterhin nach Stadtteil oder Straße suchen."
            : "Dein Standort konnte nicht ermittelt werden. Bitte versuche es erneut.";
        elements.status.textContent = message;
    }, { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 });
}

elements.search.addEventListener("input", render);
elements.price.addEventListener("change", render);
elements.hours.addEventListener("change", render);
elements.access.addEventListener("change", render);
elements.hours24.addEventListener("change", render);
elements.changing.addEventListener("change", render);
elements.favorites.addEventListener("change", render);
elements.locationButton.addEventListener("click", findMyLocation);
document.getElementById("mapLocate").addEventListener("click", () => map.fitBounds(HAMBURG_BOUNDS));
elements.themeToggle.addEventListener("click", () => {
    const enabled = document.body.classList.toggle("dark-mode");
    elements.themeToggle.setAttribute("aria-pressed", String(enabled));
    elements.themeToggle.setAttribute("aria-label", enabled ? "Dark Mode ausschalten" : "Dark Mode einschalten");
    elements.themeToggle.textContent = enabled ? "☀" : "☾";
    writeStoredJson("hamburg-finde-dark-mode", enabled);
});
const savedTheme = readStoredJson("hamburg-finde-dark-mode", false) === true;
document.body.classList.toggle("dark-mode", savedTheme);
elements.themeToggle.setAttribute("aria-pressed", String(savedTheme));
elements.themeToggle.setAttribute("aria-label", savedTheme ? "Dark Mode ausschalten" : "Dark Mode einschalten");
elements.themeToggle.textContent = savedTheme ? "☀" : "☾";

document.querySelectorAll(".mobile-view-switch button").forEach(button => {
    button.addEventListener("click", () => {
        const isMap = button.dataset.view === "map";
        elements.explorer.classList.toggle("view-map", isMap);
        elements.explorer.classList.toggle("view-list", !isMap);
        document.querySelectorAll(".mobile-view-switch button").forEach(option => {
            option.setAttribute("aria-pressed", String(option === button));
        });
        if (isMap) window.setTimeout(() => map.invalidateSize(), 50);
    });
});

document.getElementById("copyReportButton").addEventListener("click", copyReport);
document.getElementById("closeReportButton").addEventListener("click", () => elements.reportDialog.close());
elements.reportDialog.addEventListener("click", event => {
    if (event.target === elements.reportDialog) elements.reportDialog.close();
});

document.getElementById("resetButton").addEventListener("click", () => {
    elements.search.value = "";
    elements.price.value = "all";
    elements.hours.value = "all";
    elements.access.value = "all";
    elements.hours24.checked = false;
    elements.changing.checked = false;
    elements.favorites.checked = false;
    currentLocation = null;
    if (currentLocationMarker) {
        map.removeLayer(currentLocationMarker);
        currentLocationMarker = null;
    }
    map.fitBounds(HAMBURG_BOUNDS);
    elements.status.textContent = `${toilets.length.toLocaleString("de")} Orte in Hamburg`;
    render();
});

render();
loadToilets();
