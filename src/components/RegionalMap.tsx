import { useEffect, useMemo, useRef, useState, type OctaneNode } from "octane";
import { LOCATIONS, SF_MAP_BEACHES as beaches, type Location } from "../config.ts";
import { useLocation } from "../data/hooks.ts";
import type { Range } from "../data/providers.ts";
import type { ForecastTimeline } from "../data/forecast-timeline.ts";
import { MAP_LOCATIONS, projectMap, isInMap, nearestMapLocation, selectMapLocations, summarizeMapWeather, type Coordinates, type MapReading } from "../data/regional-map.ts";
import type { WeatherGrid } from "../data/forecast-grid.ts";
import { loadWeatherGrid } from "../data/grid-repository.ts";
import { DAY, midnight, shiftDate, pst } from "../../shared/time.ts";
import { waterForDay, weatherDay, extrema, sunForDay } from "../data/selectors.ts";
import { pstHour } from "../../shared/time.ts";
import { hourlyChartX, MIN_FORECAST_SCROLL, MAX_FORECAST_SCROLL } from "../data/forecast-timeline.ts";
import type { Bundle } from "../../shared/model.ts";
import baseMap from "../assets/maps/san-francisco.svg?raw";
import icons from "../assets/maps/icons.json";
import { cloudSequence, drawClouds, HEIGHT as CLOUD_HEIGHT, WIDTH as CLOUD_WIDTH } from "../cloud-shapes/field.ts";
import { drawRainTexture, RAIN_STEPS, RAIN_TEXTURE_HEIGHT, RAIN_TEXTURE_WIDTH } from "./rain-texture.ts";
import "./regional-map.css";

const coordinatesStyle = (p: Coordinates) => { const { x, y } = projectMap(p); return { left: `${x / 10}%`, top: `${y / 8.75}%` }; };
const n = (value: number | null | undefined, digits = 0) => value == null ? "—" : value.toFixed(digits);
function calendarAt(position: number) {
  const todayWidth = .88 * 24 / 19, todayLeft = .88 - todayWidth;
  return position < todayLeft ? (position - todayLeft) / (.88 / 2) : position < .88 ? (position - todayLeft) / todayWidth : 1 + (position - .88) / (.88 / 2);
}
const clockLabel = (hour: number) => `${hour % 12 || 12} ${hour < 12 ? "AM" : "PM"}`;
const mapDateFormat = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });

function MapTimeWheel({ bundle, today, timeline, position, currentTime, date, hour, daily, showReadout, stopPlayback }: {
  bundle?: Bundle; today: string; timeline: ForecastTimeline; position: number; currentTime: number;
  date: string; hour: string; daily: boolean; showReadout: boolean; stopPlayback: () => void;
}) {
  const rail = useRef<HTMLDivElement | null>(null);
  const drag = useRef<{ id: number; start: number; last: number; moved: boolean } | null>(null);
  const stop = useRef(stopPlayback);
  stop.current = stopPlayback;
  useEffect(() => {
    const element = rail.current;
    if (!element) return;
    const scroll = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey || !event.deltaY) return;
      event.preventDefault();
      event.stopPropagation();
      stop.current();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1;
      timeline.moveTo(timeline.position + event.deltaY * unit * timeline.span / element.clientHeight);
    };
    const resize = new ResizeObserver(() => timeline.setViewportWidth(element.clientHeight));
    resize.observe(element);
    element.addEventListener("wheel", scroll, { passive: false });
    return () => {
      resize.disconnect();
      element.removeEventListener("wheel", scroll);
    };
  }, [timeline]);

  const { span } = timeline;
  const topAt = (time: number) => (hourlyChartX(time) - position) / span * 100;
  const firstHour = Math.ceil(calendarAt(position) * 24);
  const lastHour = Math.floor(calendarAt(position + span) * 24);
  const selectedHour = Math.floor(calendarAt(position + span / 2) * 24);
  const dateLabel = mapDateFormat.format(Date.parse(midnight(date)));
  const timeLabel = daily ? "" : clockLabel(Number(hour.slice(11, 13)));
  const tickHours = Array.from({ length: lastHour - firstHour + 1 }, (_, index) => firstHour + index);
  const daylight = bundle ? Array.from(new Set([Math.floor(firstHour / 24), ...tickHours.filter(hour => hour % 24 === 0).map(hour => hour / 24)]), day => {
    const sun = sunForDay(bundle, shiftDate(today, day));
    if (!sun?.sunrise_pst || !sun.sunset_pst) return null;
    const fraction = (time: string) => (Number(time.slice(11, 13)) + Number(time.slice(14, 16)) / 60) / 24;
    const top = topAt(day + fraction(sun.sunrise_pst));
    return <i key={day} className="map-time-wheel__daylight" style={{ top: `${top}%`, height: `${topAt(day + fraction(sun.sunset_pst)) - top}%` }} />;
  }) : null;
  return <div className="map-time-wheel" ref={rail} tabIndex={0} role="slider" aria-label="Map forecast time"
    aria-orientation="vertical" aria-valuemin={Math.floor(calendarAt(MIN_FORECAST_SCROLL + span / 2) * 24)}
    aria-valuemax={Math.floor(calendarAt(MAX_FORECAST_SCROLL + 1 - span / 2) * 24)}
    aria-valuenow={selectedHour} aria-valuetext={timeLabel ? `${dateLabel}, ${timeLabel}` : dateLabel}
    onPointerDown={event => {
      if (!event.isPrimary || event.button !== 0) return;
      stopPlayback();
      drag.current = { id: event.pointerId, start: event.clientY, last: event.clientY, moved: false };
      event.currentTarget.setPointerCapture(event.pointerId);
    }}
    onPointerMove={event => {
      const current = drag.current;
      if (!current || current.id !== event.pointerId) return;
      if (!current.moved && Math.abs(event.clientY - current.start) < 4) return;
      current.moved = true;
      timeline.moveTo(timeline.position + (current.last - event.clientY) * span / event.currentTarget.clientHeight);
      current.last = event.clientY;
    }}
    onPointerUp={event => {
      const current = drag.current;
      if (!current || current.id !== event.pointerId || current.moved) return;
      const { top, height } = event.currentTarget.getBoundingClientRect();
      timeline.moveTo(timeline.position + ((event.clientY - top) / height - .5) * span, true);
    }}
    onLostPointerCapture={() => { drag.current = null; }}
    onKeyDown={event => {
      const center = timeline.position + span / 2;
      const hour = Math.floor(calendarAt(center) * 24);
      const next = event.key === "ArrowDown" ? hourlyChartX((hour + 1.5) / 24) - span / 2
        : event.key === "ArrowUp" ? hourlyChartX((hour - .5) / 24) - span / 2
        : event.key === "Home" ? MIN_FORECAST_SCROLL
        : event.key === "End" ? MAX_FORECAST_SCROLL + 1 - span : undefined;
      if (next == null) return;
      event.preventDefault();
      stopPlayback();
      timeline.moveTo(next, true);
    }}>
    <div className="map-time-wheel__scale" aria-hidden="true">
      {daylight}
      {tickHours.map(hour => {
        const time = (hour % 24 + 24) % 24;
        const date = time === 0 ? shiftDate(today, hour / 24) : "";
        const label = date ? date === today ? "Today" : `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`
          : !daily && time % 6 === 0 ? clockLabel(time) : "";
        const tickClass = date ? " is-date" : time === 12 ? " is-noon" : time % 6 === 0 ? " is-major" : "";
        return <span key={hour} className={`map-time-wheel__tick${tickClass}`} style={{ top: `${topAt(hour / 24)}%` }}>
          {label && <span>{label}</span>}
        </span>;
      })}
      <span className="map-time-wheel__now" style={{ top: `${topAt(currentTime)}%` }} />
    </div>
    {showReadout && <time className="map-time-wheel__readout" dateTime={daily ? date : hour} aria-hidden="true">
      <span>{dateLabel}</span>
      {timeLabel && <strong className="map-time-wheel__clock">{timeLabel}</strong>}
    </time>}
  </div>;
}

function MapIcon({ name }: { name: keyof typeof icons }) {
  const ref = useRef<HTMLSpanElement | null>(null);
  useEffect(() => { if (ref.current) ref.current.innerHTML = icons[name]; }, [name]);
  return <span className="regional-map__icon" ref={ref} aria-hidden="true" />;
}
function MapSample({ location, range, onBundle }: { location: Location; range: Range; onBundle: (id: string, bundle: Bundle) => void }) {
  const q = useLocation(location, range);
  useEffect(() => { if (q.data) onBundle(location.id, q.data.bundle); }, [q.data, location.id]);
  return null;
}
function readingAt(bundle: Bundle, date: string, hour: string, daily: boolean): MapReading {
  if (daily) return summarizeMapWeather(bundle, date);
  const rows = bundle.hourly_weather.filter(r => r.hour_pst === hour);
  const row = rows.find(r => r.data_kind === "observation") ?? rows.find(r => r.data_kind === "forecast");
  return { high: row?.temperature_f ?? null, low: null, uv: row?.uv_index ?? null, rain: row?.rainfall_in ?? null, wind: row?.wind_speed_mph ?? null, partialRain: false };
}
function MapReadingButton({ location, reading: r, near, selected, daily, onClick }: { location: Location; reading?: MapReading; near: boolean; selected: boolean; daily: boolean; onClick: () => void }) {
  const uv = r?.uv != null && r.uv >= .4;
  const rain = r?.rain != null && r.rain > .05;
  const wind = r?.wind != null && r.wind > 15;
  return <button type="button" className={`regional-map__reading ${near ? "is-near" : ""}`} data-map-reading={location.id} aria-pressed={selected}
    aria-label={`${location.name}${near ? ", nearest forecast to you" : ""}: ${daily ? `high ${n(r?.high)}, low ${n(r?.low)}` : n(r?.high)} degrees Fahrenheit${uv ? `, UV ${n(r?.uv, 1)}` : ""}${rain ? `, rain ${n(r?.rain, 2)} inches` : ""}${wind ? `, wind ${n(r?.wind)} miles per hour` : ""}`}
    style={coordinatesStyle(location)} onClick={onClick}>
    <span className="regional-map__temperatures"><b>{n(r?.high)}°</b>{daily && <><span>/</span><em>{n(r?.low)}°</em></>}</span>
    <span className="regional-map__secondary">{uv && <span>UV{n(r?.uv, 1)}</span>}{rain && <span className="regional-map__rain">{daily && r?.partialRain ? "≥" : ""}{n(r?.rain, 2)}″</span>}</span>
    {wind && <span className="regional-map__wind">{n(r?.wind)} mph</span>}{near && <small>Near you</small>}
  </button>;
}
function BeachConditions({ beach, date, range }: { beach: Location; date: string; range: Range }) {
  const q = useLocation(beach, range);
  const water = q.data && waterForDay(q.data.bundle, date);
  const wind = q.data && extrema(weatherDay(q.data.bundle, date).map(r => r.wind_speed_mph));
  return <p><strong>{beach.name}</strong> · Water {n(water?.mean_temperature_f)}°F · Wind {n(wind?.max)} mph{q.isFetching ? " · Updating…" : !water && !wind ? " · Beach data unavailable" : ""}. Water quality and surf safety are not available.</p>;
}
type MapPreview = {
  placement: "header" | "map" | "ruler";
  bundles: Record<string, Bundle>;
  gridForDate: (date: string) => WeatherGrid;
  renderTime: (hour: string, daily: boolean) => OctaneNode;
};

export function RegionalMap({ today, range, timeline, onNavigate, preview }: { today: string; range: Range; timeline: ForecastTimeline; onNavigate: (id: string) => void; preview?: MapPreview }) {
  const [{ position }, setTimelineView] = useState(() => ({ position: timeline.position }));
  const now = pst();
  const currentHour = Number(now.slice(11, 13)) + Number(now.slice(14, 16)) / 60;
  const calendar = calendarAt(position + timeline.span / 2);
  const date = shiftDate(today, Math.max(-3, Math.min(10, Math.floor(calendar))));
  const hourOfDay = (calendar - Math.floor(calendar)) * 24;
  const hourNumber = Math.floor(hourOfDay);
  const cloudHour = Math.floor(hourOfDay * 8) / 8;
  const hour = `${date}T${String(hourNumber).padStart(2, "0")}:00:00-08:00`;
  const [user, setUser] = useState<Coordinates | null>(null);
  const [locationStatus, setLocationStatus] = useState("");
  const [locating, setLocating] = useState(false);
  const [loadedBundles, setBundles] = useState<Record<string, Bundle>>({});
  const bundles = preview?.bundles ?? loadedBundles;
  const [loadedGrid, setWeatherGrid] = useState<WeatherGrid | null>(null);
  const weatherGrid = useMemo(() => preview ? preview.gridForDate(date) : loadedGrid, [preview, date, loadedGrid]);
  const [gridError, setGridError] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [beach, setBeach] = useState<Location | null>(null);
  const [zoom, setZoom] = useState(1);
  const [playing, setPlaying] = useState(false);
  const playFrame = useRef<number | null>(null);
  const artwork = useRef<HTMLDivElement | null>(null);
  const clouds = useRef<HTMLCanvasElement | null>(null);
  const rain = useRef<HTMLCanvasElement | null>(null);
  const cloudPixels = useRef<ImageData | null>(null);
  const viewport = useRef<HTMLDivElement | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => timeline.subscribe(position => setTimelineView({ position })), [timeline]);
  useEffect(() => () => { if (playFrame.current != null) cancelAnimationFrame(playFrame.current); }, []);
  function stopPlayback() { if (playFrame.current != null) cancelAnimationFrame(playFrame.current); playFrame.current = null; setPlaying(false); }
  function currentCalendarPoint() { return (Date.parse(pst()) - Date.parse(midnight(today))) / DAY; }
  function playForecast() {
    if (playing) { stopPlayback(); return; }
    setPlaying(true);
    const started = performance.now();
    const start = calendarAt(timeline.position + timeline.span / 2);
    const step = (time: number) => {
      const progress = Math.min(1, (time - started) / 2500);
      timeline.moveTo(hourlyChartX(start + progress * .5) - timeline.span / 2, true);
      if (progress < 1) playFrame.current = requestAnimationFrame(step);
      else { playFrame.current = null; setPlaying(false); }
    };
    playFrame.current = requestAnimationFrame(step);
  }
  const visible = useMemo(() => selectMapLocations(user), [user]);
  const nearest = user && isInMap(user) ? nearestMapLocation(user) : null;
  // A settled date selection represents a whole-day forecast. Hourly values
  // are only useful while the forecast animation is moving through hours.
  const daily = !playing;
  const current = (id: string) => bundles[id] ? readingAt(bundles[id], date, hour, daily) : undefined;
  useEffect(() => {
    if (preview) return;
    const controller = new AbortController();
    setWeatherGrid(null); setGridError(false);
    const display = (grid: WeatherGrid | null) => {
      if (controller.signal.aborted) return;
      setWeatherGrid(grid);
      setGridError(!grid);
    };
    const read = () => {
      loadWeatherGrid(date, controller.signal, display).then(display)
        .catch(() => { if (!controller.signal.aborted) setGridError(true); });
    };
    read();
    window.addEventListener("focus", read);
    return () => {
      controller.abort();
      window.removeEventListener("focus", read);
    };
  }, [date, preview]);
  const frame = weatherGrid?.date === date ? weatherGrid.frames[String(hourNumber)] : undefined;
  const cloudFrames = useMemo(() => {
    const frames = weatherGrid ? Object.entries(weatherGrid.frames) : [];
    const indices = new Map(frames.map(([hour], index) => [Number(hour), index]));
    return frames.length ? { indices, at: cloudSequence(frames.map(([, frame]) => frame.cloud)) } : null;
  }, [weatherGrid]);
  useEffect(() => {
    const canvas = clouds.current;
    const ctx = canvas?.getContext("2d");
    if (!ctx) return;
    const index = cloudFrames?.indices.get(hourNumber);
    if (!frame || !cloudFrames || index === undefined) {
      ctx.clearRect(0, 0, CLOUD_WIDTH, CLOUD_HEIGHT);
      return;
    }
    cloudPixels.current ??= ctx.createImageData(CLOUD_WIDTH, CLOUD_HEIGHT);
    const hasNextHour = cloudFrames.indices.has(hourNumber + 1);
    drawClouds(ctx, cloudPixels.current, cloudFrames.at(index + (hasNextHour ? cloudHour - hourNumber : 0)), "contours");
  }, [frame, cloudFrames, cloudHour, hourNumber]);
  const hasRain = frame?.rain.some(value => value >= RAIN_STEPS[0].start);
  useEffect(() => {
    const ctx = rain.current?.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, RAIN_TEXTURE_WIDTH, RAIN_TEXTURE_HEIGHT);
    if (frame && hasRain) drawRainTexture(ctx, "dashes", frame.rain);
  }, [frame, hasRain]);
  useEffect(() => {
    if (!artwork.current) return;
    artwork.current.innerHTML = baseMap;
    const svg = artwork.current.querySelector("svg");
    svg?.querySelector(".regional-map__field")?.remove();
    svg?.querySelector("rect")?.setAttribute("fill", "#a9d3df");
  }, []);
  function receive(id: string, bundle: Bundle) {
    setBundles(previous => previous[id] === bundle ? previous : { ...previous, [id]: bundle });
  }
  function locate() {
    if (!navigator.geolocation) { setLocationStatus("Location is unavailable in this browser."); return; }
    setLocating(true); setLocationStatus("Finding your location…");
    navigator.geolocation.getCurrentPosition(position => {
      if (!mounted.current) return;
      const p = { lat: position.coords.latitude, lon: position.coords.longitude };
      setUser(p); setLocating(false);
      if (isInMap(p)) { setSelected(nearestMapLocation(p).id); setBeach(null); }
      setLocationStatus(isInMap(p) ? `Nearest forecast: ${nearestMapLocation(p).name}.` : "You’re outside the SF map. San Francisco readings remain shown.");
    }, error => { if (mounted.current) { setLocating(false); setLocationStatus(error.code === 1 ? "Location access is off. Enable it in your browser to prioritize a nearby reading." : "Couldn’t find your location. Try again."); } }, { maximumAge: 300000, timeout: 10000 });
  }
  useEffect(() => {
    // Reuse an existing grant; requesting a new grant is an explicit button action.
    if (preview) return;
    navigator.permissions?.query({ name: "geolocation" }).then(result => { if (mounted.current && result.state === "granted") locate(); }).catch(() => {});
  }, [preview]);
  useEffect(() => {
    if (zoom === 1 || !viewport.current) return;
    const p = user && isInMap(user) ? projectMap(user) : projectMap(visible[0]);
    const container = viewport.current, plane = container.firstElementChild as HTMLElement;
    container.scrollLeft = p.x / 1000 * plane.clientWidth - container.clientWidth / 2;
    container.scrollTop = p.y / 875 * plane.clientHeight - container.clientHeight / 2;
  }, [zoom, user]);
  const showRulerReadout = !preview || preview.placement === "ruler";
  const timestamp = !showRulerReadout && preview?.renderTime(hour, daily);
  return <section className="regional-map" aria-labelledby="regional-map-title" data-time-placement={preview?.placement}>
    {!preview && MAP_LOCATIONS.map(l => <MapSample key={l.id} location={l} range={range} onBundle={receive} />)}
    <div className="regional-map__toolbar">
      <div className="regional-map__place"><h2 id="regional-map-title">San Francisco</h2></div>
      {preview?.placement === "header" && timestamp}
      <div className="regional-map__actions"><button type="button" onClick={() => { stopPlayback(); timeline.moveTo(hourlyChartX(currentCalendarPoint()) - timeline.span / 2, true); setSelected(null); setBeach(null); setZoom(1); }}>Today</button><button type="button" onClick={playForecast} aria-pressed={playing}>{playing ? "Pause" : "Play 12 hours"}</button></div>
    </div>
    <div className="regional-map__layout">
    <div className="regional-map__stage">
    <div className={`regional-map__viewport ${zoom > 1 ? "is-zoomed" : ""}`} ref={viewport}>
      <div className="regional-map__plane" style={{ width: zoom === 1 ? "100%" : "200%" }}>
        <div className="regional-map__art" ref={artwork} aria-hidden="true" />
        <canvas className="regional-map__clouds" ref={clouds} width={CLOUD_WIDTH} height={CLOUD_HEIGHT} aria-hidden="true" />
        <canvas className="regional-map__rain-layer" ref={rain} width={RAIN_TEXTURE_WIDTH} height={RAIN_TEXTURE_HEIGHT} aria-hidden="true" />
        {visible.map(l => <MapReadingButton key={l.id} location={l} reading={current(l.id)} near={nearest?.id === l.id} selected={selected === l.id} daily={daily} onClick={() => { setSelected(l.id); setBeach(null); }} />)}
        {beaches.map(b => <button type="button" className="regional-map__beach" key={b.id} style={coordinatesStyle(b)} aria-label={`${b.name}: beach conditions`} onClick={() => { setBeach(b); setSelected(null); }}><MapIcon name="freestyle" /></button>)}
        {user && isInMap(user) && <span className="regional-map__person" style={coordinatesStyle(user)} role="img" aria-label="Your approximate location"><MapIcon name="person-pin" /></span>}
        <div className="regional-map__exits"><button onClick={() => onNavigate("millValley")}><MapIcon name="compass-solid" />Marin</button><button onClick={() => onNavigate("oakland")}>East Bay<MapIcon name="compass-solid" /></button></div>
      </div>
    </div>
      {!frame && (gridError || weatherGrid) && <span className="visually-hidden">Rain forecast unavailable</span>}
      {preview?.placement === "map" && timestamp}
    </div>
    <MapTimeWheel bundle={bundles.innerRichmond} today={today} timeline={timeline} position={position} currentTime={currentHour / 24}
      date={date} hour={hour} daily={daily} showReadout={showRulerReadout} stopPlayback={stopPlayback} />
    </div>
    {locationStatus && <div className="regional-map__details" aria-live="polite"><p>{locationStatus}</p></div>}
  </section>;
}
