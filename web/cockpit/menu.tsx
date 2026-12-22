import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";

export function Chevron() {
	return (
		<svg className="chevron" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
			<path d="M4 6.5l4 4 4-4" />
		</svg>
	);
}

function Tick() {
	return (
		<svg className="tick" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
			<path d="M3 8.5l3.5 3.5L13 4.5" />
		</svg>
	);
}

/** Calls `close` on Escape and on a click or focus anywhere outside. */
function useDismiss(open: boolean, close: () => void) {
	const box = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!open) {
			return undefined;
		}
		const outside = (event: Event) => {
			if (event.target instanceof Node && !box.current?.contains(event.target)) {
				close();
			}
		};
		document.addEventListener("pointerdown", outside);
		document.addEventListener("focusin", outside);
		return () => {
			document.removeEventListener("pointerdown", outside);
			document.removeEventListener("focusin", outside);
		};
	}, [open, close]);
	return box;
}

/** A button that opens a list of links and buttons. */
export function Menu({
	label,
	button,
	align = "start",
	children,
}: {
	label: string;
	button: ReactNode;
	align?: "start" | "end";
	children: ReactNode;
}) {
	const [open, setOpen] = useState(false);
	const close = useCallback(() => setOpen(false), []);
	const box = useDismiss(open, close);
	const trigger = useRef<HTMLButtonElement>(null);
	const id = useId();
	const move = (event: KeyboardEvent) => {
		if (event.key === "Escape" && open) {
			setOpen(false);
			trigger.current?.focus();
			return;
		}
		const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
		if (!open || !step) {
			return;
		}
		event.preventDefault();
		const items: Array<Element | null> = [
			...(box.current?.querySelectorAll(".pop a, .pop button") ?? []),
		];
		const at = items.indexOf(document.activeElement);
		const next =
			at === -1 && step === -1 ? items.length - 1 : (at + step + items.length) % items.length;
		const item = items[next];
		if (item instanceof HTMLElement) {
			item.focus();
		}
	};
	return (
		<div className="menu" ref={box} onKeyDown={move}>
			<button
				ref={trigger}
				type="button"
				aria-label={label}
				aria-expanded={open}
				aria-controls={id}
				onClick={() => setOpen(!open)}
			>
				{button}
				<Chevron />
			</button>
			{open && (
				<div id={id} className="pop" data-align={align} onClick={() => setOpen(false)}>
					{children}
				</div>
			)}
		</div>
	);
}

export function MenuLink({
	href,
	current = false,
	children,
}: {
	href: string;
	current?: boolean;
	children: ReactNode;
}) {
	return (
		<a href={href} aria-current={current ? "page" : undefined}>
			<span>{children}</span>
			{current && <Tick />}
		</a>
	);
}

export interface Option<T> {
	value: T;
	name: string;
	note?: string;
}

/** A dropdown for choosing one value. It works with the keyboard like a native one. */
export function Choice<T extends string | number>({
	label,
	value,
	options,
	onChange,
}: {
	label: string;
	value: T;
	options: Array<Option<T>>;
	onChange: (value: T) => void;
}) {
	const id = useId();
	const [open, setOpen] = useState(false);
	const [active, setActive] = useState(0);
	const close = useCallback(() => setOpen(false), []);
	const box = useDismiss(open, close);
	const chosen = options.findIndex((o) => o.value === value);
	const show = () => {
		setActive(Math.max(0, chosen));
		setOpen(true);
	};
	const pick = (index: number) => {
		const option = options[index];
		if (option) {
			onChange(option.value);
		}
		setOpen(false);
	};
	const onKeyDown = (event: KeyboardEvent) => {
		const { key } = event;
		if (key === "Tab") {
			setOpen(false);
			return;
		}
		const last = options.length - 1;
		const target = {
			ArrowDown: Math.min(last, active + 1),
			ArrowUp: Math.max(0, active - 1),
			Home: 0,
			End: last,
		}[key];
		const letter = /^\S$/.test(key) && !event.ctrlKey && !event.metaKey && !event.altKey;
		if (key === "Escape" && open) {
			setOpen(false);
		} else if (key === "Enter" || key === " ") {
			if (open) {
				pick(active);
			} else {
				show();
			}
		} else if (target !== undefined) {
			if (open) {
				setActive(target);
			} else {
				show();
			}
		} else if (letter) {
			const matches = options.flatMap((o, i) =>
				o.name.toLowerCase().startsWith(key.toLowerCase()) ? [i] : [],
			);
			const [first] = matches;
			if (first !== undefined) {
				setActive(matches.find((i) => i > (open ? active : chosen)) ?? first);
				setOpen(true);
			}
		} else {
			return;
		}
		event.preventDefault();
	};
	return (
		<div className="field">
			<span id={`${id}-label`}>{label}</span>
			<div className="menu choice" ref={box}>
				<button
					type="button"
					role="combobox"
					aria-labelledby={`${id}-label ${id}-value`}
					aria-haspopup="listbox"
					aria-expanded={open}
					aria-controls={`${id}-list`}
					aria-activedescendant={open ? `${id}-${active}` : undefined}
					onClick={() => (open ? setOpen(false) : show())}
					onKeyDown={onKeyDown}
				>
					<span id={`${id}-value`}>{options[chosen]?.name}</span>
					<Chevron />
				</button>
				{open && (
					<div id={`${id}-list`} className="pop" role="listbox" aria-labelledby={`${id}-label`}>
						{options.map((option, i) => (
							<div
								key={option.value}
								id={`${id}-${i}`}
								role="option"
								aria-selected={i === chosen}
								data-active={i === active}
								onPointerMove={() => setActive(i)}
								onClick={() => pick(i)}
							>
								<span>
									{option.name}
									{option.note && <small>{option.note}</small>}
								</span>
								{i === chosen && <Tick />}
							</div>
						))}
					</div>
				)}
			</div>
		</div>
	);
}

/** A few short values side by side. */
export function Segments<T extends number>({
	label,
	value,
	options,
	onChange,
}: {
	label: string;
	value: T;
	options: Array<Option<T>>;
	onChange: (value: T) => void;
}) {
	const id = useId();
	return (
		<div className="field">
			<span id={id}>{label}</span>
			<div className="segments" role="group" aria-labelledby={id}>
				{options.map((o) => (
					<button
						key={o.value}
						type="button"
						aria-pressed={o.value === value}
						onClick={() => onChange(o.value)}
					>
						{o.name}
					</button>
				))}
			</div>
		</div>
	);
}

/** A button that asks before it does something that can't be undone. */
export function ConfirmButton({
	className,
	title,
	text,
	action,
	onConfirm,
	children,
}: {
	className: string;
	title: string;
	text: string;
	action: string;
	onConfirm: () => void;
	children: ReactNode;
}) {
	const dialog = useRef<HTMLDialogElement>(null);
	const id = useId();
	return (
		<>
			<button type="button" className={className} onClick={() => dialog.current?.showModal()}>
				{children}
			</button>
			<dialog ref={dialog} aria-labelledby={id}>
				<h2 id={id}>{title}</h2>
				<p>{text}</p>
				<div className="row">
					<button type="button" onClick={() => dialog.current?.close()}>
						Cancel
					</button>
					<button
						type="button"
						className="danger"
						onClick={() => {
							dialog.current?.close();
							onConfirm();
						}}
					>
						{action}
					</button>
				</div>
			</dialog>
		</>
	);
}
