import type { CSSProperties, ReactNode } from 'react'
import type { SupportedLocale } from '../../shared/i18n/index.ts'

interface ScenicSceneRenderProps {
  /** Unique prefix for SVG defs IDs to avoid collisions across mounted instances. */
  uid: string
  variant: 'popover' | 'card'
}

interface ScenicSceneDefinition {
  readonly id: SupportedLocale
  readonly render: (props: ScenicSceneRenderProps) => ReactNode
}

function delayStyle(ms: number): CSSProperties {
  return { '--vela-scenic-delay': `${ms}ms` } as CSSProperties
}

/**
 * Jiangnan Water Town (Mist & Vermilion Pavilion) — 100% original 6-layer editorial SVG artwork.
 * Composed so architectural landmarks and gliding boat sit cleanly in the mid-lower band while
 * top and bottom edges feather softly for crisp WCAG text contrast in both Light and Dark themes.
 */
function JiangnanScene({ uid, variant }: ScenicSceneRenderProps) {
  const preserveAspectRatio =
    variant === 'card' ? 'xMaxYMax slice' : 'xMidYMax slice'
  return (
    <svg
      className="vela-scenic-svg"
      viewBox="0 0 280 200"
      preserveAspectRatio={preserveAspectRatio}
      aria-hidden="true"
      data-scenic-scene="zh-Hans"
    >
      <defs>
        <linearGradient id={`${uid}-jn-sky`} x1="0" y1="0" x2="0.15" y2="1">
          <stop offset="0%" stopColor="#d7ebe4" stopOpacity="0.14" />
          <stop offset="34%" stopColor="#f5cfa0" stopOpacity="0.46" />
          <stop offset="68%" stopColor="#f3b685" stopOpacity="0.54" />
          <stop offset="100%" stopColor="#a7d2cc" stopOpacity="0.22" />
        </linearGradient>
        <radialGradient id={`${uid}-jn-sun`} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0%" stopColor="#f6885b" stopOpacity="0.92" />
          <stop offset="52%" stopColor="#f4b27a" stopOpacity="0.6" />
          <stop offset="100%" stopColor="#f4b27a" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`${uid}-jn-mt-far`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#56858d" stopOpacity="0.72" />
          <stop offset="100%" stopColor="#94beb8" stopOpacity="0.28" />
        </linearGradient>
        <linearGradient id={`${uid}-jn-mt-mid`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#35646e" stopOpacity="0.82" />
          <stop offset="100%" stopColor="#659798" stopOpacity="0.44" />
        </linearGradient>
        <linearGradient id={`${uid}-jn-water`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#64aaa6" stopOpacity="0.82" />
          <stop offset="52%" stopColor="#468b90" stopOpacity="0.78" />
          <stop offset="84%" stopColor="#77b2b0" stopOpacity="0.46" />
          <stop offset="100%" stopColor="#9ecac6" stopOpacity="0.14" />
        </linearGradient>
      </defs>

      {/* Layer 1: Warm amber/jade sky wash, setting sun halo, and drifting clouds */}
      <g className="vela-scenic-layer-float">
        <rect width="280" height="200" fill={`url(#${uid}-jn-sky)`} />
        <circle cx="68" cy="68" r="32" fill={`url(#${uid}-jn-sun)`} />
        <circle cx="68" cy="68" r="13" fill="#e96f4e" opacity="0.88" />
        <path
          d="M16 58 C28 52, 46 52, 58 57 C66 54, 78 55, 84 60 C68 62, 30 62, 16 58 Z"
          fill="#fff5e6"
          opacity="0.62"
        />
        <path
          d="M162 48 C178 40, 204 41, 218 48 C230 44, 248 47, 256 53 C232 55, 180 55, 162 48 Z"
          fill="#fff4e3"
          opacity="0.54"
        />
      </g>

      {/* Layer 2: Distant indigo-teal misty mountains (rise 0ms) */}
      <g className="vela-scenic-layer-rise" style={delayStyle(0)}>
        <path
          d="M-12 138 Q36 86 86 106 T178 84 T292 114 L292 148 L-12 148 Z"
          fill={`url(#${uid}-jn-mt-far)`}
        />
        <path
          d="M-8 144 Q58 98 118 116 T224 98 T292 124 L292 152 L-8 152 Z"
          fill={`url(#${uid}-jn-mt-mid)`}
        />
      </g>

      {/* Layer 3: Vermilion pavilion, Huizhou whitewashed gables, and arched stone bridge (rise 60ms) */}
      <g className="vela-scenic-layer-rise" style={delayStyle(60)}>
        {/* Left canal-side whitewashed Huizhou houses with stepped horse-head walls */}
        <path
          d="M16 142 V122 H24 V116 H38 V122 H46 V142 Z"
          fill="#f6efe2"
          opacity="0.94"
        />
        <path d="M14 122 L24 116 L38 116 L48 122 Z" fill="#2c3e45" />
        <rect
          x="27"
          y="126"
          width="5"
          height="6"
          rx="1"
          fill="#f6bd58"
          opacity="0.92"
        />
        <rect
          x="36"
          y="128"
          width="4"
          height="5"
          rx="0.8"
          fill="#f6bd58"
          opacity="0.86"
        />

        {/* Right rocky promontory and double-eave vermilion pavilion */}
        <path
          d="M174 144 Q198 126 232 130 Q262 134 286 142 L286 152 L174 152 Z"
          fill="#375d63"
        />
        {/* Pavilion columns and glowing lantern */}
        <rect x="206" y="110" width="3" height="22" fill="#8b3426" />
        <rect x="229" y="110" width="3" height="22" fill="#8b3426" />
        <rect
          x="212"
          y="116"
          width="14"
          height="14"
          fill="#f6b963"
          opacity="0.62"
        />
        <circle cx="219" cy="117" r="2.2" fill="#ffd97d" />
        {/* Lower curved eave */}
        <path
          d="M192 112 Q208 107 219 100 Q230 107 246 112 Q232 114 219 113 Q206 114 192 112 Z"
          fill="#c94a38"
        />
        {/* Upper curved eave & finial */}
        <path
          d="M200 100 Q212 96 219 89 Q226 96 238 100 Q228 102 219 101 Q210 102 200 100 Z"
          fill="#dc5d47"
        />
        <path
          d="M219 84 L219 90"
          stroke="#e8a156"
          strokeWidth="1.6"
          strokeLinecap="round"
        />

        {/* Graceful arched stone bridge spanning center canal */}
        <path
          d="M84 144 Q132 112 180 144 L180 149 L164 149 A32 23 0 0 0 100 149 L84 149 Z"
          fill="#e6dccd"
        />
        <path
          d="M98 149 A34 24 0 0 1 166 149"
          fill="none"
          stroke="#998b79"
          strokeWidth="2.2"
        />
        <path
          d="M86 140 Q132 110 178 140"
          fill="none"
          stroke="#f8f1e6"
          strokeWidth="1.4"
          opacity="0.9"
        />
      </g>

      {/* Layer 4: Shimmering river water & warm reflections */}
      <g>
        <rect
          x="0"
          y="142"
          width="280"
          height="58"
          fill={`url(#${uid}-jn-water)`}
        />
        <g className="vela-scenic-layer-water">
          <ellipse
            cx="68"
            cy="154"
            rx="24"
            ry="2.5"
            fill="#f7be7c"
            opacity="0.6"
          />
          <ellipse
            cx="219"
            cy="157"
            rx="22"
            ry="2.4"
            fill="#e36d53"
            opacity="0.5"
          />
          <line
            x1="28"
            y1="162"
            x2="86"
            y2="162"
            stroke="#d4f2ec"
            strokeWidth="1.3"
            strokeLinecap="round"
            opacity="0.48"
          />
          <line
            x1="126"
            y1="170"
            x2="204"
            y2="170"
            stroke="#f7d6a0"
            strokeWidth="1.2"
            strokeLinecap="round"
            opacity="0.44"
          />
          <line
            x1="168"
            y1="177"
            x2="246"
            y2="177"
            stroke="#cdece6"
            strokeWidth="1.1"
            strokeLinecap="round"
            opacity="0.34"
          />
        </g>
      </g>

      {/* Layer 5: Wooden black-awning sampan boat gliding smoothly across */}
      <g className="vela-scenic-layer-cross">
        <path
          d="M110 161 Q128 168 152 160 L147 165 Q129 170 114 165 Z"
          fill="#945434"
        />
        <path d="M120 161 C122 153, 138 153, 141 161 Z" fill="#2f2927" />
        <circle cx="147" cy="159" r="1.9" fill="#ffd46a" />
        <line
          x1="96"
          y1="166"
          x2="112"
          y2="166"
          stroke="#e2f7f2"
          strokeWidth="1.2"
          strokeLinecap="round"
          opacity="0.7"
        />
      </g>

      {/* Layer 6: Foreground ink-green willow, soaring cranes, and drifting blossom petals */}
      <g className="vela-scenic-layer-rise" style={delayStyle(120)}>
        <path
          d="M-6 78 Q20 90 34 122"
          fill="none"
          stroke="#275645"
          strokeWidth="2.4"
          strokeLinecap="round"
        />
        <path
          d="M6 88 Q12 114 8 142 M18 96 Q24 122 20 150 M28 106 Q34 128 32 152"
          fill="none"
          stroke="#3b7b61"
          strokeWidth="1.5"
          strokeLinecap="round"
          opacity="0.88"
        />
        <path
          d="M-4 176 Q18 168 42 182 L-4 184 Z"
          fill="#265949"
          opacity="0.62"
        />
        <path
          d="M244 184 Q264 170 286 176 L286 184 Z"
          fill="#285d4e"
          opacity="0.58"
        />
      </g>

      <g className="vela-scenic-layer-birds">
        <path
          d="M112 66 Q117 61 122 65 Q127 61 132 66"
          fill="none"
          stroke="#234248"
          strokeWidth="1.35"
          strokeLinecap="round"
        />
        <path
          d="M138 56 Q142 52 146 55 Q150 52 154 56"
          fill="none"
          stroke="#234248"
          strokeWidth="1.15"
          strokeLinecap="round"
          opacity="0.82"
        />
      </g>

      <g className="vela-scenic-layer-petals">
        <ellipse
          cx="46"
          cy="104"
          rx="2.6"
          ry="1.4"
          transform="rotate(-24 46 104)"
          fill="#f29aa3"
        />
        <ellipse
          cx="82"
          cy="118"
          rx="2.3"
          ry="1.2"
          transform="rotate(18 82 118)"
          fill="#f7b7bd"
        />
        <ellipse
          cx="196"
          cy="86"
          rx="2.4"
          ry="1.3"
          transform="rotate(-15 196 86)"
          fill="#f29aa3"
        />
        <ellipse
          cx="238"
          cy="110"
          rx="2"
          ry="1.1"
          transform="rotate(28 238 110)"
          fill="#f7b7bd"
        />
      </g>
    </svg>
  )
}

/**
 * Manhattan Golden Dusk (Harbor Skyline & Suspension Bridge) — 100% original 6-layer editorial SVG artwork.
 * Skyline, bridge, harbor, and cruising NYC yellow cabs compose cleanly in the mid-lower showcase band
 * while the bottom edge softens into a twilight wash so footer links stay effortlessly legible.
 */
function ManhattanScene({ uid, variant }: ScenicSceneRenderProps) {
  const preserveAspectRatio =
    variant === 'card' ? 'xMaxYMax slice' : 'xMidYMax slice'
  return (
    <svg
      className="vela-scenic-svg"
      viewBox="0 0 280 200"
      preserveAspectRatio={preserveAspectRatio}
      aria-hidden="true"
      data-scenic-scene="en"
    >
      <defs>
        <linearGradient id={`${uid}-ny-sky`} x1="0" y1="0" x2="0.1" y2="1">
          <stop offset="0%" stopColor="#7290bc" stopOpacity="0.18" />
          <stop offset="32%" stopColor="#e8a17d" stopOpacity="0.44" />
          <stop offset="64%" stopColor="#f6c585" stopOpacity="0.58" />
          <stop offset="100%" stopColor="#d9c6b4" stopOpacity="0.18" />
        </linearGradient>
        <radialGradient id={`${uid}-ny-sun`} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0%" stopColor="#ffd788" stopOpacity="0.94" />
          <stop offset="50%" stopColor="#f29e6e" stopOpacity="0.56" />
          <stop offset="100%" stopColor="#f29e6e" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`${uid}-ny-water`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#4f78a0" stopOpacity="0.82" />
          <stop offset="65%" stopColor="#355a82" stopOpacity="0.86" />
          <stop offset="100%" stopColor="#4c6e91" stopOpacity="0.78" />
        </linearGradient>
        <linearGradient id={`${uid}-ny-road`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#394459" stopOpacity="0.86" />
          <stop offset="62%" stopColor="#4a556a" stopOpacity="0.58" />
          <stop offset="100%" stopColor="#8e97a8" stopOpacity="0.12" />
        </linearGradient>
      </defs>

      {/* Layer 1: Golden dusk sky glow & drifting sunset clouds */}
      <g className="vela-scenic-layer-float">
        <rect width="280" height="200" fill={`url(#${uid}-ny-sky)`} />
        <circle
          cx="212"
          cy="86"
          r="32"
          fill={`url(#${uid}-ny-sun)`}
          opacity="0.72"
        />
        <circle cx="212" cy="86" r="11" fill="#f7cf86" opacity="0.76" />
        <path
          d="M24 52 C42 45, 70 46, 86 52 C96 49, 112 51, 118 56 C92 58, 42 58, 24 52 Z"
          fill="#ffebd2"
          opacity="0.56"
        />
        <path
          d="M158 44 C172 38, 194 39, 208 45 C192 48, 170 48, 158 44 Z"
          fill="#ffe6c4"
          opacity="0.5"
        />
      </g>

      {/* Layer 2: Distant midtown skyline silhouettes (rise 0ms) */}
      <g className="vela-scenic-layer-rise" style={delayStyle(0)}>
        <path
          d="M0 138 V104 H18 V92 H34 V108 H48 V84 H64 V102 H82 V78 H100 V98 H118 V88 H136 V106 H156 V98 H172 V138 Z"
          fill="#5c7499"
          opacity="0.7"
        />
        <path
          d="M104 138 V94 H122 V82 H138 V102 H158 V110 H178 V138 Z"
          fill="#475d82"
          opacity="0.76"
        />
      </g>

      {/* Layer 3: Art-Deco spire & suspension bridge with gothic towers (rise 60ms) */}
      <g className="vela-scenic-layer-rise" style={delayStyle(60)}>
        {/* Left foreground waterfront buildings */}
        <rect x="8" y="98" width="22" height="42" fill="#324666" />
        <rect
          x="12"
          y="112"
          width="4"
          height="3"
          fill="#ffe29a"
          opacity="0.58"
        />
        <rect
          x="20"
          y="118"
          width="4"
          height="3"
          fill="#ffe29a"
          opacity="0.55"
        />
        <rect
          x="12"
          y="126"
          width="4"
          height="3"
          fill="#ffe29a"
          opacity="0.52"
        />

        {/* Sculpted Art-Deco stepped skyscraper spire */}
        <path
          d="M44 140 V90 H50 V78 H56 V66 H60 V52 L62 42 L64 52 V66 H68 V78 H74 V90 H80 V140 Z"
          fill="#2b3f60"
        />
        <path
          d="M64 52 V66 H68 V78 H74 V90 H80 V140"
          fill="none"
          stroke="#f5b47c"
          strokeWidth="1.2"
          opacity="0.64"
        />
        <rect
          x="52"
          y="112"
          width="3"
          height="4"
          fill="#ffe39c"
          opacity="0.58"
        />
        <rect
          x="60"
          y="84"
          width="4"
          height="4"
          fill="#ffe39c"
          opacity="0.52"
        />
        <rect
          x="67"
          y="116"
          width="3"
          height="4"
          fill="#ffe39c"
          opacity="0.55"
        />
        <rect
          x="56"
          y="124"
          width="3"
          height="4"
          fill="#ffe39c"
          opacity="0.52"
        />

        {/* Neighboring bronze-glass tower */}
        <rect x="88" y="88" width="24" height="52" fill="#374e70" />
        <rect
          x="93"
          y="96"
          width="14"
          height="2"
          fill="#f8cf8e"
          opacity="0.65"
        />
        <rect
          x="93"
          y="104"
          width="14"
          height="2"
          fill="#f8cf8e"
          opacity="0.55"
        />
        <rect
          x="93"
          y="112"
          width="14"
          height="2"
          fill="#f8cf8e"
          opacity="0.5"
        />

        {/* Suspension bridge spanning right harbor */}
        <rect x="148" y="90" width="12" height="50" rx="1" fill="#947c6b" />
        <rect x="232" y="94" width="12" height="46" rx="1" fill="#947c6b" />
        <path d="M151 110 V100 Q154 96 157 100 V110 Z" fill="#f2bc85" />
        <path d="M235 112 V103 Q238 99 241 103 V112 Z" fill="#f2bc85" />
        <path
          d="M112 130 Q132 118 154 92 Q196 128 238 96 Q258 118 282 128"
          fill="none"
          stroke="#df9866"
          strokeWidth="1.8"
        />
        <path
          d="M168 109 V130 M182 116 V130 M196 119 V130 M210 116 V130 M224 109 V130"
          stroke="#e5b084"
          strokeWidth="0.9"
          opacity="0.74"
        />
        <rect x="112" y="129" width="170" height="3.5" fill="#414e64" />
      </g>

      {/* Layer 4: Shimmering harbor water & golden sunset reflections */}
      <g>
        <rect
          x="0"
          y="138"
          width="280"
          height="23"
          fill={`url(#${uid}-ny-water)`}
        />
        <g className="vela-scenic-layer-water">
          <ellipse
            cx="206"
            cy="146"
            rx="28"
            ry="2.4"
            fill="#f7c580"
            opacity="0.64"
          />
          <ellipse
            cx="62"
            cy="150"
            rx="18"
            ry="1.8"
            fill="#e5976d"
            opacity="0.48"
          />
          <line
            x1="126"
            y1="155"
            x2="232"
            y2="155"
            stroke="#f9d89c"
            strokeWidth="1.2"
            strokeLinecap="round"
            opacity="0.45"
          />
        </g>
      </g>

      {/* Layer 5: Foreground waterfront avenue & cruising yellow cabs (rise 120ms + cross) */}
      <g className="vela-scenic-layer-rise" style={delayStyle(120)}>
        <rect x="0" y="160" width="280" height="3.5" fill="#9a8370" />
        <rect
          x="0"
          y="163.5"
          width="280"
          height="36.5"
          fill={`url(#${uid}-ny-road)`}
        />
        <line
          x1="8"
          y1="173"
          x2="272"
          y2="173"
          stroke="#f5cb69"
          strokeWidth="1.1"
          strokeDasharray="10 9"
          opacity="0.6"
        />
        <circle cx="38" cy="158" r="1.9" fill="#ffe194" opacity="0.82" />
        <circle cx="132" cy="158" r="1.9" fill="#ffe194" opacity="0.82" />
        <circle cx="228" cy="158" r="1.9" fill="#ffe194" opacity="0.82" />
      </g>

      {/* Iconic NYC yellow cab cruising right along the avenue */}
      <g className="vela-scenic-layer-cross">
        <rect x="78" y="165" width="22" height="6.8" rx="2" fill="#f7c52b" />
        <path d="M82 165 L85 161.2 H93 L96 165 Z" fill="#f7c52b" />
        <rect x="86" y="162.2" width="6" height="2.4" rx="0.6" fill="#233044" />
        <circle cx="83" cy="172" r="1.9" fill="#171b24" />
        <circle cx="95" cy="172" r="1.9" fill="#171b24" />
        <circle cx="100" cy="168" r="1.4" fill="#fff6d6" />
        <circle cx="78" cy="168" r="1.1" fill="#e84a3c" />
      </g>

      {/* Second yellow cab cruising left in opposing lane */}
      <g className="vela-scenic-layer-cross-rev">
        <rect x="184" y="169" width="19" height="6" rx="1.8" fill="#f2b824" />
        <path d="M188 169 L190 165.6 H197 L199 169 Z" fill="#f2b824" />
        <rect
          x="191"
          y="166.5"
          width="5"
          height="2.2"
          rx="0.5"
          fill="#233044"
        />
        <circle cx="188" cy="175" r="1.7" fill="#171b24" />
        <circle cx="199" cy="175" r="1.7" fill="#171b24" />
        <circle cx="184" cy="172" r="1.3" fill="#fff6d6" />
      </g>

      {/* Layer 6: Soaring harbor gulls */}
      <g className="vela-scenic-layer-birds">
        <path
          d="M126 62 Q131 57 136 61 Q141 57 146 62"
          fill="none"
          stroke="#fff4e4"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
        <path
          d="M150 53 Q154 49 158 52 Q162 49 166 53"
          fill="none"
          stroke="#fff4e4"
          strokeWidth="1.2"
          strokeLinecap="round"
          opacity="0.88"
        />
        <path
          d="M170 68 Q173 65 176 67 Q179 65 182 68"
          fill="none"
          stroke="#ffe5c2"
          strokeWidth="1.1"
          strokeLinecap="round"
          opacity="0.8"
        />
      </g>
    </svg>
  )
}

/** Extensible locale-keyed registry of animated scenic backdrops. */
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
