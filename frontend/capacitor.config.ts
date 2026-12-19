import type { CapacitorConfig } from '@capacitor/cli'

const config: CapacitorConfig = {
  appId: process.env.RUMBO_APP_ID || 'app.rumbo.trips',
  appName: 'Rumbo',
  webDir: 'dist',
  plugins: {
    // Show a push that arrives while the app is open (the in-app list is the same notification).
    PushNotifications: { presentationOptions: ['banner', 'list'] },
  },
  ios: {
    // The service worker only runs in WKWebView for app-bound domains (Info.plist WKAppBoundDomains, from RUMBO_IOS_SERVER_DOMAINS).
    limitsNavigationsToAppBoundDomains: true,
  },
}

export default config
