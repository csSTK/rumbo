import type { WeatherKind } from "./api";

const base = {
  width: 14,
  height: 14,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

const CLOUD = "M7 18a4 4 0 0 1-.5-7.97A5.5 5.5 0 0 1 17 9.5a4.25 4.25 0 0 1 0 8.5H7z";
const CLOUD_HIGH = "M7 14a4 4 0 0 1-.5-7.97A5.5 5.5 0 0 1 17 5.5a4.25 4.25 0 0 1 0 8.5H7z";

const PATHS: Record<WeatherKind, React.ReactNode> = {
  clear: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4" />
    </>
  ),
  partly: (
    <>
      <path d="M8 6 7 4.5M4.5 9 3 8.5M12.5 5V3" />
      <path d={CLOUD} transform="translate(0 1)" />
    </>
  ),
  cloudy: (
    <>
      <path d={CLOUD} />
    </>
  ),
  fog: <path d="M4 8h16M3 12h18M5 16h14M8 20h8" />,
  drizzle: (
    <>
      <path d={CLOUD_HIGH} />
      <path d="M9 18v.01M13 18v.01M17 18v.01M11 21v.01M15 21v.01" />
    </>
  ),
  rain: (
    <>
      <path d={CLOUD_HIGH} />
      <path d="M8 17l-1 3M12 17l-1 3M16 17l-1 3" />
    </>
  ),
  showers: (
    <>
      <path d={CLOUD_HIGH} />
      <path d="M8 16l-2 5M13 16l-2 5M18 16l-2 5" />
    </>
  ),
  snow: (
    <>
      <path d={CLOUD_HIGH} />
      <path d="M8 18v.01M12 18v.01M16 18v.01M10 21v.01M14 21v.01" strokeWidth={3} />
    </>
  ),
  thunder: (
    <>
      <path d={CLOUD_HIGH} />
      <path d="m12 14-2 4h3l-1.5 4" />
    </>
  ),
};

export const WeatherIcon = ({ kind }: { kind: WeatherKind }) => <svg {...base}>{PATHS[kind]}</svg>;
