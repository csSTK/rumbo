import type { CapacitorConfig } from '@capacitor/cli'

const config: CapacitorConfig = {
  appId: process.env.RUMBO_APP_ID || 'app.rumbo.trips',
  appName: 'Rumbo',
  webDir: 'dist',
  ios: {
    // The service worker only runs in WKWebView for app-bound domains (Info.plist WKAppBoundDomains, from RUMBO_IOS_SERVER_DOMAINS).
    limitsNavigationsToAppBoundDomains: true,
  },
}

export default config
