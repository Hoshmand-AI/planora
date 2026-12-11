// Kept so the dialogs that portal outside the app shell can keep passing a font class. The app typeface
// (src/app/fonts/app-font.ts) draws a narrow zero that does not read as a capital O, so digits no longer need a
// face of their own: this is the app font again under its old name.
export { appFont as digitsFont } from './app-font'
