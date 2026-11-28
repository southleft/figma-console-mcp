import type { ReactNode } from "react";

export interface ButtonGroupProps {
	orientation?: "horizontal" | "vertical";
	children?: ReactNode;
}

export function ButtonGroup({ orientation = "horizontal", children }: ButtonGroupProps) {
	return <div className={`button-group button-group-${orientation}`}>{children}</div>;
}
