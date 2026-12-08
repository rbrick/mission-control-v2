import * as SwitchPrimitive from "@rn-primitives/switch";
import * as React from "react";

import { cn } from "../../lib/utils";

export function Switch({
  className,
  checked,
  ...props
}: React.ComponentProps<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root
      checked={checked}
      className={cn(
        "h-6 w-11 shrink-0 flex-row items-center rounded-full border-2 border-transparent px-0.5 web:transition-colors",
        checked ? "bg-primary" : "bg-input",
        props.disabled && "opacity-50",
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        className={cn(
          "h-5 w-5 rounded-full bg-background shadow-sm web:transition-transform",
          checked ? "translate-x-5" : "translate-x-0",
        )}
      />
    </SwitchPrimitive.Root>
  );
}
