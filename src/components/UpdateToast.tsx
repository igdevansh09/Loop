import { Ionicons } from "@expo/vector-icons";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Updates from "expo-updates";
import React, { useEffect, useState } from "react";
import {
  Platform,
  StatusBar as RNStatusBar,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import Animated, { SlideInUp, SlideOutUp } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { COLORS } from "../constants/theme";

const LAST_UPDATE_KEY = "@loop_last_ota_update_id";
const APPLIED_TOAST_MS = 6000;

type ToastState =
  | { kind: "pending"; message: string }
  | { kind: "applied"; message: string }
  | null;

function extractUpdateMessage(manifest: unknown): string | null {
  if (!manifest || typeof manifest !== "object") return null;
  const m = manifest as Record<string, any>;
  const candidates = [
    m.extra?.expoClient?.extra?.updateMessage,
    m.extra?.updateMessage,
    m.metadata?.updateMessage,
  ];
  const found = candidates.find(
    (v) => typeof v === "string" && v.trim().length > 0,
  );
  return found ? found.trim() : null;
}

export const UpdateToast = () => {
  const insets = useSafeAreaInsets();
  const { currentlyRunning, isUpdatePending, downloadedUpdate } =
    Updates.useUpdates();
  const [toast, setToast] = useState<ToastState>(null);
  const [dismissedPending, setDismissedPending] = useState(false);

  useEffect(() => {
    if (__DEV__ || !Updates.isEnabled) return;
    if (!isUpdatePending || dismissedPending) return;

    const customMsg = extractUpdateMessage(downloadedUpdate?.manifest);
    setToast({
      kind: "pending",
      message: customMsg ?? "Tap restart to apply the latest update.",
    });
  }, [isUpdatePending, dismissedPending, downloadedUpdate]);

  useEffect(() => {
    if (__DEV__ || !Updates.isEnabled) return;
    const updateId = currentlyRunning.updateId;
    if (currentlyRunning.isEmbeddedLaunch || !updateId) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;

    (async () => {
      try {
        const lastSeenId = await AsyncStorage.getItem(LAST_UPDATE_KEY);
        if (lastSeenId === updateId || cancelled) return;

        await AsyncStorage.setItem(LAST_UPDATE_KEY, updateId);
        if (cancelled) return;

        const customMsg = extractUpdateMessage(currentlyRunning.manifest);
        setToast({
          kind: "applied",
          message: customMsg ?? "Loop updated with the latest improvements.",
        });

        timer = setTimeout(() => {
          setToast((prev) => (prev?.kind === "applied" ? null : prev));
        }, APPLIED_TOAST_MS);
      } catch {
        // Ignore storage read/write errors so app startup is never affected.
      }
    })();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [
    currentlyRunning.isEmbeddedLaunch,
    currentlyRunning.updateId,
    currentlyRunning.manifest,
  ]);

  if (!toast) return null;

  const topPadding =
    Platform.OS === "ios" ? insets.top : RNStatusBar.currentHeight || 0;

  const handleDismiss = () => {
    if (toast.kind === "pending") {
      setDismissedPending(true);
    }
    setToast(null);
  };

  const handleRestart = async () => {
    try {
      await Updates.reloadAsync();
    } catch {
      handleDismiss();
    }
  };

  const isPending = toast.kind === "pending";

  return (
    <Animated.View
      entering={SlideInUp.duration(350)}
      exiting={SlideOutUp.duration(300)}
      style={[styles.container, { paddingTop: topPadding + 6 }]}
    >
      <View style={styles.content}>
        <View style={styles.textBlock}>
          <View style={styles.headerRow}>
            <Ionicons
              name={isPending ? "cloud-download" : "checkmark-circle"}
              size={14}
              color={COLORS.primary}
            />
            <Text style={styles.kicker}>
              {isPending ? "UPDATE_READY // OTA" : "SYSTEM_UPDATED // OTA"}
            </Text>
          </View>
          <Text style={styles.message} numberOfLines={2}>
            {toast.message}
          </Text>
        </View>

        <View style={styles.actions}>
          {isPending && (
            <TouchableOpacity
              style={styles.restartBtn}
              onPress={handleRestart}
              activeOpacity={0.8}
            >
              <Text style={styles.restartText}>RESTART</Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity
            onPress={handleDismiss}
            hitSlop={10}
            activeOpacity={0.7}
          >
            <Ionicons name="close" size={18} color={COLORS.grey} />
          </TouchableOpacity>
        </View>
      </View>
      <View style={styles.accentLine} />
    </Animated.View>
  );
};

const styles = StyleSheet.create({
  container: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    backgroundColor: "#141414",
    zIndex: 9998,
    borderBottomWidth: 1,
    borderBottomColor: "rgba(255,255,255,0.12)",
  },
  content: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 12,
  },
  textBlock: {
    flex: 1,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginBottom: 2,
  },
  kicker: {
    color: COLORS.primary,
    fontSize: 10,
    fontWeight: "900",
    letterSpacing: 1.5,
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
  },
  message: {
    color: COLORS.white,
    fontSize: 12,
    lineHeight: 16,
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  restartBtn: {
    backgroundColor: COLORS.primary,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 4,
  },
  restartText: {
    color: COLORS.background,
    fontSize: 10,
    fontWeight: "900",
    letterSpacing: 1,
  },
  accentLine: {
    height: 2,
    backgroundColor: COLORS.primary,
    width: "100%",
    opacity: 0.9,
  },
});
