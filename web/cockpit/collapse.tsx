import { useState } from "react";

/** Whether a side panel is collapsed. The browser remembers it. */
export function useCollapsed(name: string): [boolean, () => void] {
	const key = `failstage:collapsed:${name}`;
	const [collapsed, setCollapsed] = useState(() => {
		try {
			return localStorage.getItem(key) === "1";
		} catch {
			return false;
		}
	});
	const toggle = () => {
		setCollapsed(!collapsed);
		try {
			localStorage.setItem(key, collapsed ? "0" : "1");
		} catch {
			// Without storage, the choice lasts until the page is closed.
		}
	};
	return [collapsed, toggle];
}

/** A panel with its side bar and an arrow that shows which way it will move. */
export function CollapseIcon({ side, collapsed }: { side: "left" | "right"; collapsed: boolean }) {
	const isLeft = side === "left";
	return (
		<svg className="collapse-icon" viewBox="0 0 16 16" width="17" height="17" aria-hidden="true">
			<path d={`M2 2.5h12v11H2zM${isLeft ? 6 : 10} 2.5v11`} />
			<path
				d={
					isLeft === collapsed
						? `M${isLeft ? 9 : 5} 6l2 2-2 2`
						: `M${isLeft ? 11 : 7} 6L${isLeft ? 9 : 5} 8l2 2`
				}
			/>
		</svg>
	);
}
