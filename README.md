<div align="center">
  <img src="./assets/images/icon.png" alt="Loop Logo" width="120" height="120"/>

# Loop 🔄

### AI-Powered Hackathon MatchMaking Platform

  <p><b>Discover. Analyze. Connect.</b></p>

  <p>
    <img src="https://img.shields.io/badge/React_Native-20232A?style=for-the-badge&logo=react&logoColor=61DAFB"/>
    <img src="https://img.shields.io/badge/Expo-1B1F23?style=for-the-badge&logo=expo&logoColor=white"/>
    <img src="https://img.shields.io/badge/Supabase-3ECF8E?style=for-the-badge&logo=supabase&logoColor=white"/>
    <img src="https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white"/>
    <img src="https://img.shields.io/badge/Zustand-443E38?style=for-the-badge&logo=react&logoColor=white"/>
  </p>
</div>

---

## 📖 Overview

**Loop** is a high-performance mobile application designed to rethink how users discover and connect with opportunities.

Built using **React Native (Expo)** with a **Supabase backend**, it combines:

- Gesture-based discovery (swipe interface)
- Real-time data sync
- Serverless AI-driven profile generation

This is not just a UI project, it demonstrates **scalable architecture, real-time systems, and edge computing integration**.

---

## 🚀 Demo

🎥 **Watch Demo (Recommended First):**  
👉 https://youtube.com/shorts/8DR-uTVp00Q?si=oQkI-qy-uLt4wEIb  

<a href="https://play.google.com/store/apps/details?id=com.igdevansh.loop" target="_blank">
    <img src="https://play.google.com/intl/en_us/badges/static/images/badges/en_badge_web_generic.png" 
         alt="Get it on Google Play" 
         width="200"/>
</a>

---

## ✨ Technical Highlights

### ⚡ Edge Functions

- `generate-profile` → builds AI-enhanced developer profiles and embeddings from GitHub repos
- `analyze-signal` → embeds team descriptions and required skills for matching
- `push-notification` → sends FCM push notifications for new teams and swipe events
- Runs on Supabase Edge Functions (Deno)

### 🧠 State Management

- Zustand modular stores:
  - `useAuthStore`
  - `useArenaStore`
  - `useLedgerStore`
  - `useLaunchStore`

### 🎯 UI/UX

- Tinder-style swipe system
- Built with Reanimated + Gesture Handler
- Smooth, native performance

### 🔄 Real-Time

- Supabase subscriptions for:
  - Inbound requests
  - Outbound actions
  - Notifications

---

## 🛠️ Tech Stack

### Frontend

- React Native (Expo)
- Expo Router
- TypeScript
- Zustand
- Reanimated + Gesture Handler

### Backend

- Supabase (PostgreSQL + RLS)
- Supabase Auth
- Edge Functions (Deno)
- Real-time subscriptions

---

## 📱 Core Features

### 🏟 Arena

- Swipe-based discovery
- Adaptive matching via interaction signals

### 📥📤 Ledger

- Track inbound & outbound connections
- Detailed profile analytics (Dossier view)

### ⚙️ Command Center

- AI-generated profiles
- Account & system control

---

## 🚀 Getting Started

### Prerequisites

- Node.js (v18+)
- npm / yarn
- Expo CLI
- Supabase CLI (optional)

---

### 1. Clone

```bash
git clone https://github.com/igdevansh09/loop.git
cd loop
```

### 2. Install dependencies

```bash
npm install
```

### 3. Environment Setup

Secrets are split by where they run so server keys are never exposed in the mobile app bundle.

**Mobile app (`.env`):**

Copy `.env.example` to `.env` and fill in your public Supabase client values:

```env
EXPO_PUBLIC_SUPABASE_URL=your_supabase_project_url
EXPO_PUBLIC_SUPABASE_ANON_KEY=your_supabase_anon_key
```

> Do not put `GEMINI_API_KEY`, `GITHUB_ACCESS_TOKEN`, `SUPABASE_SERVICE_ROLE_KEY`, or `WEBHOOK_SECRET` in the root `.env` — any `EXPO_PUBLIC_*` variable is meant for client code only.

**Supabase Edge Function secrets:**

Set these server-side via the Supabase Dashboard or CLI:

```bash
npx supabase secrets set GEMINI_API_KEY=...
npx supabase secrets set GITHUB_ACCESS_TOKEN=...
npx supabase secrets set FIREBASE_SERVICE_ACCOUNT=...
npx supabase secrets set WEBHOOK_SECRET=...
```

**Supabase Vault (for DB webhook triggers):**

Store the same webhook secret in Supabase Vault so database triggers can call `push-notification` and `analyze-signal` without hardcoded JWTs:

```sql
SELECT vault.create_secret('<your_random_webhook_secret>', 'webhook_secret');
```

### 4. Deploy Edge Functions (Optional)

```bash
npx supabase functions deploy analyze-signal
npx supabase functions deploy generate-profile
npx supabase functions deploy push-notification
```

### 5. Run the App

```bash
npx expo start
```

Scan the QR code with the Expo Go app on your physical device, or press `a` to run on an Android emulator / `i` for iOS simulator.

---

## 🗂️ Project Structure

```text
loop/
├── src/
│   ├── app/              # Expo Router navigation
│   │   ├── (auth)/       # Authentication screens
│   │   ├── (drawer)/     # Sidebar & main application shell
│   │   │   ├── (tabs)/   # Tabbed navigation (Arena, Inbound, Profile)
│   │   │   ├── command-center.tsx # Mission & capacity management
│   │   │   ├── outbound.tsx       # Outbound requests
│   │   │   └── create.tsx         # Project creation
│   │   ├── dossier.tsx   # Detailed team view (Modal)
│   │   ├── onboarding.tsx # User initialization flow
│   │   └── index.tsx     # App entry point
│   ├── components/       # Reusable UI (SwiperCard, InboundCard, etc.)
│   ├── constants/        # Theming and app constants
│   ├── lib/              # Core libraries (Supabase client init)
│   └── store/            # Zustand global state slices
├── supabase/
│   ├── functions/        # Deno Edge Functions
│   │   ├── analyze-signal/
│   │   ├── generate-profile/
│   │   └── push-notification/
│   └── migrations/       # Version-controlled SQL schema and policies
└── assets/               # Images, fonts, and icons
```

---

<div align="center">

<i>Developed with ❤️ by <a href="https://github.com/igdevansh09">Devansh Gupta</a></i>

</div>