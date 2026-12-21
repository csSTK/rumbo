import { Cloud, CloudDrizzle, CloudFog, CloudLightning, CloudRain, CloudRainWind, CloudSnow, CloudSun, Sun } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { WeatherKind } from "./api";

// Lucide per docs/DESIGN.md: 2px stroke, currentColor, decorative; 14px inline size next to text.
const ICONS: Record<WeatherKind, LucideIcon> = {
  clear: Sun,
  partly: CloudSun,
  cloudy: Cloud,
  fog: CloudFog,
  drizzle: CloudDrizzle,
  rain: CloudRain,
  showers: CloudRainWind,
  snow: CloudSnow,
  thunder: CloudLightning,
};

export const WeatherIcon = ({ kind }: { kind: WeatherKind }) => {
  const Icon = ICONS[kind];
  return <Icon size={14} strokeWidth={2} />;
};
