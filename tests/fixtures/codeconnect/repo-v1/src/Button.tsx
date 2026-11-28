import type { ReactNode } from "react";

export interface ButtonProps {
	variant?: "primary" | "secondary";
	size?: "sm" | "md" | "lg";
	disabled?: boolean;
	icon?: ReactNode;
	children?: ReactNode;
}

export function Button({ variant = "primary", size = "md", disabled, icon, children }: ButtonProps) {
	return (
		<button className={`btn btn-${variant} btn-${size}`} disabled={disabled}>
			{icon}
			{children}
		</button>
	);
}

export function IconButton({ icon }: { icon: ReactNode }) {
	return <button className="icon-btn">{icon}</button>;
}
