import type { CapacitorConfig } from '@capacitor/cli'

const config: CapacitorConfig = {
  appId: process.env.RUMBO_APP_ID ?? 'app.rumbo.trips',
  appName: 'Rumbo',
  webDir: 'dist',
}

export default config
