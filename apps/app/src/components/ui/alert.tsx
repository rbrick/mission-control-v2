import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";
import { View, type ViewProps } from "react-native";

import { cn } from "../../lib/utils";
import { Text, TextClassContext } from "./text";

const alertVariants = cva("w-full rounded-lg border px-4 py-3", {
  variants: {
    variant: {
      default: "border-border bg-card text-foreground",
      destructive: "border-destructive/50 bg-destructive/10 text-destructive",
      warning: "border-warning/50 bg-warning/10 text-warning",
    },
  },
  defaultVariants: {
    variant: "default",
  },
});

export function Alert({
  className,
  variant,
  ...props
}: ViewProps & VariantProps<typeof alertVariants>) {
  return (
    <TextClassContext.Provider
      value={
        variant === "destructive"
          ? "text-destructive"
          : variant === "warning"
            ? "text-warning"
            : "text-foreground"
      }
    >
      <View role="alert" className={cn(alertVariants({ variant }), className)} {...props} />
    </TextClassContext.Provider>
  );
}

export function AlertTitle({ className, ...props }: React.ComponentProps<typeof Text>) {
  return <Text className={cn("font-semibold leading-none tracking-tight", className)} {...props} />;
}

export function AlertDescription({ className, ...props }: React.ComponentProps<typeof Text>) {
  return <Text className={cn("mt-1 text-xs leading-relaxed opacity-90", className)} {...props} />;
}
