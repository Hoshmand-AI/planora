// The one typeface for the app and the public pages. Everything reads it through the --font-app variable
// (tailwind.config.js `fontFamily`, src/app/globals.css `body`), so changing the typeface is a change to this file only.
//
// Geist stands in for Suisse Int'l (a licensed typeface from Swiss Typefaces). When the licensed .woff2 files are
// in this folder, replace the export below with next/font/local:
//
//   import localFont from 'next/font/local'
//   export const appFont = localFont({
//     src: [
//       { path: './SuisseIntl-Regular.woff2', weight: '400' },
//       { path: './SuisseIntl-Medium.woff2', weight: '500' },
//       { path: './SuisseIntl-SemiBold.woff2', weight: '600' },
//     ],
//     variable: '--font-app',
//     display: 'swap',
//   })
import { Geist } from 'next/font/google'

export const appFont = Geist({
  subsets: ['latin'],
  variable: '--font-app',
  display: 'swap',
})
