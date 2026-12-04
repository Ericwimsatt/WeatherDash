import { useEffect, useState } from "octane";
import { DAY, HOUR } from "../../shared/time.ts";
import { TEMPERATURE_FORECAST_DAYS, type TemperatureSelection } from "../../shared/map-temperature.ts";

const zone = new Intl.DateTimeFormat(undefined, { timeZoneName: "short", hour: "numeric" });
const localDateTime = (time: number) => new Date(time - new Date(time).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
export const temperatureDate = (time = Date.now()) => localDateTime(time).slice(0, 10);
function localHour(time: number) {
  const date = new Date(time);
  return date.setMinutes(0, 0, 0);
}
const currentHour = () => localHour(Date.now());

export function MapTemperatureControls({ selection, onChange }: {
  selection: TemperatureSelection;
  onChange: (selection: TemperatureSelection) => void;
}) {
  const [playFrom, setPlayFrom] = useState<number | null>(null);
  const daily = "date" in selection;
  const tz = zone.formatToParts(daily ? Date.now() : selection.hour).find(part => part.type === "timeZoneName")?.value;
  const now = Date.now();
  const start = localDateTime(now - DAY).slice(0, 10);
  const end = localDateTime(now + (TEMPERATURE_FORECAST_DAYS - 1) * DAY).slice(0, 10);
  const selectedHour = daily
    ? selection.date === temperatureDate() ? currentHour() : Date.parse(`${selection.date}T12:00`)
    : selection.hour;

  useEffect(() => {
    if (playFrom == null) return;
    let step = 0;
    const timer = window.setInterval(() => {
      step++;
      onChange({ hour: playFrom + step * HOUR });
      if (step >= 12) {
        window.clearInterval(timer);
        setPlayFrom(null);
      }
    }, 500);
    return () => window.clearInterval(timer);
  }, [playFrom]);

  return <div className="map-page__forecast-time" role="group" aria-label="Map forecast time">
    <div className="map-page__forecast-mode" role="group" aria-label="Temperature display">
      <button type="button" aria-pressed={daily} onClick={() => {
        setPlayFrom(null);
        onChange({ date: temperatureDate(selectedHour) });
      }}>Day</button>
      <button type="button" aria-pressed={!daily} onClick={() => {
        setPlayFrom(null);
        onChange({ hour: selectedHour });
      }}>Hour</button>
    </div>
    {daily
      ? <input aria-label="Forecast date" type="date" value={selection.date} min={start} max={end} onChange={event => {
        if (event.currentTarget.value && event.currentTarget.validity.valid) onChange({ date: event.currentTarget.value });
      }} />
      : <label className="map-page__forecast-hour">
        <input aria-label="Forecast hour" type="datetime-local" value={localDateTime(selection.hour)}
          min={`${start}T00:00`} max={`${end}T23:59`} onChange={event => {
            const time = Date.parse(event.currentTarget.value);
            if (!Number.isFinite(time) || !event.currentTarget.validity.valid) return;
            setPlayFrom(null);
            onChange({ hour: localHour(time) });
          }} />
        <span>{tz}</span>
      </label>}
    <button type="button" aria-pressed={playFrom != null} onClick={() => {
      if (playFrom != null) {
        setPlayFrom(null);
      } else {
        const lastStart = Date.parse(`${end}T11:00`);
        const hour = Math.min(selectedHour, lastStart);
        onChange({ hour });
        setPlayFrom(hour);
      }
    }}>{playFrom == null ? "Play 12 hours" : "Pause"}</button>
  </div>;
}
