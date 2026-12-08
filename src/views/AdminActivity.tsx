/**
 * Admin dashboard hourly charts: the "User activity" panel (active accounts, music listeners and signups) and the
 * "Plays" panel (plays, with listeners for context), each as a week of hourly columns or a day-of-week × hour
 * heatmap. Hours are in the server's clock (US Eastern), labelled by weekday and time of day, with one tooltip
 * (hover or arrow keys) listing every series for the hour.
 */
import { Fragment, type KeyboardEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { HolyDynamic, HolyRich } from "../components/common/HolyRich";
import { HolyText } from "../components/common/HolyText";
import { SlidingPillGroup } from "../components/common/SlidingPillGroup";
import type { ActivityHour } from "../libs/artistPanel";
import { formatCount } from "../libs/music-service";

type Series = "active" | "listeners" | "signups" | "plays";
type View = "week" | "pattern";
type Cell = { row: number; col: number };
type SeriesDef = { key: Series; label: string; dark: string; light: string };

// Validated categorical slots (dataviz palette), stepped for each surface. Each panel lists the series its
// tooltip shows; the first one is the one it draws by default.
const USER_SERIES: SeriesDef[] = [
	{ key: "active", label: "Active users", dark: "#3987e5", light: "#2a78d6" },
	{ key: "listeners", label: "Listeners", dark: "#d95926", light: "#eb6834" },
	{ key: "signups", label: "New accounts", dark: "#199e70", light: "#1baf7a" },
];
const MUSIC_SERIES: SeriesDef[] = [
	{ key: "plays", label: "Plays", dark: "#3987e5", light: "#2a78d6" },
	{ key: "listeners", label: "Listeners", dark: "#d95926", light: "#eb6834" },
];
const seriesColor = (defs: SeriesDef[], s: Series, dark: boolean) => {
	const def = defs.find(d => d.key === s) ?? defs[0];
	return dark ? def.dark : def.light;
};
const WEEK_DAYS = 7;
const DAY_HOURS = 24;
const HOURS = Array.from({ length: DAY_HOURS }, (_, h) => h);
const DOWS = Array.from({ length: WEEK_DAYS }, (_, d) => d + 1);
/** Fill steps of the heatmap: one hue, light to solid (hex alpha). */
const HEAT_STEPS = ["1f", "4d", "80", "bf", "ff"];
const TIP_WIDTH = 228;

// Weekday and month names come from the browser's locale, so they are data, not copy. 1 Jan 2024 was a Monday.
const weekdayName = (dow: number, style: "short" | "long") => new Intl.DateTimeFormat(undefined, { weekday: style }).format(new Date(2024, 0, dow, 12));
const dateName = (day: string) => {
	const [y, m, d] = day.split("-").map(Number);
	return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(new Date(y, m - 1, d, 12));
};
const clock = (h: number) => `${h % 12 || 12} ${h < 12 ? "AM" : "PM"}`;
const hourRange = (h: number) => `${clock(h)}–${clock((h + 1) % DAY_HOURS)}`;
const tick = (h: number) => `${h % 12 || 12}${h < 12 ? "a" : "p"}`;
const fmtAvg = (v: number) => (v === 0 ? "0" : v < 10 ? String(Math.round(v * 10) / 10) : formatCount(Math.round(v)));

const ViewToggle = ({ view, onChange, dark }: { view: View; onChange: (v: View) => void; dark: boolean }) => (
	<SlidingPillGroup
		value={view}
		className={`inline-flex items-center gap-0.5 p-0.5 rounded-lg border ${dark ? "bg-[#ffffff09] border-[#ffffff1c]" : "bg-[#00000008] border-[#0000001a]"}`}
		thumbClassName={dark ? "rounded-md bg-white" : "rounded-md bg-black"}
	>
		{(["week", "pattern"] as const).map(v => {
			const active = view === v;
			return (
				<button
					key={v}
					type="button"
					data-pill-value={v}
					className={`relative z-10 px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer duration-150 ${
						active ? (dark ? "text-black" : "text-white") : dark ? "text-(--text-secondary) hover:text-white" : "text-(--text-secondary) hover:text-black"
					}`}
					onClick={() => onChange(v)}
				>
					<HolyText text={v === "week" ? "Week" : "Pattern"} />
				</button>
			);
		})}
	</SlidingPillGroup>
);

/** Active accounts, listeners and signups; `hours` is null while the admin overview is still loading it. */
export const ActivityPanel = ({ hours: data, dark }: { hours: ActivityHour[] | null; dark: boolean }) => {
	const [view, setView] = useState<View>("week");
	const [series, setSeries] = useState<Series>("active");
	const color = (s: Series) => seriesColor(USER_SERIES, s, dark);

	const totals = useMemo<Partial<Record<Series, number>> | null>(() => {
		if (!data) return null;
		const last24 = data.slice(-DAY_HOURS);
		const last7d = data.slice(-WEEK_DAYS * DAY_HOURS);
		return {
			active: Math.max(0, ...last24.map(h => h.active)),
			listeners: Math.max(0, ...last24.map(h => h.listeners)),
			signups: last7d.reduce((n, h) => n + h.signups, 0),
		};
	}, [data]);

	return (
		<div className="flex flex-col gap-4">
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div className="flex flex-col">
					<HolyText as="h2" className="font-bold" text="User activity" />
					<HolyText className="text-xs text-(--text-tertiary)" text="Hours in US Eastern, the streak clock" />
				</div>
				<ViewToggle view={view} onChange={setView} dark={dark} />
			</div>
			<div className="grid grid-cols-3 gap-3">
				{USER_SERIES.map(s => {
					const on = s.key === series;
					return (
						<button
							key={s.key}
							type="button"
							onClick={() => setSeries(s.key)}
							aria-pressed={on}
							className={`flex flex-col gap-0.5 rounded-xl border p-3 text-left cursor-pointer duration-150 ${
								dark
									? on
										? "bg-[#ffffff14] border-transparent"
										: "bg-[#ffffff07] border-[#ffffff18] hover:bg-[#ffffff10] hover:border-[#ffffff2c]"
									: on
										? "bg-[#0000000e] border-transparent"
										: "bg-[#00000005] border-[#00000018] hover:bg-[#0000000a] hover:border-[#0000002c]"
							}`}
							style={on ? { borderColor: color(s.key), boxShadow: `inset 0 0 0 1px ${color(s.key)}` } : undefined}
						>
							<span className="flex items-center gap-1.5 text-xs font-semibold text-(--text-tertiary)">
								<span className="size-2 rounded-full shrink-0" style={{ background: color(s.key) }} />
								<HolyText text={s.label} />
							</span>
							<span className="text-2xl font-black">{totals ? formatCount(totals[s.key] ?? 0) : "–"}</span>
							<HolyText className="text-[11px] text-(--text-tertiary)" text={s.key === "signups" ? "last 7 days" : "peak hour · last 24 hours"} />
						</button>
					);
				})}
			</div>
			{!data && <HolyText className="text-sm text-(--text-tertiary)" text="Loading…" />}
			{data && view === "week" && <WeekChart data={data} defs={USER_SERIES} series={series} color={color(series)} dark={dark} />}
			{data && view === "pattern" && <PatternChart data={data} defs={USER_SERIES} series={series} color={color(series)} dark={dark} />}
		</div>
	);
};

/** Plays per hour, the music counterpart of the activity panel; the tooltip adds listeners for context. */
export const PlaysPanel = ({ hours: data, dark }: { hours: ActivityHour[] | null; dark: boolean }) => {
	const [view, setView] = useState<View>("week");
	const color = seriesColor(MUSIC_SERIES, "plays", dark);
	return (
		<div className="flex flex-col gap-4">
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div className="flex flex-col">
					<HolyText as="h2" className="font-bold" text="Plays" />
					<HolyText className="text-xs text-(--text-tertiary)" text="Plays per hour · US Eastern" />
				</div>
				<ViewToggle view={view} onChange={setView} dark={dark} />
			</div>
			{!data && <HolyText className="text-sm text-(--text-tertiary)" text="Loading…" />}
			{data && view === "week" && <WeekChart data={data} defs={MUSIC_SERIES} series="plays" color={color} dark={dark} />}
			{data && view === "pattern" && <PatternChart data={data} defs={MUSIC_SERIES} series="plays" color={color} dark={dark} />}
		</div>
	);
};

// --- Shared hover / keyboard model ---

type TipPos = { x: number; y: number; arrowX: number };

/**
 * One hovered or focused cell for a grid of `rows` × `cols`. Arrow keys move it, pointer sets it, blur clears it.
 * The tooltip is measured off the cell's `data-cell` element so it can sit above any scroll container.
 */
const useCellHover = (rows: number, cols: number, initial: Cell | null) => {
	const root = useRef<HTMLDivElement>(null);
	const [cell, setCell] = useState<Cell | null>(null);
	const [pos, setPos] = useState<TipPos | null>(null);

	useLayoutEffect(() => {
		if (!cell || !root.current) return setPos(null);
		const el = root.current.querySelector<HTMLElement>(`[data-cell="${cell.row}-${cell.col}"]`);
		if (!el) return setPos(null);
		const r = el.getBoundingClientRect();
		const b = root.current.getBoundingClientRect();
		const half = TIP_WIDTH / 2;
		const anchorX = r.left - b.left + r.width / 2;
		const x = Math.min(Math.max(anchorX, half), Math.max(half, b.width - half));
		const arrowX = Math.min(Math.max(anchorX - (x - half), 14), TIP_WIDTH - 14);
		setPos({ x, y: r.top - b.top, arrowX });
	}, [cell]);

	const onKeyDown = (e: KeyboardEvent) => {
		const d = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0] }[e.key];
		if (!d) return;
		e.preventDefault();
		const c = cell ?? initial ?? { row: 0, col: 0 };
		let row = c.row + d[0];
		let col = c.col + d[1];
		if (col < 0 && row > 0) {
			row -= 1;
			col = cols - 1;
		}
		if (col >= cols && row < rows - 1) {
			row += 1;
			col = 0;
		}
		setCell({ row: Math.min(rows - 1, Math.max(0, row)), col: Math.min(cols - 1, Math.max(0, col)) });
	};
	const bind = {
		ref: root,
		tabIndex: 0,
		onKeyDown,
		onFocus: () => setCell(c => c ?? initial),
		onBlur: () => setCell(null),
		onPointerLeave: () => setCell(null),
		className: "relative outline-none focus-visible:ring-1 focus-visible:ring-(--text-tertiary) rounded-lg",
	};
	const cellProps = (row: number, col: number) => ({ "data-cell": `${row}-${col}`, onPointerEnter: () => setCell({ row, col }) });
	return { cell, pos, bind, cellProps };
};

const ChartTip = ({
	pos,
	heading,
	range,
	subtitle,
	rows,
	selected,
	dark,
}: {
	pos: TipPos;
	heading: React.ReactNode;
	range: string;
	subtitle?: React.ReactNode;
	rows: { key: Series; label: string; value: string; color: string }[];
	selected: Series;
	dark: boolean;
}) => (
	<div
		role="tooltip"
		className={`absolute z-20 pointer-events-none rounded-xl border backdrop-blur-md transition-[left,top] duration-100 ease-out ${
			dark
				? "bg-(--secondary)/95 border-[#ffffff24] text-(--text-primary) shadow-[0_14px_34px_rgba(0,0,0,0.5)] inset-shadow-[0_1px_0_rgba(255,255,255,0.08)]"
				: "bg-(--secondary)/95 border-[#0000001c] text-(--text-primary) shadow-[0_12px_28px_rgba(0,0,0,0.14)]"
		}`}
		style={{ width: TIP_WIDTH, left: pos.x, top: pos.y, transform: "translate(-50%, calc(-100% - 10px))" }}
	>
		<div className={`px-3 pt-2.5 pb-2 border-b ${dark ? "border-[#ffffff14]" : "border-[#00000012]"}`}>
			<div className="flex items-center justify-between gap-2">
				<span className="text-[11px] font-bold tracking-tight truncate">{heading}</span>
				<span className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-semibold tabular-nums ${dark ? "bg-[#ffffff12] text-(--text-secondary)" : "bg-[#0000000b] text-(--text-secondary)"}`}>
					{range}
				</span>
			</div>
			{subtitle && <div className="mt-0.5 text-[10px] text-(--text-tertiary)">{subtitle}</div>}
		</div>
		<div className="flex flex-col gap-0.5 p-1.5">
			{rows.map(r => {
				const active = r.key === selected;
				return (
					<div
						key={r.key}
						className={`flex items-center justify-between gap-3 rounded-lg px-2 py-1 text-xs ${
							active
								? dark
									? "bg-[#ffffff12] text-(--text-primary) font-semibold"
									: "bg-[#00000009] text-(--text-primary) font-semibold"
								: "text-(--text-secondary)"
						}`}
					>
						<span className="flex items-center gap-2 min-w-0">
							<span
								className="size-2 rounded-full shrink-0"
								style={{ background: r.color, boxShadow: active ? `0 0 8px ${r.color}99` : undefined }}
							/>
							<HolyText className="truncate" text={r.label} />
						</span>
						<span className={`tabular-nums shrink-0 ${active ? "font-extrabold text-(--text-primary)" : "font-semibold"}`}>{r.value}</span>
					</div>
				);
			})}
		</div>
		<span
			aria-hidden="true"
			className={`absolute -bottom-[5px] size-2.5 rotate-45 border-r border-b transition-[left] duration-100 ease-out ${dark ? "bg-(--secondary) border-[#ffffff24]" : "bg-(--secondary) border-[#0000001c]"}`}
			style={{ left: pos.arrowX - 5 }}
		/>
	</div>
);

// --- Week: 7 days × 24 hourly columns ---

type ChartProps = { data: ActivityHour[]; defs: SeriesDef[]; series: Series; color: string; dark: boolean };

const WeekChart = ({ data, defs, series, color, dark }: ChartProps) => {
	// The last seven calendar days in the server's clock; today is partial, so empty slots keep the hours aligned.
	const days = useMemo(() => {
		const byDay = new Map<string, ActivityHour[]>();
		for (const h of data) byDay.set(h.day, [...(byDay.get(h.day) ?? []), h]);
		return [...byDay.entries()].slice(-WEEK_DAYS).map(([day, hours]) => {
			const slots: (ActivityHour | undefined)[] = Array.from({ length: DAY_HOURS });
			for (const h of hours) slots[h.hour] = h;
			return { day, dow: hours[0].dow, slots };
		});
	}, [data]);
	const max = Math.max(1, ...days.flatMap(d => d.slots.map(s => s?.[series] ?? 0)));
	const peak = useMemo<Cell | null>(() => {
		let best: Cell | null = null;
		let bestValue = 0;
		for (const [row, d] of days.entries()) {
			for (const [col, s] of d.slots.entries()) {
				if (s && s[series] > bestValue) {
					bestValue = s[series];
					best = { row, col };
				}
			}
		}
		return best;
	}, [days, series]);
	const { cell, pos, bind, cellProps } = useCellHover(days.length, DAY_HOURS, peak);
	const hovered = cell ? days[cell.row]?.slots[cell.col] : undefined;
	const hairline = dark ? "border-[#ffffff14]" : "border-[#00000014]";
	const dayTotal = (d: (typeof days)[number]) => (series === "signups" ? d.slots.reduce((n, s) => n + (s?.signups ?? 0), 0) : Math.max(0, ...d.slots.map(s => s?.[series] ?? 0)));

	return (
		<div {...bind}>
			<div className="overflow-x-auto">
				<div className="min-w-[640px] grid grid-cols-[2.25rem_1fr] gap-x-2">
					<div />
					<div className="grid grid-cols-7 gap-2 h-9">
						{days.map(d => (
							<div key={d.day} className="flex flex-col leading-tight">
								<span className="text-xs font-semibold text-(--text-secondary)">{weekdayName(d.dow, "short")}</span>
								<HolyRich className="text-[11px] text-(--text-tertiary)">
									<HolyDynamic>{dateName(d.day)}</HolyDynamic> · {series === "signups" ? "total" : "peak"} <HolyDynamic>{formatCount(dayTotal(d))}</HolyDynamic>
								</HolyRich>
							</div>
						))}
					</div>
					<div className="relative h-28 text-[10px] tabular-nums text-(--text-tertiary)">
						<span className="absolute right-0 top-0 -translate-y-1/2">{formatCount(max)}</span>
						<span className="absolute right-0 top-1/2 -translate-y-1/2">{formatCount(Math.round(max / 2))}</span>
						<span className="absolute right-0 bottom-0 translate-y-1/2">0</span>
					</div>
					<div className="relative h-28">
						<div className={`absolute inset-x-0 top-0 border-t ${hairline}`} />
						<div className={`absolute inset-x-0 top-1/2 border-t ${hairline}`} />
						<div className={`absolute inset-x-0 bottom-0 border-t ${dark ? "border-[#ffffff2a]" : "border-[#0000002a]"}`} />
						<div className="relative grid grid-cols-7 gap-2 h-full">
							{days.map((d, row) => (
								<div key={d.day} className="flex items-end gap-px h-full">
									{HOURS.map(col => {
										const s = d.slots[col];
										const v = s?.[series] ?? 0;
										const pct = (v / max) * 100;
										const on = cell?.row === row && cell?.col === col;
										const isPeak = peak?.row === row && peak?.col === col && v > 0;
										return (
											<div key={tick(col)} {...cellProps(row, col)} role="img" aria-label={s ? `${weekdayName(d.dow, "short")} ${hourRange(col)}: ${v}` : undefined} className="relative flex-1 h-full flex flex-col justify-end">
												{on && <div aria-hidden="true" className={`pointer-events-none absolute inset-y-0 -inset-x-px rounded-t-sm ${dark ? "bg-[#ffffff10]" : "bg-[#0000000b]"}`} />}
												{isPeak && !on && (
													<span className="absolute left-1/2 -translate-x-1/2 whitespace-nowrap text-[10px] leading-none tabular-nums font-semibold" style={{ bottom: `calc(${pct}% + 3px)` }}>
														{formatCount(v)}
													</span>
												)}
												{s && (
													<div
														className="relative rounded-t-[3px] duration-150"
														style={{
															height: `${pct}%`,
															minHeight: 1,
															background: color,
															opacity: cell && !on ? 0.65 : 1,
															filter: on ? "brightness(1.22)" : undefined,
															boxShadow: on ? `0 0 10px ${color}70` : undefined,
														}}
													/>
												)}
											</div>
										);
									})}
								</div>
							))}
						</div>
					</div>
					<div />
					<div className="grid grid-cols-7 gap-2 mt-1 text-[10px] text-(--text-tertiary) tabular-nums">
						{days.map(d => (
							<div key={d.day} className="grid grid-cols-4">
								{[0, 6, 12, 18].map(h => (
									<span key={h} className={h % 12 ? "hidden @tab-md/tab:inline" : ""}>
										{tick(h)}
									</span>
								))}
							</div>
						))}
					</div>
				</div>
			</div>
			{cell && pos && hovered && (
				<ChartTip
					pos={pos}
					dark={dark}
					selected={series}
					heading={
						<HolyDynamic>
							{weekdayName(hovered.dow, "short")}, {dateName(hovered.day)}
						</HolyDynamic>
					}
					range={hourRange(hovered.hour)}
					rows={defs.map(s => ({ key: s.key, label: s.label, value: hovered[s.key].toLocaleString(), color: dark ? s.dark : s.light }))}
				/>
			)}
		</div>
	);
};

// --- Pattern: day of week × hour of day, averaged over the window ---

type HeatCell = { n: number; active: number; listeners: number; plays: number; signups: number };
const avg = (c: HeatCell, s: Series) => (c.n ? c[s] / c.n : 0);

const PatternChart = ({ data, defs, series, color, dark }: ChartProps) => {
	const grid = useMemo(() => {
		const cells: HeatCell[][] = DOWS.map(() => HOURS.map(() => ({ n: 0, active: 0, listeners: 0, plays: 0, signups: 0 })));
		for (const h of data) {
			const c = cells[h.dow - 1][h.hour];
			c.n += 1;
			c.active += h.active;
			c.listeners += h.listeners;
			c.plays += h.plays;
			c.signups += h.signups;
		}
		return cells;
	}, [data]);
	const max = Math.max(...grid.flatMap(r => r.map(c => avg(c, series))));
	const peak = useMemo<Cell | null>(() => {
		let best: Cell | null = null;
		let bestValue = 0;
		for (const [row, r] of grid.entries()) {
			for (const [col, c] of r.entries()) {
				if (avg(c, series) > bestValue) {
					bestValue = avg(c, series);
					best = { row, col };
				}
			}
		}
		return best;
	}, [grid, series]);
	const { cell, pos, bind, cellProps } = useCellHover(WEEK_DAYS, DAY_HOURS, peak);
	const hovered = cell ? grid[cell.row][cell.col] : undefined;
	const empty = dark ? "#ffffff0a" : "#0000000a";
	const fill = (v: number) => (v <= 0 || max <= 0 ? empty : `${color}${HEAT_STEPS[Math.min(HEAT_STEPS.length - 1, Math.ceil((v / max) * HEAT_STEPS.length) - 1)]}`);
	// Active-user rows only exist since this was deployed, so the average runs low until four weeks have accrued.
	const activeSince = series === "active" ? data.find(h => h.active > 0) : undefined;
	const partial = activeSince && activeSince !== data[0] && data.indexOf(activeSince) > DAY_HOURS;

	return (
		<div {...bind}>
			<div className="overflow-x-auto py-0.5">
				<div className="min-w-[640px] grid gap-0.5 pr-0.5" style={{ gridTemplateColumns: `2.25rem repeat(${DAY_HOURS}, minmax(0, 1fr))` }}>
					{DOWS.map(dow => {
						const row = dow - 1;
						return (
							<Fragment key={dow}>
								<span className={`text-xs font-semibold leading-5 pr-1 duration-100 ${cell?.row === row ? "text-(--text-primary)" : "text-(--text-secondary)"}`}>{weekdayName(dow, "short")}</span>
								{HOURS.map(col => {
									const v = avg(grid[row][col], series);
									const on = cell?.row === row && cell?.col === col;
									return (
										<div
											key={tick(col)}
											{...cellProps(row, col)}
											role="img"
											aria-label={`${weekdayName(dow, "short")} ${hourRange(col)}: ${fmtAvg(v)}`}
											className={`relative h-5 rounded-[4px] duration-100 ${on ? "z-10 scale-110" : ""}`}
											style={{
												background: fill(v),
												boxShadow: on ? `0 0 0 1.5px ${dark ? "#ffffff" : "#000000"}, 0 4px 10px rgba(0,0,0,0.35)` : undefined,
											}}
										/>
									);
								})}
							</Fragment>
						);
					})}
					<div />
					{HOURS.map(h => (
						<span key={tick(h)} className="text-[10px] text-(--text-tertiary) tabular-nums whitespace-nowrap mt-0.5">
							{h % 3 === 0 ? tick(h) : ""}
						</span>
					))}
				</div>
			</div>
			<div className="flex flex-wrap items-center justify-between gap-2 mt-2 text-[11px] text-(--text-tertiary)">
				<span>
					{partial && (
						<HolyRich>
							Active-user history starts <HolyDynamic>{dateName(activeSince.day)}</HolyDynamic>, so those averages run low until four weeks have accrued.
						</HolyRich>
					)}
				</span>
				<span className="flex items-center gap-1">
					<HolyText text="less" />
					{HEAT_STEPS.map(a => (
						<span key={a} className="size-3 rounded-[2px]" style={{ background: `${color}${a}` }} />
					))}
					<HolyText text="more" />
				</span>
			</div>
			{cell && pos && hovered && (
				<ChartTip
					pos={pos}
					dark={dark}
					selected={series}
					heading={<HolyDynamic>{weekdayName(cell.row + 1, "long")}s</HolyDynamic>}
					range={hourRange(cell.col)}
					subtitle={
						<HolyRich>
							Average of <HolyDynamic>{String(hovered.n)}</HolyDynamic> weeks
						</HolyRich>
					}
					rows={defs.map(s => ({ key: s.key, label: s.label, value: fmtAvg(avg(hovered, s.key)), color: dark ? s.dark : s.light }))}
				/>
			)}
		</div>
	);
};
