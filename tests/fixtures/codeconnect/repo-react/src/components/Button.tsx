import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";

const buttonVariants = cva("btn", {
	variants: {
		variant: {
			primary: "btn-primary",
			secondary: "btn-secondary",
			ghost: "btn-ghost",
		},
		size: {
			sm: "btn-sm",
			md: "btn-md",
			lg: "btn-lg",
		},
	},
	defaultVariants: { size: "md" },
});

export interface ButtonProps extends React.ComponentProps<"button">, VariantProps<typeof buttonVariants> {
	/** Leading icon. */
	icon?: React.ReactNode;
	loading?: boolean;
}

export function Button({ variant, size, icon, loading = false, className, children, ...props }: ButtonProps) {
	return (
		<button className={buttonVariants({ variant, size, className })} aria-busy={loading} {...props}>
			{icon}
			{children}
		</button>
	);
}
