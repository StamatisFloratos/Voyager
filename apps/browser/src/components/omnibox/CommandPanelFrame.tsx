import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Animated, StyleSheet, View } from "react-native";
import { Surface, VisualEffect } from "../ui";
import { useReducedMotion } from "../ui/reduceMotion";
import { hex, ThemeContext, useTheme } from "../ui/theme";
import { sandDunes } from "../ui/themes/tokens";
import { radius as radii, shadow, withAlpha } from "../ui/tokens";
import { GROW, SHRINK } from "./tokens";

export function CommandPanelFrame({ frame, radius = radii.hero, floating = false, children, closing = false, onClosed }: {
  frame: { left: number; top: number; width: number };
  radius?: number;
  floating?: boolean;
  children: ReactNode;
  closing?: boolean;
  onClosed?(): void;
}) {
  const windowTheme = useTheme();
  const theme = useMemo(() => {
    if (!floating) return windowTheme;
    if (windowTheme.profileColor === "sandDunes" && !windowTheme.custom) {
      return { ...windowTheme, ...windowTheme.palettes.dark, ...sandDunes.commandPanel, powerUpColor: null };
    }
    return { ...windowTheme, ntpBarSolid: withAlpha(windowTheme.ntpBarSolid, 0.66) };
  }, [floating, windowTheme]);
  const reduced = useReducedMotion();
  const [appear] = useState(() => new Animated.Value(reduced ? 1 : 0));
  useEffect(() => {
    if (reduced) {
      appear.setValue(closing ? 0 : 1);
      if (closing) onClosed?.();
      return;
    }
    const animation = Animated.timing(appear, { toValue: closing ? 0 : 1, ...(closing ? SHRINK : GROW), useNativeDriver: true });
    animation.start(({ finished }) => {
      if (finished && closing) onClosed?.();
    });
    return () => animation.stop();
  }, [appear, closing, onClosed, reduced]);
  const scale = appear.interpolate({ inputRange: [0, 1], outputRange: [0.975, 1] });
  return (
    <ThemeContext.Provider value={theme}>
      <Animated.View pointerEvents={closing ? "none" : "auto"} accessibilityElementsHidden={closing} style={{ position: "absolute", ...frame, opacity: closing && reduced ? 0 : appear, transformOrigin: "center top", transform: [{ scale }] }}>
        {floating && <VisualEffect material={theme.dark ? "hudWindow" : "popover"} blendingMode="withinWindow" cornerRadius={radius} pointerEvents="none" style={StyleSheet.absoluteFill} />}
        <Surface
          pointerEvents="none"
          fill={hex(theme.ntpBarSolid)}
          cornerRadius={radius}
          borderColor={hex(theme.ntpBarBorder)}
          borderWidth={StyleSheet.hairlineWidth}
          shadowColor={shadow.dialog.color}
          shadowOpacity={theme.panelShadowOpacity}
          shadowRadius={shadow.dialog.radius}
          shadowOffset={shadow.dialog.offset}
          style={StyleSheet.absoluteFill}
        />
        <View style={{ overflow: "hidden", borderRadius: radius }}>{children}</View>
      </Animated.View>
    </ThemeContext.Provider>
  );
}
