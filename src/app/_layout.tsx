import "react-native-gesture-handler";
import { useEffect } from "react";
import { Platform } from "react-native";
import { Stack, useRouter, useSegments, Href } from "expo-router";
import { StatusBar } from "expo-status-bar";
import * as SystemUI from "expo-system-ui";
import * as Notifications from "expo-notifications";
import { COLORS } from "../constants/theme";
import { useAuthStore } from "../store/useAuthStore";
import { supabase } from "../lib/supabase";
import { CustomAlert } from "../components/CustomAlert";
import { useNetworkStore } from "../store/useNetworkStore";
import { NetworkBanner } from "../components/NetworkBanner";
import { UpdateToast } from "../components/UpdateToast";

async function setupNotificationChannels() {
  if (Platform.OS === "android") {
    await Notifications.setNotificationChannelAsync("mission-channel", {
      name: "New Missions",
      importance: Notifications.AndroidImportance.MAX,
      sound: "mission.mp3",
    });
    await Notifications.setNotificationChannelAsync("inbound-channel", {
      name: "Inbound Applications",
      importance: Notifications.AndroidImportance.MAX,
      sound: "inbound.mp3",
    });
    await Notifications.setNotificationChannelAsync("accepted-channel", {
      name: "Mission Accepted",
      importance: Notifications.AndroidImportance.MAX,
      sound: "accepted.mp3",
    });
    await Notifications.setNotificationChannelAsync("rejected-channel", {
      name: "Mission Rejected",
      importance: Notifications.AndroidImportance.MAX,
      sound: "rejected.mp3",
    });
  }
}
setupNotificationChannels();

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});

export default function RootLayout() {
  const router = useRouter();
  const segments = useSegments();

  const { registerDeviceToken, session, isInitialized } = useAuthStore();
  const initNetworkListener = useNetworkStore(
    (state) => state.initNetworkListener,
  );

  const lastNotificationResponse = Notifications.useLastNotificationResponse();

  useEffect(() => {
    const unsubscribeNetwork = initNetworkListener();
    return () => {
      if (unsubscribeNetwork) unsubscribeNetwork();
    };
  }, [initNetworkListener]);

  useEffect(() => {
    SystemUI.setBackgroundColorAsync(COLORS.background);

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, currentSession) => {
      if (currentSession) {
        registerDeviceToken();
      }
    });

    const responseListener =
      Notifications.addNotificationResponseReceivedListener(
        (response: Notifications.NotificationResponse) => {
          const data = response.notification.request.content.data;

          if (data && typeof data.route === "string") {
            const cleanRoute = data.route.replace(/^\/+/, "");
            router.push(`/${cleanRoute}` as Href);
          }
        },
      );

    return () => {
      subscription.unsubscribe();
      responseListener.remove();
    };
  }, [registerDeviceToken, router]);

  useEffect(() => {
    if (
      isInitialized &&
      lastNotificationResponse &&
      lastNotificationResponse.actionIdentifier ===
        Notifications.DEFAULT_ACTION_IDENTIFIER
    ) {
      const data = lastNotificationResponse.notification.request.content.data;
      if (data && typeof data.route === "string") {
        const cleanRoute = data.route.replace(/^\/+/, "");
        setTimeout(() => {
          router.push(`/${cleanRoute}` as Href);
        }, 100);
      }
    }
  }, [lastNotificationResponse, isInitialized, router]);

  useEffect(() => {
    if (!isInitialized) return;

    const routeSegments = segments as string[];
    const rootSegment = routeSegments[0];
    const inAuthGroup = rootSegment === "(auth)";
    const isIndexScreen = routeSegments.length === 0 || rootSegment === "index";

    if (session && (inAuthGroup || isIndexScreen)) {
      router.replace("/(drawer)/(tabs)" as Href);
    }
  }, [session, isInitialized, segments, router]);

  return (
    <>
      <StatusBar style="light" />
      <CustomAlert />
      <NetworkBanner />
      <UpdateToast />
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: COLORS.background },
          animation: "fade",
        }}
      >
        <Stack.Screen name="index" />
        <Stack.Screen name="onboarding" />
        <Stack.Screen name="(auth)" />
        <Stack.Screen name="(drawer)" />
        <Stack.Screen
          name="dossier"
          options={{ presentation: "modal", headerShown: false }}
        />
      </Stack>
    </>
  );
}
