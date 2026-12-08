import * as Slot from "@rn-primitives/slot";
import * as React from "react";
import { Text as RNText, type TextProps } from "react-native";

import { cn } from "../../lib/utils";

export const TextClassContext = React.createContext<string | undefined>(undefined);

export function Text({
  className,
  asChild = false,
  ...props
}: TextProps & { readonly asChild?: boolean }) {
  const textClass = React.useContext(TextClassContext);
  const Component = asChild ? Slot.Text : RNText;
  return (
    <Component
      className={cn("text-sm text-foreground web:select-text", textClass, className)}
      {...props}
    />
  );
}
