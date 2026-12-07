import type { EventTour } from "@/lib/event-tours";

/** Original illustrated hero: stylised island of Ireland with one marker per tour city. */
export default function EventTourHero({ tour }: { tour: EventTour }) {
  return (
    <svg
      viewBox="0 0 400 420"
      role="img"
      aria-label={`Map of Ireland showing the ${tour.tourName} cities: ${tour.cities.map((c) => c.city).join(", ")}`}
      className="h-auto w-full max-w-[26rem]"
      data-tour-hero-map
    >
      <defs>
        <radialGradient id="tour-glow" cx="50%" cy="45%" r="60%">
          <stop offset="0%" stopColor="#2FBF4A" stopOpacity="0.28" />
          <stop offset="100%" stopColor="#071C38" stopOpacity="0" />
        </radialGradient>
      </defs>
      <rect width="400" height="420" fill="url(#tour-glow)" />
      <path
        d="M205 28 L262 52 L286 96 L270 140 L292 178 L274 226 L296 268 L272 318 L236 346 L196 372 L142 378 L102 352 L74 318 L86 270 L62 232 L82 186 L66 142 L96 98 L136 70 Z"
        fill="#0C2B52"
        stroke="#2FBF4A"
        strokeOpacity="0.55"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <path d="M126 118 Q210 150 250 100 M96 220 Q196 250 276 214 M120 300 Q200 280 262 316" fill="none" stroke="#2FBF4A" strokeOpacity="0.18" strokeWidth="1.5" />
      {tour.cities.map((c) => {
        const x = 40 + (c.map.x / 100) * 320;
        const y = 24 + (c.map.y / 100) * 350;
        const right = c.slug === "kilkenny" || c.slug === "cork" || c.slug === "galway";
        return (
          <g key={c.slug}>
            <circle cx={x} cy={y} r="14" fill="#2FBF4A" fillOpacity="0.22" />
            <circle cx={x} cy={y} r="6" fill="#2FBF4A" stroke="#071C38" strokeWidth="2" />
            <text
              x={right ? x + 16 : x - 16}
              y={y + 5}
              textAnchor={right ? "start" : "end"}
              fontSize="15"
              fontWeight="700"
              fill="#FFFFFF"
            >
              {c.city}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
