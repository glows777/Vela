import type { CSSProperties, ReactNode } from 'react'
import type { SupportedLocale } from '../../shared/i18n/index.ts'

interface ScenicSceneRenderProps {
  /** Unique prefix for SVG defs IDs to avoid collisions across mounted instances. */
  uid: string
}

interface ScenicSceneDefinition {
  readonly id: SupportedLocale
  readonly render: (props: ScenicSceneRenderProps) => ReactNode
}

function delayStyle(ms: number): CSSProperties {
  return { '--vela-scenic-delay': `${ms}ms` } as CSSProperties
}

/**
 * Art Style A · Paper-Cut Woodblock Jiangnan Water Town (`zh-Hans`).
 * Six crisp parallax layers with subtle drop-shadow depth: warm setting sun & clouds,
 * jade-indigo mountains, vermilion double-eave pavilion & Huizhou gables, arched stone
 * bridge & river, gliding wooden sampan boat, soaring cranes, and drifting petals.
 */
function JiangnanScene({ uid }: ScenicSceneRenderProps) {
  const skyId = `${uid}-pc-zh-sky`
  const shadowId = `${uid}-pc-zh-shadow`
  return (
    <svg
      className="vela-scenic-svg"
      viewBox="0 0 288 220"
      preserveAspectRatio="xMidYMax slice"
      aria-hidden="true"
      data-scenic-scene="zh-Hans"
    >
      <defs>
        <linearGradient id={skyId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#f7ebd8" stopOpacity="0" />
          <stop offset="48%" stopColor="#f5d4b0" stopOpacity="0.55" />
          <stop offset="100%" stopColor="#e8b893" stopOpacity="0.65" />
        </linearGradient>
        <filter id={shadowId} x="-10%" y="-10%" width="120%" height="130%">
          <feDropShadow
            dx="0"
            dy="-2"
            stdDeviation="2.5"
            floodColor="#172c30"
            floodOpacity="0.18"
          />
        </filter>
      </defs>

      {/* Layer 1: Warm paper sky wash, vermilion sun, and drifting clouds */}
      <g className="vela-scenic-layer-float">
        <rect width="288" height="220" fill={`url(#${skyId})`} />
        <circle cx="72" cy="78" r="24" fill="#df5b3c" opacity="0.9" />
        <path
          d="M18 68 C34 62 56 62 72 68 C84 65 98 67 104 71 C78 73 36 73 18 68Z"
          fill="#fffaf0"
          opacity="0.78"
        />
        <path
          d="M174 56 C192 48 222 50 238 57 C250 54 266 57 274 62 C246 65 196 65 174 56Z"
          fill="#fffaf0"
          opacity="0.65"
        />
      </g>

      {/* Layer 2: Distant jade paper-cut hills (rise 0ms) */}
      <g
        className="vela-scenic-layer-rise"
        style={delayStyle(0)}
        filter={`url(#${shadowId})`}
      >
        <path
          d="M-10 156 Q44 92 98 118 T198 88 T298 122 L298 175 L-10 175Z"
          fill="#6f9797"
        />
      </g>

      {/* Layer 3: Mid teal ridges, vermilion double-eave pavilion, and Huizhou gables (rise 90ms) */}
      <g
        className="vela-scenic-layer-rise"
        style={delayStyle(90)}
        filter={`url(#${shadowId})`}
      >
        <path
          d="M-10 168 Q68 112 134 134 T244 110 T298 138 L298 182 L-10 182Z"
          fill="#325b61"
        />
        {/* Vermilion double-eave Jiangnan pavilion */}
        <g transform="translate(182, 86)">
          <path d="M8 34 L34 18 L60 34 Q34 29 8 34Z" fill="#c7432a" />
          <path d="M15 21 L34 8 L53 21 Q34 17 15 21Z" fill="#d94e34" />
          <rect x="20" y="33" width="28" height="20" fill="#f7eedf" />
          <rect x="24" y="34" width="3" height="19" fill="#c7432a" />
          <rect x="41" y="34" width="3" height="19" fill="#c7432a" />
          <rect x="30" y="38" width="8" height="9" rx="1" fill="#f4bc55" />
          <rect x="14" y="52" width="40" height="4" fill="#213c40" />
        </g>
        {/* Whitewashed Huizhou gable house on left */}
        <g transform="translate(14, 114)">
          <path d="M0 44 V18 H8 V12 H24 V18 H34 V44Z" fill="#f7efe2" />
          <path d="M-3 18 L8 12 H24 L37 18Z" fill="#1e3136" />
          <rect x="12" y="24" width="6" height="8" rx="1" fill="#f4bc55" />
        </g>
      </g>

      {/* Layer 4: Arched stone bridge and calm teal river (rise 170ms) */}
      <g className="vela-scenic-layer-rise" style={delayStyle(170)}>
        <path
          d="M84 166 Q128 134 172 166 L172 174 L152 174 Q128 150 104 174 L84 174Z"
          fill="#e9decb"
          filter={`url(#${shadowId})`}
        />
        <path
          d="M84 166 Q128 134 172 166"
          fill="none"
          stroke="#b9ab94"
          strokeWidth="2"
        />
        <rect x="0" y="164" width="288" height="56" fill="#4f8b8e" />
      </g>

      {/* Layer 5: River shimmer ripples and gliding wooden sampan boat */}
      <g className="vela-scenic-layer-water">
        <line
          x1="26"
          y1="176"
          x2="72"
          y2="176"
          stroke="#c8ebe6"
          strokeWidth="1.5"
          strokeLinecap="round"
          opacity="0.65"
        />
        <line
          x1="158"
          y1="184"
          x2="220"
          y2="184"
          stroke="#f7d6a0"
          strokeWidth="1.6"
          strokeLinecap="round"
          opacity="0.7"
        />
        <line
          x1="88"
          y1="196"
          x2="144"
          y2="196"
          stroke="#c8ebe6"
          strokeWidth="1.4"
          strokeLinecap="round"
          opacity="0.5"
        />
      </g>

      <g className="vela-scenic-layer-cross">
        <g transform="translate(108, 166)">
          <path d="M0 12 Q18 20 40 12 L34 16 Q18 21 6 16Z" fill="#23373b" />
          <path d="M12 12 Q20 3 28 12Z" fill="#e5caa0" />
          <circle cx="32" cy="9" r="2.2" fill="#d94e34" />
        </g>
      </g>

      {/* Layer 6: Soaring cranes and drifting blossom petals */}
      <g className="vela-scenic-layer-birds">
        <path
          d="M114 78 Q120 72 126 78 Q132 72 138 78"
          fill="none"
          stroke="#243e42"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
        <path
          d="M140 66 Q144 62 148 66 Q152 62 156 66"
          fill="none"
          stroke="#243e42"
          strokeWidth="1.3"
          strokeLinecap="round"
        />
      </g>

      <g className="vela-scenic-layer-petals">
        <ellipse
          cx="48"
          cy="110"
          rx="3.2"
          ry="1.8"
          transform="rotate(-24 48 110)"
          fill="#f29188"
        />
        <ellipse
          cx="164"
          cy="98"
          rx="2.8"
          ry="1.6"
          transform="rotate(18 164 98)"
          fill="#f6a89e"
        />
        <ellipse
          cx="234"
          cy="126"
          rx="3"
          ry="1.7"
          transform="rotate(-14 234 126)"
          fill="#f29188"
        />
      </g>
    </svg>
  )
}

/**
 * Art Style A · Paper-Cut Woodblock Manhattan Golden Dusk (`en`).
 * Six crisp parallax layers with subtle drop-shadow depth: amber dusk sky & sun,
 * distant midtown silhouette, Empire State with warm lit windows & Brooklyn Bridge,
 * waterfront avenue & harbor, cruising yellow cabs, and soaring harbor gulls.
 */
function ManhattanScene({ uid }: ScenicSceneRenderProps) {
  const skyId = `${uid}-pc-en-sky`
  const shadowId = `${uid}-pc-en-shadow`
  return (
    <svg
      className="vela-scenic-svg"
      viewBox="0 0 288 220"
      preserveAspectRatio="xMidYMax slice"
      aria-hidden="true"
      data-scenic-scene="en"
    >
      <defs>
        <linearGradient id={skyId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#35476e" stopOpacity="0" />
          <stop offset="45%" stopColor="#f2b279" stopOpacity="0.52" />
          <stop offset="100%" stopColor="#e58668" stopOpacity="0.62" />
        </linearGradient>
        <filter id={shadowId} x="-10%" y="-10%" width="120%" height="130%">
          <feDropShadow
            dx="0"
            dy="-2"
            stdDeviation="2.5"
            floodColor="#141c2c"
            floodOpacity="0.22"
          />
        </filter>
      </defs>

      {/* Layer 1: Golden dusk sky wash, warm setting sun, and cloud */}
      <g className="vela-scenic-layer-float">
        <rect width="288" height="220" fill={`url(#${skyId})`} />
        <circle cx="212" cy="82" r="26" fill="#f7b754" opacity="0.88" />
        <path
          d="M22 64 C40 56 66 56 82 64 C94 60 108 62 114 67 C84 70 40 70 22 64Z"
          fill="#fff6e8"
          opacity="0.7"
        />
      </g>

      {/* Layer 2: Distant midtown skyline cut-out (rise 0ms) */}
      <g
        className="vela-scenic-layer-rise"
        style={delayStyle(0)}
        filter={`url(#${shadowId})`}
      >
        <path
          d="M0 164 V112 H24 V92 H46 V164 M56 164 V104 H80 V164 M134 164 V98 H162 V164 M174 164 V86 H198 V164 M236 164 V106 H266 V164 Z"
          fill="#5b6d8a"
        />
      </g>

      {/* Layer 3: Empire State, lit skyscraper windows, and Brooklyn Bridge (rise 90ms) */}
      <g
        className="vela-scenic-layer-rise"
        style={delayStyle(90)}
        filter={`url(#${shadowId})`}
      >
        <path
          d="M10 172 V124 H34 V172 M42 172 V102 H68 V172 M78 172 V88 H90 V72 H95 V54 H98 V72 H103 V88 H115 V172 M126 172 V110 H156 V172 M214 172 V94 H244 V172 Z"
          fill="#29364d"
        />
        <g fill="#f9d47e" opacity="0.88">
          <rect x="88" y="96" width="4" height="5" />
          <rect x="97" y="96" width="4" height="5" />
          <rect x="88" y="108" width="4" height="5" />
          <rect x="97" y="108" width="4" height="5" />
          <rect x="88" y="120" width="4" height="5" />
          <rect x="49" y="114" width="5" height="6" />
          <rect x="135" y="122" width="5" height="6" />
          <rect x="223" y="108" width="5" height="6" />
        </g>
        <path
          d="M150 170 Q198 118 246 170"
          fill="none"
          stroke="#c88d68"
          strokeWidth="2.4"
        />
        <path
          d="M166 154 V170 M182 142 V170 M198 136 V170 M214 142 V170 M230 154 V170"
          stroke="#c88d68"
          strokeWidth="1.1"
          opacity="0.85"
        />
        <rect x="193" y="126" width="10" height="44" rx="1.5" fill="#9e6d52" />
      </g>

      {/* Layer 4: Waterfront avenue and harbor water (rise 170ms) */}
      <g className="vela-scenic-layer-rise" style={delayStyle(170)}>
        <rect x="0" y="168" width="288" height="18" fill="#232c3d" />
        <line
          x1="0"
          y1="177"
          x2="288"
          y2="177"
          stroke="#f7cf6c"
          strokeWidth="1.2"
          strokeDasharray="10 10"
          opacity="0.55"
        />
        <rect x="0" y="186" width="288" height="34" fill="#3a597a" />
      </g>

      {/* Layer 5: Harbor shimmer and cruising NYC yellow cabs */}
      <g className="vela-scenic-layer-water">
        <line
          x1="34"
          y1="196"
          x2="96"
          y2="196"
          stroke="#f7cf86"
          strokeWidth="1.5"
          strokeLinecap="round"
          opacity="0.6"
        />
        <line
          x1="168"
          y1="204"
          x2="234"
          y2="204"
          stroke="#a6c8e8"
          strokeWidth="1.4"
          strokeLinecap="round"
          opacity="0.55"
        />
      </g>

      <g className="vela-scenic-layer-cross">
        <g transform="translate(72, 165)">
          <rect x="0" y="4" width="26" height="8" rx="2.5" fill="#f7c431" />
          <path d="M5 4 L9 0 H18 L22 4Z" fill="#ffd659" />
          <rect x="9" y="1.2" width="4" height="2.4" fill="#29364d" />
          <rect x="14" y="1.2" width="4" height="2.4" fill="#29364d" />
          <circle cx="6" cy="12" r="2.4" fill="#181c24" />
          <circle cx="20" cy="12" r="2.4" fill="#181c24" />
        </g>
      </g>

      <g className="vela-scenic-layer-cross-rev">
        <g transform="translate(184, 168)">
          <rect x="0" y="3" width="22" height="7" rx="2" fill="#f0b429" />
          <path d="M4 3 L7 0 H15 L18 3Z" fill="#f7cf54" />
          <circle cx="5" cy="10" r="2" fill="#181c24" />
          <circle cx="17" cy="10" r="2" fill="#181c24" />
        </g>
      </g>

      {/* Layer 6: Soaring harbor gulls */}
      <g className="vela-scenic-layer-birds">
        <path
          d="M48 84 Q53 79 58 84 Q63 79 68 84"
          fill="none"
          stroke="#29364d"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
        <path
          d="M74 74 Q78 70 82 74 Q86 70 90 74"
          fill="none"
          stroke="#29364d"
          strokeWidth="1.3"
          strokeLinecap="round"
        />
      </g>
    </svg>
  )
}

/** Extensible locale-keyed registry of animated Paper-Cut scenic backdrops. */
const SCENIC_SCENES: Readonly<
  Partial<Record<SupportedLocale, ScenicSceneDefinition>>
> = {
  'zh-Hans': {
    id: 'zh-Hans',
    render: (props) => <JiangnanScene {...props} />,
  },
  en: {
    id: 'en',
    render: (props) => <ManhattanScene {...props} />,
  },
}

export function getScenicScene(
  locale: SupportedLocale | null | undefined,
): ScenicSceneDefinition | undefined {
  if (!locale) return undefined
  return SCENIC_SCENES[locale]
}
