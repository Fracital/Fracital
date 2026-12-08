import { FireIcon, GiftIcon, SparklesIcon, TagIcon, XMarkIcon } from "@heroicons/react/24/solid";
import { createId } from "@paralleldrive/cuid2";
import { useEffect, useState } from "react";
import { meFetch } from "../libs/auth";
import { useHolyAttr } from "../libs/holy-attr";
import { type PublicPromoSummary, type UserPromoState, userPromos } from "../libs/promos";
import { useStreakStore } from "../libs/streak";
import { useTabsStore } from "../store";
import { HolyDynamic, HolyRich } from "./common/HolyRich";
import { HolyText } from "./common/HolyText";
import { useModal } from "./Modal/ModalContext";

const dateText = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: "long", day: "numeric" });

/** A flame and the streak's day count; dimmed until today counts. Nothing while there's no streak. */
export const StreakBadge = ({ className = "" }: { className?: string }) => {
	const streak = useStreakStore(state => state.streak);
	const label = streak ? `${streak.current}-day streak (best ${streak.best})${streak.activeToday ? "" : `, ${streak.todayMinutes} of ${streak.goalMinutes} minutes today`}` : "";
	const { ref, placeholder } = useHolyAttr({ title: label, "aria-label": label });
	if (!streak?.current) return null;
	return (
		<span ref={ref} {...placeholder} className={`flex items-center gap-0.5 text-sm font-bold leading-none duration-150 ${streak.activeToday ? "text-[#ff8a3d]" : "text-(--text-tertiary)"} ${className}`}>
			<FireIcon className="size-4.5" />
			{streak.current}
		</span>
	);
};

/** Next to a name in Social: the member's streak, when they have one. */
export const NameStreak = ({ streak }: { streak?: number }) => {
	const label = `${streak}-day streak`;
	const { ref, placeholder } = useHolyAttr({ title: label, "aria-label": label });
	if (!streak) return null;
	return (
		<span ref={ref} {...placeholder} className="inline-flex items-center gap-0.5 text-xs font-bold leading-none text-[#ff8a3d]">
			<FireIcon className="size-3.5" />
			{streak}
		</span>
	);
};

const PromoContactForm = ({ promo, onSaved }: { promo: UserPromoState; onSaved: (next: UserPromoState) => void }) => {
	const [contact, setContact] = useState(promo.claimContact ?? "");
	const [saving, setSaving] = useState(false);
	const [saved, setSaved] = useState(false);
	const { ref, placeholder } = useHolyAttr({ placeholder: promo.customInstructions || "Enter Discord tag or delivery handle" });

	const save = async () => {
		setSaving(true);
		setSaved(false);
		try {
			const res = await userPromos.claim(promo.id, contact.trim());
			if (res.promo) onSaved(res.promo);
			setSaved(true);
		} finally {
			setSaving(false);
		}
	};

	return (
		<div className="flex flex-col gap-1.5 mt-1">
			{promo.customInstructions && <span className="text-xs text-(--text-secondary)">{promo.customInstructions}</span>}
			<div className="flex items-center gap-1.5">
				<input
					ref={ref}
					{...placeholder}
					type="text"
					value={contact}
					onChange={e => {
						setContact(e.target.value);
						setSaved(false);
					}}
					className="flex-1 min-w-0 rounded-lg px-2.5 py-1.5 text-xs bg-(--tertiary) border border-[#ffffff18] outline-none focus:border-(--accent)"
				/>
				<button type="button" disabled={saving || !contact.trim()} onClick={() => void save()} className="px-2.5 py-1.5 rounded-lg text-xs font-bold bg-(--accent) text-black disabled:opacity-45 cursor-pointer shrink-0">
					<HolyText text={saved ? "Saved" : "Save"} />
				</button>
			</div>
		</div>
	);
};

/** The Account page's card: the streak, today's progress and all active/won promos. */
export const StreakCard = () => {
	const streak = useStreakStore(state => state.streak);
	const [promos, setPromos] = useState<UserPromoState[]>([]);
	const [claimingId, setClaimingId] = useState<string | null>(null);

	useEffect(() => {
		if (!streak) return;
		void userPromos
			.list()
			.then(r => setPromos(r.promos))
			.catch(() => {});
	}, [streak]);

	if (!streak) return null;
	const todayPct = Math.min(100, (streak.todayMinutes / streak.goalMinutes) * 100);

	const claim = async (id: string) => {
		setClaimingId(id);
		try {
			const res = await userPromos.claim(id);
			if (res.promo) setPromos(list => list.map(item => (item.id === id ? res.promo! : item)));
		} finally {
			setClaimingId(null);
		}
	};

	return (
		<div className="flex flex-col gap-3 p-4 rounded-2xl bg-(--tertiary)">
			<div className="flex items-center gap-3">
				<FireIcon className={`size-9 shrink-0 ${streak.activeToday ? "text-[#ff8a3d]" : "text-(--text-tertiary)"}`} />
				<div className="flex flex-col gap-1">
					<HolyRich className="text-lg font-bold leading-none">
						<HolyDynamic>{streak.current}</HolyDynamic> day streak
					</HolyRich>
					<HolyRich className="text-sm text-(--text-secondary) leading-none">
						Best: <HolyDynamic>{streak.best}</HolyDynamic> days
					</HolyRich>
				</div>
			</div>
			{streak.activeToday ? (
				<HolyText className="text-sm text-(--text-secondary)" text="Today counts. Come back on the next school day to keep it going; weekends never break a streak." />
			) : (
				<div className="flex flex-col gap-1.5">
					<HolyRich className="text-sm text-(--text-secondary)">
						Today: <HolyDynamic>{streak.todayMinutes}</HolyDynamic> of <HolyDynamic>{streak.goalMinutes}</HolyDynamic> minutes
					</HolyRich>
					<span className="h-1.5 rounded-full bg-(--secondary) overflow-hidden">
						<span style={{ width: `${todayPct}%` }} className="block h-full rounded-full bg-[#ff8a3d]" />
					</span>
				</div>
			)}
			{promos.map(p => (
				<div key={p.id} className="flex flex-col gap-2 p-3 rounded-xl bg-(--secondary) border" style={{ borderColor: `${p.accent}40` }}>
					<div className="flex items-center justify-between gap-2 flex-wrap">
						<div className="flex items-center gap-1.5 min-w-0">
							<span className="size-2 rounded-full shrink-0" style={{ background: p.accent }} />
							<span className="text-sm font-bold truncate">{p.title}</span>
						</div>
						<span className="text-xs font-bold shrink-0" style={{ color: p.accent }}>
							{p.rewardLabel}
						</span>
					</div>
					{p.subtitle && <p className="text-xs text-(--text-secondary)">{p.subtitle}</p>}
					{p.won ? (
						<div className="flex flex-col gap-1">
							<HolyRich className="text-xs font-semibold text-emerald-400">
								You won! {p.rewardType === "custom" ? (p.fulfilled ? "Prize delivered." : "Prize pending delivery.") : "Reward applied to your account."}
							</HolyRich>
							{p.rewardType === "custom" && (
								<PromoContactForm promo={p} onSaved={next => setPromos(list => list.map(item => (item.id === p.id ? next : item)))} />
							)}
						</div>
					) : (
						<>
							<div className="flex flex-col gap-1.5">
								{p.triggers.map((t, idx) => {
									const pct = Math.min(100, Math.round((t.current / Math.max(1, t.target)) * 100));
									return (
										<div key={`${t.trigger.type}-${idx}`} className="flex flex-col gap-1">
											<div className="flex items-center justify-between text-xs text-(--text-secondary)">
												<span>{t.label}</span>
												<span className="tabular-nums font-semibold">
													{t.current}/{t.target}
												</span>
											</div>
											<span className="h-1.5 rounded-full bg-(--tertiary) overflow-hidden">
												<span style={{ width: `${pct}%`, background: p.accent }} className="block h-full rounded-full" />
											</span>
										</div>
									);
								})}
							</div>
							<div className="flex items-center justify-between gap-2 text-xs text-(--text-tertiary)">
								<span>{p.unlimitedSlots ? "Unlimited spots" : `${p.slotsLeft ?? 0} of ${p.slots} spots left`}</span>
								{p.canClaim && (
									<button
										type="button"
										disabled={claimingId === p.id}
										onClick={() => void claim(p.id)}
										className="px-3 py-1 rounded-lg text-xs font-extrabold cursor-pointer disabled:opacity-50"
										style={{ background: p.accent, color: "#120f17" }}
									>
										<HolyText text={claimingId === p.id ? "Claiming…" : "Claim reward"} />
									</button>
								)}
							</div>
						</>
					)}
				</div>
			))}
		</div>
	);
};

/** Shown once when a heartbeat wins the promo. Mount once, inside the ModalProvider. */
export const StreakWinNotice = () => {
	const justWon = useStreakStore(state => state.justWon);
	const dismiss = useStreakStore(state => state.dismissWin);
	const { openModal, closeModal } = useModal();
	useEffect(() => {
		if (!justWon) return;
		dismiss();
		const promo = useStreakStore.getState().streak?.promo;
		openModal(
			<div className="flex flex-col items-center gap-3 p-3 text-center">
				<FireIcon className="size-14 text-[#ff8a3d]" />
				<HolyText as="h2" className="text-xl font-bold" text="You made the streak promo!" />
				<HolyRich as="p" className="text-sm text-(--text-secondary)">
					You were one of the first to keep a <HolyDynamic>{promo?.need ?? 5}</HolyDynamic>-day streak. Premium is on until <HolyDynamic>{promo?.premiumUntil ? dateText(promo.premiumUntil) : ""}</HolyDynamic>.
				</HolyRich>
				<button className="mt-1 px-4 py-2 rounded-lg bg-(--accent) text-white font-semibold cursor-pointer" onClick={closeModal}>
					<HolyText text="Nice" />
				</button>
			</div>,
		);
	}, [justWon, dismiss, openModal, closeModal]);
	return null;
};

const PROMO_DISMISSED_KEY = "fracital:promo-dismissed";

const readDismissed = () => {
	try {
		return localStorage.getItem(PROMO_DISMISSED_KEY);
	} catch {
		return null;
	}
};

/**
 * The home page's notice while a promo runs: its title, rules, reward, and spots left.
 * Hidden once dismissed for this run or once spots run out.
 */
export const PromoNotice = ({ className = "" }: { className?: string }) => {
	const [promo, setPromo] = useState<PublicPromoSummary | null>(null);
	const [dismissed, setDismissed] = useState(readDismissed);
	const [claiming, setClaiming] = useState(false);
	const [claimed, setClaimed] = useState(false);
	const signedIn = useStreakStore(state => !!state.streak);
	const { ref: closeRef, placeholder: closeAttrs } = useHolyAttr({ "aria-label": "Dismiss", title: "Dismiss" });

	useEffect(() => {
		const load = () =>
			meFetch<{ promo: PublicPromoSummary | null }>("/api/promo").then(
				r => setPromo(r.promo),
				() => setPromo(null),
			);
		void load();
		window.addEventListener("account-upd", load);
		return () => window.removeEventListener("account-upd", load);
	}, []);

	const dismissKey = promo ? promo.runKey || promo.id : "";
	if (!promo || dismissed === dismissKey || claimed) return null;
	if (!promo.unlimitedSlots && promo.slotsLeft !== null && promo.slotsLeft <= 0) return null;

	const dismiss = () => {
		setDismissed(dismissKey);
		try {
			localStorage.setItem(PROMO_DISMISSED_KEY, dismissKey);
		} catch {}
	};
	const openAccount = () => useTabsStore.getState().newTab({ id: createId(), url: "about:account", displayUrl: "about:account", title: "Fracital Account", icon: null, current: true });
	const handleCta = async () => {
		if (signedIn && promo.hasCheckinDrop) {
			setClaiming(true);
			try {
				await userPromos.claim(promo.id);
				setClaimed(true);
			} catch {
				openAccount();
			} finally {
				setClaiming(false);
			}
			return;
		}
		openAccount();
	};

	const accent = promo.accent || "#ff8a3d";
	const Icon = promo.rewardType === "custom" ? GiftIcon : promo.rewardType === "badge" ? TagIcon : SparklesIcon;

	return (
		// One row on a wide page; on a narrow one (a phone) the button moves under the text so the text keeps its width.
		<div
			role="status"
			className={`grid w-full grid-cols-[auto_minmax(0,1fr)_auto] @xl:grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-3 gap-y-2 rounded-2xl px-4 py-3 ${className}`}
			style={{ background: `${accent}1e`, boxShadow: `inset 0 0 0 1.5px ${accent}48` }}
		>
			<Icon className="size-9 shrink-0 self-start @xl:self-center" style={{ color: accent }} />
			<div className="flex min-w-0 flex-col gap-1">
				<div className="flex items-center gap-2 flex-wrap">
					<span className="font-bold leading-tight">{promo.title}</span>
					<span className="px-1.5 py-0.5 rounded-md text-[11px] font-bold" style={{ background: `${accent}26`, color: accent }}>
						{promo.unlimitedSlots ? "Unlimited spots" : `${promo.slotsLeft ?? promo.slots} spots left`}
					</span>
				</div>
				<p className="text-sm text-(--text-secondary)">
					{promo.subtitle || `${promo.ruleSummary} → ${promo.rewardLabel}`}
				</p>
			</div>
			<button
				type="button"
				disabled={claiming}
				className="col-start-2 row-start-2 @xl:col-start-3 @xl:row-start-1 justify-self-start shrink-0 px-3.5 py-1.5 rounded-full text-sm font-semibold hover:brightness-110 cursor-pointer duration-150 disabled:opacity-50"
				style={{ background: accent, color: "#120f17" }}
				onClick={() => void handleCta()}
			>
				<HolyText text={claiming ? "Claiming…" : signedIn ? (promo.hasCheckinDrop ? "Claim spot" : "View progress") : "Sign in to join"} />
			</button>
			<button ref={closeRef} {...closeAttrs} type="button" className="col-start-3 row-start-1 @xl:col-start-4 shrink-0 self-start rounded-full p-1 text-(--text-tertiary) hover:text-(--text-primary) hover:bg-[#8882] cursor-pointer duration-150" onClick={dismiss}>
				<XMarkIcon className="size-4" />
			</button>
		</div>
	);
};
