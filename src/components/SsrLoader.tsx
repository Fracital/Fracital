import { ArrowPathIcon, StarIcon } from "@heroicons/react/24/outline";
import { ArrowLeftIcon, ArrowRightIcon, ArrowsPointingOutIcon, Bars3Icon, ChevronLeftIcon, ChevronRightIcon, Cog6ToothIcon, MagnifyingGlassIcon, UserCircleIcon } from "@heroicons/react/24/solid";
import { type BootAccount, type BootLayout, readBootAccount, readBootLayout } from "../libs/bootCache";

const block = "bg-(--secondary) inset-shadow-(--inset-shadow-primary)";
const ghost = "bg-[color-mix(in_srgb,var(--text-primary)_8%,transparent)]";
const ghostStrong = "bg-[color-mix(in_srgb,var(--text-primary)_13%,transparent)]";
const outline = `${ghost} inset-shadow-(--inset-shadow-secondary)`;
const icon = "size-4.5 text-(--text-quaternary)";

/** Spinning ring in the accent color; the track adapts to light and dark themes. */
export const Spinner = () => <div className="size-10 rounded-full border-4 border-[color-mix(in_srgb,var(--text-primary)_12%,transparent)] border-t-(--accent) animate-spin" aria-hidden="true" />;

/** Content-area fallback while a lazy view loads. */
export const SpinnerLoader = () => (
	<div className="flex size-full items-center justify-center bg-(--primary)">
		<Spinner />
	</div>
);

/** A quick link card on the new tab page: its icon, name and address. */
const LinkCardSkeleton = () => (
	<div className={`flex h-30.5 flex-col items-center gap-2 rounded-2xl pt-4 ${outline}`}>
		<div className={`size-14 rounded-2xl ${ghost}`} />
		<div className={`h-3 w-16 rounded-full ${ghost}`} />
		<div className={`h-2.5 w-20 rounded-full ${ghost}`} />
	</div>
);

/** Centered New Tab content skeleton matching Home.tsx so hydration has zero vertical jump. */
const HomeContentSkeleton = () => (
	<div className="@container flex size-full flex-col overflow-hidden px-2 pt-2" aria-hidden="true">
		<div className="flex flex-1 min-h-0 w-full flex-col items-center justify-center overflow-hidden py-4">
			<div className="flex max-h-full min-h-0 w-full flex-col items-center gap-3.5">
				<div className={`h-12 w-45.5 shrink-0 rounded-xl @lg:h-15 @lg:w-57 @2xl:h-18 @2xl:w-68 ${ghost}`} />
				<div className={`h-12 w-full max-w-3xl shrink-0 rounded-full ${outline}`} />
				<div className={`flex h-9 w-44 shrink-0 items-center gap-1 rounded-full p-1 ${outline}`}>
					<div className="h-full flex-1 rounded-full bg-(--accent)/50" />
					<div className={`h-full flex-1 rounded-full ${ghost}`} />
				</div>
				<div className="h-[min(26rem,46vh)] w-full max-w-3xl min-h-0 overflow-hidden px-1 pt-3.5">
					<div className="grid w-full grid-cols-[repeat(auto-fill,minmax(7.5rem,1fr))] gap-3">
						<LinkCardSkeleton />
						<LinkCardSkeleton />
						<LinkCardSkeleton />
						<LinkCardSkeleton />
						<LinkCardSkeleton />
						<LinkCardSkeleton />
						<div className="h-30.5 rounded-2xl border-2 border-dashed border-(--text-quaternary) opacity-60" />
					</div>
				</div>
			</div>
		</div>
		<div className="flex h-9 shrink-0 items-center gap-3 px-2 pb-1">
			<div className={`h-4 w-28 rounded-md ${ghost}`} />
			<div className={`h-4 w-20 rounded-md ${ghost}`} />
		</div>
	</div>
);

/**
 * Zero-text structural skeletons for heavy lazy `about:*` views so opening a tab paints its
 * real layout immediately while its chunk downloads (no plaintext is ever emitted).
 */
export const ViewSkeleton = ({ page }: { page?: string | null }) => {
	switch (page) {
		case "newtab":
			return (
				<div className="size-full bg-(--secondary) animate-[pulse_1.6s_infinite]" aria-hidden="true">
					<HomeContentSkeleton />
				</div>
			);

		case "social":
			return (
				<div className="size-full overflow-hidden bg-(--secondary) p-4 animate-[pulse_1.6s_infinite]" aria-hidden="true">
					<div className="mx-auto grid size-full max-w-[1340px] gap-4 lg:grid-cols-[228px_minmax(0,1fr)_304px]">
						<div className="hidden lg:flex flex-col gap-3">
							<div className={`flex flex-col gap-2 rounded-xl p-3 ${outline}`}>
								{[0, 1, 2, 3, 4].map(i => (
									<div key={i} className={`h-9 rounded-lg ${i === 0 ? ghostStrong : ghost}`} />
								))}
							</div>
							<div className={`mt-auto h-24 rounded-xl p-3 ${outline}`} />
						</div>
						<div className="flex min-h-0 flex-col gap-3">
							<div className="flex items-center justify-between">
								<div className={`h-8 w-40 rounded-lg ${outline}`} />
								<div className={`h-8 w-20 rounded-lg ${outline}`} />
							</div>
							<div className={`h-32 rounded-xl p-3.5 ${outline}`} />
							<div className={`h-44 rounded-xl p-4 ${outline}`} />
							<div className={`flex-1 rounded-xl p-4 ${outline}`} />
						</div>
						<div className={`hidden lg:flex flex-col gap-2.5 rounded-xl p-3.5 ${outline}`}>
							<div className={`h-5 w-28 rounded-md ${ghostStrong}`} />
							{[0, 1, 2, 3].map(i => (
								<div key={i} className={`h-14 rounded-xl ${ghost}`} />
							))}
						</div>
					</div>
				</div>
			);

		case "files":
			return (
				<div className="flex size-full overflow-hidden bg-(--secondary) animate-[pulse_1.6s_infinite]" aria-hidden="true">
					<div className={`hidden lg:flex w-60 shrink-0 flex-col gap-2 bg-(--tertiary) p-3`}>
						<div className={`h-6 w-28 rounded-md ${ghostStrong}`} />
						{[0, 1, 2, 3, 4, 5].map(i => (
							<div key={i} className={`h-8 rounded-lg ${ghost}`} />
						))}
					</div>
					<div className="flex min-w-0 flex-1 flex-col gap-3 p-3.5">
						<div className="flex items-center justify-between gap-2">
							<div className={`h-9 w-64 rounded-lg ${outline}`} />
							<div className="flex gap-2">
								<div className={`h-9 w-24 rounded-lg ${outline}`} />
								<div className={`h-9 w-24 rounded-lg ${outline}`} />
							</div>
						</div>
						<div className={`flex flex-1 flex-col gap-2 rounded-xl p-3 ${outline}`}>
							{[0, 1, 2, 3, 4, 5, 6, 7].map(i => (
								<div key={i} className={`h-10 rounded-lg ${ghost}`} />
							))}
						</div>
					</div>
				</div>
			);

		case "settings":
			return (
				<div className="flex size-full overflow-hidden bg-(--secondary) animate-[pulse_1.6s_infinite]" aria-hidden="true">
					<div className="hidden md:flex w-60 shrink-0 flex-col gap-2 p-4">
						<div className={`h-9 rounded-lg ${outline}`} />
						{[0, 1, 2, 3, 4].map(i => (
							<div key={i} className={`h-9 rounded-lg ${i === 0 ? ghostStrong : ghost}`} />
						))}
					</div>
					<div className="flex flex-1 flex-col gap-5 p-6 max-w-4xl">
						<div className={`h-8 w-44 rounded-lg ${ghostStrong}`} />
						<div className={`flex flex-col gap-3 rounded-xl p-4 ${outline}`}>
							{[0, 1, 2, 3].map(i => (
								<div key={i} className="flex items-center justify-between gap-4 py-2">
									<div className="flex flex-col gap-1.5 flex-1">
										<div className={`h-4 w-40 rounded-md ${ghostStrong}`} />
										<div className={`h-3 w-72 max-w-full rounded-md ${ghost}`} />
									</div>
									<div className={`h-7 w-16 rounded-lg ${ghostStrong}`} />
								</div>
							))}
						</div>
					</div>
				</div>
			);

		case "games":
		case "store":
		case "extensions":
			return (
				<div className="flex size-full flex-col gap-4 overflow-hidden bg-(--secondary) p-5 animate-[pulse_1.6s_infinite]" aria-hidden="true">
					<div className="mx-auto flex w-full max-w-6xl flex-col gap-4">
						<div className="flex items-center justify-between gap-3">
							<div className={`h-8 w-44 rounded-lg ${ghostStrong}`} />
							<div className={`h-9 w-64 rounded-xl ${outline}`} />
						</div>
						<div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3.5">
							{[0, 1, 2, 3, 4, 5, 6, 7].map(i => (
								<div key={i} className={`flex flex-col gap-2.5 rounded-xl p-3 ${outline}`}>
									<div className={`aspect-video w-full rounded-lg ${ghost}`} />
									<div className={`h-4 w-3/4 rounded-md ${ghostStrong}`} />
									<div className={`h-3 w-1/2 rounded-md ${ghost}`} />
								</div>
							))}
						</div>
					</div>
				</div>
			);

		case "music":
		case "library":
			return (
				<div className="flex size-full flex-col gap-5 overflow-hidden bg-(--secondary) p-5 animate-[pulse_1.6s_infinite]" aria-hidden="true">
					<div className="mx-auto flex w-full max-w-6xl flex-col gap-5">
						<div className="flex items-center justify-between gap-3">
							<div className={`h-9 w-72 max-w-full rounded-full ${outline}`} />
							<div className={`h-9 w-28 rounded-lg ${outline}`} />
						</div>
						{[0, 1].map(row => (
							<div key={row} className="flex flex-col gap-2.5">
								<div className={`h-5 w-36 rounded-md ${ghostStrong}`} />
								<div className="flex gap-3 overflow-hidden">
									{[0, 1, 2, 3, 4, 5].map(i => (
										<div key={i} className={`flex w-36 shrink-0 flex-col gap-2 rounded-xl p-2 ${outline}`}>
											<div className={`aspect-square w-full rounded-lg ${ghost}`} />
											<div className={`h-3.5 w-3/4 rounded-md ${ghostStrong}`} />
											<div className={`h-3 w-1/2 rounded-md ${ghost}`} />
										</div>
									))}
								</div>
							</div>
						))}
					</div>
				</div>
			);

		case "profile":
		case "account":
			return (
				<div className="flex size-full flex-col items-center overflow-hidden bg-(--secondary) p-5 animate-[pulse_1.6s_infinite]" aria-hidden="true">
					<div className="flex w-full max-w-3xl flex-col gap-4">
						<div className={`h-36 w-full rounded-2xl ${outline}`} />
						<div className="-mt-12 flex items-end gap-4 px-5">
							<div className={`size-20 rounded-full ${block}`} />
							<div className="flex flex-col gap-1.5 pb-1">
								<div className={`h-5 w-40 rounded-md ${ghostStrong}`} />
								<div className={`h-3.5 w-24 rounded-md ${ghost}`} />
							</div>
						</div>
						<div className={`h-44 w-full rounded-xl ${outline}`} />
					</div>
				</div>
			);

		case "feedback":
		case "admin":
			return (
				<div className="flex size-full flex-col gap-4 overflow-hidden bg-(--secondary) p-5 animate-[pulse_1.6s_infinite]" aria-hidden="true">
					<div className="mx-auto flex w-full max-w-6xl flex-col gap-4">
						<div className="flex items-center justify-between gap-3">
							<div className={`h-8 w-52 rounded-lg ${ghostStrong}`} />
							<div className={`h-9 w-36 rounded-lg ${outline}`} />
						</div>
						<div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
							{[0, 1, 2, 3].map(i => (
								<div key={i} className={`h-24 rounded-xl ${outline}`} />
							))}
						</div>
						<div className={`h-64 rounded-xl ${outline}`} />
					</div>
				</div>
			);

		default:
			return <SpinnerLoader />;
	}
};

/** The account's picture, or the signed-out icon. */
const Avatar = ({ account, className }: { account: BootAccount | null; className: string }) => (account?.avatar ? <img src={account.avatar} alt="" className={`${className} rounded-full object-cover opacity-70`} /> : <UserCircleIcon className={`${className} text-(--text-quaternary)`} />);

/** Big Screen's tab count button in the top bar. */
const TabCount = ({ className = "" }: { className?: string }) => <div className={`mx-1 h-5 w-6 shrink-0 rounded-md border-2 border-(--text-quaternary) ${className}`} />;

/** The side panel, collapsed: its open button and the tab list (peeking in from the edge, or the compact rail). */
const SidePanel = ({ layout }: { layout: BootLayout | null }) => {
	const Chevron = layout?.tabsLeft ? ChevronRightIcon : ChevronLeftIcon;
	if (layout?.compact)
		return (
			<div className="flex w-10 shrink-0 flex-col gap-2.5">
				<div className={`flex h-10 items-center justify-center rounded-3xl ${block}`}>
					<Chevron className="size-6 text-(--text-quaternary)" />
				</div>
				<div className={`flex flex-1 flex-col items-center justify-between rounded-3xl p-1 ${block}`}>
					<div className={`size-8 rounded-full ${ghost}`} />
					<div className={`size-8 rounded-full ${ghost}`} />
				</div>
			</div>
		);
	return (
		<div className={`flex w-10 shrink-0 flex-col gap-2.5 ${layout?.tabsLeft ? "items-end" : ""}`}>
			<div className={`flex h-10 w-full items-center justify-center rounded-xl ${block}`}>
				<Chevron className="size-6 text-(--text-quaternary)" />
			</div>
			<div className={`flex w-50 flex-1 flex-col justify-between rounded-2xl p-2 ${block}`}>
				<div className={`h-11 rounded-xl ${ghost}`} />
				<div className={`h-10 rounded-xl ${ghost}`} />
			</div>
		</div>
	);
};

/** Horizontal tab bar skeleton when tabs are docked on the top or bottom edge. */
const HorizontalTabsSkeleton = ({ compact }: { compact: boolean }) =>
	compact ? (
		<div className={`flex h-10 w-full shrink-0 items-center justify-between gap-1.5 rounded-3xl px-1.5 ${block}`}>
			<div className="flex items-center gap-1">
				<div className={`size-8 rounded-full ${ghost}`} />
				<div className={`size-8 rounded-full ${ghost}`} />
				<div className={`size-8 rounded-full ${ghost}`} />
			</div>
			<div className="flex items-center gap-1">
				<div className={`size-8 rounded-full ${ghost}`} />
				<div className={`size-8 rounded-full ${ghost}`} />
			</div>
		</div>
	) : (
		<div className={`flex h-12 w-full shrink-0 items-center justify-between gap-2 rounded-2xl px-2 ${block}`}>
			<div className="flex items-center gap-1.5">
				<div className={`h-8 w-36 rounded-xl ${ghost}`} />
				<div className={`h-8 w-32 rounded-xl ${ghost}`} />
			</div>
			<div className="flex items-center gap-1.5">
				<div className={`size-8 rounded-lg ${ghost}`} />
				<div className={`h-8 w-16 rounded-lg ${ghost}`} />
			</div>
		</div>
	);

/**
 * First-paint shell: a zero-text skeleton of the app as it opens (top bar, centered new tab page, side panel),
 * with the spinner on top. The server prerenders this into #root (matching the user's `fr_ui` layout/palette
 * cookie when present), so it holds no text: anything here ships as plaintext in the HTML.
 */
export const SsrLoader = ({ serverLayout }: { serverLayout?: BootLayout | null } = {}) => {
	const layout = serverLayout ?? readBootLayout();
	const tabView = layout?.tabView === true;
	const tabsPos = layout?.tabsPos ?? (layout?.tabsLeft ? "left" : "right");
	const tabsTop = !tabView && tabsPos === "top";
	const tabsBottom = !tabView && tabsPos === "bottom";
	const tabsSide = !tabView && !tabsTop && !tabsBottom;
	const account = readBootAccount();
	return (
		<div className="relative flex size-full flex-col overflow-hidden bg-(--primary)" data-server-shell="true">
			<div className="flex size-full flex-col gap-2.5 p-3 animate-[pulse_1.6s_infinite]" aria-hidden="true">
				{/* Top bar */}
				<div className="flex h-14 shrink-0 items-center justify-between gap-2.5 p-1">
					<div className="flex min-w-0 flex-1 items-center gap-2.5">
						{/* The home and nav buttons; on phones they're in the menu and the search sits flush left. */}
						<div className="flex items-center gap-1 max-[631px]:hidden">
							<div className={`mr-1 size-9 rounded-full ${block}`} />
							<div className={`flex items-center gap-0.5 rounded-full p-1.5 ${block}`}>
								<span className="p-2">
									<ArrowPathIcon className={`${icon} stroke-2`} />
								</span>
								<span className="p-2">
									<ArrowLeftIcon className={icon} />
								</span>
								<span className="p-2">
									<ArrowRightIcon className={icon} />
								</span>
								<span className="p-2">
									<StarIcon className={`${icon} stroke-2`} />
								</span>
							</div>
						</div>
						<div className={`flex h-12 min-w-0 flex-1 items-center justify-end rounded-2xl px-3 xl:w-88 xl:flex-none ${block}`}>
							<MagnifyingGlassIcon className="size-5 text-(--text-quaternary)" />
						</div>
					</div>
					<div className="flex shrink-0 items-center gap-2.5">
						{/* Wide: the bar's own buttons, the engine, the bar's settings and the account. */}
						<div className="hidden items-center gap-2.5 min-[1212px]:flex">
							{tabView && <TabCount />}
							<Bars3Icon className="size-6 text-(--text-quaternary)" />
							<ArrowsPointingOutIcon className="size-6 text-(--text-quaternary)" />
							<Cog6ToothIcon className="size-6 text-(--text-quaternary)" />
							<div className={`h-9 w-50 rounded-full ${block}`} />
							<div className={`h-9 w-14.5 rounded-full ${block}`} />
							<Avatar account={account} className="size-8" />
						</div>
						{/* Narrower: the top bar toggle and the menu. */}
						<div className="flex items-center gap-2.5 min-[1212px]:hidden">
							{/* Phones always open in Big Screen (App.tsx), whatever the saved layout. */}
							<TabCount className={tabView ? "" : "hidden max-[631px]:block"} />
							<div className={`size-9 rounded-full ${block}`} />
							<div className={`flex h-9 w-16.5 items-center gap-1.5 rounded-full p-1 pl-2 ${block}`}>
								<Bars3Icon className="size-5 text-(--text-quaternary)" />
								<Avatar account={account} className="size-7" />
							</div>
						</div>
					</div>
				</div>

				{tabsTop && (
					<div className="max-[631px]:hidden">
						<HorizontalTabsSkeleton compact={layout?.compact === true} />
					</div>
				)}

				<div className={`flex min-h-0 flex-1 gap-2.5 ${tabsSide && layout?.tabsLeft ? "flex-row-reverse" : ""}`}>
					{/* The side ad panel (wide windows). */}
					<div className={`hidden w-79 shrink-0 rounded-2xl lg:block ${block}`} />

					{/* The centered new tab page */}
					<div className={`min-w-0 flex-1 overflow-hidden rounded-2xl ${block}`}>
						<HomeContentSkeleton />
					</div>

					{/* Big Screen and top/bottom bars keep the tabs out of the side panel. */}
					{tabsSide && (
						<div className="contents max-[631px]:hidden">
							<SidePanel layout={layout} />
						</div>
					)}
				</div>

				{tabsBottom && (
					<div className="max-[631px]:hidden">
						<HorizontalTabsSkeleton compact={layout?.compact === true} />
					</div>
				)}
			</div>
			<div className="pointer-events-none absolute inset-0 flex items-center justify-center">
				<Spinner />
			</div>
		</div>
	);
};
