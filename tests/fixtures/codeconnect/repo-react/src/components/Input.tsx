import * as React from "react";

export interface InputProps extends Omit<React.ComponentProps<"input">, "size"> {
	label: string;
	helperText?: string;
	size?: "sm" | "md" | "lg";
}

export function Input({ label, helperText, size = "md", id, ...props }: InputProps) {
	const inputId = id ?? React.useId();
	return (
		<div className={`field field-${size}`}>
			<label htmlFor={inputId}>{label}</label>
			<input id={inputId} {...props} />
			{helperText ? <p className="helper">{helperText}</p> : null}
		</div>
	);
}
