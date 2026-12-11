import type { ReactNode } from "react";

/**
 * The Keeper: Colending's agent drawn as a pixel sprite. It stands at the exit
 * and speaks in pixel windows wherever the agent has something to say.
 */

export type AgentMood = "idle" | "ok" | "warn" | "stop";

const BODY = [
  "......KK......",
  "......KK......",
  "...KKKKKKKK...",
  "..KWWWWWWWWK..",
  "..KWWWWWWWWK..",
  "..KWEEWWEEWK..",
  "..KWEEWWEEWK..",
  "..KWWWWWWWWK..",
  "..KWVVVVVVWK..",
  "..KKKKKKKKKK..",
  ".KKWWWWWWWWKK.",
  "KYKWWWWWWWWKYK",
  ".KKWWWWWWWWKK.",
  "...KKK..KKK...",
  "...KKK..KKK...",
];

const LENS = [
  [15, 5, "K"], [16, 5, "K"], [17, 5, "K"],
  [14, 6, "K"], [15, 6, "G"], [16, 6, "G"], [17, 6, "G"], [18, 6, "K"],
  [14, 7, "K"], [15, 7, "G"], [16, 7, "L"], [17, 7, "G"], [18, 7, "K"],
  [14, 8, "K"], [15, 8, "G"], [16, 8, "G"], [17, 8, "G"], [18, 8, "K"],
  [15, 9, "K"], [16, 9, "K"], [17, 9, "K"],
  [14, 10, "K"],
] as const;

const MOOD_COLOR: Record<AgentMood, string> = {
  idle: "#c4161c",
  ok: "#5bc46b",
  warn: "#f7c948",
  stop: "#c4161c",
};

export function PixelAgent({
  mood = "idle",
  lens = false,
  animate = true,
  className,
  title = "Colending agent",
  x,
  y,
  width,
  height,
}: {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  mood?: AgentMood;
  lens?: boolean;
  animate?: boolean;
  className?: string;
  title?: string;
}) {
  const fill: Record<string, string> = {
    K: "#121212",
    W: "#efeee8",
    V: MOOD_COLOR[mood],
    Y: "#f7c948",
    G: "#dcf0f2",
    L: "#ffffff",
  };
  const body: ReactNode[] = [];
  const eyes: ReactNode[] = [];
  BODY.forEach((row, y) => {
    row.split("").forEach((c, x) => {
      if (c === ".") return;
      if (c === "E") {
        eyes.push(<rect key={`${x}-${y}`} x={x} y={y} width="1.02" height="1.02" fill="#121212" />);
      } else {
        body.push(<rect key={`${x}-${y}`} x={x} y={y} width="1.02" height="1.02" fill={fill[c]} />);
      }
    });
  });

  return (
    <svg
      viewBox={lens ? "0 0 19 15" : "0 0 14 15"}
      className={className}
      x={x}
      y={y}
      width={width}
      height={height}
      shapeRendering="crispEdges"
      role="img"
      aria-label={title}
    >
      <g className={animate ? "bob" : undefined}>
        {body}
        <g className={animate ? "blink" : undefined}>{eyes}</g>
        {lens &&
          LENS.map(([x, y, c]) => (
            <rect key={`l-${x}-${y}`} x={x} y={y} width="1.02" height="1.02" fill={fill[c]} />
          ))}
      </g>
    </svg>
  );
}

/** A pixel window: the frame the agent speaks through. */
export function PixelWindow({
  title,
  mood = "idle",
  children,
  className = "",
}: {
  title: string;
  mood?: AgentMood;
  children: ReactNode;
  className?: string;
}) {
  const bar =
    mood === "ok"
      ? "bg-borrow text-ink"
      : mood === "warn"
        ? "bg-coin text-ink"
        : mood === "stop"
          ? "bg-signal text-paper"
          : "bg-ink text-paper";
  return (
    <div className={`border-[3px] border-ink bg-[#efeee8] text-ink shadow-hard ${className}`}>
      <div className={`flex items-center gap-1.5 border-b-[3px] border-ink px-2 py-1.5 ${bar}`}>
        <span className="h-2 w-2 bg-current opacity-90" />
        <span className="h-2 w-2 bg-current opacity-60" />
        <span className="h-2 w-2 bg-current opacity-30" />
        <span className="ml-1.5 truncate font-pixel text-[10px] uppercase leading-none">
          {title}
        </span>
      </div>
      <div className="px-3 py-2.5 font-pixel text-[13px] uppercase leading-[1.35] sm:text-sm">
        {children}
      </div>
    </div>
  );
}
