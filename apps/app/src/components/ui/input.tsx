import * as React from "react";
import { TextInput, type TextInputProps } from "react-native";

import { cn } from "../../lib/utils";

export function Input({ className, ...props }: TextInputProps) {
  return (
    <TextInput
      placeholderTextColorClassName="accent-muted-foreground"
      className={cn(
        "h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground web:focus-visible:outline-none web:focus-visible:ring-2 web:focus-visible:ring-ring",
        props.editable === false && "opacity-50",
        className,
      )}
      {...props}
    />
  );
}
