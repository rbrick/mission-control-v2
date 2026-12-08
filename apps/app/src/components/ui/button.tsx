import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";
import { Pressable, type PressableProps } from "react-native";

import { cn } from "../../lib/utils";
import { TextClassContext } from "./text";

export const buttonVariants = cva(
  "group flex flex-row items-center justify-center gap-2 rounded-md web:transition-colors web:focus-visible:outline-none web:focus-visible:ring-2 web:focus-visible:ring-ring",
  {
    variants: {
      variant: {
        default: "bg-primary active:opacity-85 web:hover:opacity-90",
        destructive: "bg-destructive active:opacity-85 web:hover:opacity-90",
        outline:
          "border border-input bg-background active:bg-accent web:hover:bg-accent",
        secondary: "bg-secondary active:opacity-80 web:hover:opacity-85",
        ghost: "active:bg-accent web:hover:bg-accent",
        link: "web:underline-offset-4 web:hover:underline",
      },
      size: {
        default: "h-10 px-4 py-2",
        sm: "h-8 rounded-md px-3",
        lg: "h-11 rounded-md px-6",
        icon: "h-9 w-9",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

export const buttonTextVariants = cva("text-sm font-medium", {
  variants: {
    variant: {
      default: "text-primary-foreground",
      destructive: "text-destructive-foreground",
      outline: "text-foreground",
      secondary: "text-secondary-foreground",
      ghost: "text-foreground",
      link: "text-primary",
    },
    size: {
      default: "",
      sm: "text-xs",
      lg: "text-base",
      icon: "",
    },
  },
  defaultVariants: {
    variant: "default",
    size: "default",
  },
});

export type ButtonProps = PressableProps &
  VariantProps<typeof buttonVariants> & {
    readonly className?: string;
    readonly children?: React.ReactNode;
  };

export function Button({ className, variant, size, disabled, children, ...props }: ButtonProps) {
  return (
    <TextClassContext.Provider value={buttonTextVariants({ variant, size })}>
      <Pressable
        accessibilityRole="button"
        disabled={disabled}
        className={cn(
          disabled && "opacity-50 web:pointer-events-none",
          buttonVariants({ variant, size }),
          className,
        )}
        {...props}
      >
        {children}
      </Pressable>
    </TextClassContext.Provider>
  );
}
