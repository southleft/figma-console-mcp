import type { ReactNode } from "react";

export interface CardProps {
	title?: string;
	footer?: ReactNode;
	children?: ReactNode;
}

export function Card({ title, footer, children }: CardProps) {
	return (
		<section className="card">
			{title ? <h3>{title}</h3> : null}
			<div className="card-body">{children}</div>
			{footer ? <footer>{footer}</footer> : null}
		</section>
	);
}
