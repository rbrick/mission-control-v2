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
        "h-7 w-12 shrink-0 flex-row items-center rounded-full px-0.5 web:transition-colors",
        checked ? "justify-end bg-[#34c759]" : "justify-start bg-zinc-600",
        props.disabled && "opacity-50",
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb className="size-6 rounded-full bg-white shadow-sm" />
    </SwitchPrimitive.Root>
  );
}
