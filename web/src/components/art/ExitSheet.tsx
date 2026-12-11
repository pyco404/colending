"use client";

import { PixelAgent } from "./PixelAgent";
import { usePrefersReducedMotion } from "@/lib/motion";

/**
 * Sheet KR-01: the whole protocol as one drawing.
 * Top: the oracle, a wireframe price with a red line through it.
 * Middle: the rule, drafted in hatched slab type.
 * Bottom: the exit, an open door where collateral is priced at what it
 * would really sell for, with the agent standing guard.
 */

const COIN_PATH = "M 95 300 C 10 400, 30 560, 150 612 S 330 722, 386 652";
const CX = 175;
const CY = 200;
const R = 105;
const LATS = [-60, -40, -20, 0, 20, 40, 60];

function d(ms: number) {
  return { ["--d" as string]: `${ms}ms` };
}

function Coin({ label, begin, still }: { label: string; begin: string; still?: [number, number] }) {
  const inner = (
    <>
      <ellipse cx="2.5" cy="3" rx="13" ry="13" fill="#121212" />
      <circle r="13" fill="#f7c948" stroke="#121212" strokeWidth="2.5" />
      <text
        y="5"
        textAnchor="middle"
        className="font-sans"
        fontSize="13"
        fontWeight="800"
        fill="#121212"
      >
        {label}
      </text>
    </>
  );
  if (still) {
    return <g transform={`translate(${still[0]} ${still[1]})`}>{inner}</g>;
  }
  return (
    <g opacity="0">
      {inner}
      <animateMotion dur="9s" begin={begin} repeatCount="indefinite" path={COIN_PATH} />
      <animate
        attributeName="opacity"
        values="0;1;1;0"
        keyTimes="0;0.07;0.9;1"
        dur="9s"
        begin={begin}
        repeatCount="indefinite"
      />
    </g>
  );
}

export function ExitSheet({ className = "" }: { className?: string }) {
  const reduced = usePrefersReducedMotion();

  return (
    <svg
      viewBox="0 0 600 810"
      className={className}
      role="img"
      aria-label="Drafting sheet: an oracle price struck through in red, the rule value = min(oracle, exit), and coins travelling to an open exit door guarded by the Colending agent."
    >
      <defs>
        <pattern id="ks-grid-s" width="12" height="12" patternUnits="userSpaceOnUse">
          <path d="M12 0H0V12" fill="none" stroke="#fff" strokeOpacity="0.07" strokeWidth="1" />
        </pattern>
        <pattern id="ks-grid-l" width="60" height="60" patternUnits="userSpaceOnUse">
          <path d="M60 0H0V60" fill="none" stroke="#fff" strokeOpacity="0.16" strokeWidth="1" />
        </pattern>
        <pattern
          id="ks-hatch"
          width="5"
          height="5"
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(-45)"
        >
          <rect width="5" height="5" fill="#0c2152" />
          <line x1="0" y1="2.5" x2="5" y2="2.5" stroke="#fff" strokeWidth="2.2" />
        </pattern>
        <filter id="ks-grain" x="0" y="0" width="100%" height="100%">
          <feTurbulence type="fractalNoise" baseFrequency="1.1" numOctaves="2" seed="7" />
          <feColorMatrix values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 0.5 0" />
          <feComposite in2="SourceGraphic" operator="in" />
        </filter>
        <clipPath id="ks-door">
          <rect x="118" y="62" width="118" height="178" />
        </clipPath>
        <marker id="ks-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0 0L10 5L0 10z" fill="#fff" />
        </marker>
      </defs>

      {/* Sheet */}
      <rect width="600" height="810" fill="#0c2152" />
      <rect width="600" height="810" fill="url(#ks-grid-s)" />
      <rect width="600" height="810" fill="url(#ks-grid-l)" />
      <rect x="12" y="12" width="576" height="786" fill="none" stroke="#fff" strokeOpacity="0.55" />
      <g stroke="#fff" strokeOpacity="0.55">
        <line x1="12" y1="12" x2="34" y2="34" />
        <line x1="588" y1="12" x2="566" y2="34" />
        <line x1="12" y1="798" x2="34" y2="776" />
        <line x1="588" y1="798" x2="566" y2="776" />
      </g>

      {/* Title and specifications */}
      <g className="fade-in font-mono" fill="#fff" style={d(200)}>
        <text x="42" y="54" fontSize="11" letterSpacing="1.6">
          SHEET KR-01
        </text>
        <text x="42" y="70" fontSize="9" letterSpacing="1.4" fillOpacity="0.7">
          FIG. 01 / ORACLE PRICE
        </text>
        <g fontSize="10.5" letterSpacing="0.9">
          <text x="372" y="54">SPECIFICATIONS:</text>
          <line x1="372" y1="59" x2="482" y2="59" stroke="#fff" strokeWidth="1" />
          <text x="372" y="80">VALUE  : MIN(ORACLE, EXIT)</text>
          <text x="372" y="97">ROUTE  : SAUCERSWAP V2 + V3</text>
          <text x="372" y="114">LIMITS : FIXED, AGENT INSIDE</text>
          <text x="372" y="131">LOG    : HCS, BEFORE ACTION</text>
        </g>
      </g>

      {/* FIG. 01: the oracle, a price that can be wrong */}
      <g fill="none" stroke="#fff" strokeWidth="1.5">
        <circle cx={CX} cy={CY} r={R} pathLength={1} className="draw" style={d(300)} />
        <line x1={CX} y1={CY - R} x2={CX} y2={CY + R} pathLength={1} className="draw" style={d(450)} />
        {[36, 72].map((rx, i) => (
          <ellipse key={rx} cx={CX} cy={CY} rx={rx} ry={R} pathLength={1} className="draw" style={d(500 + i * 120)} />
        ))}
        {LATS.map((lat, i) => {
          const rad = (lat * Math.PI) / 180;
          const rx = R * Math.cos(rad);
          return (
            <ellipse
              key={lat}
              cx={CX}
              cy={CY + R * Math.sin(rad)}
              rx={rx}
              ry={rx * 0.2}
              pathLength={1}
              className="draw"
              style={d(650 + i * 70)}
            />
          );
        })}
      </g>
      <g fill="none" stroke="#e5332f" className="fade-in" style={d(900)}>
        <circle cx={CX} cy={CY} r={R + 20} strokeWidth="2" strokeDasharray="26 10" className="spin-slow" />
        <circle cx={CX} cy={CY} r={R + 33} strokeWidth="1" strokeDasharray="2 5" className="spin-back" />
        <path
          d={`M ${CX} ${CY - R - 20} A ${R + 20} ${R + 20} 0 0 1 ${CX + R + 18} ${CY + 22}`}
          strokeWidth="7"
        />
      </g>
      {/* the red line through the price */}
      <g className="svg-box strike" style={{ ...d(1300), transformOrigin: "left center" }}>
        <rect x="28" y={CY - 3} width="318" height="6" fill="#e5332f" />
        <rect x="28" y={CY + 7} width="318" height="1.5" fill="#e5332f" />
      </g>
      <g className="fade-in font-mono" fill="#fff" fontSize="9" letterSpacing="1.2" style={d(1500)}>
        <text x="354" y={CY - 6}>ORACLE PRICE</text>
        <text x="354" y={CY + 17} fill="#ff6b66">
          UNVERIFIED
        </text>
        <polyline points="262,146 300,160 334,160" fill="none" stroke="#fff" strokeWidth="1" />
        <text x="340" y="163">PRICE FEED</text>
      </g>

      {/* The rule, drafted like a title block */}
      <g className="fade-in" style={d(1100)}>
        <g stroke="#fff" strokeOpacity="0.75" strokeWidth="1">
          <line x1="20" y1="368" x2="580" y2="368" />
          <line x1="20" y1="426" x2="580" y2="426" />
          <line x1="52" y1="358" x2="52" y2="436" />
          <line x1="548" y1="358" x2="548" y2="436" />
        </g>
        <text x="132" y="361" className="font-mono" fontSize="9.5" letterSpacing="1.4" fill="#fff">
          COLLATERAL VALUE =
        </text>
        <text
          x="300"
          y="414"
          textAnchor="middle"
          className="font-slab"
          fontSize="40"
          textLength="468"
          lengthAdjust="spacingAndGlyphs"
          fill="url(#ks-hatch)"
          stroke="#fff"
          strokeWidth="1.3"
        >
          MIN(ORACLE, EXIT)
        </text>
      </g>

      {/* FIG. 02: the exit, a cut-out panel pasted on the sheet */}
      <g transform="translate(205 455) rotate(-1.5)">
      <g className="fade-up" style={d(500)}>
        <rect x="5" y="7" width="355" height="305" fill="#06122e" opacity="0.55" />
        <rect width="355" height="305" fill="#4f8f82" stroke="#fff" strokeWidth="6" />
        <rect width="355" height="305" fill="#1d3d36" filter="url(#ks-grain)" opacity="0.5" />

        {/* exit sign */}
        <g className="fade-in" style={d(1500)}>
          <rect x="146" y="28" width="62" height="22" fill="#2c6557" stroke="#fff" strokeWidth="1.5" />
          <text x="154" y="43.5" className="font-sans" fontSize="11" fontWeight="800" letterSpacing="1.5" fill="#fff">
            EXIT
          </text>
          <path d="M190 39h10m-4-4l4 4-4 4" fill="none" stroke="#fff" strokeWidth="1.6" />
        </g>

        {/* the open door */}
        <g className="door-open" style={d(800)}>
          <rect x="118" y="62" width="118" height="178" fill="#cfeaf0" />
          <g clipPath="url(#ks-door)" fill="#fff">
            <rect x="118" y="150" width="118" height="2" opacity="0.9" />
            <g className="float">
              <circle cx="132" cy="112" r="13" />
              <circle cx="150" cy="104" r="17" />
              <circle cx="170" cy="113" r="12" />
              <rect x="120" y="112" width="62" height="13" />
            </g>
          </g>
        </g>
        <polygon
          points="118,240 236,240 332,292 178,292"
          fill="#f4f8f6"
          className="fade-in"
          style={d(1600)}
        />

        {/* the Keeper, checking each quote on the way out */}
        <g className="fade-in" style={d(1900)}>
          <ellipse cx="282" cy="262" rx="34" ry="5" fill="#1d3d36" opacity="0.45" />
          <PixelAgent lens mood="ok" x={240} y={184} width={98} height={77} animate={!reduced} />
        </g>

        <g className="fade-in font-mono" fill="#fff" fontSize="9" letterSpacing="1.2" style={d(2000)}>
          <polyline points="236,96 258,82 340,82" fill="none" stroke="#fff" strokeWidth="1" />
          <text x="262" y="76">EXIT QUOTE</text>
          <text x="14" y="292" fillOpacity="0.9">
            FIG. 02 / THE EXIT
          </text>
        </g>
      </g>
      </g>

      {/* Collateral travelling from the oracle to the exit */}
      <path
        d={COIN_PATH}
        fill="none"
        stroke="#fff"
        strokeWidth="1.5"
        pathLength={1}
        className="draw"
        style={{ ...d(1400), animationDuration: "1800ms" }}
      />
      {reduced ? (
        <>
          <Coin label="H" begin="0s" still={[40, 430]} />
          <Coin label="X" begin="0s" still={[150, 612]} />
          <Coin label="S" begin="0s" still={[300, 688]} />
        </>
      ) : (
        <>
          <Coin label="H" begin="2s" />
          <Coin label="X" begin="5s" />
          <Coin label="S" begin="8s" />
        </>
      )}

      {/* the Keeper's note */}
      <g className="fade-up" style={d(2200)}>
        <rect x="100" y="444" width="168" height="62" fill="#121212" transform="translate(5 5)" />
        <rect x="100" y="444" width="168" height="62" fill="#efeee8" stroke="#121212" strokeWidth="3" />
        <rect x="100" y="444" width="168" height="16" fill="#121212" />
        <rect x="107" y="449" width="6" height="6" fill="#e5332f" />
        <rect x="117" y="449" width="6" height="6" fill="#f7c948" />
        <rect x="127" y="449" width="6" height="6" fill="#5bc46b" />
        <text className="font-pixel" fontSize="12" fill="#121212">
          <tspan x="110" y="480">QUOTE THE EXIT,</tspan>
          <tspan x="110" y="496">THEN LEND.</tspan>
        </text>
      </g>

      {/* Dimensions */}
      <g className="fade-in font-mono" fill="#fff" fontSize="9.5" letterSpacing="1.3" style={d(1800)}>
        <line x1="571" y1="522" x2="571" y2="692" stroke="#fff" strokeWidth="1" markerStart="url(#ks-arrow)" markerEnd="url(#ks-arrow)" />
        <text transform="translate(584 607) rotate(-90)" textAnchor="middle">
          EXIT DEPTH
        </text>
        <line x1="208" y1="780" x2="558" y2="780" stroke="#fff" strokeWidth="1" markerStart="url(#ks-arrow)" markerEnd="url(#ks-arrow)" />
        <text x="383" y="795" textAnchor="middle">
          LIVE SAUCERSWAP LIQUIDITY
        </text>
        {["QUOTE THE EXIT", "LOG TO HEDERA", "THEN LEND"].map((t, i) => (
          <g key={t} transform={`translate(30 ${694 + i * 22})`}>
            <rect width="11" height="11" fill="none" stroke="#fff" strokeWidth="1.2" />
            <path d="M2 5.5l3 3 6-8" fill="none" stroke="#fff" strokeWidth="1.6" />
            <text x="20" y="9.5">{t}</text>
          </g>
        ))}
      </g>
    </svg>
  );
}
