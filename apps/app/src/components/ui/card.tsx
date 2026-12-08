import * as React from "react";
import { View, type ViewProps } from "react-native";

import { cn } from "../../lib/utils";
import { Text, TextClassContext } from "./text";

export function Card({ className, ...props }: ViewProps) {
  return (
    <View
      className={cn(
        "rounded-xl border border-border bg-card text-card-foreground shadow-sm",
        className,
      )}
      {...props}
    />
  );
}

export function CardHeader({ className, ...props }: ViewProps) {
  return <View className={cn("flex flex-col gap-1.5 p-5", className)} {...props} />;
}

export function CardTitle({
  className,
  ...props
}: React.ComponentProps<typeof Text>) {
  return (
    <Text
      className={cn("text-base font-semibold leading-none tracking-tight text-card-foreground", className)}
      {...props}
    />
  );
}

export function CardDescription({
  className,
  ...props
}: React.ComponentProps<typeof Text>) {
  return (
    <Text className={cn("text-xs text-muted-foreground", className)} {...props} />
  );
}

export function CardContent({ className, ...props }: ViewProps) {
  return (
    <TextClassContext.Provider value="text-card-foreground">
      <View className={cn("px-5 pb-5", className)} {...props} />
    </TextClassContext.Provider>
  );
}

export function CardFooter({ className, ...props }: ViewProps) {
  return (
    <View className={cn("flex flex-row items-center px-5 pb-5 pt-0", className)} {...props} />
  );
}
