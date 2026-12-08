import * as LabelPrimitive from "@rn-primitives/label";
import * as React from "react";

import { cn } from "../../lib/utils";

export function Label({
  className,
  onPress,
  ...props
}: React.ComponentProps<typeof LabelPrimitive.Text>) {
  return (
    <LabelPrimitive.Root onPress={onPress}>
      <LabelPrimitive.Text
        className={cn("text-xs font-medium text-foreground web:select-none", className)}
        {...props}
      />
    </LabelPrimitive.Root>
  );
}
