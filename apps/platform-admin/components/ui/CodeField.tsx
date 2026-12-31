import type { InputHTMLAttributes } from "react";
import { TextField } from "./TextField";

export interface CodeFieldProps extends Omit<
  InputHTMLAttributes<HTMLInputElement>,
  "value" | "onChange"
> {
  readonly value: string;
  readonly onChange: (code: string) => void;
  readonly label?: string;
}

/** Keeps only digits: authenticator apps show "123 456", and people paste it that way. */
export function digitsOnly(text: string): string {
  return text.replace(/\D/g, "").slice(0, 6);
}

/** A 6-digit code from the authenticator app. */
export function CodeField({ value, onChange, label = "6-digit code", ...rest }: CodeFieldProps) {
  return (
    <TextField
      label={label}
      value={value}
      onChange={(event) => onChange(digitsOnly(event.target.value))}
      inputMode="numeric"
      autoComplete="one-time-code"
      pattern="[0-9]{6}"
      maxLength={7}
      className="font-mono text-lg tracking-[0.4em]"
      {...rest}
    />
  );
}
